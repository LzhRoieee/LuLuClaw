/**
 * Shared workspace path boundaries for filesystem tools.
 *
 * The checks mirror read_file: lexical containment, no symlink components,
 * realpath containment, regular-file/directory checks and atomic writes.
 * These helpers are a tool boundary, not an OS sandbox.
 */

import { promises as fs, constants as fsConstants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Stats } from 'node:fs';
import { KernelError } from '../types.ts';

export const IGNORED_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', '.local']);
export const MAX_BASH_OUTPUT_BYTES = 16 * 1024;
export const MAX_WEBFETCH_BYTES = 1024 * 1024;
export const MAX_WRITE_BYTES = 512 * 1024;
export const MAX_GREP_FILE_BYTES = 1024 * 1024;
export const MAX_EDIT_FILE_BYTES = 4 * 1024 * 1024;

export function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

export function isContained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative.length > 0 &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isWithinOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function scopedRoots(workspace: string, mounts: readonly string[] = []): readonly string[] {
  const roots = [workspace];
  for (const mount of mounts) {
    if (typeof mount === 'string' && path.isAbsolute(mount) && !roots.includes(mount)) {
      roots.push(mount);
    }
  }
  return roots;
}

export interface ScopedPath {
  readonly candidate: string;
  readonly root: string;
}

/** Resolve a relative workspace path or an absolute path inside a mounted root. */
export function resolveScopedPath(
  workspace: string,
  mounts: readonly string[],
  inputPath: string,
): ScopedPath {
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'path must be a non-empty string');
  }
  if (inputPath.includes('\u0000')) {
    throw new KernelError('INVALID_TOOL_ARGS', 'path must not contain NUL');
  }
  if (!path.isAbsolute(workspace)) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', 'workspace must be an absolute path');
  }
  const roots = scopedRoots(workspace, mounts);
  const absoluteInput = path.isAbsolute(inputPath);
  const candidate = absoluteInput
    ? path.normalize(inputPath)
    : path.resolve(workspace, inputPath);
  const root = absoluteInput
    ? roots.find((item) => isWithinOrEqual(item, candidate))
    : workspace;
  if (root === undefined ||
    (!absoluteInput && candidate !== workspace && !isWithinOrEqual(workspace, candidate))) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', 'path escapes the workspace and mounts');
  }
  return { candidate, root };
}

/** Display workspace files relative to workspace, and mounted files absolutely. */
export function displayPath(
  workspace: string,
  mounts: readonly string[],
  absolute: string,
): string {
  const roots = scopedRoots(workspace, mounts);
  const root = roots.find((item) => isWithinOrEqual(item, absolute));
  if (root !== undefined && root !== workspace) return toPosix(absolute);
  return toPosix(path.relative(workspace, absolute));
}

export function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export function resolveWorkspacePath(workspace: string, inputPath: string): string {
  if (typeof inputPath !== 'string' || inputPath.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'path must be a non-empty string');
  }
  if (inputPath.includes('\u0000')) {
    throw new KernelError('INVALID_TOOL_ARGS', 'path must not contain NUL');
  }
  if (!path.isAbsolute(workspace)) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', 'workspace must be an absolute path');
  }
  const candidate = path.isAbsolute(inputPath)
    ? path.normalize(inputPath)
    : path.resolve(workspace, inputPath);
  if (candidate === workspace) {
    throw new KernelError('NOT_REGULAR_FILE', 'path points at the workspace directory');
  }
  if (!isContained(workspace, candidate)) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', 'path escapes the workspace');
  }
  return candidate;
}

async function lstatOrThrow(candidate: string, relative: string): Promise<Stats> {
  try {
    return await fs.lstat(candidate);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ENOENT') throw new KernelError('FILE_NOT_FOUND', `path does not exist: ${relative}`);
    throw new KernelError('FILE_NOT_FOUND', `cannot inspect path: ${relative}`);
  }
}

export interface ExistingFile {
  readonly candidate: string;
  readonly stat: Stats;
}

/** Validate a path that must be an existing regular file inside the workspace. */
export async function validateExistingFile(
  workspace: string,
  inputPath: string,
  label = 'file',
  mounts: readonly string[] = [],
): Promise<ExistingFile> {
  const scoped = resolveScopedPath(workspace, mounts, inputPath);
  const candidate = scoped.candidate;
  if (candidate === scoped.root) {
    throw new KernelError('NOT_REGULAR_FILE', `${label} is a directory, not a file`);
  }
  const relative = path.relative(scoped.root, candidate);
  const parts = relative.split(path.sep).filter((part) => part.length > 0);
  let current = scoped.root;
  let stat: Stats | null = null;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    stat = await lstatOrThrow(current, relative);
    if (stat.isSymbolicLink()) {
      throw new KernelError('SYMLINK_NOT_ALLOWED', `symbolic links are not allowed: ${relative}`);
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      throw new KernelError('NOT_REGULAR_FILE', `parent path is not a directory: ${relative}`);
    }
  }
  if (stat === null || !stat.isFile()) {
    throw new KernelError('NOT_REGULAR_FILE', `${label} is not a regular file: ${relative}`);
  }
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw new KernelError('FILE_NOT_FOUND', `cannot resolve path: ${relative}`);
  }
  if (!isWithinOrEqual(scoped.root, real)) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', `resolved path escapes the workspace or mounts: ${relative}`);
  }
  return { candidate, stat };
}

