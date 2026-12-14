/**
 * Local-only visualization shell for the LuLuClaw agent kernel.
 *
 * Security posture:
 * - binds 127.0.0.1 by default;
 * - app-level username/password auth (scrypt + signed HttpOnly cookie) unless
 *   explicitly disabled by a test/host embedding;
 * - single in-process session;
 * - writes require same-origin (or non-browser clients with no Origin);
 * - log paths are constrained to a server-configured directory and a safe
 *   basename;
 * - provider credentials never leave provider-env.ts, and every JSON/SSE
 *   response is passed through redactSecrets before it is written.
 *
 * The kernel is untouched: this file only calls the public Session/Agent API.
 */

import { constants as fsConstants, createReadStream, promises as fs, readFileSync } from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

import type {
  AgentEvent,
  AttachmentImage,
  AttachmentRef,
  PermissionRequest,
  Provider,
  QueueTarget,
  SessionState,
  Tool,
} from '../src/types.ts';
import {
  KernelError,
  failureOf,
  isPlainObject,
} from '../src/types.ts';
import { JsonlEventLog } from '../src/event-log.ts';
import {
  DEFAULT_PERMISSION_RULES,
  Session,
  replay,
  resolveLimits,
  type SessionConfigInput,
} from '../src/session.ts';
import { createAgent, type AgentImpl } from '../src/agent.ts';
import { FakeProvider } from '../src/providers/fake.ts';
import { createAnthropicProvider } from '../src/providers/anthropic.ts';
import {
  redactSecrets,
} from '../src/providers/provider-env.ts';
import { createBuiltinTools } from '../src/tools/builtins.ts';
import { loadMountRoots } from '../src/mounts.ts';
import {
  ProviderConfigError,
  ProviderConfigManager,
  isAllowedProviderModel,
  type ProviderRole,
} from './provider-config.ts';
import { createRegistry } from '../src/tools/registry.ts';
import type { ToolRegistryImpl } from '../src/tools/registry.ts';
import {
  McpClient,
  connectorRedactions,
  validateConnectorUrl,
} from '../src/mcp/client.ts';
import { createMcpTools } from '../src/mcp/tools.ts';
import { AuthManager } from './auth.ts';
import { loadSystemPrompt } from '../src/context/system-prompt.ts';

export const UI_DEFAULT_HOST = '127.0.0.1';
export const UI_DEFAULT_PORT = 8787;
export const UI_DEFAULT_MODEL = 'deepseek-v4.1-flash-1017';

const MAX_BODY_BYTES = 64 * 1024;
const SSE_HEARTBEAT_MS = 15_000;
const SESSION_SCAN_MAX_LINES = 300;
const SESSION_SCAN_MAX_BYTES = 256 * 1024;
const SESSION_TITLE_CHARS = 7;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const LOG_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const UI_ASSET_DIR = path.join(import.meta.dirname, 'assets');
const UI_ASSETS = new Set(['logo-lulu.svg', 'logo-user.svg', 'logo-mascot.png', 'logo-user.png', 'logo-luluclaw.png']);
const WORKSPACE_IGNORED = new Set(['node_modules', '.git', '.local', 'run_outputs']);
const WORKSPACE_MAX_ENTRIES = 500;
const WORKSPACE_PREVIEW_BYTES = 256 * 1024;
const DEFAULT_WORKSPACE = path.join(os.homedir(), '.lulucaw', 'workspace');
const DEFAULT_MOUNTS_ROOT = path.join(os.homedir(), '.lulucaw', 'mounts');
const MOUNT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ATTACHMENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
});
const ATTACHMENT_ID_PATTERN = /^[a-f0-9-]{36}\.(png|jpg|jpeg|webp|gif)$/;
const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;

export type UiProviderKind = 'fake' | 'anthropic';
export type UiPermissionMode = 'ask' | 'full';

export type UiProviderFactory = (
  kind: UiProviderKind,
  model: string,
) => Promise<Provider> | Provider;

export interface UiServerOptions {
  /** Scratch workspace exposed to tools. Defaults to ~/.lulucaw/workspace. */
  readonly workspace?: string;
  /** Root containing selectable mounts. Defaults to ~/.lulucaw/mounts. */
  readonly mountsRoot?: string;
  /** Host-path allowlist for agent mount_directory calls. */
  readonly mountRoots?: readonly string[];
  /** Bind address. Defaults to 127.0.0.1; use 0.0.0.0 in a container. */
  readonly host?: string;
  /** Hostnames accepted in Host/Origin checks. Defaults to loopback-only. */
  readonly allowedHosts?: readonly string[] | string;
  /** 0 asks the OS for a free port (used by tests). */
  readonly port?: number;
  /** Session log directory. Defaults to <workspace>/../运行结果与日志中心. */
  readonly logDir?: string;
  /** Override the built-in page (tests). */
  readonly htmlPath?: string;
  /** Test/host injection; production uses fake/anthropic builders below. */
  readonly providerFactory?: UiProviderFactory;
  /** Extra strings to redact from every response (tests). */
  readonly redactSecrets?: readonly string[];
  /** Model picker config. Defaults to <cwd>/config/models.json. */
  readonly modelsPath?: string;
  /** Per-user provider config directory. Defaults to ~/.lulucaw/provider. */
  readonly providerConfigDir?: string;
  /** Global provider.env fallback path (tests can point at a missing file). */
  readonly providerEnvPath?: string;
  /** Test injection for the /models probe; production uses fetch. */
  readonly providerProbeFetch?: typeof fetch;
  /** Test override for the 10s probe timeout. */
  readonly providerProbeTimeoutMs?: number;
  /** Set false only for tests/host embeddings that provide their own auth. */
  readonly auth?: boolean;
  /** Path to users.json. Defaults to <cwd>/config/users.json. */
  readonly usersPath?: string;
  /** Path to the persistent cookie HMAC secret. */
  readonly authSecretPath?: string;
  /** Test/host override for the cookie HMAC secret (skips the secret file). */
  readonly authSecret?: string;
  /** Force Secure cookies even without X-Forwarded-Proto: https. */
  readonly secureCookie?: boolean;
  /** Test/host override for the identity prompt; defaults to config file. */
  readonly systemPrompt?: string;
}

export interface UiSessionInfo {
  readonly sessionId: string;
  readonly providerId: string;
  readonly model: string | null;
  readonly logName: string;
  readonly workspace: string;
  readonly owner: string | null;
  readonly mounts: readonly string[];
  readonly limits: SessionState['limits'];
  readonly permissionRules: SessionState['permissionRules'];
  readonly running: boolean;
  readonly active: { readonly turn: number | null; readonly step: number | null };
  readonly queues: { readonly nextTurn: number; readonly nextStep: number };
  readonly lastSeq: number;
  readonly permissionMode: UiPermissionMode;
  readonly diagnostics: { readonly committedBytes: number; readonly truncatedBytes: number };
}

export interface UiConnectorToolInfo {
  readonly name: string;
  readonly dangerous: boolean;
}

export interface UiConnectorInfo {
  readonly connected: boolean;
  readonly host: string | null;
  readonly toolCount: number;
  readonly tools: readonly UiConnectorToolInfo[];
}

interface ConnectorState {
  readonly url: URL;
  readonly host: string;
  readonly client: McpClient;
  readonly tools: readonly Tool[];
  readonly registeredNames: readonly string[];
}

export interface UiServer {
  readonly server: http.Server;
  readonly host: string;
  readonly port: number;
  readonly url: string | null;
  listen(): Promise<void>;
  close(): Promise<void>;
}

class UiHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'UiHttpError';
    this.status = status;
    this.code = code;
  }
}

function normalizeLogName(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new UiHttpError(400, 'INVALID_LOG_NAME', 'log name must be a string');
  }
  let name = raw.trim();
  if (name.endsWith('.jsonl')) name = name.slice(0, -'.jsonl'.length);
  if (!LOG_NAME_PATTERN.test(name)) {
    throw new UiHttpError(
      400,
      'INVALID_LOG_NAME',
      'log name must be 1-64 characters: letters, digits, dot, underscore or dash, starting with a letter/digit',
    );
  }
  return name;
}

function generatedLogName(): string {
  return `ui-${new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 8)}`;
}

function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function hostHeaderName(host: string | undefined): string | null {
  if (host === undefined || host.length === 0) return null;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    return end < 0 ? null : host.slice(1, end);
  }
  return host.split(':')[0];
}

function normalizeAllowedHosts(input: readonly string[] | string | undefined): readonly string[] {
  if (input === undefined) return Object.freeze([]);
  const raw = Array.isArray(input) ? input.join(',') : String(input);
  const values = new Set<string>();
  for (const part of raw.split(',')) {
    let name = part.trim().toLowerCase();
    if (name.length === 0) continue;
    if (name.startsWith('[')) {
      const end = name.indexOf(']');
      if (end > 0) name = name.slice(1, end);
    } else if (/:\d+$/.test(name)) {
      name = name.slice(0, name.lastIndexOf(':'));
    }
    if (name.length > 0) values.add(name);
  }
  return Object.freeze([...values]);
}

function isAllowedHostname(name: string, allowedHosts: readonly string[]): boolean {
  const normalized = name.toLowerCase();
  return isLoopbackHost(normalized) || allowedHosts.includes(normalized);
}

function requestOriginAllows(req: IncomingMessage, allowedHosts: readonly string[]): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true; // non-browser client
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (!isAllowedHostname(parsed.hostname, allowedHosts)) return false;
  const hostHeader = req.headers.host;
  if (hostHeader === undefined) return false;
  return parsed.host.toLowerCase() === hostHeader.toLowerCase();
}

function requestHostAllows(req: IncomingMessage, allowedHosts: readonly string[]): boolean {
  const header = req.headers.host;
  if (header === undefined) return true;
  const name = hostHeaderName(header);
  return name !== null && isAllowedHostname(name, allowedHosts);
}

function defaultLogDir(workspace: string): string {
  return path.resolve(workspace, '..', '运行结果与日志中心');
}

function legacyLogDir(workspace: string): string {
  return path.join(workspace, '.local', 'ui');
}

function legacyRunOutputSessions(workspace: string): string {
  return path.join(workspace, 'run_outputs', 'sessions');
}

function legacyRunOutputRoot(workspace: string): string {
  return path.join(workspace, 'run_outputs');
}

/**
 * Copy session logs from both legacy locations into the new log directory.
 * Existing destinations win (COPYFILE_EXCL) and old files are left untouched,
 * so history remains visible across the location change.
 */
