/** Glob files under the workspace using only Node (no ripgrep binary). */

import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, integerField, stringField } from './args.ts';
import { globToRegExp, walkScopedFiles } from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    pattern: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 1000 },
  },
  required: ['pattern'],
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

function parse(args: JsonValue): { pattern: string; limit: number } {
  const object = asObject(args, 'glob');
  ensureFields(object, 'glob', ['pattern', 'limit'], ['pattern']);
  const pattern = stringField(object, 'glob', 'pattern', { nonBlank: true });
  const limit = integerField(object, 'glob', 'limit', { fallback: 200, min: 1, max: 1000 });
  return { pattern, limit };
}

export async function createGlobTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./glob.txt', import.meta.url));
  cached = Object.freeze({
    name: 'glob',
    description,
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parse(args);
      const matcher = globToRegExp(params.pattern);
      const walked = await walkScopedFiles(context.workspace, context.mounts ?? [], {
        maxEntries: 50_000,
        signal: context.signal,
      });
      const matches: string[] = [];
      let truncated = walked.truncated;
      for (const file of walked.files) {
        if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'glob canceled');
        if (!matcher.test(file.relative)) continue;
        if (matches.length >= params.limit) {
          truncated = true;
          break;
        }
        matches.push(file.display);
      }
      matches.sort((left, right) => left.localeCompare(right));
      if (matches.length === 0) return 'No files found';
      const lines = [...matches];
      if (truncated) lines.push(`... [truncated: showing first ${params.limit} matches]`);
      return lines.join('\n');
    },
  });
  return cached;
}