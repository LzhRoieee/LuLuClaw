/**
 * Deterministic verification for verifiable tasks.
 *
 * Only the filesystem is trusted: the model may suggest what to check, but it
 * cannot delete a user's hard requirement or turn a guess into evidence. Every
 * result carries the artifact version (content fingerprint) it observed, so a
 * later write invalidates the old evidence instead of silently reusing it.
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export type RequirementKind =
  | 'file_exists'
  | 'file_parses'
  | 'file_contains'
  | 'unchanged'
  /** Existing file that the user asked to modify in place. */
  | 'changed';

export interface FileFingerprint {
  readonly path: string;
  readonly version: string | null;
}

export interface RequirementSpec {
  readonly id: string;
  readonly kind: RequirementKind;
  readonly path?: string;
  readonly mustInclude?: readonly string[];
  /** Files captured at turn start for an "unchanged" requirement. */
  readonly files?: readonly FileFingerprint[];
  /** Turn-start fingerprint for an in-place "changed" requirement. */
  readonly originalVersion?: string;
  readonly description: string;
  readonly required: boolean;
  readonly source: 'user' | 'model' | 'system';
}

export type VerificationStatus = 'pass' | 'fail' | 'unknown' | 'stale';

export interface VerificationOutcome {
  readonly requirementId: string;
  readonly result: VerificationStatus;
  readonly artifactVersion: string | null;
  readonly detail?: string;
}

export interface VerificationOptions {
  readonly artifactMaxBytes: number;
}

const OUTPUT_LIKE = /^(run_outputs|outputs)\//;
const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'html', 'htm',
  'py', 'ts', 'js', 'tsx', 'jsx', 'yaml', 'yml', 'xml', 'log',
]);

function insideWorkspace(workspace: string, relative: string): string | null {
  const target = path.resolve(workspace, relative);
  const rel = path.relative(workspace, target);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return target;
}

export async function fingerprintFile(
  filePath: string,
  maxBytes: number,
): Promise<string | null> {
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  if (stat.size > maxBytes) {
    return `stat:${stat.size}:${Math.floor(stat.mtimeMs)}`;
  }
  try {
    const content = await fs.readFile(filePath);
    return `sha256:${createHash('sha256').update(content).digest('hex')}`;
  } catch {
    return null;
  }
}

