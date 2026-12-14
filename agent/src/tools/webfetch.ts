/**
 * Fetch an http/https URL with SSRF guards and HTML-to-text conversion
 * (dangerous). localhost, loopback, private, link-local, metadata, multicast
 * and other non-public addresses are rejected, including redirects.
 */

import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, stringField } from './args.ts';
import { MAX_WEBFETCH_BYTES, truncateText } from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    url: { type: 'string' },
  },
  required: ['url'],
  additionalProperties: false,
} as const;

const FETCH_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const MAX_TEXT_CHARS = 500_000;
let cached: Tool | null = null;

function ipv4IsPublic(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 192 && b === 0) return false;
  if (a === 192 && b === 0 && parts[2] === 2) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && parts[2] === 100) return false;
  if (a === 203 && b === 0 && parts[2] === 113) return false;
  if (a >= 224) return false;
  return true;
}

function ipv6IsPublic(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0];
  if (normalized === '::1' || normalized === '::') return false;
  if (normalized.startsWith('::ffff:')) {
    return ipv4IsPublic(normalized.slice('::ffff:'.length));
  }
  if (/^f[cd][0-9a-f]{2}:/.test(normalized)) return false;
  if (/^fe[89ab][0-9a-f]:/.test(normalized)) return false;
  if (/^ff[0-9a-f]{2}:/.test(normalized)) return false;
  if (normalized.startsWith('2001:db8:')) return false;
  if (normalized.startsWith('2002:')) return false; // 6to4 can embed private IPv4
  if (normalized.startsWith('64:ff9b:')) return false; // NAT64 can embed private IPv4
  if (normalized.startsWith('2001:0:')) return false; // Teredo
  if (normalized.startsWith('2001:2:')) return false; // benchmarking
  if (normalized.startsWith('2001:10:')) return false; // ORCHID
  if (normalized.startsWith('100::')) return false; // discard-only
  return true;
}

function isPublicAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return ipv4IsPublic(address);
  if (family === 6) return ipv6IsPublic(address);
  return false;
}

interface PinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

async function resolvePublic(url: URL): Promise<PinnedAddress> {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'URL hostname is empty');
  }
  const literalFamily = net.isIP(hostname);
  if (literalFamily !== 0) {
    if (!isPublicAddress(hostname)) {
      throw new KernelError('WEBFETCH_BLOCKED', 'URL resolves to a non-public address');
    }
    return { address: hostname, family: literalFamily === 6 ? 6 : 4 };
  }
  let records;
  try {
    records = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new KernelError('WEBFETCH_DNS_ERROR', `cannot resolve hostname: ${hostname}`);
  }
  if (records.length === 0) {
    throw new KernelError('WEBFETCH_DNS_ERROR', `hostname has no addresses: ${hostname}`);
  }
  for (const record of records) {
    if (!isPublicAddress(record.address)) {
      throw new KernelError('WEBFETCH_BLOCKED', 'URL resolves to a non-public address');
    }
  }
  const chosen = records[0];
  return { address: chosen.address, family: chosen.family === 6 ? 6 : 4 };
}

function pinnedLookup(pinned: PinnedAddress): (
  hostname: string,
  options: unknown,
  callback: (error: Error | null, address?: string | { address: string; family: number }[], family?: number) => void,
) => void {
  return (_hostname, options, callback) => {
    const wantsAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true;
    if (wantsAll) callback(null, [{ address: pinned.address, family: pinned.family }]);
    else callback(null, pinned.address, pinned.family);
  };
}

export function htmlToText(html: string): string {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, '');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer)>/gi, '\n');
  text = text.replace(/<[^>]+>/g, '');
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&#(\d+);/g, (match: string, code: string) => {
      try {
        return String.fromCodePoint(Number(code));
      } catch {
        return match;
      }
    })
    .replace(/&#x([0-9a-f]+);/gi, (match: string, code: string) => {
      try {
        return String.fromCodePoint(parseInt(code, 16));
      } catch {
        return match;
      }
    });
  text = text.replace(/[ \t\f\v]+/g, ' ');
  text = text.replace(/\r\n?/g, '\n');
  text = text.replace(/ *\n */g, '\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

function parseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new KernelError('INVALID_TOOL_ARGS', 'url must be an absolute http/https URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new KernelError('INVALID_TOOL_ARGS', 'only http and https URLs are allowed');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'URL must not contain credentials');
  }
  return url;
}

interface FetchResult {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
  readonly finalURL: string;
}

