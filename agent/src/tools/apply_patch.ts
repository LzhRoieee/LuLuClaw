/**
 * Minimal standard unified-diff patch application for workspace files
 * (dangerous). Supports update hunks and simple new files; deletes, renames,
 * binary patches and quoted paths are intentionally unsupported.
 */

import path from 'node:path';
import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, stringField } from './args.ts';
import {
  MAX_EDIT_FILE_BYTES,
  atomicWriteFile,
  decodeUtf8Text,
  displayPath,
  ensureParentDirectories,
  readFileBytes,
  validateWritablePath,
} from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    patch: { type: 'string' },
  },
  required: ['patch'],
  additionalProperties: false,
} as const;

interface Hunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly lines: readonly string[];
}

interface PatchSection {
  readonly oldPath: string;
  readonly newPath: string;
  readonly hunks: readonly Hunk[];
}

let cached: Tool | null = null;

function parseHeaderPath(raw: string): string {
  const withoutTimestamp = raw.split('\t')[0].trim();
  if (withoutTimestamp === '/dev/null') return '/dev/null';
  if (withoutTimestamp.startsWith('"') || withoutTimestamp.endsWith('"')) {
    throw new KernelError('PATCH_PARSE_ERROR', 'quoted paths are not supported');
  }
  return withoutTimestamp.replace(/^[ab]\//, '');
}

function parseHunkHeader(line: string): { oldStart: number; oldCount: number; newStart: number; newCount: number } {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
  if (match === null) {
    throw new KernelError('PATCH_PARSE_ERROR', `invalid hunk header: ${line}`);
  }
  return {
    oldStart: Number(match[1]),
    oldCount: match[2] === undefined ? 1 : Number(match[2]),
    newStart: Number(match[3]),
    newCount: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function parseSections(patch: string): PatchSection[] {
  const lines = patch.split('\n').map((line) => line.replace(/\r$/, ''));
  const sections: PatchSection[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.length === 0 || line.startsWith('diff --git ') || line.startsWith('index ')) {
      index += 1;
      continue;
    }
    if (!line.startsWith('--- ')) {
      throw new KernelError('PATCH_PARSE_ERROR', `expected --- header, got: ${line}`);
    }
    const oldPath = parseHeaderPath(line.slice(4));
    index += 1;
    if (index >= lines.length || !lines[index].startsWith('+++ ')) {
      throw new KernelError('PATCH_PARSE_ERROR', 'missing +++ header');
    }
    const newPath = parseHeaderPath(lines[index].slice(4));
    index += 1;
    const hunks: Hunk[] = [];
    while (index < lines.length) {
      const current = lines[index];
      if (current.length === 0) {
        index += 1;
        continue;
      }
      if (current.startsWith('--- ') && index + 1 < lines.length && lines[index + 1].startsWith('+++ ')) {
        break;
      }
      if (!current.startsWith('@@ ')) {
        throw new KernelError('PATCH_PARSE_ERROR', `expected hunk header, got: ${current}`);
      }
      const header = parseHunkHeader(current);
      index += 1;
      const hunkLines: string[] = [];
      let oldSeen = 0;
      let newSeen = 0;
      while (oldSeen < header.oldCount || newSeen < header.newCount) {
        if (index >= lines.length) {
          throw new KernelError('PATCH_PARSE_ERROR', 'unexpected end of patch inside hunk');
        }
        const hunkLine = lines[index];
        if (hunkLine.startsWith('\\')) {
          index += 1;
          continue;
        }
        const marker = hunkLine.length === 0 ? ' ' : hunkLine[0];
        if (marker === ' ') {
          oldSeen += 1;
          newSeen += 1;
        } else if (marker === '-') {
          oldSeen += 1;
        } else if (marker === '+') {
          newSeen += 1;
        } else {
          throw new KernelError('PATCH_PARSE_ERROR', `invalid hunk line: ${hunkLine}`);
        }
        if (oldSeen > header.oldCount || newSeen > header.newCount) {
          throw new KernelError('PATCH_PARSE_ERROR', 'hunk line counts exceed header');
        }
        hunkLines.push(hunkLine);
        index += 1;
      }
      // Consume trailing "no newline" markers.
      while (index < lines.length && lines[index].startsWith('\\')) index += 1;
      hunks.push({ ...header, lines: hunkLines });
    }
    if (hunks.length === 0) {
      throw new KernelError('PATCH_PARSE_ERROR', `patch for ${newPath} has no hunks`);
    }
    sections.push({ oldPath, newPath, hunks });
  }
  if (sections.length === 0) {
    throw new KernelError('PATCH_PARSE_ERROR', 'patch contains no file sections');
  }
  return sections;
}

function contentLines(content: string): { lines: string[]; trailingNewline: boolean } {
  if (content.length === 0) return { lines: [], trailingNewline: false };
  const trailingNewline = content.endsWith('\n');
  const lines = content.split('\n');
  if (trailingNewline) lines.pop();
  return { lines, trailingNewline };
}

function applyHunks(original: string, hunks: readonly Hunk[], addedFile: boolean): string {
  const parsed = contentLines(original);
  let output: string[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const line of hunk.lines) {
      const marker = line.length === 0 ? ' ' : line[0];
      const content = line.slice(1);
      if (marker === ' ' || marker === '-') oldLines.push(content);
      if (marker === ' ' || marker === '+') newLines.push(content);
    }
    if (oldLines.length !== hunk.oldCount || newLines.length !== hunk.newCount) {
      throw new KernelError('PATCH_PARSE_ERROR', 'hunk line counts do not match header');
    }
    const start = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    if (start < cursor) {
      throw new KernelError('PATCH_CONFLICT', 'hunks overlap or are out of order');
    }
    output = output.concat(parsed.lines.slice(cursor, start));
    const actual = parsed.lines.slice(start, start + oldLines.length);
    if (actual.length !== oldLines.length || actual.some((line, idx) => line !== oldLines[idx])) {
      throw new KernelError('PATCH_CONFLICT', `hunk at line ${hunk.oldStart} does not match the file`);
    }
    output = output.concat(newLines);
    cursor = start + oldLines.length;
  }
  output = output.concat(parsed.lines.slice(cursor));
  const trailingNewline = addedFile ? true : parsed.trailingNewline;
  return output.join('\n') + (trailingNewline ? '\n' : '');
}

interface PlannedFile {
  readonly path: string;
  readonly content: string;
  readonly exists: boolean;
  readonly mode: number;
}

async function planPatch(context: ToolContext, sections: readonly PatchSection[]): Promise<PlannedFile[]> {
  const planned: PlannedFile[] = [];
  const seen = new Set<string>();
  for (const section of sections) {
    if (section.newPath === '/dev/null') {
      throw new KernelError('PATCH_UNSUPPORTED', 'file deletion is not supported');
    }
    const addedFile = section.oldPath === '/dev/null';
    const validated = await validateWritablePath(context.workspace, section.newPath, {
      mustExist: !addedFile,
    }, context.mounts ?? []);
    if (seen.has(validated.candidate)) {
      throw new KernelError('PATCH_PARSE_ERROR', `file appears twice in patch: ${section.newPath}`);
    }
    seen.add(validated.candidate);
    if (validated.exists && addedFile) {
      throw new KernelError('PATCH_CONFLICT', `file already exists and cannot be added: ${section.newPath}`);
    }
    let original = '';
    let mode = 0o600;
    if (validated.exists && validated.stat !== null) {
      mode = validated.stat.mode & 0o777;
      const bytes = await readFileBytes(validated.candidate, MAX_EDIT_FILE_BYTES);
      original = decodeUtf8Text(bytes, 'patch target');
    }
    planned.push({
      path: validated.candidate,
      content: applyHunks(original, section.hunks, addedFile),
      exists: validated.exists,
      mode,
    });
  }
  return planned;
}

export async function createApplyPatchTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./apply_patch.txt', import.meta.url));
  cached = Object.freeze({
    name: 'apply_patch',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      const object = asObject(args, 'apply_patch');
      ensureFields(object, 'apply_patch', ['patch'], ['patch']);
      stringField(object, 'apply_patch', 'patch', { nonBlank: true });
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const object = asObject(args, 'apply_patch');
      ensureFields(object, 'apply_patch', ['patch'], ['patch']);
      const patch = stringField(object, 'apply_patch', 'patch', { nonBlank: true });
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'apply_patch canceled');
      const sections = parseSections(patch);
      const planned = await planPatch(context, sections);
      for (const file of planned) {
        if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'apply_patch canceled before commit');
        await ensureParentDirectories(file.path);
        await atomicWriteFile(file.path, file.content, file.mode);
      }
      return `Applied patch to ${planned.length} file(s): ${planned
        .map((file) => displayPath(context.workspace, context.mounts ?? [], file.path))
        .join(', ')}`;
    },
  });
  return cached;
}