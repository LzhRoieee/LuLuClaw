/**
 * Host-directory mount policy.
 *
 * Mount roots are an explicit allowlist. A candidate path is canonicalized with
 * realpath and must stay inside one configured root; the root itself is allowed
 * so an explicitly listed project directory can be mounted, but `/`, the home
 * directory and any path containing `..` are rejected before resolution.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { KernelError } from './types.ts';

export const MOUNT_ROOTS_CONFIG_PATH = path.resolve(
  import.meta.dirname,
  '..',
  'config',
  'mount-roots.json',
);

export interface MountRootsFile {
  readonly roots: readonly string[];
}

function expandHome(value: string): string {
  if (value === '~') return os.homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function defaultCandidates(): string[] {
  const home = os.homedir();
  const candidates = [
    path.join(home, '.lulucaw', 'mounts'),
    path.join(home, 'Desktop', 'lzh', '项目'),
    '/data/mounts',
  ];
  return [...new Set(candidates)];
}

function parseRoots(value: unknown, source: string): string[] {
  if (!Array.isArray(value)) {
    throw new KernelError('INVALID_MOUNT_ROOTS', `mount roots in ${source} must be an array`);
  }
  const roots: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new KernelError('INVALID_MOUNT_ROOTS', `mount roots in ${source} must be non-empty strings`);
    }
    const expanded = expandHome(item.trim());
    if (!path.isAbsolute(expanded) || expanded.includes('\u0000')) {
      throw new KernelError('INVALID_MOUNT_ROOTS', `mount root is not an absolute path: ${item}`);
    }
    roots.push(expanded);
  }
  return roots;
}

async function canonicalRoots(rawRoots: readonly string[]): Promise<readonly string[]> {
  const roots: string[] = [];
  for (const raw of rawRoots) {
    let real: string;
    try {
      real = await fs.realpath(raw);
      const stat = await fs.stat(real);
      if (!stat.isDirectory()) continue;
    } catch {
      // Defaults frequently include paths that do not exist on this host.
      continue;
    }
    if (!roots.includes(real)) roots.push(real);
  }
  return Object.freeze(roots);
}

/**
 * Load the allowlist. `LULUCLAW_MOUNT_ROOTS` (path-delimiter or comma separated)
 * wins over the JSON file, which wins over platform defaults.
 */
export async function loadMountRoots(
  filePath: string = MOUNT_ROOTS_CONFIG_PATH,
): Promise<readonly string[]> {
  const env = process.env.LULUCLAW_MOUNT_ROOTS;
  if (typeof env === 'string' && env.trim().length > 0) {
    const parts = env.split(/[,\n]/).flatMap((part) => part.split(path.delimiter));
    return canonicalRoots(parseRoots(parts.map((part) => part.trim()).filter(Boolean), 'LULUCLAW_MOUNT_ROOTS'));
  }
  try {
    const text = await fs.readFile(filePath, 'utf8');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new KernelError('INVALID_MOUNT_ROOTS', 'mount-roots.json is not valid JSON');
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new KernelError('INVALID_MOUNT_ROOTS', 'mount-roots.json must be an object');
    }
    const roots = (parsed as { roots?: unknown }).roots;
    const canonical = await canonicalRoots(parseRoots(roots, filePath));
    if (canonical.length > 0) return canonical;
    return canonicalRoots(defaultCandidates());
  } catch (error) {
    if (error instanceof KernelError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return canonicalRoots(defaultCandidates());
}

function contained(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Validate a proposed mount and return its canonical realpath. */
export async function resolveMountPath(
  roots: readonly string[],
  inputPath: string,
): Promise<string> {
  if (typeof inputPath !== 'string' || inputPath.trim().length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'mount_directory path must be a non-empty string');
  }
  const raw = inputPath.trim();
  if (raw.includes('\u0000')) {
    throw new KernelError('INVALID_TOOL_ARGS', 'mount_directory path must not contain NUL');
  }
  if (raw === '/' || raw === '~' || raw === '\\') {
    throw new KernelError('MOUNT_ROOT_DENIED', 'the filesystem root or home directory cannot be mounted');
  }
  if (raw.split(/[\\/]+/).includes('..')) {
    throw new KernelError('MOUNT_ROOT_DENIED', 'mount paths must not contain ..');
  }
  const expanded = expandHome(raw);
  if (!path.isAbsolute(expanded)) {
    throw new KernelError('MOUNT_ROOT_DENIED', 'mount path must be absolute');
  }
  if (roots.length === 0) {
    throw new KernelError('MOUNT_ROOT_DENIED', 'no mount roots are configured');
  }
  const candidate = path.normalize(expanded);
  const lexicallyAllowed = roots.some((root) => contained(root, candidate));
  if (!lexicallyAllowed) {
    throw new KernelError('MOUNT_ROOT_DENIED', `path is outside the configured mount roots: ${candidate}`);
  }
  let real: string;
  try {
    real = await fs.realpath(candidate);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) {
      throw new KernelError('NOT_DIRECTORY', `mount path is not a directory: ${candidate}`);
    }
  } catch (error) {
    if (error instanceof KernelError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new KernelError('FILE_NOT_FOUND', `mount path does not exist: ${candidate}`);
    }
    throw new KernelError('MOUNT_PATH_INVALID', 'cannot resolve mount path');
  }
  if (!roots.some((root) => contained(root, real))) {
    throw new KernelError('MOUNT_ROOT_DENIED', 'resolved mount path escapes the configured mount roots');
  }
  return real;
}

export interface MountCandidate {
  readonly name: string;
  readonly path: string;
  readonly kind: 'root' | 'directory';
}

/** List roots and their first-level directories for the safe discovery tool. */
export async function listMountCandidates(
  roots: readonly string[],
  maxEntries = 80,
): Promise<readonly MountCandidate[]> {
  const result: MountCandidate[] = [];
  const seen = new Set<string>();
  const limit = Math.max(1, Math.min(200, Math.trunc(maxEntries)));
  for (const root of roots) {
    if (result.length >= limit) break;
    if (!seen.has(root)) {
      seen.add(root);
      result.push({ name: path.basename(root) || root, path: root, kind: 'root' });
    }
    let entries;
    try {
      entries = await fs.readdir(root, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (result.length >= limit) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const full = path.join(root, entry.name);
      let real: string;
      try {
        real = await fs.realpath(full);
        const stat = await fs.stat(real);
        if (!stat.isDirectory() || !contained(root, real)) continue;
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      result.push({ name: entry.name, path: real, kind: 'directory' });
    }
  }
  return Object.freeze(result);
}