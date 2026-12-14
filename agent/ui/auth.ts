/**
 * Application-level username/password authentication for the local UI.
 *
 * This module owns user file parsing, scrypt password verification, signed
 * session cookies, and per-IP+username login throttling. It is deliberately
 * independent of the agent kernel.
 */

import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { IncomingMessage } from 'node:http';

import { KernelError, isPlainObject } from '../src/types.ts';

export const SESSION_COOKIE = 'luluclaw_session';
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const MAX_LOGIN_FAILURES = 5;
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_BYTES = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const AUTH_SECRET_BYTES = 32;
const dummySalt = Buffer.alloc(SCRYPT_SALT_BYTES, 7);
let dummyHash: string | null = null;

export type AuthRole = 'admin' | 'user';

export interface AuthUser {
  readonly username: string;
  readonly passwordHash: string;
  readonly role: AuthRole;
}

export interface AuthManagerOptions {
  readonly usersPath?: string;
  readonly secretPath?: string;
  readonly secret?: string;
  readonly secureCookie?: boolean;
  readonly now?: () => number;
  /** Only loopback UI hosts may auto-create the local demo accounts. */
  readonly allowDefaultAccounts?: boolean;
}

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

function base64url(buffer: Buffer): string {
  return buffer.toString('base64url');
}

function parsePasswordHash(hash: string): {
  readonly n: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly expected: Buffer;
} | null {
  const parts = hash.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const n = Number(parts[1]);
  const r = Number(parts[2]);
  const p = Number(parts[3]);
  if (!Number.isSafeInteger(n) || !Number.isSafeInteger(r) || !Number.isSafeInteger(p)) return null;
  if (n < 1024 || n > 1_048_576 || r < 1 || r > 64 || p < 1 || p > 16) return null;
  try {
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (salt.length < 8 || expected.length < 16 || expected.length > 128) return null;
    return { n, r, p, salt, expected };
  } catch {
    return null;
  }
}

export function formatPasswordHash(
  password: string,
  options: { readonly n?: number; readonly r?: number; readonly p?: number } = {},
): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) {
    return Promise.reject(new KernelError('AUTH_PASSWORD_EMPTY', 'password must not be empty'));
  }
  const n = options.n ?? SCRYPT_N;
  const r = options.r ?? SCRYPT_R;
  const p = options.p ?? SCRYPT_P;
  const salt = randomBytes(SCRYPT_SALT_BYTES);
  return new Promise<string>((resolve, reject) => {
    scrypt(password, salt, SCRYPT_KEY_BYTES, { N: n, r, p, maxmem: SCRYPT_MAXMEM }, (error, key) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(`scrypt$${n}$${r}$${p}$${base64url(salt)}$${base64url(key)}`);
    });
  });
}

const DEFAULT_LOCAL_ACCOUNTS = [
  { username: 'admin', password: '123', role: 'admin' as const },
  { username: 'user', password: '123', role: 'user' as const },
];

/**
 * First-run convenience for local demos only. The file is created with `wx`
 * so an existing users.json is never overwritten, even under a race.
 */