async function fetchOnce(
  url: URL,
  context: ToolContext,
  deadline: number,
): Promise<FetchResult> {
  const pinned = await resolvePublic(url);
  if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'webfetch canceled');
  const remaining = Math.max(1, deadline - Date.now());
  return new Promise<FetchResult>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    let settled = false;
    let timedOut = false;
    const finish = (error: Error | null, result?: FetchResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error !== null) reject(error);
      else resolve(result as FetchResult);
    };
    const request = transport.request(url, {
      method: 'GET',
      headers: {
        'user-agent': 'LuLuClaw-Agent/0.1 (local webfetch)',
        accept: 'text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.1',
      },
      lookup: pinnedLookup(pinned),
      timeout: remaining,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (status >= 300 && status < 400 && typeof response.headers.location === 'string') {
        response.resume();
        finish(new KernelError('WEBFETCH_REDIRECT', response.headers.location));
        return;
      }
      if (status < 200 || status >= 300) {
        response.resume();
        finish(new KernelError('WEBFETCH_HTTP_ERROR', `HTTP status ${status} for ${url.href}`));
        return;
      }
      const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
      if (
        contentType.length > 0 &&
        !contentType.startsWith('text/') &&
        !contentType.includes('json') &&
        !contentType.includes('xml')
      ) {
        response.resume();
        finish(new KernelError('WEBFETCH_UNSUPPORTED_CONTENT', `unsupported content-type: ${contentType}`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > MAX_WEBFETCH_BYTES) {
          response.destroy();
          finish(new KernelError('WEBFETCH_TOO_LARGE', `response exceeds ${MAX_WEBFETCH_BYTES} bytes`));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        finish(null, {
          status,
          headers: response.headers,
          body: Buffer.concat(chunks),
          finalURL: url.href,
        });
      });
      response.on('error', (error) => {
        finish(new KernelError('WEBFETCH_REQUEST_FAILED', `response failed: ${error.message}`));
      });
    });
    const timer = setTimeout(() => {
      timedOut = true;
      request.destroy();
      finish(new KernelError('WEBFETCH_TIMEOUT', `request timed out after ${FETCH_TIMEOUT_MS} ms`));
    }, remaining);
    const onAbort = (): void => {
      request.destroy();
      finish(new KernelError('TOOL_CANCELED', 'webfetch canceled'));
    };
    context.signal.addEventListener('abort', onAbort, { once: true });
    request.on('timeout', () => {
      timedOut = true;
      request.destroy();
      finish(new KernelError('WEBFETCH_TIMEOUT', `request timed out after ${FETCH_TIMEOUT_MS} ms`));
    });
    request.on('error', (error) => {
      if (timedOut) return;
      finish(new KernelError('WEBFETCH_REQUEST_FAILED', `request failed: ${error.message}`));
    });
    request.on('close', () => {
      context.signal.removeEventListener('abort', onAbort);
    });
    request.end();
  });
}

export async function createWebfetchTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./webfetch.txt', import.meta.url));
  cached = Object.freeze({
    name: 'webfetch',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      const object = asObject(args, 'webfetch');
      ensureFields(object, 'webfetch', ['url'], ['url']);
      parseUrl(stringField(object, 'webfetch', 'url', { nonBlank: true }));
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const object = asObject(args, 'webfetch');
      ensureFields(object, 'webfetch', ['url'], ['url']);
      let url = parseUrl(stringField(object, 'webfetch', 'url', { nonBlank: true }));
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'webfetch canceled before start');
      const deadline = Date.now() + FETCH_TIMEOUT_MS;
      let response: FetchResult | null = null;
      for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
        try {
          response = await fetchOnce(url, context, deadline);
          break;
        } catch (error) {
          if (error instanceof KernelError && error.code === 'WEBFETCH_REDIRECT') {
            if (redirects === MAX_REDIRECTS) {
              throw new KernelError('WEBFETCH_REDIRECT_LIMIT', 'too many redirects');
            }
            let next: URL;
            try {
              next = parseUrl(new URL(error.message, url).href);
            } catch {
              throw new KernelError('WEBFETCH_REDIRECT', 'invalid redirect target');
            }
            url = next;
            continue;
          }
          throw error;
        }
      }
      if (response === null) {
        throw new KernelError('WEBFETCH_REQUEST_FAILED', 'no response');
      }
      const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
      const raw = new TextDecoder('utf-8', { fatal: false }).decode(response.body);
      const isHtml =
        contentType.includes('html') ||
        raw.trimStart().toLowerCase().startsWith('<!doctype html') ||
        raw.trimStart().toLowerCase().startsWith('<html');
      const text = isHtml ? htmlToText(raw) : raw;
      const output = truncateText(text, MAX_TEXT_CHARS);
      return `URL: ${response.finalURL}\nStatus: ${response.status}\n\n${output.text}${
        output.truncated ? '\n... [output truncated]' : ''
      }`;
    },
  });
  return cached;
}