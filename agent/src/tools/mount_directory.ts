/** Mount an allowlisted host directory into the current session. */

import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, stringField } from './args.ts';
import { resolveMountPath } from '../mounts.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
  },
  required: ['path'],
  additionalProperties: false,
} as const;

function parse(args: JsonValue): { readonly path: string } {
  const object = asObject(args, 'mount_directory');
  ensureFields(object, 'mount_directory', ['path'], ['path']);
  return { path: stringField(object, 'mount_directory', 'path', { nonBlank: true }) };
}

export async function createMountDirectoryTool(
  roots: readonly string[],
): Promise<Tool> {
  const description = await loadToolDescription(new URL('./mount_directory.txt', import.meta.url));
  return Object.freeze({
    name: 'mount_directory',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const { path: inputPath } = parse(args);
      if (context.signal.aborted) {
        throw new KernelError('TOOL_CANCELED', 'mount_directory canceled before execution');
      }
      const real = await resolveMountPath(roots, inputPath);
      if ((context.mounts ?? []).includes(real)) {
        return `Already mounted: ${real}`;
      }
      if (context.addMount === undefined) {
        throw new KernelError('MOUNT_UNAVAILABLE', 'mounting is not available in this session');
      }
      const added = await context.addMount(real);
      return added ? `Mounted ${real}` : `Already mounted: ${real}`;
    },
  });
}