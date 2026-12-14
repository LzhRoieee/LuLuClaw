/** Write a complete text file inside the workspace (dangerous). */

import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, stringField } from './args.ts';
import {
  MAX_WRITE_BYTES,
  atomicWriteFile,
  displayPath,
  ensureParentDirectories,
  validateWritablePath,
} from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    content: { type: 'string' },
  },
  required: ['path', 'content'],
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

function parse(args: JsonValue): { path: string; content: string } {
  const object = asObject(args, 'write');
  ensureFields(object, 'write', ['path', 'content'], ['path', 'content']);
  return {
    path: stringField(object, 'write', 'path', { nonBlank: true }),
    content: stringField(object, 'write', 'content', { allowEmpty: true }),
  };
}

export async function createWriteTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./write.txt', import.meta.url));
  cached = Object.freeze({
    name: 'write',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parse(args);
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'write canceled before execution');
      const bytes = Buffer.byteLength(params.content, 'utf8');
      if (bytes > MAX_WRITE_BYTES) {
        throw new KernelError('FILE_TOO_LARGE', `write content exceeds ${MAX_WRITE_BYTES} bytes`);
      }
      const mounts = context.mounts ?? [];
      const validated = await validateWritablePath(context.workspace, params.path, {}, mounts);
      await ensureParentDirectories(validated.candidate);
      const revalidated = await validateWritablePath(context.workspace, params.path, {}, mounts);
      const mode = revalidated.stat === null ? 0o600 : revalidated.stat.mode & 0o777;
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'write canceled before commit');
      const written = await atomicWriteFile(revalidated.candidate, params.content, mode);
      return `Wrote ${written} bytes to ${displayPath(context.workspace, mounts, revalidated.candidate)}`;
    },
  });
  return cached;
}