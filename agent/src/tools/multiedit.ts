/** Sequential multi-edit with all-or-nothing validation before writing (dangerous). */

import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';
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
import { replaceUnique } from './edit.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    edits: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          oldString: { type: 'string' },
          newString: { type: 'string' },
        },
        required: ['oldString', 'newString'],
        additionalProperties: false,
      },
      minItems: 1,
    },
  },
  required: ['path', 'edits'],
  additionalProperties: false,
} as const;

interface MultiEdit {
  readonly path: string;
  readonly edits: readonly { readonly oldString: string; readonly newString: string }[];
}

let cached: Tool | null = null;

function parse(args: JsonValue): MultiEdit {
  const object = asObject(args, 'multiedit');
  ensureFields(object, 'multiedit', ['path', 'edits'], ['path', 'edits']);
  const target = stringField(object, 'multiedit', 'path', { nonBlank: true });
  const rawEdits = object.edits;
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', 'multiedit.edits must be a non-empty array');
  }
  const edits = rawEdits.map((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new KernelError('INVALID_TOOL_ARGS', `multiedit.edits[${index}] must be an object`);
    }
    ensureFields(raw as Record<string, JsonValue>, `multiedit.edits[${index}]`, ['oldString', 'newString'], ['oldString', 'newString']);
    return {
      oldString: stringField(raw as Record<string, JsonValue>, 'multiedit', 'oldString', { allowEmpty: false }),
      newString: stringField(raw as Record<string, JsonValue>, 'multiedit', 'newString', { allowEmpty: true }),
    };
  });
  return { path: target, edits };
}

export async function createMultieditTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./multiedit.txt', import.meta.url));
  cached = Object.freeze({
    name: 'multiedit',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parse(args);
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'multiedit canceled before execution');
      const mounts = context.mounts ?? [];
      const validated = await validateWritablePath(context.workspace, params.path, { mustExist: true }, mounts);
      const bytes = await readFileBytes(validated.candidate, MAX_EDIT_FILE_BYTES);
      let text = decodeUtf8Text(bytes, 'multiedit target');
      for (let index = 0; index < params.edits.length; index += 1) {
        if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'multiedit canceled');
        const edit = params.edits[index];
        try {
          text = replaceUnique(text, edit.oldString, edit.newString);
        } catch (error) {
          if (error instanceof KernelError) {
            throw new KernelError(error.code, `edit #${index + 1}: ${error.message}`);
          }
          throw error;
        }
      }
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'multiedit canceled before commit');
      await atomicWriteFile(validated.candidate, text, (validated.stat?.mode ?? 0o600) & 0o777);
      return `Applied ${params.edits.length} edits to ${displayPath(context.workspace, mounts, validated.candidate)}`;
    },
  });
  return cached;
}