async function migrateLegacySessionLogs(workspace: string, logDir: string): Promise<number> {
  const sources = [legacyRunOutputSessions(workspace), legacyLogDir(workspace)];
  const destination = path.resolve(logDir);
  let copied = 0;
  for (const source of sources) {
    if (path.resolve(source) === destination) continue;
    let entries;
    try {
      entries = await fs.readdir(source, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      try {
        await fs.copyFile(
          path.join(source, entry.name),
          path.join(logDir, entry.name),
          fsConstants.COPYFILE_EXCL,
        );
        copied += 1;
      } catch {
        // Existing destination or unreadable legacy log: leave it alone.
      }
    }
  }
  return copied;
}

/**
 * Preserve historical non-session run outputs under <logDir>/artifacts,
 * mirroring their structure. `run_outputs/sessions` is handled separately.
 */
async function migrateRunOutputArtifacts(workspace: string, logDir: string): Promise<number> {
  const sourceRoot = path.resolve(legacyRunOutputRoot(workspace));
  const destinationRoot = path.resolve(logDir);
  if (sourceRoot === destinationRoot) return 0;
  let entries;
  try {
    entries = await fs.readdir(sourceRoot, { withFileTypes: true });
  } catch {
    return 0;
  }

  const copyTree = async (source: string, destination: string): Promise<number> => {
    let count = 0;
    let items;
    try {
      items = await fs.readdir(source, { withFileTypes: true });
    } catch {
      return 0;
    }
    await fs.mkdir(destination, { recursive: true });
    for (const item of items) {
      const sourcePath = path.join(source, item.name);
      const destinationPath = path.join(destination, item.name);
      if (item.isDirectory()) {
        count += await copyTree(sourcePath, destinationPath);
      } else if (item.isFile()) {
        try {
          await fs.copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL);
          count += 1;
        } catch {
          // Existing artifact or unreadable source: leave it alone.
        }
      }
    }
    return count;
  };

  let copied = 0;
  for (const entry of entries) {
    if (entry.name === 'sessions') continue;
    const sourcePath = path.join(sourceRoot, entry.name);
    if (path.resolve(sourcePath) === destinationRoot) continue;
    const destinationPath = path.join(destinationRoot, 'artifacts', entry.name);
    if (entry.isDirectory()) {
      copied += await copyTree(sourcePath, destinationPath);
    } else if (entry.isFile()) {
      try {
        await fs.mkdir(path.join(destinationRoot, 'artifacts'), { recursive: true });
        await fs.copyFile(sourcePath, destinationPath, fsConstants.COPYFILE_EXCL);
        copied += 1;
      } catch {
        // Existing artifact or unreadable source: leave it alone.
      }
    }
  }
  return copied;
}

async function loadHtml(htmlPath: string | undefined): Promise<string> {
  const file = htmlPath ?? pathToFileURL(path.join(import.meta.dirname, 'index.html'));
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('UI_HTML_MISSING', `cannot read UI page: ${detail}`);
  }
}

async function loadModels(modelsPath?: string): Promise<readonly {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
}[]> {
  const file = path.resolve(modelsPath ?? path.join(process.cwd(), 'config', 'models.json'));
  let parsed: unknown;
  try {
    const text = await fs.readFile(file, 'utf8');
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('UI_MODELS_INVALID', `cannot read models config: ${detail}`);
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.models)) {
    throw new KernelError('UI_MODELS_INVALID', 'models config must contain a models array');
  }
  const result: Array<{ id: string; name: string; hint: string }> = [];
  const ids = new Set<string>();
  for (const [index, item] of parsed.models.entries()) {
    if (!isPlainObject(item) || typeof item.id !== 'string' || item.id.trim().length === 0) {
      throw new KernelError('UI_MODELS_INVALID', `models[${index}].id is invalid`);
    }
    if (ids.has(item.id)) throw new KernelError('UI_MODELS_INVALID', `duplicate model id: ${item.id}`);
    ids.add(item.id);
    result.push(Object.freeze({
      id: item.id,
      name: typeof item.name === 'string' && item.name.length > 0 ? item.name : item.id,
      hint: typeof item.hint === 'string' ? item.hint : '',
    }));
  }
  return Object.freeze(result);
}

async function loadLoginHtml(): Promise<string> {
  const file = pathToFileURL(path.join(import.meta.dirname, 'login.html'));
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('UI_LOGIN_HTML_MISSING', `cannot read login page: ${detail}`);
  }
}

function plainSummary(state: Readonly<SessionState>): {
  readonly messages: number;
  readonly turns: readonly unknown[];
  readonly toolCalls: readonly unknown[];
  readonly permissions: readonly unknown[];
  readonly recoveries: unknown;
  readonly active: { readonly turn: number | null; readonly step: number | null };
  readonly unrecovered: boolean;
  readonly queues: unknown;
  readonly lastSeq: number;
} {
  const turns = state.turns.map((turn) => {
    const finalStep = turn.steps.find((step) => step.messageId === turn.finalMessageId);
    return {
      turn: turn.turn,
      status: turn.status,
      steps: turn.steps.length,
      finalText: finalStep?.text,
      finalMessageId: turn.finalMessageId,
      error: turn.error,
      cause: turn.cause,
    };
  });
  const toolCalls = state.turns.flatMap((turn) =>
    turn.steps.flatMap((step) =>
      step.calls.map((call) => ({
        turn: turn.turn,
        step: step.step,
        callId: call.callId,
        name: call.name,
        status: call.status,
        ...(call.error === undefined ? {} : { error: call.error }),
      })),
    ),
  );
  const permissions = state.turns.flatMap((turn) =>
    turn.steps.flatMap((step) =>
      step.permission.map((item) => ({
        turn: turn.turn,
        step: step.step,
        callId: item.callId,
        decision: item.decision,
        ruleIndex: item.ruleIndex,
        source: item.source,
      })),
    ),
  );
  return {
    messages: state.messages.length,
    turns,
    toolCalls,
    permissions,
    recoveries: state.recoveries,
    active: { turn: state.activeTurn, step: state.activeStep },
    unrecovered: state.activeTurn !== null || state.activeStep !== null,
    queues: { nextTurn: state.nextTurn, nextStep: state.nextStep },
    lastSeq: state.lastSeq,
  };
}

interface SessionLogMeta {
  readonly title: string;
  readonly providerId: string;
  /** null on legacy logs; those are admin-only. */
  readonly owner: string | null;
  readonly hasInput: boolean;
}

function firstCharacters(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join('');
}

/**
 * Read only the head of a session log to recover its recorded provider and the
 * first next-turn user input. Stops at the first next-turn enqueue, or after
 * 300 lines / 256 KiB, whichever comes first.
 */
async function readSessionLogMeta(filePath: string, fallbackName: string): Promise<SessionLogMeta> {
  const stream = createReadStream(filePath, {
    encoding: 'utf8',
    start: 0,
    end: SESSION_SCAN_MAX_BYTES - 1,
  });
  const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let providerId = '';
  let owner: string | null = null;
  let title = '';
  let hasInput = false;
  let lines = 0;
  try {
    for await (const line of reader) {
      lines += 1;
      if (lines > SESSION_SCAN_MAX_LINES) break;
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let event: unknown;
      try {
        event = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainObject(event)) continue;
      const type = event.type;
      const data = isPlainObject(event.data) ? event.data : {};
      if (type === 'session.created') {
        if (providerId === '' && typeof data.providerId === 'string') {
          providerId = data.providerId;
        }
        if (typeof data.owner === 'string' && data.owner.trim().length > 0) {
          owner = data.owner;
        }
        continue;
      }
      if (type === 'queue.enqueued' || type === 'turn.started') {
        hasInput = true;
        if (type === 'turn.started') break;
      }
      if (type === 'queue.enqueued' && data.target === 'next-turn') {
        const input = isPlainObject(data.input) ? data.input : {};
        if (typeof input.text === 'string' && input.text.length > 0) {
          title = firstCharacters(input.text, SESSION_TITLE_CHARS);
        }
        break;
      }
    }
  } finally {
    reader.close();
    stream.destroy();
  }
  return { title: title.length > 0 ? title : fallbackName, providerId, owner, hasInput };
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === 'localhost';
}

function normalizeWorkspacePath(raw: string): string {
  if (typeof raw !== 'string') {
    throw new UiHttpError(400, 'INVALID_WORKSPACE_PATH', 'path must be a string');
  }
  if (raw.includes('\u0000')) {
    throw new UiHttpError(400, 'INVALID_WORKSPACE_PATH', 'path must not contain NUL');
  }
  const unixPath = raw.replace(/\\/g, '/');
  if (unixPath.split('/').includes('..')) {
    throw new UiHttpError(400, 'INVALID_WORKSPACE_PATH', 'path must not contain ..');
  }
  const normalized = path.posix.normalize(unixPath);
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new UiHttpError(400, 'INVALID_WORKSPACE_PATH', 'path must stay inside the workspace');
  }
  return normalized === '.' ? '' : normalized;
}

function decodeWorkspacePreview(buffer: Buffer, truncated: boolean): string {
  for (let trim = 0; trim <= (truncated ? 3 : 0); trim += 1) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(
        buffer.subarray(0, buffer.length - trim),
      );
    } catch {
      // A truncation boundary can split a multi-byte UTF-8 sequence.
    }
  }
  throw new UiHttpError(415, 'UNSUPPORTED_PREVIEW', '文件不支持预览（非 UTF-8 或包含二进制内容）');
}

interface PendingPermission {
  readonly id: string;
  readonly callId: string;
  readonly turn: number;
  readonly step: number;
  readonly toolName: string;
  readonly dangerous: boolean;
  readonly argsSummary: string;
  readonly signal: AbortSignal;
  readonly finish: (decision: 'allow' | 'deny') => void;
}

export class LocalUiServer implements UiServer {
  readonly #workspace: string;
  readonly #mountsRoot: string;
  readonly #agentMountRoots: readonly string[];
  readonly #host: string;
  readonly #allowedHosts: readonly string[];
  readonly #requestedPort: number;
  readonly #logDir: string;
  readonly #html: string;
  readonly #loginHtml: string;
  readonly #auth: AuthManager | null;
  readonly #providerFactory: UiProviderFactory | undefined;
  readonly #extraSecrets: readonly string[];
  readonly #systemPrompt: string;
  readonly #models: readonly { readonly id: string; readonly name: string; readonly hint: string }[];
  readonly #providerConfig: ProviderConfigManager;
  readonly #server: http.Server;

  #session: Session | null = null;
  #agent: AgentImpl | null = null;
  #registry: ToolRegistryImpl | null = null;
  #connector: ConnectorState | null = null;
  #connectorRedactions: readonly string[] = [];
  #providerId: UiProviderKind | null = null;
  #model: string | null = null;
  #logName: string | null = null;
  #permissionMode: UiPermissionMode = 'ask';
  #history: AgentEvent[] = [];
  #lastSeq = 0;
  #diagnostics = { committedBytes: 0, truncatedBytes: 0 };
  #secrets: string[] = [];
  #unsubscribe: (() => void) | null = null;
  #drive: Promise<void> | null = null;
  #attaching = false;
  #sseClients = new Set<ServerResponse>();
  readonly #sseUsers = new Map<ServerResponse, { readonly username: string; readonly role: ProviderRole }>();
  #pendingPermissions = new Map<string, PendingPermission>();
  #heartbeat: ReturnType<typeof setInterval> | null = null;
  #closed = false;
  #actualPort = 0;
  #listenPromise: Promise<void> | null = null;
  readonly #attachmentCache = new Map<string, AttachmentImage>();

