/** List workspace directory entries (read-only). */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, integerField, optionalStringField } from './args.ts';
import { IGNORED_DIRS, displayPath, validateDirectory } from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    depth: { type: 'integer', minimum: 1, maximum: 10 },
    limit: { type: 'integer', minimum: 1, maximum: 1000 },
  },
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

function parse(args: JsonValue): { path: string; depth: number; limit: number } {
  const object = asObject(args, 'ls');
  ensureFields(object, 'ls', ['path', 'depth', 'limit'], []);
  return {
    path: optionalStringField(object, 'ls', 'path') ?? '.',
    depth: integerField(object, 'ls', 'depth', { fallback: 1, min: 1, max: 10 }),
    limit: integerField(object, 'ls', 'limit', { fallback: 200, min: 1, max: 1000 }),
  };
}

interface EntryLine {
  readonly type: 'dir' | 'file' | 'link';
  readonly relative: string;
  readonly depth: number;
}

export async function createLsTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./ls.txt', import.meta.url));
  cached = Object.freeze({
    name: 'ls',
    description,
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parse(args);
      const mounts = context.mounts ?? [];
      const root = await validateDirectory(context.workspace, params.path, mounts);
      const collected: EntryLine[] = [];
      let truncated = false;

      async function visit(directory: string, depth: number): Promise<void> {
        if (truncated) return;
        if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'ls canceled');
        let entries;
        try {
          entries = await fs.readdir(directory, { withFileTypes: true });
        } catch {
          return;
        }
        entries.sort((left, right) => {
          const leftDir = left.isDirectory() ? 0 : 1;
          const rightDir = right.isDirectory() ? 0 : 1;
          return leftDir - rightDir || left.name.localeCompare(right.name);
        });
        for (const entry of entries) {
          if (truncated) return;
          if (entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
          const full = path.join(directory, entry.name);
          const relative = displayPath(context.workspace, mounts, full);
          const type: EntryLine['type'] = entry.isDirectory()
            ? 'dir'
            : entry.isSymbolicLink()
              ? 'link'
              : 'file';
          if (collected.length >= params.limit) {
            truncated = true;
            return;
          }
          collected.push({ type, relative, depth });
          if (entry.isDirectory() && depth < params.depth) {
            await visit(full, depth + 1);
          }
        }
      }

      await visit(root, 1);
      if (collected.length === 0) return `No entries in ${params.path}`;
      const lines = collected.map((entry) => `${entry.type} ${entry.relative}`);
      if (truncated) {
        lines.push(`... [truncated: showing first ${params.limit} entries]`);
      }
      return lines.join('\n');
    },
  });
  return cached;
}