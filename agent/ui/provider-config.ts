/**
 * Per-user OpenAI-compatible provider configuration.
 *
 * Files live outside the repository under ~/.lulucaw/provider/<user>.json and
 * are written atomically with mode 0600. API keys are returned only to the
 * provider constructor; HTTP responses expose at most a short mask.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { loadProviderEnv } from '../src/providers/provider-env.ts';
import { isPlainObject } from '../src/types.ts';

export const DEFAULT_PROVIDER_DIR = path.join(os.homedir(), '.lulucaw', 'provider');
export const MAX_PROBE_BYTES = 1024 * 1024;
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_PROVIDER_MODEL = 'deepseek-v4.1-flash-1017';
export const ALLOWED_PROVIDER_MODELS: readonly ProviderModelInfo[] = Object.freeze([
  Object.freeze({ id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', hint: '1M 上下文' }),
  Object.freeze({ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', hint: '更强推理' }),
]);
const ALLOWED_MODEL_IDS: ReadonlySet<string> = new Set(ALLOWED_PROVIDER_MODELS.map((model) => model.id));

export function isAllowedProviderModel(model: unknown): model is string {
  return typeof model === 'string' && ALLOWED_MODEL_IDS.has(model);
}

export type ProviderRole = 'admin' | 'user';

export interface ProviderModelInfo {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
}

export interface UserProviderConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
}

export interface ProviderStatus {
  readonly configured: boolean;
  readonly source?: 'user' | 'global';
  readonly baseUrl?: string;
  readonly model?: string;
  readonly models?: readonly ProviderModelInfo[];
  readonly apiKeyMask?: string;
}

export interface ProviderResolution {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string | null;
  readonly source: 'user' | 'global';
}

export interface ProbeResult {
  readonly models: readonly ProviderModelInfo[];
  readonly baseUrl: string;
}

export interface ProviderConfigManagerOptions {
  readonly dir?: string;
  readonly globalEnvPath?: string;
  readonly defaultModel?: string | null;
  readonly fallbackModels?: readonly ProviderModelInfo[];
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

export class ProviderConfigError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = 'ProviderConfigError';
    this.code = code;
    this.status = status;
  }
}

function maskKey(key: string): string {
  if (key.length < 12) return '••••';
  return `${key.slice(0, 3)}…${key.slice(-4)}`;
}

function privateAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) {
    const parts = address.split('.').map(Number);
    const [a, b] = parts;
    return a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224;
  }
  if (family === 6) {
    const normalized = address.toLowerCase().split('%')[0];
    return normalized === '::' || normalized === '::1' ||
      normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
      normalized.startsWith('fea') || normalized.startsWith('feb') ||
      /^f[cd][0-9a-f]{2}:/.test(normalized) ||
      normalized.startsWith('::ffff:');
  }
  return false;
}

/** Normalize and reject non-public service URLs before any network request. */
export function normalizeProviderBaseUrl(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ProviderConfigError('PROVIDER_URL_INVALID', 400, '请填写 Base URL');
  }
  if (raw.length > 2048 || raw.includes('\u0000')) {
    throw new ProviderConfigError('PROVIDER_URL_INVALID', 400, 'Base URL 无效');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ProviderConfigError('PROVIDER_URL_INVALID', 400, 'Base URL 必须是完整地址');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProviderConfigError('PROVIDER_URL_INVALID', 400, 'Base URL 只支持 http 或 https');
  }
  if (url.username.length > 0 || url.password.length > 0) {
    throw new ProviderConfigError('PROVIDER_URL_INVALID', 400, 'Base URL 不能包含账号密码');
  }
  if (url.search.length > 0 || url.hash.length > 0) {
    throw new ProviderConfigError('PROVIDER_URL_INVALID', 400, 'Base URL 不能包含查询参数或锚点');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') ||
    host.endsWith('.local') || host.endsWith('.internal') ||
    privateAddress(host)) {
    throw new ProviderConfigError('PROVIDER_URL_BLOCKED', 400, 'Base URL 不能指向本机或内网地址');
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

function validApiKey(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ProviderConfigError('PROVIDER_KEY_REQUIRED', 400, '请填写 API Key');
  }
  const key = raw.trim();
  if (key.length > 4096 || /[\u0000-\u001f\u007f]/.test(key)) {
    throw new ProviderConfigError('PROVIDER_KEY_INVALID', 400, 'API Key 无效');
  }
  return key;
}

