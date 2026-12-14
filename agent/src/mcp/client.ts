/**
 * Minimal Model Context Protocol client for LocalMCP.
 *
 * P0 transport: Streamable HTTP with JSON-RPC 2.0 POST. Responses may be plain
 * JSON or a server-sent event stream. The connector URL is treated as a secret:
 * it is never included in errors, and callers only receive the host name.
 */

import { isIP } from 'node:net';
import type { JsonValue } from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_CLIENT_NAME = 'luluclaw-agent';
export const MCP_CLIENT_VERSION = '0.1.0';

const DEFAULT_INITIALIZE_TIMEOUT_MS = 30_000;
const DEFAULT_LIST_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MAX_TOOL_PAGES = 50;

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
}

export interface McpContentBlock {
  readonly type: string;
  readonly text?: string;
  readonly mimeType?: string;
  readonly uri?: string;
  readonly [key: string]: unknown;
}

export interface McpToolCallResult {
  readonly content: readonly McpContentBlock[];
  readonly isError: boolean;
}

export interface McpInitializeResult {
  readonly protocolVersion?: string;
  readonly capabilities?: unknown;
  readonly serverInfo?: unknown;
}

export interface McpClientOptions {
  /** Allow http:// and loopback targets. Tests set LULUCLAW_ALLOW_LOCAL_MCP=1. */
  readonly allowLocal?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly initializeTimeoutMs?: number;
  readonly listTimeoutMs?: number;
  readonly callTimeoutMs?: number;
}

export interface ConnectorUrlOptions {
  readonly allowLocal?: boolean;
}

function allowLocalFromEnv(): boolean {
  return process.env.LULUCLAW_ALLOW_LOCAL_MCP === '1';
}

function stripBrackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function isLoopbackHostname(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const version = isIP(host);
  if (version === 4) return host.startsWith('127.');
  if (version === 6) {
    const normalized = host.split('%')[0];
    return normalized === '::1' || normalized === '0:0:0:0:0:0:0:1';
  }
  return false;
}

