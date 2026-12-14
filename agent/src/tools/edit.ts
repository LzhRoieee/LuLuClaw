/** Exact single-occurrence string replacement, atomic on disk (dangerous). */

import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, stringField } from './args.ts';
import {
  MAX_EDIT_FILE_BYTES,
  atomicWriteFile,
  decodeUtf8Text,
  displayPath,
  readFileBytes,
  validateWritablePath,
} from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    oldString: { type: 'string' },
    newString: { type: 'string' },
  },
  required: ['path', 'oldString', 'newString'],
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

export interface EditArgs {
  readonly path: string;
  readonly oldString: string;
  readonly newString: string;
}

export function parseEditArgs(args: JsonValue): EditArgs {
  const object = asObject(args, 'edit');
  ensureFields(object, 'edit', ['path', 'oldString', 'newString'], ['path', 'oldString', 'newString']);
  return {
    path: stringField(object, 'edit', 'path', { nonBlank: true }),
    oldString: stringField(object, 'edit', 'oldString', { allowEmpty: false }),
    newString: stringField(object, 'edit', 'newString', { allowEmpty: true }),
  };
}

export function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = 0;
  while (true) {
    const found = haystack.indexOf(needle, index);
    if (found < 0) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

export function replaceUnique(haystack: string, oldString: string, newString: string): string {
  const count = countOccurrences(haystack, oldString);
  if (count === 0) {
    throw new KernelError('EDIT_STRING_NOT_FOUND', 'oldString was not found (0 occurrences)');
  }
  if (count > 1) {
    throw new KernelError(
      'EDIT_STRING_NOT_UNIQUE',
      `oldString must occur exactly once (found ${count} occurrences)`,
    );
  }
  const index = haystack.indexOf(oldString);
  return haystack.slice(0, index) + newString + haystack.slice(index + oldString.length);
}

export async function createEditTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./edit.txt', import.meta.url));
  cached = Object.freeze({
    name: 'edit',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      parseEditArgs(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parseEditArgs(args);
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'edit canceled before execution');
      const mounts = context.mounts ?? [];
      const validated = await validateWritablePath(context.workspace, params.path, { mustExist: true }, mounts);
      const bytes = await readFileBytes(validated.candidate, MAX_EDIT_FILE_BYTES);
      const text = decodeUtf8Text(bytes, 'edit target');
      const next = replaceUnique(text, params.oldString, params.newString);
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'edit canceled before commit');
      await atomicWriteFile(validated.candidate, next, (validated.stat?.mode ?? 0o600) & 0o777);
      return `Edited ${displayPath(context.workspace, mounts, validated.candidate)} (1 replacement)`;
    },
  });
  return cached;
}