function validModel(raw: string): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new ProviderConfigError('PROVIDER_MODEL_REQUIRED', 400, '请选择或填写模型名');
  }
  const model = raw.trim();
  if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model) || !ALLOWED_MODEL_IDS.has(model)) {
    throw new ProviderConfigError('PROVIDER_MODEL_INVALID', 400, '只支持 DeepSeek V4.1 Flash 1017 或 DeepSeek V4 Pro');
  }
  return model;
}

function accountFileName(username: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(username)) return `${username}.json`;
  return `${createHash('sha256').update(username, 'utf8').digest('hex').slice(0, 32)}.json`;
}

async function readLimited(response: Response, limit: number): Promise<string> {
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new ProviderConfigError('PROVIDER_RESPONSE_TOO_LARGE', 502, '模型服务响应过大');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

function normalizeStoredModel(model: string): string {
  return ALLOWED_MODEL_IDS.has(model) ? model : DEFAULT_PROVIDER_MODEL;
}

function parseModels(raw: string): readonly ProviderModelInfo[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ProviderConfigError('PROVIDER_RESPONSE_INVALID', 502, '模型服务返回了无效 JSON');
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.data)) {
    throw new ProviderConfigError('PROVIDER_RESPONSE_INVALID', 502, '模型服务没有返回 data 列表');
  }
  const ids: string[] = [];
  for (const item of parsed.data) {
    if (!isPlainObject(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (id.length === 0 || id.length > 200 || ids.includes(id)) continue;
    ids.push(id);
  }
  if (ids.length === 0) {
    throw new ProviderConfigError('PROVIDER_RESPONSE_INVALID', 502, '模型列表为空');
  }
  return Object.freeze(ids.map((id) => Object.freeze({ id, name: id, hint: '' })));
}

export class ProviderConfigManager {
  readonly #dir: string;
  readonly #globalEnvPath: string | undefined;
  readonly #defaultModel: string | null;
  readonly #fallbackModels: readonly ProviderModelInfo[];
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: ProviderConfigManagerOptions = {}) {
    this.#dir = path.resolve(options.dir ?? DEFAULT_PROVIDER_DIR);
    this.#globalEnvPath = options.globalEnvPath;
    this.#defaultModel = options.defaultModel ?? null;
    this.#fallbackModels = Object.freeze([...(options.fallbackModels ?? [])]);
    this.#fetch = options.fetchImpl ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  }

  fileFor(username: string): string {
    return path.join(this.#dir, accountFileName(username));
  }

  #modelList(): readonly ProviderModelInfo[] {
    return this.#fallbackModels.length > 0 ? this.#fallbackModels : ALLOWED_PROVIDER_MODELS;
  }

  #globalModel(): string {
    const candidate = this.#defaultModel ?? this.#modelList()[0]?.id ?? DEFAULT_PROVIDER_MODEL;
    return ALLOWED_MODEL_IDS.has(candidate) ? candidate : DEFAULT_PROVIDER_MODEL;
  }

  async #readUser(username: string): Promise<UserProviderConfig | null> {
    let text: string;
    try {
      text = await fs.readFile(this.fileFor(username), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new ProviderConfigError('PROVIDER_CONFIG_UNREADABLE', 500, '无法读取模型服务配置');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 500, '模型服务配置已损坏');
    }
    if (!isPlainObject(parsed) ||
      typeof parsed.baseUrl !== 'string' ||
      typeof parsed.apiKey !== 'string' ||
      typeof parsed.model !== 'string') {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 500, '模型服务配置不完整');
    }
    return {
      baseUrl: parsed.baseUrl,
      apiKey: parsed.apiKey,
      model: normalizeStoredModel(parsed.model),
    };
  }

  async get(username: string, role: ProviderRole = 'user'): Promise<ProviderStatus> {
    const user = await this.#readUser(username);
    if (user !== null) {
      return {
        configured: true,
        source: 'user',
        baseUrl: user.baseUrl,
        model: user.model,
        models: this.#modelList(),
        apiKeyMask: maskKey(user.apiKey),
      };
    }
    if (role !== 'admin') return { configured: false };
    try {
      const global = await loadProviderEnv(this.#globalEnvPath);
      const model = this.#globalModel();
      return {
        configured: true,
        source: 'global',
        baseUrl: global.baseURL,
        model,
        models: this.#modelList(),
        apiKeyMask: maskKey(global.apiKey),
      };
    } catch {
      return { configured: false };
    }
  }

  async resolve(username: string, role: ProviderRole = 'user'): Promise<ProviderResolution | null> {
    const user = await this.#readUser(username);
    if (user !== null) {
      return { ...user, source: 'user' };
    }
    if (role !== 'admin') return null;
    try {
      const global = await loadProviderEnv(this.#globalEnvPath);
      return {
        baseUrl: global.baseURL,
        apiKey: global.apiKey,
        model: this.#globalModel(),
        source: 'global',
      };
    } catch {
      return null;
    }
  }

  async probe(rawBaseUrl: string, rawApiKey: string): Promise<ProbeResult> {
    const baseUrl = normalizeProviderBaseUrl(rawBaseUrl);
    const apiKey = validApiKey(rawApiKey);
    const first = await this.#probeModels(baseUrl, apiKey);
    if (first.status === 404 && !baseUrl.endsWith('/v1')) {
      const retryUrl = `${baseUrl}/v1`;
      const retried = await this.#probeModels(retryUrl, apiKey);
      if (retried.status === 404) {
        throw new ProviderConfigError('PROVIDER_MODELS_NOT_FOUND', 404, '该服务不提供模型列表，请手动填写模型名');
      }
      return this.#modelsFromResponse(retried, retryUrl);
    }
    if (first.status === 404) {
      throw new ProviderConfigError('PROVIDER_MODELS_NOT_FOUND', 404, '该服务不提供模型列表，请手动填写模型名');
    }
    return this.#modelsFromResponse(first, baseUrl);
  }

  #modelsFromResponse(
    result: { readonly status: number; readonly text: string },
    baseUrl: string,
  ): ProbeResult {
    if (result.status === 401 || result.status === 403) {
      throw new ProviderConfigError('PROVIDER_KEY_INVALID', 401, 'API Key 无效或无权限');
    }
    if (result.status < 200 || result.status >= 300) {
      throw new ProviderConfigError('PROVIDER_PROBE_FAILED', 502, `模型服务返回 HTTP ${result.status}`);
    }
    return { models: parseModels(result.text), baseUrl };
  }

  async #probeModels(
    baseUrl: string,
    apiKey: string,
  ): Promise<{ readonly status: number; readonly text: string }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    try {
      const response = await this.#fetch(`${baseUrl}/models`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${apiKey}`,
          accept: 'application/json',
        },
        signal: controller.signal,
        redirect: 'error',
      });
      const text = await readLimited(response, MAX_PROBE_BYTES);
      return { status: response.status, text };
    } catch (error) {
      if (error instanceof ProviderConfigError) throw error;
      if (timedOut || (error as Error)?.name === 'AbortError') {
        throw new ProviderConfigError('PROVIDER_TIMEOUT', 504, '连接模型服务超时');
      }
      throw new ProviderConfigError('PROVIDER_UNREACHABLE', 502, '无法连接模型服务，请检查地址与网络');
    } finally {
      clearTimeout(timer);
    }
  }

  async save(username: string, input: unknown): Promise<void> {
    if (!isPlainObject(input)) {
      throw new ProviderConfigError('PROVIDER_CONFIG_INVALID', 400, '配置格式无效');
    }
    const baseUrl = normalizeProviderBaseUrl(input.baseUrl as string);
    const apiKey = validApiKey(input.apiKey as string);
    const model = validModel(input.model as string);
    const directory = this.#dir;
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const target = this.fileFor(username);
    const temp = path.join(directory, `.${path.basename(target)}.tmp-${process.pid}-${Date.now()}`);
    try {
      await fs.writeFile(temp, JSON.stringify({ baseUrl, apiKey, model }), { mode: 0o600 });
      await fs.chmod(temp, 0o600);
      await fs.rename(temp, target);
      await fs.chmod(target, 0o600);
    } catch {
      await fs.unlink(temp).catch(() => undefined);
      throw new ProviderConfigError('PROVIDER_SAVE_FAILED', 500, '无法保存模型服务配置');
    }
  }

  async remove(username: string): Promise<boolean> {
    try {
      await fs.unlink(this.fileFor(username));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw new ProviderConfigError('PROVIDER_DELETE_FAILED', 500, '无法清除模型服务配置');
    }
  }
}