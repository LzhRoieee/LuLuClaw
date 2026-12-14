/**
 * Read a plain UTF-8 text file inside the workspace.
 *
 * Boundary checks: segment containment, no symlinked path components, final
 * open uses O_NOFOLLOW, only regular files, bounded size, strict UTF-8, NUL
 * rejected. This is a tool boundary, not an OS sandbox.
 */

import { promises as fs, constants as fsConstants } from 'node:fs';
import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError, isPlainObject, isPositiveSafeInteger } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { errnoCode, validateExistingFile } from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
  },
  required: ['path'],
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

export function validateReadFileArgs(args: JsonValue): { readonly path: string } {
  if (!isPlainObject(args)) {
    throw new KernelError('INVALID_TOOL_ARGS', 'read_file expects an object with a path field');
  }
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'path') {
    throw new KernelError('INVALID_TOOL_ARGS', 'read_file accepts exactly one field: path');
  }
  if (typeof args.path !== 'string' || args.path.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'read_file path must be a non-empty string');
  }
  if (args.path.includes('\u0000')) {
    throw new KernelError('INVALID_TOOL_ARGS', 'read_file path must not contain NUL');
  }
  return { path: args.path };
}

async function readText(context: ToolContext, inputPath: string): Promise<string> {
  if (context.signal.aborted) {
    throw new KernelError('TOOL_CANCELED', 'read_file canceled before execution');
  }
  const validated = await validateExistingFile(context.workspace, inputPath, 'read_file', context.mounts ?? []);
  const candidate = validated.candidate;
  const maxBytes = context.readFileMaxBytes;
  if (!isPositiveSafeInteger(maxBytes)) {
    throw new KernelError('INVALID_LIMIT', 'readFileMaxBytes must be a positive safe integer');
  }
  if (validated.stat.size > maxBytes) {
    throw new KernelError('FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let handle;
  try {
    handle = await fs.open(candidate, flags);
  } catch (error) {
    const code = errnoCode(error);
    if (code === 'ELOOP') throw new KernelError('SYMLINK_NOT_ALLOWED', 'symbolic links are not allowed');
    if (code === 'ENOENT') throw new KernelError('FILE_NOT_FOUND', 'file does not exist');
    if (code === 'EISDIR') throw new KernelError('NOT_REGULAR_FILE', 'path is a directory');
    throw new KernelError('FILE_NOT_FOUND', 'cannot open file');
  }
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
      if (context.signal.aborted) {
        throw new KernelError('TOOL_CANCELED', 'read_file canceled while reading');
      }
      const chunkSize = maxBytes + 1 - total;
      if (chunkSize <= 0) break;
      const result = await handle.read(buffer, total, chunkSize, total);
      if (result.bytesRead === 0) break;
      total += result.bytesRead;
    }
    if (total > maxBytes) {
      throw new KernelError('FILE_TOO_LARGE', `file exceeds ${maxBytes} bytes`);
    }
    if (context.signal.aborted) {
      throw new KernelError('TOOL_CANCELED', 'read_file canceled before returning');
    }
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, total));
    } catch {
      throw new KernelError('INVALID_UTF8', 'file is not valid UTF-8 text');
    }
    if (text.includes('\u0000')) {
      throw new KernelError('INVALID_UTF8', 'file contains NUL and is not supported text');
    }
    return text;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function createReadFileTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./read_file.txt', import.meta.url));
  cached = Object.freeze({
    name: 'read_file',
    description,
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      validateReadFileArgs(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const { path: inputPath } = validateReadFileArgs(args);
      return readText(context, inputPath);
    },
  });
  return cached;
}