/** Validate a directory path (workspace itself is allowed). */
export async function validateDirectory(
  workspace: string,
  inputPath = '.',
  mounts: readonly string[] = [],
): Promise<string> {
  const scoped = resolveScopedPath(workspace, mounts, inputPath);
  const candidate = scoped.candidate;
  if (candidate === scoped.root) return scoped.root;
  const relative = path.relative(scoped.root, candidate);
  const parts = relative.split(path.sep).filter((part) => part.length > 0);
  let current = scoped.root;
  let stat: Stats | null = null;
  for (const part of parts) {
    current = path.join(current, part);
    stat = await lstatOrThrow(current, relative);
    if (stat.isSymbolicLink()) {
      throw new KernelError('SYMLINK_NOT_ALLOWED', `symbolic links are not allowed: ${relative}`);
    }
  }
  if (stat === null || !stat.isDirectory()) {
    throw new KernelError('NOT_DIRECTORY', `path is not a directory: ${relative}`);
  }
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw new KernelError('FILE_NOT_FOUND', `cannot resolve path: ${relative}`);
  }
  if (real !== scoped.root && !isWithinOrEqual(scoped.root, real)) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', `resolved path escapes the workspace or mounts: ${relative}`);
  }
  return candidate;
}

export interface WritablePath {
  readonly candidate: string;
  readonly exists: boolean;
  readonly stat: Stats | null;
  readonly relative: string;
}

/**
 * Validate a path for creation/replacement. Missing trailing components are
 * allowed; every existing component must be a non-symlink directory and the
 * final existing entry must be a regular file.
 */
export async function validateWritablePath(
  workspace: string,
  inputPath: string,
  options: { readonly mustExist?: boolean } = {},
  mounts: readonly string[] = [],
): Promise<WritablePath> {
  const scoped = resolveScopedPath(workspace, mounts, inputPath);
  const candidate = scoped.candidate;
  const relative = path.relative(scoped.root, candidate);
  const parts = relative.split(path.sep).filter((part) => part.length > 0);
  let current = scoped.root;
  let stat: Stats | null = null;
  for (let index = 0; index < parts.length; index += 1) {
    current = path.join(current, parts[index]);
    try {
      stat = await fs.lstat(current);
    } catch (error) {
      if (errnoCode(error) !== 'ENOENT') {
        throw new KernelError('FILE_NOT_FOUND', `cannot inspect path: ${relative}`);
      }
      if (options.mustExist === true) {
        throw new KernelError('FILE_NOT_FOUND', `file does not exist: ${relative}`);
      }
      const parentStat = await fs.lstat(path.dirname(current));
      if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
        throw new KernelError('NOT_REGULAR_FILE', `parent is not a regular directory: ${relative}`);
      }
      return { candidate, exists: false, stat: null, relative };
    }
    if (stat.isSymbolicLink()) {
      throw new KernelError('SYMLINK_NOT_ALLOWED', `symbolic links are not allowed: ${relative}`);
    }
    if (index < parts.length - 1 && !stat.isDirectory()) {
      throw new KernelError('NOT_REGULAR_FILE', `parent path is not a directory: ${relative}`);
    }
  }
  if (stat === null || !stat.isFile()) {
    throw new KernelError('NOT_REGULAR_FILE', `path is not a regular file: ${relative}`);
  }
  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    throw new KernelError('FILE_NOT_FOUND', `cannot resolve file: ${relative}`);
  }
  if (!isWithinOrEqual(scoped.root, real)) {
    throw new KernelError('PATH_OUTSIDE_WORKSPACE', `resolved path escapes the workspace or mounts: ${relative}`);
  }
  return { candidate, exists: true, stat, relative };
}

export async function ensureParentDirectories(candidate: string): Promise<void> {
  const parent = path.dirname(candidate);
  await fs.mkdir(parent, { recursive: true });
}