async function createDefaultUsersFile(usersPath: string): Promise<boolean> {
  await fs.mkdir(path.dirname(usersPath), { recursive: true, mode: 0o700 });
  const users = await Promise.all(DEFAULT_LOCAL_ACCOUNTS.map(async (account) => ({
    username: account.username,
    passwordHash: await formatPasswordHash(account.password),
    role: account.role,
  })));
  try {
    await fs.writeFile(
      usersPath,
      JSON.stringify({ users }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  await fs.chmod(usersPath, 0o600);
  process.stderr.write(
    '警告：已生成本地默认账号 admin/123（管理员）与 user/123（普通用户）；公开部署前必须修改或停用。\n',
  );
  return true;
}

async function readUsersFile(usersPath: string): Promise<string> {
  try {
    return await fs.readFile(usersPath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('AUTH_USERS_MISSING', `cannot read users file: ${detail}`);
  }
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0) return false;
  const parsed = parsePasswordHash(hash);
  if (parsed === null) return false;
  return new Promise<boolean>((resolve) => {
    scrypt(
      password,
      parsed.salt,
      parsed.expected.length,
      { N: parsed.n, r: parsed.r, p: parsed.p, maxmem: SCRYPT_MAXMEM },
      (error, key) => {
        if (error !== null) {
          resolve(false);
          return;
        }
        resolve(key.length === parsed.expected.length && timingSafeEqual(key, parsed.expected));
      },
    );
  });
}

function normalizeClientIp(req: IncomingMessage): string {
  const raw = req.socket.remoteAddress ?? 'unknown';
  return raw.startsWith('::ffff:') ? raw.slice('::ffff:'.length) : raw;
}

function parseCookieHeader(req: IncomingMessage, name: string): string | null {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header.length === 0) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    const key = part.slice(0, separator).trim();
    if (key !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return null;
}

export class AuthManager {
  readonly #users: ReadonlyMap<string, AuthUser>;
  readonly #usersPath: string;
  readonly #secret: Buffer;
  readonly #secureCookie: boolean;
  readonly #now: () => number;
  readonly #failures = new Map<string, number[]>();

  private constructor(
    users: ReadonlyMap<string, AuthUser>,
    usersPath: string,
    secret: Buffer,
    secureCookie: boolean,
    now: () => number,
  ) {
    this.#users = users;
    this.#usersPath = usersPath;
    this.#secret = secret;
    this.#secureCookie = secureCookie;
    this.#now = now;
  }

  static async create(options: AuthManagerOptions = {}): Promise<AuthManager> {
    const usersPath = path.resolve(
      options.usersPath ?? path.join(process.cwd(), 'config', 'users.json'),
    );
    let usersText: string;
    try {
      usersText = await fs.readFile(usersPath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        const detail = error instanceof Error ? error.message : String(error);
        throw new KernelError('AUTH_USERS_MISSING', `cannot read users file: ${detail}`);
      }
      if (options.allowDefaultAccounts !== true) {
        throw new KernelError(
          'AUTH_DEFAULT_ACCOUNTS_DISABLED',
          'users.json is missing; default demo accounts are only created on loopback hosts. ' +
            'Create an account with scripts/init-user.mjs before binding a non-loopback host.',
        );
      }
      try {
        await createDefaultUsersFile(usersPath);
      } catch (createError) {
        const detail = createError instanceof Error ? createError.message : String(createError);
        throw new KernelError('AUTH_USERS_MISSING', `cannot create default users file: ${detail}`);
      }
      usersText = await readUsersFile(usersPath);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(usersText);
    } catch {
      throw new KernelError('AUTH_USERS_INVALID', 'users file is not valid JSON');
    }
    if (!isPlainObject(parsed) || !Array.isArray(parsed.users)) {
      throw new KernelError('AUTH_USERS_INVALID', 'users file must contain a users array');
    }
    const users = new Map<string, AuthUser>();
    for (const [index, entry] of parsed.users.entries()) {
      if (!isPlainObject(entry)) {
        throw new KernelError('AUTH_USERS_INVALID', `users[${index}] must be an object`);
      }
      if (typeof entry.username !== 'string' || entry.username.length === 0) {
        throw new KernelError('AUTH_USERS_INVALID', `users[${index}].username must be a non-empty string`);
      }
      if (typeof entry.passwordHash !== 'string' || parsePasswordHash(entry.passwordHash) === null) {
        throw new KernelError('AUTH_USERS_INVALID', `users[${index}].passwordHash is invalid`);
      }
      const role = entry.role === undefined ? 'user' : entry.role;
      if (role !== 'admin' && role !== 'user') {
        throw new KernelError('AUTH_USERS_INVALID', `users[${index}].role must be admin or user`);
      }
      if (users.has(entry.username)) {
        throw new KernelError('AUTH_USERS_INVALID', `duplicate username: ${entry.username}`);
      }
      users.set(entry.username, {
        username: entry.username,
        passwordHash: entry.passwordHash,
        role,
      });
    }
    if (users.size === 0) {
      throw new KernelError('AUTH_USERS_INVALID', 'users file contains no users');
    }

    const configuredSecret = options.secret ?? process.env.LULUCLAW_AUTH_SECRET;
    let secret: Buffer;
    if (configuredSecret !== undefined && configuredSecret.length > 0) {
      secret = Buffer.from(configuredSecret, 'utf8');
    } else {
      const secretPath = path.resolve(
        options.secretPath ?? path.join(process.cwd(), 'config', 'auth-secret'),
      );
      secret = await loadOrCreateSecret(secretPath);
    }
    if (secret.length < 16) {
      throw new KernelError('AUTH_SECRET_INVALID', 'auth secret must be at least 16 bytes');
    }
    return new AuthManager(
      users,
      usersPath,
      secret,
      options.secureCookie === true,
      options.now ?? (() => Date.now()),
    );
  }

  get usersPath(): string {
    return this.#usersPath;
  }

  clientIp(req: IncomingMessage): string {
    return normalizeClientIp(req);
  }

  async authenticate(username: string, password: string): Promise<boolean> {
    if (typeof username !== 'string' || typeof password !== 'string' || password.length === 0) {
      return false;
    }
    const user = this.#users.get(username);
    if (user === undefined) {
      await verifyPassword(password, await dummyPasswordHash());
      return false;
    }
    return verifyPassword(password, user.passwordHash);
  }

  getUser(username: string): AuthUser | null {
    return this.#users.get(username) ?? null;
  }

  checkRateLimit(req: IncomingMessage, username: string): RateLimitResult {
    const key = `${this.clientIp(req)}\0${username}`;
    const now = this.#now();
    const recent = this.#recentFailures(key, now);
    if (recent.length < MAX_LOGIN_FAILURES) {
      return { allowed: true, retryAfterSeconds: 0 };
    }
    const oldest = recent[0] ?? now;
    const retryAfterMs = Math.max(0, oldest + LOGIN_WINDOW_MS - now);
    return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
  }

  recordFailure(req: IncomingMessage, username: string): void {
    const key = `${this.clientIp(req)}\0${username}`;
    const now = this.#now();
    const recent = this.#recentFailures(key, now);
    recent.push(now);
    this.#failures.set(key, recent);
  }

  clearFailures(req: IncomingMessage, username: string): void {
    this.#failures.delete(`${this.clientIp(req)}\0${username}`);
  }

  createSessionCookie(req: IncomingMessage, username: string, role: AuthRole): string {
    const exp = Math.floor(this.#now() / 1000) + SESSION_TTL_SECONDS;
    const payload = base64url(Buffer.from(JSON.stringify({ u: username, role, exp }), 'utf8'));
    const signature = base64url(createHmac('sha256', this.#secret).update(payload).digest());
    return this.#cookieHeader(`${payload}.${signature}`, SESSION_TTL_SECONDS, req);
  }

  clearSessionCookie(req: IncomingMessage): string {
    return this.#cookieHeader('', 0, req);
  }

  sessionInfo(req: IncomingMessage): AuthUser | null {
    const value = parseCookieHeader(req, SESSION_COOKIE);
    if (value === null) return null;
    const separator = value.lastIndexOf('.');
    if (separator <= 0) return null;
    const payload = value.slice(0, separator);
    const signature = value.slice(separator + 1);
    const expected = base64url(createHmac('sha256', this.#secret).update(payload).digest());
    const actualBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (actualBuffer.length !== expectedBuffer.length || !timingSafeEqual(actualBuffer, expectedBuffer)) {
      return null;
    }
    let data: unknown;
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (!isPlainObject(data)) return null;
    if (typeof data.u !== 'string' || typeof data.role !== 'string' ||
      (data.role !== 'admin' && data.role !== 'user') || typeof data.exp !== 'number') {
      return null;
    }
    if (!Number.isFinite(data.exp) || data.exp <= Math.floor(this.#now() / 1000)) return null;
    const user = this.#users.get(data.u);
    if (user === undefined || user.role !== data.role) return null;
    return user;
  }

  sessionUser(req: IncomingMessage): string | null {
    return this.sessionInfo(req)?.username ?? null;
  }

  #cookieHeader(value: string, maxAgeSeconds: number, req: IncomingMessage): string {
    const parts = [
      `${SESSION_COOKIE}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSeconds}`,
    ];
    if (this.#shouldUseSecureCookie(req)) parts.push('Secure');
    return parts.join('; ');
  }

  #shouldUseSecureCookie(req: IncomingMessage): boolean {
    if (this.#secureCookie || process.env.LULUCLAW_SECURE_COOKIE === '1') return true;
    const forwarded = req.headers['x-forwarded-proto'];
    if (typeof forwarded === 'string') {
      const first = forwarded.split(',')[0]?.trim().toLowerCase();
      if (first === 'https') return true;
    }
    return false;
  }

  #recentFailures(key: string, now: number): number[] {
    const existing = this.#failures.get(key) ?? [];
    const recent = existing.filter((at) => now - at < LOGIN_WINDOW_MS);
    if (recent.length === 0) this.#failures.delete(key);
    else this.#failures.set(key, recent);
    return recent;
  }
}

async function loadOrCreateSecret(secretPath: string): Promise<Buffer> {
  try {
    const existing = await fs.readFile(secretPath, 'utf8');
    const trimmed = existing.trim();
    if (trimmed.length === 0) {
      throw new KernelError('AUTH_SECRET_INVALID', 'auth secret file is empty');
    }
    return Buffer.from(trimmed, 'utf8');
  } catch (error) {
    if (error instanceof KernelError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      const detail = error instanceof Error ? error.message : String(error);
      throw new KernelError('AUTH_SECRET_INVALID', `cannot read auth secret: ${detail}`);
    }
  }
  await fs.mkdir(path.dirname(secretPath), { recursive: true });
  const secret = base64url(randomBytes(AUTH_SECRET_BYTES));
  try {
    await fs.writeFile(secretPath, `${secret}\n`, { mode: 0o600, flag: 'wx' });
    return Buffer.from(secret, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      const existing = await fs.readFile(secretPath, 'utf8');
      return Buffer.from(existing.trim(), 'utf8');
    }
    throw error;
  }
}

async function dummyPasswordHash(): Promise<string> {
  if (dummyHash !== null) return dummyHash;
  dummyHash = await new Promise<string>((resolve, reject) => {
    scrypt('not-a-real-password', dummySalt, SCRYPT_KEY_BYTES, {
      N: SCRYPT_N,
      r: SCRYPT_R,
      p: SCRYPT_P,
      maxmem: SCRYPT_MAXMEM,
    }, (error, key) => {
      if (error !== null) reject(error);
      else resolve(`scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${base64url(dummySalt)}$${base64url(key)}`);
    });
  });
  return dummyHash;
}