function magicOk(extension: string, buffer: Buffer): boolean {
  if (extension === 'pdf') return buffer.subarray(0, 5).toString('latin1') === '%PDF-';
  if (extension === 'docx' || extension === 'xlsx' || extension === 'pptx' || extension === 'zip') {
    return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b;
  }
  if (extension === 'png') {
    return buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  }
  if (extension === 'jpg' || extension === 'jpeg') {
    return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  return true;
}

function parseText(extension: string, text: string): string | null {
  if (extension === 'json') {
    try {
      JSON.parse(text);
      return null;
    } catch (error) {
      return `invalid JSON: ${error instanceof Error ? error.message.slice(0, 120) : 'parse failed'}`;
    }
  }
  if (extension === 'jsonl') {
    const lines = text.split('\n').filter((line) => line.trim().length > 0);
    for (let index = 0; index < lines.length; index += 1) {
      try {
        JSON.parse(lines[index]);
      } catch {
        return `invalid JSONL at line ${index + 1}`;
      }
    }
    return null;
  }
  if (extension === 'csv' || extension === 'tsv') {
    // Quoted separators make a column-count check unreliable; content-level
    // validation belongs to the task evaluator, not the loop.
    return text.trim().length > 0 ? null : 'empty tabular file';
  }
  return text.trim().length > 0 ? null : 'file is empty';
}

export async function verifyRequirement(
  spec: RequirementSpec,
  workspace: string,
  options: VerificationOptions,
): Promise<VerificationOutcome> {
  if (spec.kind === 'unchanged') {
    const files = spec.files ?? [];
    if (files.length === 0) {
      return { requirementId: spec.id, result: 'pass', artifactVersion: 'empty' };
    }
    const changed: string[] = [];
    const versions: string[] = [];
    for (const file of files) {
      const target = insideWorkspace(workspace, file.path);
      if (target === null) {
        changed.push(`${file.path} (outside workspace)`);
        continue;
      }
      const current = await fingerprintFile(target, options.artifactMaxBytes);
      versions.push(`${file.path}:${current ?? 'missing'}`);
      if (current !== file.version) changed.push(file.path);
    }
    const combined = `sha256:${createHash('sha256').update(versions.join('|')).digest('hex')}`;
    return changed.length === 0
      ? { requirementId: spec.id, result: 'pass', artifactVersion: combined }
      : {
          requirementId: spec.id,
          result: 'fail',
          artifactVersion: combined,
          detail: `modified: ${changed.slice(0, 8).join(', ')}`,
        };
  }

  if (spec.path === undefined) {
    return { requirementId: spec.id, result: 'unknown', artifactVersion: null, detail: 'missing path' };
  }
  const target = insideWorkspace(workspace, spec.path);
  if (target === null) {
    return {
      requirementId: spec.id,
      result: 'fail',
      artifactVersion: null,
      detail: 'path escapes the workspace',
    };
  }
  let stat;
  try {
    stat = await fs.stat(target);
  } catch {
    return {
      requirementId: spec.id,
      result: 'fail',
      artifactVersion: null,
      detail: 'missing',
    };
  }
  if (!stat.isFile()) {
    return {
      requirementId: spec.id,
      result: 'fail',
      artifactVersion: null,
      detail: 'not a regular file',
    };
  }
  const version = await fingerprintFile(target, options.artifactMaxBytes);
  if (spec.kind === 'file_exists') {
    return version === null
      ? { requirementId: spec.id, result: 'fail', artifactVersion: null, detail: 'missing' }
      : { requirementId: spec.id, result: 'pass', artifactVersion: version };
  }
  if (spec.kind === 'changed' &&
    spec.originalVersion !== undefined &&
    version === spec.originalVersion) {
    return {
      requirementId: spec.id,
      result: 'fail',
      artifactVersion: version,
      detail: 'file is unchanged from turn start',
    };
  }

  let buffer: Buffer;
  try {
    buffer = await fs.readFile(target);
  } catch (error) {
    return {
      requirementId: spec.id,
      result: 'unknown',
      artifactVersion: version,
      detail: error instanceof Error ? error.message.slice(0, 120) : 'read failed',
    };
  }
  const extension = path.extname(spec.path).slice(1).toLowerCase();
  if (spec.kind === 'file_parses' || spec.kind === 'changed') {
    if (buffer.length === 0) {
      return {
        requirementId: spec.id,
        result: 'fail',
        artifactVersion: version,
        detail: 'file is empty',
      };
    }
    if (!magicOk(extension, buffer)) {
      return {
        requirementId: spec.id,
        result: 'fail',
        artifactVersion: version,
        detail: `invalid ${extension} signature`,
      };
    }
    if (TEXT_EXTENSIONS.has(extension)) {
      const problem = parseText(extension, buffer.toString('utf8'));
      if (problem !== null) {
        return {
          requirementId: spec.id,
          result: 'fail',
          artifactVersion: version,
          detail: problem,
        };
      }
    }
    return { requirementId: spec.id, result: 'pass', artifactVersion: version };
  }

  // file_contains
  const text = TEXT_EXTENSIONS.has(extension) || extension === ''
    ? buffer.toString('utf8')
    : buffer.toString('latin1');
  const missing = (spec.mustInclude ?? []).filter((needle) => !text.includes(needle));
  if (missing.length > 0) {
    return {
      requirementId: spec.id,
      result: 'fail',
      artifactVersion: version,
      detail: `missing: ${missing.slice(0, 6).join(', ')}`,
    };
  }
  return { requirementId: spec.id, result: 'pass', artifactVersion: version };
}

/** Fingerprint every existing source file, used for "do not modify" checks. */
export async function snapshotWorkspace(
  workspace: string,
  options: VerificationOptions & { readonly maxFiles: number },
  exclude: readonly string[] = [],
): Promise<readonly FileFingerprint[]> {
  const excluded = new Set(exclude.map((item) => item.replace(/^\.\//, '')));
  const results: FileFingerprint[] = [];
  async function walk(directory: string, relativeDir: string): Promise<void> {
    if (results.length >= options.maxFiles) return;
    let entries;
    try {
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (results.length >= options.maxFiles) return;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const relative = relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
      if (relativeDir.length === 0 && (entry.name === 'run_outputs' || entry.name === 'outputs')) {
        continue;
      }
      if (excluded.has(relative)) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative);
      } else if (entry.isFile()) {
        if (OUTPUT_LIKE.test(relative)) continue;
        const version = await fingerprintFile(absolute, options.artifactMaxBytes);
        if (version !== null) results.push({ path: relative, version });
      }
    }
  }
  await walk(workspace, '');
  return Object.freeze(results) as readonly FileFingerprint[];
}