export async function readFileBytes(candidate: string, maxBytes: number): Promise<Buffer> {
  const handle = await fs.open(candidate, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new KernelError('NOT_REGULAR_FILE', 'path is not a regular file');
    }
    if (stat.size > maxBytes) {
      throw new KernelError('FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
    }
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let total = 0;
    while (total <= maxBytes) {
      const chunk = maxBytes + 1 - total;
      if (chunk <= 0) break;
      const result = await handle.read(buffer, total, chunk, total);
      if (result.bytesRead === 0) break;
      total += result.bytesRead;
    }
    if (total > maxBytes) throw new KernelError('FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
    return buffer.subarray(0, total);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function decodeUtf8Text(bytes: Uint8Array, label = 'file'): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new KernelError('INVALID_UTF8', `${label} is not valid UTF-8 text`);
  }
  if (text.includes('\u0000')) {
    throw new KernelError('INVALID_UTF8', `${label} contains NUL and is not supported text`);
  }
  return text;
}

export async function readTextFile(
  workspace: string,
  inputPath: string,
  maxBytes: number,
  label = 'file',
  mounts: readonly string[] = [],
): Promise<{ readonly text: string; readonly path: string; readonly stat: Stats }> {
  const validated = await validateExistingFile(workspace, inputPath, label, mounts);
  const bytes = await readFileBytes(validated.candidate, maxBytes);
  return {
    text: decodeUtf8Text(bytes, label),
    path: path.relative(workspace, validated.candidate),
    stat: validated.stat,
  };
}

/** Atomic replace via a same-directory temporary file + rename. */
export async function atomicWriteFile(
  candidate: string,
  data: string | Uint8Array,
  mode?: number,
): Promise<number> {
  const directory = path.dirname(candidate);
  const temp = path.join(directory, `.${path.basename(candidate)}.tmp-${randomUUID()}`);
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  let handle;
  try {
    handle = await fs.open(temp, 'wx', mode ?? 0o600);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.write(bytes, offset, bytes.length - offset, offset);
      if (result.bytesWritten <= 0) throw new KernelError('WRITE_FAILED', 'short write');
      offset += result.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temp, candidate);
    return bytes.length;
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    await fs.unlink(temp).catch(() => undefined);
    if (error instanceof KernelError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('WRITE_FAILED', `cannot write file: ${detail}`);
  }
}

export function globToRegExp(pattern: string): RegExp {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'glob pattern must be a non-empty string');
  }
  if (pattern.includes('\u0000')) {
    throw new KernelError('INVALID_TOOL_ARGS', 'glob pattern must not contain NUL');
  }
  const normalizedRaw = pattern.split('\\').join('/');
  let normalized = normalizedRaw;
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new KernelError('INVALID_TOOL_ARGS', 'glob pattern must be relative to the workspace');
  }
  for (const part of normalized.split('/')) {
    if (part === '..') {
      throw new KernelError('PATH_OUTSIDE_WORKSPACE', 'glob pattern must not contain ..');
    }
  }
  let source = '^';
  if (!normalized.includes('/')) source += '(?:.*/)?';
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === '*') {
      if (normalized[index + 1] === '*') {
        index += 1;
        if (normalized[index + 1] === '/') {
          index += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
      continue;
    }
    if (char === '?') {
      source += '[^/]';
      continue;
    }
    source += char.replace(/[|\\{}()[\]^$+*?.]/g, '\\$&');
  }
  source += '$';
  try {
    return new RegExp(source);
  } catch {
    throw new KernelError('INVALID_TOOL_ARGS', 'invalid glob pattern');
  }
}

export interface WalkOptions {
  readonly maxEntries?: number;
  readonly signal?: AbortSignal;
}

export interface WalkResult {
  readonly files: readonly string[];
  readonly truncated: boolean;
}

export interface ScopedFile {
  readonly absolute: string;
  /** Path relative to the root that contains it (used for matching). */
  readonly relative: string;
  /** Workspace-relative for workspace files, absolute for mounted files. */
  readonly display: string;
}

export interface ScopedWalkResult {
  readonly files: readonly ScopedFile[];
  readonly truncated: boolean;
}

/** Walk the workspace plus every session mount, skipping ignored directories. */
export async function walkScopedFiles(
  workspace: string,
  mounts: readonly string[] = [],
  options: WalkOptions = {},
): Promise<ScopedWalkResult> {
  const maxEntries = options.maxEntries ?? 10_000;
  const files: ScopedFile[] = [];
  let visited = 0;
  let truncated = false;
  async function visit(directory: string, root: string): Promise<void> {
    if (truncated) return;
    if (options.signal?.aborted) {
      throw new KernelError('TOOL_CANCELED', 'operation canceled');
    }
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      visited += 1;
      if (visited > maxEntries) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue;
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        await visit(full, root);
        continue;
      }
      if (entry.isFile()) {
        const relative = toPosix(path.relative(root, full));
        files.push({
          absolute: full,
          relative,
          display: root === workspace ? relative : toPosix(full),
        });
      }
    }
  }
  for (const root of scopedRoots(workspace, mounts)) {
    if (truncated) break;
    await visit(root, root);
  }
  return { files: Object.freeze(files) as readonly ScopedFile[], truncated };
}

/** Collect regular files (workspace-relative POSIX paths) with ignored dirs skipped. */
export async function walkFiles(workspace: string, options: WalkOptions = {}): Promise<WalkResult> {
  const walked = await walkScopedFiles(workspace, [], options);
  return {
    files: Object.freeze(walked.files.map((file) => file.relative)) as readonly string[],
    truncated: walked.truncated,
  };
}

export function truncateText(text: string, maxChars: number): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated: ${text.length - maxChars} chars omitted]`,
    truncated: true,
  };
}

export function truncateBytes(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= maxBytes) return { text, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  return {
    text: `${buffer.subarray(0, end).toString('utf8')}\n... [truncated: ${buffer.length - end} bytes omitted]`,
    truncated: true,
  };
}