function ipv4IsPrivate(host: string): boolean {
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 192 && b === 0) return true;
  if (a === 192 && b === 0 && parts[2] === 2) return true;
  if (a === 198 && b === 51 && parts[2] === 100) return true;
  if (a === 203 && b === 0 && parts[2] === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv6IsPrivate(host: string): boolean {
  const value = host.toLowerCase().split('%')[0];
  if (value === '::' || value === '::1') return true;
  if (value.startsWith('fc') || value.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(value)) return true;
  if (value.startsWith('ff')) return true;
  if (value.startsWith('2001:db8')) return true;
  const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(value);
  if (dotted !== null) return ipv4IsPrivate(dotted[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(value);
  if (hexMapped !== null) {
    const high = Number.parseInt(hexMapped[1], 16);
    const low = Number.parseInt(hexMapped[2], 16);
    const ipv4 = `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
    return ipv4IsPrivate(ipv4);
  }
  return false;
}

export function isPrivateOrLoopbackHost(hostname: string): boolean {
  const host = stripBrackets(hostname).toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const version = isIP(host);
  if (version === 4) return ipv4IsPrivate(host);
  if (version === 6) return ipv6IsPrivate(host);
  return false;
}

/**
 * Validate a LocalMCP connector URL before any network access. Rejects
 * credentials, plain HTTP (unless explicitly allowed for local tests), and
 * literal private/loopback/link-local targets to limit SSRF.
 */
export function validateConnectorUrl(
  raw: unknown,
  options: ConnectorUrlOptions = {},
): URL {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL must be a non-empty string');
  }
  const allowLocal = options.allowLocal ?? allowLocalFromEnv();
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL is not a valid URL');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL must not contain credentials');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL must use https');
  }
  const hostname = stripBrackets(url.hostname);
  if (hostname.length === 0) {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL must include a host');
  }
  const loopback = isLoopbackHostname(hostname);
  if (url.protocol === 'http:' && !(allowLocal && loopback)) {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL must use https');
  }
  if (isPrivateOrLoopbackHost(hostname) && !(allowLocal && loopback)) {
    throw new KernelError('INVALID_CONNECTOR_URL', 'connector URL host must be public');
  }
  return url;
}

/** Values that must never appear in an error or UI payload. */
export function connectorRedactions(url: URL): readonly string[] {
  const values = new Set<string>();
  const add = (value: string): void => {
    if (value.length >= 4) values.add(value);
  };
  add(url.href);
  add(url.href.endsWith('/') ? url.href.slice(0, -1) : `${url.href}/`);
  add(url.username);
  add(url.password);
  for (const value of url.searchParams.values()) add(value);
  const segments = url.pathname.split('/').filter((part) => part.length > 0);
  for (const segment of segments) add(segment);
  add(url.hash.replace(/^#/, ''));
  return Object.freeze([...values].sort((left, right) => right.length - left.length));
}

function sanitizeMessage(message: string, redactions: readonly string[]): string {
  let text = message;
  for (const secret of redactions) text = text.split(secret).join('[REDACTED]');
  text = text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      return `${parsed.protocol}//${parsed.host}`;
    } catch {
      return '[URL]';
    }
  });
  return text;
}

interface RequestOptions {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

function jsonRpcIdMatches(value: unknown, id: number): boolean {
  return value === id || String(value) === String(id);
}

const NOT_FOUND = Symbol('not-found');
type SseResult = typeof NOT_FOUND | { readonly result: unknown };

export class McpClient {
  readonly #url: URL;
  readonly #host: string;
  readonly #fetchImpl: typeof fetch;
  readonly #timeouts: { readonly initialize: number; readonly list: number; readonly call: number };
  readonly #redactions: readonly string[];
  readonly #abort = new AbortController();
  #sessionId: string | null = null;
  #initialized = false;
  #closed = false;
  #nextId = 1;

  constructor(url: string | URL, options: McpClientOptions = {}) {
    this.#url = typeof url === 'string'
      ? validateConnectorUrl(url, { allowLocal: options.allowLocal })
      : validateConnectorUrl(url.href, { allowLocal: options.allowLocal });
    this.#host = this.#url.host;
    this.#fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.#timeouts = {
      initialize: options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS,
      list: options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS,
      call: options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    };
    this.#redactions = connectorRedactions(this.#url);
  }

  get host(): string {
    return this.#host;
  }

  get initialized(): boolean {
    return this.#initialized;
  }

  get redactions(): readonly string[] {
    return this.#redactions;
  }

  async initialize(signal?: AbortSignal): Promise<McpInitializeResult> {
    this.#assertOpen();
    if (this.#initialized) {
      throw new KernelError('MCP_ERROR', 'MCP client is already initialized');
    }
    const result = await this.#request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: MCP_CLIENT_NAME, version: MCP_CLIENT_VERSION },
    }, { timeoutMs: this.#timeouts.initialize, signal });
    if (!isPlainObject(result)) {
      throw new KernelError('MCP_ERROR', 'initialize returned an invalid result');
    }
    this.#initialized = true;
    await this.#notify('notifications/initialized', undefined, signal);
    return {
      ...(typeof result.protocolVersion === 'string' ? { protocolVersion: result.protocolVersion } : {}),
      ...(result.capabilities === undefined ? {} : { capabilities: result.capabilities }),
      ...(result.serverInfo === undefined ? {} : { serverInfo: result.serverInfo }),
    };
  }

  async listTools(signal?: AbortSignal): Promise<readonly McpToolDefinition[]> {
    this.#assertInitialized();
    const tools: McpToolDefinition[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const params: Record<string, JsonValue> = cursor === undefined ? {} : { cursor };
      const result = await this.#request('tools/list', params, {
        timeoutMs: this.#timeouts.list,
        ...(signal === undefined ? {} : { signal }),
      });
      if (!isPlainObject(result) || !Array.isArray(result.tools)) {
        throw new KernelError('MCP_ERROR', 'tools/list returned an invalid result');
      }
      for (const [index, raw] of result.tools.entries()) {
        if (!isPlainObject(raw) || typeof raw.name !== 'string' || raw.name.length === 0) {
          throw new KernelError('MCP_ERROR', `tools/list returned an invalid tool at index ${index}`);
        }
        const description = typeof raw.description === 'string' ? raw.description : '';
        const inputSchema = isPlainObject(raw.inputSchema)
          ? raw.inputSchema as { readonly [key: string]: JsonValue }
          : (Object.freeze({ type: 'object', properties: {} }) as { readonly [key: string]: JsonValue });
        tools.push({
          name: raw.name,
          description,
          inputSchema,
        });
      }
      const nextCursor = typeof result.nextCursor === 'string' ? result.nextCursor : undefined;
      if (nextCursor === undefined || nextCursor.length === 0 || nextCursor === cursor) break;
      cursor = nextCursor;
    }
    return Object.freeze(tools);
  }

  async callTool(
    name: string,
    args: unknown,
    signal?: AbortSignal,
  ): Promise<McpToolCallResult> {
    this.#assertInitialized();
    if (typeof name !== 'string' || name.length === 0) {
      throw new KernelError('MCP_ERROR', 'tool name must be a non-empty string');
    }
    const result = await this.#request('tools/call', {
      name,
      arguments: args as JsonValue,
    }, {
      timeoutMs: this.#timeouts.call,
      ...(signal === undefined ? {} : { signal }),
    });
    if (!isPlainObject(result)) {
      throw new KernelError('MCP_ERROR', 'tools/call returned an invalid result');
    }
    const content: McpContentBlock[] = [];
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (!isPlainObject(item) || typeof item.type !== 'string') continue;
        content.push(item as unknown as McpContentBlock);
      }
    }
    return {
      content: Object.freeze(content),
      isError: result.isError === true,
    };
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#abort.abort(new Error('MCP client closed'));
    this.#sessionId = null;
  }

  #assertOpen(): void {
    if (this.#closed) throw new KernelError('MCP_ERROR', 'MCP client is closed');
  }

  #assertInitialized(): void {
    this.#assertOpen();
    if (!this.#initialized) {
      throw new KernelError('MCP_ERROR', 'MCP client is not initialized');
    }
  }

  async #notify(
    method: string,
    params: Record<string, JsonValue> | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    this.#assertOpen();
    await this.#send({
      jsonrpc: '2.0',
      method,
      ...(params === undefined ? {} : { params }),
    }, undefined, {
      timeoutMs: this.#timeouts.initialize,
      ...(signal === undefined ? {} : { signal }),
    });
  }

  async #request(
    method: string,
    params: Record<string, JsonValue> | undefined,
    options: RequestOptions,
  ): Promise<unknown> {
    this.#assertOpen();
    const id = this.#nextId;
    this.#nextId += 1;
    return this.#send({
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    }, id, options);
  }

  async #send(
    payload: Record<string, JsonValue>,
    id: number | undefined,
    options: RequestOptions,
  ): Promise<unknown> {
    this.#assertOpen();
    const timeoutMs = options.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('timeout'));
    }, timeoutMs);
    const signals = [this.#abort.signal];
    if (options.signal !== undefined) signals.push(options.signal);
    const listeners: Array<{ readonly signal: AbortSignal; readonly listener: () => void }> = [];
    for (const signal of signals) {
      if (signal.aborted) {
        controller.abort(signal.reason);
        break;
      }
      const listener = (): void => controller.abort(signal.reason);
      signal.addEventListener('abort', listener, { once: true });
      listeners.push({ signal, listener });
    }
    const method = typeof payload.method === 'string' ? payload.method : 'MCP request';
    try {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      if (this.#sessionId !== null) headers['mcp-session-id'] = this.#sessionId;
      if (this.#initialized) headers['mcp-protocol-version'] = MCP_PROTOCOL_VERSION;
      const response = await this.#fetchImpl(this.#url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
        redirect: 'error',
      });
      const sessionId = response.headers.get('mcp-session-id');
      if (sessionId !== null && sessionId.length > 0) this.#sessionId = sessionId;
      if (!response.ok) {
        const detail = await this.#readErrorBody(response);
        throw new KernelError(
          'MCP_ERROR',
          `${method} failed: HTTP ${response.status}${detail.length > 0 ? `: ${detail}` : ''}`,
        );
      }
      if (id === undefined) {
        try {
          await response.body?.cancel();
        } catch {
          // Notification responses are best-effort.
        }
        return undefined;
      }
      const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
      if (contentType.includes('text/event-stream')) {
        return await this.#readSse(response, id, method);
      }
      const text = await response.text();
      if (text.trim().length === 0) {
        throw new KernelError('MCP_ERROR', `${method} returned an empty response`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new KernelError('MCP_ERROR', `${method} returned invalid JSON`);
      }
      return this.#extractResult(parsed, id, method);
    } catch (error) {
      if (error instanceof KernelError) throw error;
      if (this.#closed) throw new KernelError('MCP_ERROR', `${method} aborted: client closed`);
      if (timedOut) {
        throw new KernelError('MCP_ERROR', `${method} timed out after ${timeoutMs}ms`);
      }
      if (options.signal?.aborted) {
        throw new KernelError('MCP_ERROR', `${method} aborted`);
      }
      const detail = error instanceof Error ? error.message : String(error);
      throw new KernelError(
        'MCP_ERROR',
        `${method} failed for ${this.#host}: ${this.#sanitize(detail)}`,
      );
    } finally {
      clearTimeout(timer);
      for (const entry of listeners) entry.signal.removeEventListener('abort', entry.listener);
    }
  }

  #extractResult(parsed: unknown, id: number, method: string): unknown {
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    for (const message of messages) {
      if (!isPlainObject(message)) continue;
      if (!jsonRpcIdMatches(message.id, id)) continue;
      if (isPlainObject(message.error)) {
        throw this.#rpcError(method, message.error);
      }
      if ('result' in message) return message.result;
      throw new KernelError('MCP_ERROR', `${method} returned a response without result`);
    }
    throw new KernelError('MCP_ERROR', `${method} returned no matching JSON-RPC response`);
  }

  #rpcError(method: string, error: Record<string, unknown>): KernelError {
    const code = typeof error.code === 'number' || typeof error.code === 'string'
      ? String(error.code)
      : 'error';
    const message = typeof error.message === 'string' ? this.#sanitize(error.message) : '';
    return new KernelError(
      'MCP_ERROR',
      `${method} failed: ${code}${message.length > 0 ? `: ${message}` : ''}`,
    );
  }

  async #readErrorBody(response: Response): Promise<string> {
    let text: string;
    try {
      text = await response.text();
    } catch {
      return '';
    }
    if (text.trim().length === 0) return '';
    try {
      const parsed: unknown = JSON.parse(text);
      if (isPlainObject(parsed) && isPlainObject(parsed.error)) {
        const message = typeof parsed.error.message === 'string'
          ? this.#sanitize(parsed.error.message)
          : '';
        const code = typeof parsed.error.code === 'number' || typeof parsed.error.code === 'string'
          ? String(parsed.error.code)
          : '';
        if (message.length > 0) return code.length > 0 ? `${code}: ${message}` : message;
        if (code.length > 0) return code;
      }
    } catch {
      // Fall through to a short sanitized text.
    }
    return this.#sanitize(text.slice(0, 240));
  }

  async #readSse(response: Response, id: number, method: string): Promise<unknown> {
    const body = response.body;
    if (body === null) throw new KernelError('MCP_ERROR', `${method} returned an empty event stream`);
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let dataLines: string[] = [];
    const dispatch = (): SseResult => {
      if (dataLines.length === 0) return NOT_FOUND;
      const data = dataLines.join('\n');
      dataLines = [];
      if (data.trim().length === 0) return NOT_FOUND;
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        throw new KernelError('MCP_ERROR', `${method} returned an invalid SSE message`);
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const hasResponse = messages.some(
        (message) => isPlainObject(message) && jsonRpcIdMatches(message.id, id),
      );
      if (!hasResponse) return NOT_FOUND;
      try {
        return { result: this.#extractResult(parsed, id, method) };
      } catch (error) {
        if (error instanceof KernelError) throw error;
        throw new KernelError('MCP_ERROR', `${method} returned an invalid SSE response`);
      }
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          let line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line === '') {
            const dispatched = dispatch();
            if (dispatched !== NOT_FOUND) {
              await reader.cancel().catch(() => undefined);
              return dispatched.result;
            }
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, ''));
          }
          newline = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) {
        for (const rawLine of buffer.split('\n')) {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line === '') {
            const dispatched = dispatch();
            if (dispatched !== NOT_FOUND) return dispatched.result;
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).replace(/^ /, ''));
          }
        }
      }
      const dispatched = dispatch();
      if (dispatched !== NOT_FOUND) return dispatched.result;
      throw new KernelError('MCP_ERROR', `${method} returned no matching JSON-RPC response`);
    } finally {
      reader.releaseLock();
    }
  }

  #sanitize(message: string): string {
    return sanitizeMessage(message, this.#redactions);
  }
}

export function createMcpClient(url: string | URL, options: McpClientOptions = {}): McpClient {
  return new McpClient(url, options);
}