  private constructor(
    server: http.Server,
    html: string,
    loginHtml: string,
    auth: AuthManager | null,
    workspace: string,
    mountsRoot: string,
    agentMountRoots: readonly string[],
    host: string,
    allowedHosts: readonly string[],
    port: number,
    logDir: string,
    providerFactory: UiProviderFactory | undefined,
    extraSecrets: readonly string[],
    systemPrompt: string,
    models: readonly { readonly id: string; readonly name: string; readonly hint: string }[],
    providerConfig: ProviderConfigManager,
  ) {
    this.#server = server;
    this.#html = html;
    this.#loginHtml = loginHtml;
    this.#auth = auth;
    this.#workspace = workspace;
    this.#mountsRoot = mountsRoot;
    this.#agentMountRoots = Object.freeze([...agentMountRoots]);
    this.#host = host;
    this.#allowedHosts = allowedHosts;
    this.#requestedPort = port;
    this.#logDir = logDir;
    this.#providerFactory = providerFactory;
    this.#extraSecrets = Object.freeze([...extraSecrets]);
    this.#systemPrompt = systemPrompt;
    this.#models = Object.freeze([...models]);
    this.#providerConfig = providerConfig;
    this.#secrets = [...this.#extraSecrets];
    this.#server.on('request', (req, res) => {
      void this.#handle(req, res);
    });
    this.#server.timeout = 0;
    this.#server.requestTimeout = 0;
  }

  static async create(options: UiServerOptions = {}): Promise<LocalUiServer> {
    const host = (options.host ?? UI_DEFAULT_HOST).trim();
    if (host.length === 0 || /\s/.test(host)) {
      throw new KernelError('UI_HOST_NOT_ALLOWED', 'UI host must be a non-empty bind address');
    }
    const allowedHosts = normalizeAllowedHosts(
      options.allowedHosts ?? process.env.LULUCLAW_ALLOWED_HOSTS,
    );
    const requestedPort = options.port ?? UI_DEFAULT_PORT;
    if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
      throw new KernelError('UI_INVALID_PORT', 'UI port must be an integer between 0 and 65535');
    }
    const workspaceInput = options.workspace ?? DEFAULT_WORKSPACE;
    let workspace: string;
    try {
      if (options.workspace === undefined) {
        await fs.mkdir(workspaceInput, { recursive: true });
      }
      workspace = await fs.realpath(workspaceInput);
      const stat = await fs.stat(workspace);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new KernelError('UI_WORKSPACE_INVALID', `workspace is not usable: ${detail}`);
    }
    const mountsInput = options.mountsRoot ?? DEFAULT_MOUNTS_ROOT;
    let mountsRoot: string;
    try {
      await fs.mkdir(mountsInput, { recursive: true });
      mountsRoot = await fs.realpath(mountsInput);
      const stat = await fs.stat(mountsRoot);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new KernelError('UI_MOUNTS_ROOT_INVALID', `mounts root is not usable: ${detail}`);
    }
    const agentMountRoots = options.mountRoots ?? await loadMountRoots();
    const logDir = path.resolve(options.logDir ?? defaultLogDir(workspace));
    await fs.mkdir(logDir, { recursive: true });
    await migrateLegacySessionLogs(workspace, logDir);
    await migrateRunOutputArtifacts(workspace, logDir);
    const html = await loadHtml(options.htmlPath);
    const auth = options.auth === false
      ? null
      : await AuthManager.create({
          ...(options.usersPath === undefined ? {} : { usersPath: options.usersPath }),
          ...(options.authSecretPath === undefined ? {} : { secretPath: options.authSecretPath }),
          ...(options.authSecret === undefined ? {} : { secret: options.authSecret }),
          ...(options.secureCookie === undefined ? {} : { secureCookie: options.secureCookie }),
          allowDefaultAccounts: isLoopbackBindHost(host),
        });
    const loginHtml = auth === null ? '' : await loadLoginHtml();
    // Read once at startup: stable for every request in this process, and
    // never recorded in the event log.
    const systemPrompt = options.systemPrompt ?? await loadSystemPrompt();
    const models = await loadModels(options.modelsPath);
    const providerConfig = new ProviderConfigManager({
      ...(options.providerConfigDir === undefined ? {} : { dir: options.providerConfigDir }),
      ...(options.providerEnvPath === undefined ? {} : { globalEnvPath: options.providerEnvPath }),
      defaultModel: UI_DEFAULT_MODEL,
      fallbackModels: models,
      ...(options.providerProbeFetch === undefined ? {} : { fetchImpl: options.providerProbeFetch }),
      ...(options.providerProbeTimeoutMs === undefined ? {} : { timeoutMs: options.providerProbeTimeoutMs }),
    });
    const server = http.createServer();
    return new LocalUiServer(
      server,
      html,
      loginHtml,
      auth,
      workspace,
      mountsRoot,
      agentMountRoots,
      host,
      allowedHosts,
      requestedPort,
      logDir,
      options.providerFactory,
      options.redactSecrets ?? [],
      systemPrompt,
      models,
      providerConfig,
    );
  }

  get server(): http.Server {
    return this.#server;
  }

  get host(): string {
    return this.#host;
  }

  get port(): number {
    return this.#actualPort;
  }

  get url(): string | null {
    if (this.#actualPort === 0) return null;
    return `http://${this.#host}:${this.#actualPort}`;
  }

  listen(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new KernelError('UI_CLOSED', 'UI server is closed'));
    }
    if (this.#actualPort !== 0) return Promise.resolve();
    if (this.#listenPromise !== null) return this.#listenPromise;
    this.#listenPromise = new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        this.#server.removeListener('listening', onListening);
        this.#listenPromise = null;
        reject(error);
      };
      const onListening = (): void => {
        this.#server.removeListener('error', onError);
        const address = this.#server.address();
        if (address === null || typeof address === 'string') {
          this.#listenPromise = null;
          reject(new KernelError('UI_LISTEN_FAILED', 'cannot determine listening address'));
          return;
        }
        this.#actualPort = address.port;
        this.#heartbeat = setInterval(() => this.#heartbeatTick(), SSE_HEARTBEAT_MS);
        this.#heartbeat.unref?.();
        resolve();
      };
      this.#server.once('error', onError);
      this.#server.once('listening', onListening);
      this.#server.listen(this.#requestedPort, this.#host);
    });
    return this.#listenPromise;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const connector = this.#connector;
    this.#connector = null;
    if (connector !== null) await connector.client.close().catch(() => undefined);
    if (this.#heartbeat !== null) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
    }
    for (const entry of [...this.#pendingPermissions.values()]) entry.finish('deny');
    for (const client of [...this.#sseClients]) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.#sseClients.clear();
    this.#sseUsers.clear();
    if (this.#unsubscribe !== null) {
      this.#unsubscribe();
      this.#unsubscribe = null;
    }
    if (this.#agent !== null && this.#drive !== null) {
      try {
        await this.#agent.cancelTurn({ kind: 'shutdown', message: 'UI server shutting down' });
      } catch {
        // ignore
      }
      await Promise.race([
        this.#drive.catch(() => undefined),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 5000);
          timer.unref?.();
        }),
      ]);
    }
    const session = this.#session;
    this.#session = null;
    this.#agent = null;
    if (session !== null) {
      await session.close().catch(() => undefined);
    }
    await new Promise<void>((resolve) => {
      this.#server.close(() => resolve());
      this.#server.closeAllConnections?.();
      this.#server.closeIdleConnections?.();
    }).catch(() => undefined);
  }

  /* ------------------------------------------------------------------ */
  /* Session lifecycle                                                   */
  /* ------------------------------------------------------------------ */

  async #attachSession(body: Record<string, unknown>, username: string, role: ProviderRole): Promise<UiSessionInfo> {
    if (this.#attaching) {
      throw new UiHttpError(409, 'UI_BUSY', 'a session is already being attached');
    }
    if (this.#session !== null && !this.#currentSessionAllowed(username, role) && this.#drive !== null) {
      throw new UiHttpError(409, 'SESSION_IN_USE', '另一位用户正在运行会话');
    }
    if (this.#drive !== null) {
      throw new UiHttpError(409, 'AGENT_BUSY', 'cancel or wait for the active run first');
    }
    this.#attaching = true;
    try {
      const mode = body.mode ?? 'new';
      if (mode !== 'new' && mode !== 'resume') {
        throw new UiHttpError(400, 'INVALID_MODE', 'mode must be new or resume');
      }
      const providerId = body.provider ?? 'fake';
      if (providerId !== 'fake' && providerId !== 'anthropic') {
        throw new UiHttpError(400, 'INVALID_PROVIDER', 'provider must be fake or anthropic');
      }
      const requestedModel = typeof body.model === 'string' && body.model.trim().length > 0
        ? body.model.trim()
        : null;
      if (mode === 'new') {
        return await this.#attachNew(
          providerId,
          requestedModel,
          body.name,
          body.workspace,
          username,
          role,
        );
      }
      return await this.#attachResume(requestedModel, body.name, username, role);
    } finally {
      this.#attaching = false;
    }
  }

  async #buildProvider(
    kind: UiProviderKind,
    model: string | null,
    username: string,
    role: ProviderRole,
  ): Promise<{ readonly provider: Provider; readonly secrets: readonly string[]; readonly model: string | null }> {
    const effectiveModel = model ?? (kind === 'anthropic' ? UI_DEFAULT_MODEL : null);
    if (this.#providerFactory !== undefined) {
      const provider = await this.#providerFactory(kind, effectiveModel ?? '');
      return { provider, secrets: [], model: effectiveModel };
    }
    if (kind === 'fake') {
      return { provider: new FakeProvider(), secrets: [], model: null };
    }
    const resolved = await this.#providerConfig.resolve(username, role);
    if (resolved === null) {
      throw new UiHttpError(400, 'PROVIDER_NOT_CONFIGURED', '请先配置模型服务');
    }
    const providerModel = model ?? resolved.model ?? effectiveModel;
    if (!isAllowedProviderModel(providerModel)) {
      throw new UiHttpError(400, 'PROVIDER_MODEL_INVALID', '只支持 DeepSeek V4.1 Flash 1017 或 DeepSeek V4 Pro');
    }
    const provider = createAnthropicProvider({
      apiKey: resolved.apiKey,
      baseURL: resolved.baseUrl,
      model: providerModel as string,
      // Streaming is the UI default; LULUCLAW_UI_STREAM=off restores one-shot
      // responses for troubleshooting. The kernel contract is identical.
      stream: !/^(0|false|off)$/i.test(process.env.LULUCLAW_UI_STREAM ?? ''),
    });
    return { provider, secrets: [resolved.apiKey], model: providerModel };
  }

  async #attachNew(
    providerId: UiProviderKind,
    requestedModel: string | null,
    rawName: unknown,
    rawWorkspace: unknown,
    username: string,
    role: ProviderRole,
  ): Promise<UiSessionInfo> {
    const name = rawName === undefined || rawName === null || rawName === ''
      ? generatedLogName()
      : normalizeLogName(rawName);
    const workspace = await this.#selectWorkspace(rawWorkspace);
    await fs.mkdir(this.#logDir, { recursive: true });
    const logPath = path.join(this.#logDir, `${name}.jsonl`);
    const built = await this.#buildProvider(providerId, requestedModel, username, role);
    const registry = await this.#buildRegistry();
    const log = new JsonlEventLog(logPath);
    let session: Session | null = null;
    try {
      const config: SessionConfigInput = {
        workspace,
        owner: username,
        providerId,
        limits: resolveLimits(),
        permissionRules: DEFAULT_PERMISSION_RULES,
      };
      session = await Session.startNew(log, config);
      const agent = createAgent({
        session,
        provider: built.provider,
        registry,
        hooks: { askPermission: (request) => this.#askPermission(request) },
        onModelDelta: (delta) => this.#broadcastModelDelta(delta),
        systemPrompt: this.#systemPrompt,
        resolveAttachment: (id) => this.#resolveAttachment(id),
      });
      return await this.#installSession(
        session,
        agent,
        registry,
        providerId,
        built.model,
        name,
        built.secrets,
      );
    } catch (error) {
      if (session !== null) await session.close().catch(() => undefined);
      if (error instanceof KernelError && error.code === 'SESSION_EXISTS') {
        throw new UiHttpError(409, 'SESSION_EXISTS', `session log already exists: ${name}`);
      }
      throw error;
    }
  }

  async #attachResume(
    requestedModel: string | null,
    rawName: unknown,
    username: string,
    role: ProviderRole,
  ): Promise<UiSessionInfo> {
    if (rawName === undefined || rawName === null || rawName === '') {
      throw new UiHttpError(400, 'NAME_REQUIRED', 'resume requires a session log name');
    }
    const name = normalizeLogName(rawName);
    const logPath = path.join(this.#logDir, `${name}.jsonl`);
    try {
      await fs.access(logPath);
    } catch {
      throw new UiHttpError(404, 'SESSION_NOT_FOUND', `session log not found: ${name}`);
    }
    const meta = await readSessionLogMeta(logPath, name);
    if (!this.#ownerAllowed(meta.owner, username, role)) {
      throw new UiHttpError(404, 'SESSION_NOT_FOUND', `session log not found: ${name}`);
    }
    const log = new JsonlEventLog(logPath);
    let session: Session | null = null;
    try {
      session = await Session.resume(log);
      if (!this.#ownerAllowed(session.state.owner, username, role)) {
        throw new UiHttpError(404, 'SESSION_NOT_FOUND', `session log not found: ${name}`);
      }
      const recorded = session.state.providerId;
      if (recorded !== 'fake' && recorded !== 'anthropic') {
        throw new UiHttpError(400, 'INVALID_PROVIDER', `recorded provider is unsupported: ${recorded}`);
      }
      const built = await this.#buildProvider(recorded, requestedModel, username, role);
      const registry = await this.#buildRegistry();
      const agent = createAgent({
        session,
        provider: built.provider,
        registry,
        hooks: { askPermission: (request) => this.#askPermission(request) },
        onModelDelta: (delta) => this.#broadcastModelDelta(delta),
        systemPrompt: this.#systemPrompt,
        resolveAttachment: (id) => this.#resolveAttachment(id),
      });
      return await this.#installSession(
        session,
        agent,
        registry,
        recorded,
        built.model,
        name,
        built.secrets,
      );
    } catch (error) {
      if (session !== null) await session.close().catch(() => undefined);
      throw error;
    }
  }

  async #buildRegistry(): Promise<ToolRegistryImpl> {
    const registry = createRegistry(await createBuiltinTools({ mountRoots: this.#agentMountRoots }));
    if (this.#connector !== null) {
      for (const tool of this.#connector.tools) {
        if (!registry.snapshot().has(tool.name)) registry.register(tool);
      }
    }
    return registry;
  }

  async #installSession(
    session: Session,
    agent: AgentImpl,
    registry: ToolRegistryImpl,
    providerId: UiProviderKind,
    model: string | null,
    logName: string,
    secrets: readonly string[],
  ): Promise<UiSessionInfo> {
    const read = await session.log.read();
    const previous = this.#session;
    const previousUnsubscribe = this.#unsubscribe;

    this.#session = session;
    this.#agent = agent;
    this.#registry = registry;
    if (this.#connector !== null) {
      for (const tool of this.#connector.tools) {
        if (!registry.snapshot().has(tool.name)) registry.register(tool);
      }
    }
    this.#providerId = providerId;
    this.#model = model;
    this.#logName = logName;
    this.#history = [...read.events];
    this.#lastSeq = read.events.length === 0 ? 0 : read.events[read.events.length - 1].seq;
    this.#diagnostics = {
      committedBytes: read.committedBytes,
      truncatedBytes: read.truncatedBytes,
    };
    this.#secrets = [...this.#extraSecrets, ...secrets, ...this.#connectorRedactions];
    this.#unsubscribe = session.subscribe((event) => {
      if (event.seq <= this.#lastSeq) return;
      this.#lastSeq = event.seq;
      this.#history.push(event);
      this.#broadcastKernel(event);
    });

    if (previousUnsubscribe !== null) previousUnsubscribe();
    if (previous !== null && previous !== session) {
      await previous.close().catch(() => undefined);
    }
    const info = this.#sessionInfo();
    this.#broadcastSession(true);
    for (const event of this.#history) this.#broadcastKernel(event);
    return info;
  }

  #ownerAllowed(owner: string | null, username: string, role: ProviderRole): boolean {
    if (owner === null) return role === 'admin';
    return owner === username;
  }

  #currentSessionAllowed(username: string, role: ProviderRole): boolean {
    if (this.#session === null) return true;
    return this.#ownerAllowed(this.#session.state.owner, username, role);
  }

  #requireSessionAccess(username: string, role: ProviderRole): void {
    if (!this.#currentSessionAllowed(username, role)) {
      throw new UiHttpError(403, 'FORBIDDEN', 'session belongs to another user');
    }
  }


  #sessionInfo(): UiSessionInfo {
    const session = this.#session;
    if (session === null) {
      throw new UiHttpError(409, 'NO_SESSION', 'no session is attached');
    }
    const state = session.state;
    const info: UiSessionInfo = {
      sessionId: state.sessionId,
      providerId: this.#providerId ?? state.providerId,
      model: this.#model,
      logName: this.#logName as string,
      workspace: state.workspace,
      owner: state.owner,
      mounts: state.mounts,
      limits: state.limits,
      permissionRules: state.permissionRules,
      running: this.#drive !== null,
      active: { turn: state.activeTurn, step: state.activeStep },
      queues: { nextTurn: state.nextTurn.length, nextStep: state.nextStep.length },
      lastSeq: state.lastSeq,
      permissionMode: this.#permissionMode,
      diagnostics: { ...this.#diagnostics },
    };
    return info;
  }

  /* ------------------------------------------------------------------ */
  /* Agent driving                                                       */
  /* ------------------------------------------------------------------ */

  /* ------------------------------------------------------------------ */
  /* Permission asks                                                     */
  /* ------------------------------------------------------------------ */

  #askPermission(request: PermissionRequest): Promise<'allow' | 'deny'> {
    if (this.#permissionMode === 'full') return Promise.resolve('allow');
    if (request.signal.aborted) return Promise.resolve('deny');
    const id = `perm-${randomUUID()}`;
    return new Promise<'allow' | 'deny'>((resolve) => {
      let settled = false;
      const finish = (decision: 'allow' | 'deny'): void => {
        if (settled) return;
        settled = true;
        this.#pendingPermissions.delete(id);
        request.signal.removeEventListener('abort', onAbort);
        const actual = decision === 'allow' && request.signal.aborted ? 'deny' : decision;
        this.#broadcastPermissionDone(id, actual);
        resolve(actual);
      };
      const onAbort = (): void => finish('deny');
      let argsText = JSON.stringify(request.call.args);
      if (argsText.length > 800) argsText = `${argsText.slice(0, 800)}…`;
      const entry: PendingPermission = {
        id,
        callId: request.call.id,
        turn: request.turn,
        step: request.step,
        toolName: request.tool.name,
        dangerous: request.tool.dangerous,
        argsSummary: argsText,
        signal: request.signal,
        finish,
      };
      this.#pendingPermissions.set(id, entry);
      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) {
        finish('deny');
        return;
      }
      this.#broadcastPermissionRequest(entry);
    });
  }

  #resolvePermission(id: string, decision: 'allow' | 'deny'): boolean {
    const entry = this.#pendingPermissions.get(id);
    if (entry === undefined) return false;
    entry.finish(decision);
    return true;
  }

  #broadcastPermissionRequest(entry: PendingPermission): void {
    const payload = {
      id: entry.id,
      callId: entry.callId,
      turn: entry.turn,
      step: entry.step,
      toolName: entry.toolName,
      dangerous: entry.dangerous,
      argsSummary: entry.argsSummary,
    };
    for (const client of [...this.#sseClients]) {
      if (this.#clientAllowed(client)) this.#writeSseEvent(client, 'permission-request', payload);
    }
  }

  #broadcastPermissionDone(id: string, decision: 'allow' | 'deny'): void {
    for (const client of [...this.#sseClients]) {
      if (this.#clientAllowed(client)) this.#writeSseEvent(client, 'permission-done', { id, decision });
    }
  }

  #broadcastPermissionMode(mode: UiPermissionMode): void {
    for (const client of [...this.#sseClients]) {
      this.#writeSseEvent(client, 'permission-mode', { mode });
    }
  }

  /* ------------------------------------------------------------------ */
  /* LocalMCP connector                                                  */
  /* ------------------------------------------------------------------ */

  #connectorInfo(): UiConnectorInfo {
    const connector = this.#connector;
    if (connector === null) {
      return Object.freeze({ connected: false, host: null, toolCount: 0, tools: [] });
    }
    const tools = connector.tools.map((tool) => Object.freeze({
      name: tool.name,
      dangerous: tool.dangerous,
    }));
    return Object.freeze({
      connected: true,
      host: connector.host,
      toolCount: tools.length,
      tools: Object.freeze(tools),
    });
  }

  #broadcastConnector(): void {
    const payload = this.#connectorInfo();
    for (const client of [...this.#sseClients]) {
      this.#writeSseEvent(client, 'connector', payload);
    }
  }

  async #connectConnector(rawUrl: unknown): Promise<UiConnectorInfo> {
    let url: URL;
    try {
      url = validateConnectorUrl(rawUrl);
    } catch (error) {
      const failure = failureOf(error, 'INVALID_CONNECTOR_URL');
      throw new UiHttpError(400, 'INVALID_CONNECTOR_URL', failure.message);
    }
    if (this.#closed) {
      throw new UiHttpError(409, 'UI_CLOSED', 'UI server is closing');
    }
    const redactions = connectorRedactions(url);
    if (redactions.length > 0) {
      this.#connectorRedactions = Object.freeze([...new Set([...this.#connectorRedactions, ...redactions])]);
      this.#secrets = [...new Set([...this.#secrets, ...redactions])];
    }
    const client = new McpClient(url);
    try {
      await client.initialize();
      const definitions = await client.listTools();
      const tools = createMcpTools(client, definitions);
      const next: ConnectorState = {
        url,
        host: client.host,
        client,
        tools,
        registeredNames: Object.freeze(tools.map((tool) => tool.name)),
      };
      this.#applyConnectorTools(this.#connector, next);
      const previous = this.#connector;
      this.#connector = next;
      if (previous !== null) await previous.client.close().catch(() => undefined);
      this.#broadcastConnector();
      return this.#connectorInfo();
    } catch (error) {
      await client.close().catch(() => undefined);
      const failure = failureOf(error, 'MCP_CONNECT_FAILED');
      throw new UiHttpError(502, 'MCP_CONNECT_FAILED', this.#redact(failure.message));
    }
  }

  #applyConnectorTools(previous: ConnectorState | null, next: ConnectorState): void {
    const registry = this.#registry;
    if (registry === null) return;
    for (const name of previous?.registeredNames ?? []) registry.unregister(name);
    const added: string[] = [];
    try {
      for (const tool of next.tools) {
        registry.register(tool);
        added.push(tool.name);
      }
    } catch (error) {
      for (const name of added) registry.unregister(name);
      for (const tool of previous?.tools ?? []) {
        if (!registry.snapshot().has(tool.name)) registry.register(tool);
      }
      const failure = failureOf(error, 'MCP_TOOL_REGISTER_FAILED');
      throw new UiHttpError(500, failure.code, failure.message);
    }
  }

  async #disconnectConnector(): Promise<boolean> {
    const connector = this.#connector;
    if (connector === null) return false;
    this.#connector = null;
    const registry = this.#registry;
    if (registry !== null) {
      for (const name of connector.registeredNames) registry.unregister(name);
    }
    await connector.client.close().catch(() => undefined);
    this.#broadcastConnector();
    return true;
  }

  async #detachSession(): Promise<void> {
    if (this.#drive !== null) {
      throw new UiHttpError(409, 'AGENT_BUSY', 'cancel or wait for the active run first');
    }
    const session = this.#session;
    if (session === null) return;
    this.#session = null;
    this.#agent = null;
    this.#registry = null;
    this.#providerId = null;
    this.#model = null;
    this.#logName = null;
    this.#history = [];
    this.#lastSeq = 0;
    this.#diagnostics = { committedBytes: 0, truncatedBytes: 0 };
    const unsubscribe = this.#unsubscribe;
    this.#unsubscribe = null;
    if (unsubscribe !== null) unsubscribe();
    for (const entry of [...this.#pendingPermissions.values()]) entry.finish('deny');
    await session.close().catch(() => undefined);
    this.#broadcastSession(true);
  }

  #startDrive(): boolean {
    if (this.#agent === null || this.#drive !== null) return false;
    const agent = this.#agent;
    let promise: Promise<void>;
    promise = agent.run()
      .then(() => undefined)
      .catch((error: unknown) => {
        const failure = failureOf(error, 'AGENT_ERROR');
        this.#broadcastUiError(`${failure.code}: ${failure.message}`);
      })
      .finally(() => {
        if (this.#drive === promise) this.#drive = null;
        this.#broadcastSession();
      });
    this.#drive = promise;
    this.#broadcastSession();
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* HTTP                                                                */
  /* ------------------------------------------------------------------ */

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (!requestHostAllows(req, this.#allowedHosts)) {
        this.#sendError(res, new UiHttpError(403, 'HOST_NOT_ALLOWED', 'request Host is not loopback'));
        return;
      }
      if (!requestOriginAllows(req, this.#allowedHosts)) {
        this.#sendError(res, new UiHttpError(403, 'ORIGIN_NOT_ALLOWED', 'cross-origin requests are not allowed'));
        return;
      }
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://${this.#host}`);
      const pathname = url.pathname;

      if (pathname === '/favicon.ico' && method === 'GET') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'GET' && pathname.startsWith('/assets/')) {
        await this.#sendAsset(res, pathname.slice('/assets/'.length));
        return;
      }
      if (this.#auth !== null) {
        if (method === 'GET' && (pathname === '/login' || pathname === '/login.html')) {
          if (this.#auth.sessionUser(req) !== null) {
            this.#sendRedirect(res, '/');
            return;
          }
          this.#sendLoginHtml(res);
          return;
        }
        if (pathname === '/api/login') {
          if (method !== 'POST') {
            this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
            return;
          }
          await this.#handleLogin(req, res);
          return;
        }
        if (this.#auth.sessionUser(req) === null) {
          if (pathname.startsWith('/api/')) {
            this.#sendError(res, new UiHttpError(401, 'AUTH_REQUIRED', 'please log in'));
          } else {
            this.#sendRedirect(res, '/login');
          }
          return;
        }
      }
      const requestUser = this.#auth?.sessionInfo(req) ?? null;
      const username = requestUser?.username ?? 'local';
      const role: ProviderRole = requestUser?.role ?? 'admin';
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        this.#sendHtml(res);
        return;
      }
      if (pathname === '/api/events') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'SSE endpoint is GET only'));
          return;
        }
        this.#handleSse(req, res, username, role);
        return;
      }
      if (pathname === '/api/session') {
        if (method === 'GET') {
          this.#sendJson(res, 200, {
            session: this.#session === null || !this.#currentSessionAllowed(username, role)
              ? null
              : this.#sessionInfo(),
          });
          return;
        }
        if (method === 'POST') {
          const body = await this.#readJson(req);
          const info = await this.#attachSession(body, username, role);
          this.#sendJson(res, 200, { session: info });
          return;
        }
        this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET or POST'));
        return;
      }
      if (pathname === '/api/detach') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        if (this.#currentSessionAllowed(username, role)) {
          await this.#detachSession();
        }
        this.#sendJson(res, 200, { session: null });
        return;
      }
      if (pathname === '/api/me') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        if (this.#auth === null) {
          this.#sendJson(res, 200, { username: '本地用户', role: 'admin' });
          return;
        }
        const user = this.#auth.sessionInfo(req);
        if (user === null) {
          this.#sendError(res, new UiHttpError(401, 'AUTH_REQUIRED', 'please log in'));
          return;
        }
        this.#sendJson(res, 200, { username: user.username, role: user.role });
        return;
      }
      if (pathname === '/api/models') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        this.#sendJson(res, 200, { models: this.#models });
        return;
      }
      if (pathname === '/api/provider/probe') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        try {
          const body = await this.#readJson(req);
          const result = await this.#providerConfig.probe(
            body.baseUrl as string,
            body.apiKey as string,
          );
          this.#sendJson(res, 200, result);
        } catch (error) {
          this.#throwProviderError(error);
        }
        return;
      }
      if (pathname === '/api/provider') {
        if (method === 'GET') {
          try {
            this.#sendJson(res, 200, await this.#providerConfig.get(username, role));
          } catch (error) {
            this.#throwProviderError(error);
          }
          return;
        }
        if (method === 'POST') {
          try {
            const body = await this.#readJson(req);
            await this.#providerConfig.save(username, body);
            this.#sendJson(res, 200, await this.#providerConfig.get(username, role));
          } catch (error) {
            this.#throwProviderError(error);
          }
          return;
        }
        if (method === 'DELETE') {
          try {
            const removed = await this.#providerConfig.remove(username);
            this.#sendJson(res, 200, {
              removed,
              ...(await this.#providerConfig.get(username, role)),
            });
          } catch (error) {
            this.#throwProviderError(error);
          }
          return;
        }
        this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET, POST or DELETE'));
        return;
      }
      if (pathname === '/api/attachments') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        this.#requireSessionAccess(username, role);
        await this.#handleAttachmentUpload(req, res);
        return;
      }
      if (pathname.startsWith('/api/attachments/')) {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        this.#requireSessionAccess(username, role);
        const id = decodeURIComponent(pathname.slice('/api/attachments/'.length));
        await this.#sendAttachment(res, id);
        return;
      }
      if (pathname === '/api/system-prompt') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        // Identity configuration only; it is never an event or log entry.
        this.#sendJson(res, 200, { text: this.#systemPrompt });
        return;
      }
      if (pathname === '/api/logout') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        if (this.#auth !== null) {
          res.setHeader('Set-Cookie', this.#auth.clearSessionCookie(req));
        }
        this.#sendJson(res, 200, { ok: true });
        return;
      }
      if (pathname === '/api/sessions') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        this.#sendJson(res, 200, { sessions: await this.#listSessions(username, role) });
        return;
      }
      if (pathname === '/api/library') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        this.#sendJson(res, 200, await this.#listLibrary(username, role));
        return;
      }
      if (pathname === '/api/mounts') {
        if (method === 'GET') {
          this.#sendJson(res, 200, { mounts: await this.#listMounts() });
          return;
        }
        if (method === 'POST') {
          const body = await this.#readJson(req);
          const mount = await this.#createMount(body.name);
          this.#sendJson(res, 200, { mount });
          return;
        }
        this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET or POST'));
        return;
      }
      if (pathname === '/api/workspace') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        this.#requireSessionAccess(username, role);
        const relative = normalizeWorkspacePath(url.searchParams.get('path') ?? '');
        this.#sendJson(res, 200, await this.#workspaceList(relative));
        return;
      }
      if (pathname === '/api/workspace/file') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        this.#requireSessionAccess(username, role);
        const relative = normalizeWorkspacePath(url.searchParams.get('path') ?? '');
        this.#sendJson(res, 200, await this.#workspaceFile(relative));
        return;
      }
      if (pathname === '/api/connector') {
        if (method === 'GET') {
          this.#sendJson(res, 200, this.#connectorInfo());
          return;
        }
        if (method === 'POST') {
          const body = await this.#readJson(req);
          const connector = await this.#connectConnector(body.url);
          this.#sendJson(res, 200, connector);
          return;
        }
        if (method === 'DELETE') {
          const disconnected = await this.#disconnectConnector();
          this.#sendJson(res, 200, { ...this.#connectorInfo(), disconnected });
          return;
        }
        this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET, POST or DELETE'));
        return;
      }
      if (pathname === '/api/state') {
        if (method !== 'GET') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET'));
          return;
        }
        if (this.#auth !== null && this.#auth.sessionInfo(req)?.role !== 'admin') {
          this.#sendError(res, new UiHttpError(403, 'FORBIDDEN', 'admin access required'));
          return;
        }
        this.#requireSessionAccess(username, role);
        await this.#sendState(res);
        return;
      }
      if (pathname === '/api/input') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        this.#requireSessionAccess(username, role);
        const body = await this.#readJson(req);
        await this.#handleInput(res, body);
        return;
      }
      if (pathname === '/api/run') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        this.#requireSessionAccess(username, role);
        await this.#readJson(req);
        await this.#handleRun(res);
        return;
      }
      if (pathname === '/api/permission-mode') {
        if (method === 'GET') {
          this.#sendJson(res, 200, { mode: this.#permissionMode });
          return;
        }
        if (method === 'POST') {
          this.#requireSessionAccess(username, role);
          const body = await this.#readJson(req);
          const mode = body.mode;
          if (mode !== 'ask' && mode !== 'full') {
            throw new UiHttpError(400, 'INVALID_PERMISSION_MODE', 'mode must be ask or full');
          }
          this.#permissionMode = mode;
          this.#broadcastPermissionMode(mode);
          this.#broadcastSession();
          this.#sendJson(res, 200, { mode });
          return;
        }
        this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use GET or POST'));
        return;
      }
      if (pathname === '/api/permission') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        this.#requireSessionAccess(username, role);
        const body = await this.#readJson(req);
        this.#handlePermission(res, body);
        return;
      }
      if (pathname === '/api/cancel') {
        if (method !== 'POST') {
          this.#sendError(res, new UiHttpError(405, 'METHOD_NOT_ALLOWED', 'use POST'));
          return;
        }
        this.#requireSessionAccess(username, role);
        const body = await this.#readJson(req);
        await this.#handleCancel(res, body);
        return;
      }
      this.#sendError(res, new UiHttpError(404, 'NOT_FOUND', 'not found'));
    } catch (error) {
      if (res.headersSent) {
        try {
          res.end();
        } catch {
          // ignore
        }
        return;
      }
      this.#sendError(res, error);
    }
  }

  #attachmentDir(): string {
    return path.join(this.#logDir, 'attachments');
  }

  async #handleAttachmentUpload(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const extension = Object.keys(ATTACHMENT_TYPES).find((ext) => ATTACHMENT_TYPES[ext] === contentType);
    if (extension === undefined) {
      throw new UiHttpError(415, 'UNSUPPORTED_ATTACHMENT_TYPE', 'only png/jpeg/webp/gif images are supported');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > ATTACHMENT_MAX_BYTES) {
        throw new UiHttpError(413, 'ATTACHMENT_TOO_LARGE', 'attachment exceeds 10MB');
      }
      chunks.push(buffer);
    }
    if (total === 0) throw new UiHttpError(400, 'EMPTY_ATTACHMENT', 'attachment is empty');
    const data = Buffer.concat(chunks);
    const id = `${randomUUID()}.${extension}`;
    let rawName = req.headers['x-file-name'];
    if (Array.isArray(rawName)) rawName = rawName[0];
    let name = typeof rawName === 'string' ? rawName : `image.${extension}`;
    try { name = decodeURIComponent(name); } catch { /* keep raw */ }
    name = path.basename(name).replace(/[\u0000-\u001f]/g, '').slice(0, 128);
    if (name.length === 0) name = `image.${extension}`;
    const directory = this.#attachmentDir();
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, id), data, { mode: 0o600 });
    const mediaType = ATTACHMENT_TYPES[extension];
    await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify({
      id, name, mediaType, size: data.length,
    }), { mode: 0o600 });
    const image: AttachmentImage = Object.freeze({ mediaType, dataBase64: data.toString('base64') });
    this.#attachmentCache.set(id, image);
    this.#sendJson(res, 200, { id, mediaType, name, size: data.length });
  }

  async #sendAttachment(res: ServerResponse, id: string): Promise<void> {
    if (!ATTACHMENT_ID_PATTERN.test(id)) throw new UiHttpError(404, 'ATTACHMENT_NOT_FOUND', 'attachment not found');
    const extension = id.split('.').pop() as string;
    let data: Buffer;
    try {
      data = await fs.readFile(path.join(this.#attachmentDir(), id));
    } catch {
      throw new UiHttpError(404, 'ATTACHMENT_NOT_FOUND', 'attachment not found');
    }
    res.writeHead(200, {
      'Content-Type': ATTACHMENT_TYPES[extension] ?? 'application/octet-stream',
      'Content-Length': data.length,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  }

  #resolveAttachment(id: string): AttachmentImage | null {
    if (!ATTACHMENT_ID_PATTERN.test(id)) return null;
    const cached = this.#attachmentCache.get(id);
    if (cached !== undefined) return cached;
    try {
      const data = readFileSync(path.join(this.#attachmentDir(), id));
      const extension = id.split('.').pop() as string;
      const image = Object.freeze({
        mediaType: ATTACHMENT_TYPES[extension] ?? 'application/octet-stream',
        dataBase64: data.toString('base64'),
      });
      this.#attachmentCache.set(id, image);
      return image;
    } catch {
      return null;
    }
  }

  async #attachmentRef(id: string): Promise<AttachmentRef> {
    if (!ATTACHMENT_ID_PATTERN.test(id)) {
      throw new UiHttpError(400, 'INVALID_ATTACHMENT', 'invalid attachment id');
    }
    const directory = this.#attachmentDir();
    let sidecar: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(path.join(directory, `${id}.json`), 'utf8'));
      if (isPlainObject(parsed)) sidecar = parsed;
    } catch {
      // Fall back to file metadata below.
    }
    let stat;
    try {
      stat = await fs.stat(path.join(directory, id));
    } catch {
      throw new UiHttpError(400, 'INVALID_ATTACHMENT', 'attachment does not exist');
    }
    const extension = id.split('.').pop() as string;
    const mediaType = typeof sidecar.mediaType === 'string'
      ? sidecar.mediaType
      : ATTACHMENT_TYPES[extension] ?? 'application/octet-stream';
    const name = typeof sidecar.name === 'string' && sidecar.name.length > 0 ? sidecar.name : id;
    return Object.freeze({ id, mediaType, name, size: stat.size });
  }

  async #sendAsset(res: ServerResponse, name: string): Promise<void> {
    if (!UI_ASSETS.has(name) || name.includes('/') || name.includes('\\')) {
      this.#sendError(res, new UiHttpError(404, 'NOT_FOUND', 'not found'));
      return;
    }
    let data: Buffer;
    try {
      data = await fs.readFile(path.join(UI_ASSET_DIR, name));
    } catch {
      this.#sendError(res, new UiHttpError(404, 'NOT_FOUND', 'not found'));
      return;
    }
    res.writeHead(200, {
      'Content-Type': name.endsWith('.png') ? 'image/png' : 'image/svg+xml; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  }

  async #handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const auth = this.#auth;
    if (auth === null) {
      throw new UiHttpError(404, 'NOT_FOUND', 'not found');
    }
    const body = await this.#readJson(req);
    const username = typeof body.username === 'string' ? body.username : '';
    const password = typeof body.password === 'string' ? body.password : '';
    const limit = auth.checkRateLimit(req, username);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      this.#sendError(res, new UiHttpError(429, 'RATE_LIMITED', '尝试次数过多，请稍后再试'));
      return;
    }
    const valid = await auth.authenticate(username, password);
    if (!valid) {
      auth.recordFailure(req, username);
      this.#sendError(res, new UiHttpError(401, 'INVALID_CREDENTIALS', '账号或密码错误'));
      return;
    }
    auth.clearFailures(req, username);
    const user = auth.getUser(username);
    if (user === null) {
      throw new UiHttpError(500, 'AUTH_USER_MISSING', 'authenticated user is unavailable');
    }
    res.setHeader('Set-Cookie', auth.createSessionCookie(req, username, user.role));
    this.#sendJson(res, 200, { username, role: user.role });
  }

  #sendRedirect(res: ServerResponse, location: string): void {
    res.writeHead(302, {
      Location: location,
      'Cache-Control': 'no-store',
      'Content-Length': '0',
    });
    res.end();
  }

  #sendLoginHtml(res: ServerResponse): void {
    const body = this.#redact(this.#loginHtml);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'",
    });
    res.end(body);
  }

  #sendHtml(res: ServerResponse): void {
    const body = this.#redact(this.#html);
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'",
    });
    res.end(body);
  }

  #sendJson(res: ServerResponse, status: number, value: unknown): void {
    const body = this.#redact(JSON.stringify(value));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  }

  #throwProviderError(error: unknown): never {
    if (error instanceof ProviderConfigError) {
      throw new UiHttpError(error.status, error.code, error.message);
    }
    throw error;
  }

  #sendError(res: ServerResponse, error: unknown): void {
    let status = 500;
    let code = 'UI_ERROR';
    let message = 'internal error';
    if (error instanceof UiHttpError) {
      status = error.status;
      code = error.code;
      message = error.message;
    } else if (error instanceof KernelError) {
      code = error.code;
      message = error.message;
      if (
        code === 'SESSION_EXISTS' ||
        code === 'SESSION_CONFIG_MISMATCH' ||
        code === 'AGENT_BUSY'
      ) {
        status = 409;
      } else if (
        code === 'INVALID_PROVIDER_CONFIG' ||
        code === 'INVALID_MODEL_RESPONSE' ||
        code === 'INVALID_INPUT' ||
        code === 'INVALID_PERMISSION_CONFIG'
      ) {
        status = 400;
      } else {
        status = 500;
      }
    } else {
      const failure = failureOf(error, 'UI_ERROR');
      code = failure.code;
      message = failure.message;
    }
    this.#sendJson(res, status, { error: Object.freeze({ code, message }) });
  }

  async #readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    const contentType = req.headers['content-type'];
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      throw new UiHttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json');
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > MAX_BODY_BYTES) {
        throw new UiHttpError(413, 'BODY_TOO_LARGE', 'request body is too large');
      }
      chunks.push(buffer);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new UiHttpError(400, 'INVALID_JSON', 'request body must be valid JSON');
    }
    if (!isPlainObject(parsed)) {
      throw new UiHttpError(400, 'INVALID_JSON', 'request body must be a JSON object');
    }
    return parsed;
  }

  async #handleInput(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
    const agent = this.#agent;
    if (agent === null) throw new UiHttpError(409, 'NO_SESSION', 'create or resume a session first');
    const target = body.target ?? 'next-turn';
    if (target !== 'next-turn' && target !== 'next-step') {
      throw new UiHttpError(400, 'INVALID_TARGET', 'target must be next-turn or next-step');
    }
    const text = typeof body.text === 'string' ? body.text : '';
    const rawAttachments = body.attachments;
    if (rawAttachments !== undefined && !Array.isArray(rawAttachments)) {
      throw new UiHttpError(400, 'INVALID_ATTACHMENTS', 'attachments must be an array');
    }
    if (Array.isArray(rawAttachments) && rawAttachments.length > 4) {
      throw new UiHttpError(400, 'INVALID_ATTACHMENTS', 'at most 4 attachments are allowed');
    }
    const attachments: AttachmentRef[] = [];
    if (Array.isArray(rawAttachments)) {
      for (const item of rawAttachments) {
        if (!isPlainObject(item) || typeof item.id !== 'string') {
          throw new UiHttpError(400, 'INVALID_ATTACHMENTS', 'each attachment must contain an id');
        }
        attachments.push(await this.#attachmentRef(item.id));
      }
    }
    if (text.trim().length === 0 && attachments.length === 0) {
      throw new UiHttpError(400, 'INVALID_INPUT', 'text or attachments are required');
    }
    const id = await agent.enqueue(text, target as QueueTarget, attachments.length === 0 ? undefined : attachments);
    let started = false;
    if (target === 'next-turn') started = this.#startDrive();
    this.#sendJson(res, 200, { id, started, session: this.#sessionInfo() });
  }

  async #handleRun(res: ServerResponse): Promise<void> {
    const agent = this.#agent;
    const session = this.#session;
    if (agent === null || session === null) {
      throw new UiHttpError(409, 'NO_SESSION', 'create or resume a session first');
    }
    if (this.#drive !== null) {
      throw new UiHttpError(409, 'AGENT_BUSY', 'a run is already active');
    }
    if (session.state.nextTurn.length === 0) {
      this.#sendJson(res, 200, { started: false, session: this.#sessionInfo() });
      return;
    }
    const started = this.#startDrive();
    this.#sendJson(res, 200, { started, session: this.#sessionInfo() });
  }

  #handlePermission(res: ServerResponse, body: Record<string, unknown>): void {
    if (typeof body.id !== 'string' || body.id.length === 0) {
      throw new UiHttpError(400, 'INVALID_PERMISSION_ID', 'id must be a non-empty string');
    }
    if (body.decision !== 'allow' && body.decision !== 'deny') {
      throw new UiHttpError(400, 'INVALID_PERMISSION_DECISION', 'decision must be allow or deny');
    }
    const resolved = this.#resolvePermission(body.id, body.decision);
    if (!resolved) {
      throw new UiHttpError(409, 'PERMISSION_NOT_PENDING', 'permission request is no longer pending');
    }
    this.#sendJson(res, 200, { resolved: true, id: body.id, decision: body.decision });
  }

  async #handleCancel(res: ServerResponse, body: Record<string, unknown>): Promise<void> {
    const agent = this.#agent;
    if (agent === null) throw new UiHttpError(409, 'NO_SESSION', 'create or resume a session first');
    const scope = body.scope;
    if (scope !== 'turn' && scope !== 'step') {
      throw new UiHttpError(400, 'INVALID_SCOPE', 'scope must be turn or step');
    }
    const cause = {
      kind: 'user' as const,
      message: scope === 'turn' ? 'UI cancel turn' : 'UI cancel step',
    };
    const canceled = scope === 'turn'
      ? await agent.cancelTurn(cause)
      : await agent.cancelStep(cause);
    this.#sendJson(res, 200, { canceled, session: this.#sessionInfo() });
  }

  async #sendState(res: ServerResponse): Promise<void> {
    const session = this.#session;
    if (session === null) {
      this.#sendJson(res, 200, { session: null, state: null });
      return;
    }
    const read = await session.log.read();
    this.#diagnostics = {
      committedBytes: read.committedBytes,
      truncatedBytes: read.truncatedBytes,
    };
    const state = replay(read.events);
    this.#sendJson(res, 200, {
      session: this.#sessionInfo(),
      state: {
        ...plainSummary(state),
        messages: state.messages.length,
        diagnostics: {
          committedBytes: read.committedBytes,
          truncatedBytes: read.truncatedBytes,
        },
      },
    });
  }

  async #listSessions(username: string, role: ProviderRole): Promise<readonly unknown[]> {
    let entries;
    try {
      entries = await fs.readdir(this.#logDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const result: unknown[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      const name = entry.name.slice(0, -'.jsonl'.length);
      if (!LOG_NAME_PATTERN.test(name)) continue;
      try {
        const fullPath = path.join(this.#logDir, entry.name);
        const stat = await fs.stat(fullPath);
        const meta = await readSessionLogMeta(fullPath, name);
        if (!meta.hasInput) continue;
        if (!this.#ownerAllowed(meta.owner, username, role)) continue;
        result.push({
          name,
          title: meta.title,
          providerId: meta.providerId,
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        });
      } catch {
        // Unreadable or vanishing logs are skipped without failing the list.
      }
    }
    result.sort((left, right) => {
      const a = (left as { modifiedAt: string }).modifiedAt;
      const b = (right as { modifiedAt: string }).modifiedAt;
      return b.localeCompare(a);
    });
    return Object.freeze(result.slice(0, 100));
  }

  async #listMounts(): Promise<readonly { readonly name: string; readonly path: string }[]> {
    let dirents;
    try {
      dirents = await fs.readdir(this.#mountsRoot, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new UiHttpError(403, 'MOUNTS_FORBIDDEN', 'cannot read mounts root');
      }
      throw new UiHttpError(400, 'MOUNTS_LIST_FAILED', 'cannot read mounts root');
    }
    const mounts: Array<{ name: string; path: string }> = [];
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const full = path.join(this.#mountsRoot, dirent.name);
      try {
        const real = await fs.realpath(full);
        if (path.dirname(real) !== this.#mountsRoot) continue;
        const stat = await fs.stat(real);
        if (!stat.isDirectory()) continue;
        mounts.push({ name: dirent.name, path: real });
      } catch {
        // Skip entries that vanish or resolve outside the mounts root.
      }
    }
    mounts.sort((left, right) => left.name.localeCompare(right.name));
    return Object.freeze(mounts);
  }

  async #createMount(rawName: unknown): Promise<{ readonly name: string; readonly path: string }> {
    if (typeof rawName !== 'string' || !MOUNT_NAME_PATTERN.test(rawName)) {
      throw new UiHttpError(400, 'INVALID_MOUNT_NAME', 'mount name must be 1-64 safe characters');
    }
    const full = path.join(this.#mountsRoot, rawName);
    try {
      await fs.mkdir(full);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        throw new UiHttpError(409, 'MOUNT_EXISTS', 'mount already exists');
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw new UiHttpError(403, 'MOUNTS_FORBIDDEN', 'cannot create mount');
      }
      throw new UiHttpError(400, 'MOUNT_CREATE_FAILED', 'cannot create mount');
    }
    const real = await fs.realpath(full);
    if (path.dirname(real) !== this.#mountsRoot) {
      throw new UiHttpError(400, 'INVALID_MOUNT_NAME', 'mount resolved outside the mounts root');
    }
    return { name: rawName, path: real };
  }

  async #selectWorkspace(raw: unknown): Promise<string> {
    if (raw === undefined || raw === null || raw === '') return this.#workspace;
    if (typeof raw !== 'string') {
      throw new UiHttpError(400, 'INVALID_SESSION_WORKSPACE', 'workspace must be a string');
    }
    const candidate = path.isAbsolute(raw)
      ? path.resolve(raw)
      : path.resolve(this.#mountsRoot, raw);
    let real: string;
    try {
      real = await fs.realpath(candidate);
      const stat = await fs.stat(real);
      if (!stat.isDirectory()) throw new Error('not a directory');
    } catch {
      throw new UiHttpError(400, 'INVALID_SESSION_WORKSPACE', 'workspace is not an existing mount');
    }
    if (real === this.#workspace) return real;
    if (path.dirname(real) !== this.#mountsRoot) {
      throw new UiHttpError(400, 'INVALID_SESSION_WORKSPACE', 'workspace must be a first-level mount');
    }
    return real;
  }

  #currentWorkspace(): string {
    if (this.#session === null) {
      throw new UiHttpError(409, 'NO_SESSION', 'create or resume a session first');
    }
    return this.#session.state.workspace;
  }

  #workspaceRoots(): readonly string[] {
    const workspace = this.#currentWorkspace();
    const mounts = this.#session?.state.mounts ?? [];
    return [workspace, ...mounts.filter((mount) => mount !== workspace)];
  }

  async #resolveWorkspacePath(relative: string): Promise<{
    readonly absolute: string;
    readonly relative: string;
  }> {
    const workspace = this.#currentWorkspace();
    const roots = this.#workspaceRoots();
    const absolute = path.isAbsolute(relative)
      ? path.resolve(relative)
      : path.resolve(workspace, relative);
    const lexicalRoot = roots.find((root) =>
      absolute === root || absolute.startsWith(root + path.sep));
    if (lexicalRoot === undefined) {
      throw new UiHttpError(400, 'INVALID_WORKSPACE_PATH', 'path must stay inside the workspace or a mount');
    }
    let real: string;
    try {
      real = await fs.realpath(absolute);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new UiHttpError(404, 'WORKSPACE_NOT_FOUND', 'path not found');
      }
      if (code === 'EACCES' || code === 'EPERM') {
        throw new UiHttpError(403, 'WORKSPACE_FORBIDDEN', 'cannot access path');
      }
      throw new UiHttpError(400, 'WORKSPACE_PATH_INVALID', 'cannot resolve path');
    }
    const root = roots.find((item) => real === item || real.startsWith(item + path.sep));
    if (root === undefined) {
      throw new UiHttpError(400, 'WORKSPACE_PATH_OUTSIDE', 'path must stay inside the workspace or a mount');
    }
    const canonical = path.relative(root, real).split(path.sep).join('/');
    return { absolute: real, relative: canonical === '.' ? '' : canonical };
  }

  async #workspaceList(relative: string): Promise<{
    readonly path: string;
    readonly entries: readonly {
      readonly name: string;
      readonly type: 'dir' | 'file';
      readonly size: number;
      readonly modifiedAt: string;
    }[];
    readonly truncated: boolean;
  }> {
    const resolved = await this.#resolveWorkspacePath(relative);
    let stat;
    let dirents;
    try {
      stat = await fs.stat(resolved.absolute);
      if (!stat.isDirectory()) {
        throw new UiHttpError(400, 'WORKSPACE_NOT_DIRECTORY', 'path is not a directory');
      }
      dirents = await fs.readdir(resolved.absolute, { withFileTypes: true });
    } catch (error) {
      if (error instanceof UiHttpError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new UiHttpError(403, 'WORKSPACE_FORBIDDEN', 'cannot read directory');
      }
      throw new UiHttpError(400, 'WORKSPACE_LIST_FAILED', 'cannot read directory');
    }
    const entries: Array<{ name: string; type: 'dir' | 'file'; size: number; modifiedAt: string }> = [];
    for (const dirent of dirents) {
      if (WORKSPACE_IGNORED.has(dirent.name) || dirent.isSymbolicLink()) continue;
      if (!dirent.isDirectory() && !dirent.isFile()) continue;
      const full = path.join(resolved.absolute, dirent.name);
      try {
        const child = await fs.stat(full);
        entries.push({
          name: dirent.name,
          type: dirent.isDirectory() ? 'dir' : 'file',
          size: dirent.isDirectory() ? 0 : child.size,
          modifiedAt: child.mtime.toISOString(),
        });
      } catch {
        // Entries that vanish or become unreadable are skipped.
      }
    }
    entries.sort((left, right) => {
      if (left.type !== right.type) return left.type === 'dir' ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
    const truncated = entries.length > WORKSPACE_MAX_ENTRIES;
    return {
      path: resolved.relative,
      entries: Object.freeze(entries.slice(0, WORKSPACE_MAX_ENTRIES)),
      truncated,
    };
  }

  async #workspaceFile(relative: string): Promise<{
    readonly path: string;
    readonly size: number;
    readonly text: string;
    readonly truncated: boolean;
  }> {
    const resolved = await this.#resolveWorkspacePath(relative);
    let stat;
    try {
      stat = await fs.lstat(resolved.absolute);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new UiHttpError(404, 'WORKSPACE_NOT_FOUND', 'path not found');
      throw new UiHttpError(403, 'WORKSPACE_FORBIDDEN', 'cannot access path');
    }
    if (stat.isDirectory()) {
      throw new UiHttpError(400, 'WORKSPACE_NOT_FILE', 'path is a directory');
    }
    if (!stat.isFile()) {
      throw new UiHttpError(400, 'WORKSPACE_NOT_FILE', 'path is not a regular file');
    }
    const limit = WORKSPACE_PREVIEW_BYTES;
    const fullSize = stat.size;
    const readLength = Math.min(fullSize, limit + 1);
    const buffer = Buffer.alloc(readLength);
    let handle;
    try {
      handle = await fs.open(resolved.absolute, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
      let total = 0;
      while (total < readLength) {
        const result = await handle.read(buffer, total, readLength - total, total);
        if (result.bytesRead === 0) break;
        total += result.bytesRead;
      }
      const slice = buffer.subarray(0, Math.min(total, limit));
      if (slice.includes(0)) {
        throw new UiHttpError(415, 'UNSUPPORTED_PREVIEW', '文件不支持预览（二进制内容）');
      }
      const truncated = fullSize > limit || total > limit;
      return {
        path: resolved.relative,
        size: Math.max(fullSize, total),
        text: decodeWorkspacePreview(slice, truncated),
        truncated,
      };
    } catch (error) {
      if (error instanceof UiHttpError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        throw new UiHttpError(403, 'WORKSPACE_FORBIDDEN', 'cannot read file');
      }
      if (code === 'ENOENT') {
        throw new UiHttpError(404, 'WORKSPACE_NOT_FOUND', 'path not found');
      }
      throw new UiHttpError(400, 'WORKSPACE_READ_FAILED', 'cannot read file');
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async #listLibrary(username: string, role: ProviderRole): Promise<{
    readonly sessions: readonly unknown[];
    readonly artifacts: readonly {
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: string;
    }[];
  }> {
    const sessions = await this.#listSessions(username, role);
    const artifacts: Array<{ path: string; size: number; modifiedAt: string }> = [];
    const root = path.join(this.#logDir, 'artifacts');
    const walk = async (directory: string, prefix: string, depth: number): Promise<void> => {
      if (artifacts.length >= 200 || depth > 6) return;
      let entries;
      try {
        entries = await fs.readdir(directory, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (artifacts.length >= 200) return;
        const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`;
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) {
          await walk(full, relative, depth + 1);
        } else if (entry.isFile()) {
          try {
            const stat = await fs.stat(full);
            artifacts.push({
              path: relative,
              size: stat.size,
              modifiedAt: stat.mtime.toISOString(),
            });
          } catch {
            // Unreadable or vanishing artifacts are skipped.
          }
        }
      }
    };
    await walk(root, '', 0);
    artifacts.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt));
    return {
      sessions,
      artifacts: Object.freeze(artifacts),
    };
  }

  /* ------------------------------------------------------------------ */
  /* SSE                                                                 */
  /* ------------------------------------------------------------------ */

  #clientAllowed(res: ServerResponse): boolean {
    const user = this.#sseUsers.get(res);
    if (user === undefined) return false;
    return this.#currentSessionAllowed(user.username, user.role);
  }

  #handleSse(req: IncomingMessage, res: ServerResponse, username: string, role: ProviderRole): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    });
    res.write('retry: 3000\n\n');
    this.#sseClients.add(res);
    this.#sseUsers.set(res, { username, role });
    req.on('close', () => {
      this.#sseClients.delete(res);
      this.#sseUsers.delete(res);
    });
    const allowed = this.#currentSessionAllowed(username, role);
    this.#writeSseEvent(
      res,
      'session',
      this.#session === null || !allowed
        ? { session: null, reset: true }
        : { session: this.#sessionInfo(), reset: true },
    );
    this.#writeSseEvent(res, 'permission-mode', { mode: this.#permissionMode });
    this.#writeSseEvent(res, 'connector', this.#connectorInfo());
    if (allowed) {
      for (const event of this.#history) this.#writeKernel(res, event);
      for (const entry of this.#pendingPermissions.values()) {
        this.#writeSseEvent(res, 'permission-request', {
          id: entry.id,
          callId: entry.callId,
          turn: entry.turn,
          step: entry.step,
          toolName: entry.toolName,
          dangerous: entry.dangerous,
          argsSummary: entry.argsSummary,
        });
      }
    }
    this.#heartbeatTick(res);
  }

  #heartbeatTick(single?: ServerResponse): void {
    const payload = ': ping\n\n';
    const clients = single === undefined ? [...this.#sseClients] : [single];
    for (const client of clients) {
      try {
        client.write(payload);
      } catch {
        this.#sseClients.delete(client);
      }
    }
  }

  /**
   * Live model text is a display-only side channel: it goes to currently
   * connected SSE clients, is never appended to `#history`, and never enters
   * the JSONL log. `model.responded` remains the committed final text.
   */
  #broadcastModelDelta(info: {
    readonly turn: number;
    readonly step: number;
    readonly text: string;
  }): void {
    if (this.#sseClients.size === 0) return;
    const payload = { turn: info.turn, step: info.step, text: info.text };
    for (const client of [...this.#sseClients]) {
      if (this.#clientAllowed(client)) this.#writeSseEvent(client, 'model-delta', payload);
    }
  }

  #broadcastKernel(event: AgentEvent): void {
    for (const client of [...this.#sseClients]) {
      if (this.#clientAllowed(client)) this.#writeKernel(client, event);
    }
  }

  #writeKernel(res: ServerResponse, event: AgentEvent): void {
    this.#writeSseEvent(res, 'kernel', event);
  }

  #writeSseEvent(res: ServerResponse, eventName: string, payload: unknown): void {
    try {
      const data = this.#redact(JSON.stringify(payload));
      res.write(`event: ${eventName}\ndata: ${data}\n\n`);
    } catch {
      this.#sseClients.delete(res);
      this.#sseUsers.delete(res);
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }

  #broadcastSession(reset = false): void {
    let payload: { readonly session: UiSessionInfo | null; readonly reset: boolean };
    try {
      payload = this.#session === null
        ? { session: null, reset }
        : { session: this.#sessionInfo(), reset };
    } catch {
      payload = { session: null, reset: true };
    }
    for (const client of [...this.#sseClients]) {
      const allowed = this.#clientAllowed(client);
      this.#writeSseEvent(
        client,
        'session',
        allowed
          ? payload
          : { session: null, reset: true },
      );
    }
  }

  #broadcastUiError(message: string): void {
    for (const client of [...this.#sseClients]) {
      this.#writeSseEvent(client, 'ui-error', { message });
    }
  }

  #redact(text: string): string {
    let result = redactSecrets(text, this.#secrets);
    for (const secret of this.#secrets) {
      if (secret.length === 0) continue;
      const jsonEscaped = JSON.stringify(secret).slice(1, -1);
      if (jsonEscaped !== secret) result = result.split(jsonEscaped).join('[REDACTED]');
    }
    return result;
  }
}

export async function createUiServer(options: UiServerOptions = {}): Promise<LocalUiServer> {
  return LocalUiServer.create(options);
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */
/* ------------------------------------------------------------------ */

interface UiCliOptions {
  readonly workspace?: string;
  readonly mountsRoot?: string;
  readonly host?: string;
  readonly allowedHosts?: string;
  readonly port?: number;
  readonly logDir?: string;
}

function parseUiArgs(argv: readonly string[]): UiCliOptions {
  let workspace: string | undefined;
  let mountsRoot: string | undefined;
  let host: string | undefined;
  let allowedHosts: string | undefined;
  let port: number | undefined;
  let logDir: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--workspace' || arg === '--mounts-root' || arg === '--host' ||
      arg === '--allowed-hosts' || arg === '--port' || arg === '--log-dir') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UiHttpError(400, 'INVALID_ARGUMENT', `missing value for ${arg}`);
      }
      index += 1;
      if (arg === '--workspace') workspace = value;
      else if (arg === '--mounts-root') mountsRoot = value;
      else if (arg === '--host') host = value;
      else if (arg === '--allowed-hosts') allowedHosts = value;
      else if (arg === '--log-dir') logDir = value;
      else {
        if (!/^[0-9]+$/.test(value)) {
          throw new UiHttpError(400, 'INVALID_ARGUMENT', '--port must be an integer');
        }
        port = Number(value);
        if (!Number.isSafeInteger(port) || port > 65535) {
          throw new UiHttpError(400, 'INVALID_ARGUMENT', '--port must be between 0 and 65535');
        }
      }
      continue;
    }
    throw new UiHttpError(400, 'INVALID_ARGUMENT', `unknown argument: ${arg}`);
  }
  return { workspace, mountsRoot, host, allowedHosts, port, logDir };
}

async function uiCliMain(): Promise<void> {
  let options: UiCliOptions;
  try {
    options = parseUiArgs(process.argv.slice(2));
  } catch (error) {
    const failure = failureOf(error, 'INVALID_ARGUMENT');
    process.stderr.write(`error: ${failure.code}: ${failure.message}\n`);
    process.exitCode = 2;
    return;
  }
  const ui = await createUiServer({
    ...(options.workspace === undefined ? {} : { workspace: options.workspace }),
    ...(options.mountsRoot === undefined ? {} : { mountsRoot: options.mountsRoot }),
    ...(options.host === undefined ? {} : { host: options.host }),
    ...(options.allowedHosts === undefined ? {} : { allowedHosts: options.allowedHosts }),
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.logDir === undefined ? {} : { logDir: options.logDir }),
  });
  await ui.listen();
  process.stdout.write(`LuLuClaw UI listening on ${ui.url}\n`);
  process.stdout.write(`workspace: ${path.resolve(options.workspace ?? DEFAULT_WORKSPACE)}\n`);
  process.stdout.write(`mounts root: ${path.resolve(options.mountsRoot ?? DEFAULT_MOUNTS_ROOT)}\n`);
  process.stdout.write('press Ctrl+C to stop\n');
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void ui.close().finally(() => {
      process.exitCode = 0;
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const invoked = process.argv[1];
if (invoked !== undefined && import.meta.url === pathToFileURL(invoked).href) {
  uiCliMain().catch((error: unknown) => {
    const failure = failureOf(error, 'UI_ERROR');
    process.stderr.write(`error: ${failure.code}: ${failure.message}\n`);
    process.exitCode = 1;
  });
}