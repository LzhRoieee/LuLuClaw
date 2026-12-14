/** Regex content search under the workspace (Node-only, no ripgrep). */

import { promises as fs } from 'node:fs';
import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, integerField, optionalStringField, stringField } from './args.ts';
import {
  MAX_GREP_FILE_BYTES,
  globToRegExp,
  walkScopedFiles,
} from './paths.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    pattern: { type: 'string' },
    include: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
  },
  required: ['pattern'],
  additionalProperties: false,
} as const;

const MAX_LINE_LENGTH = 500;
let cached: Tool | null = null;

function parse(args: JsonValue): { pattern: RegExp; include: RegExp | null; limit: number } {
  const object = asObject(args, 'grep');
  ensureFields(object, 'grep', ['pattern', 'include', 'limit'], ['pattern']);
  const patternText = stringField(object, 'grep', 'pattern', { nonBlank: true });
  let pattern: RegExp;
  try {
    pattern = new RegExp(patternText);
  } catch {
    throw new KernelError('INVALID_TOOL_ARGS', 'grep.pattern is not a valid regular expression');
  }
  const includeText = optionalStringField(object, 'grep', 'include', { allowEmpty: false });
  const include = includeText === undefined ? null : globToRegExp(includeText);
  const limit = integerField(object, 'grep', 'limit', { fallback: 100, min: 1, max: 500 });
  return { pattern, include, limit };
}

async function fileText(candidate: string): Promise<string | null> {
  let stat;
  try {
    stat = await fs.stat(candidate);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) return null;
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(candidate);
  } catch {
    return null;
  }
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export async function createGrepTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./grep.txt', import.meta.url));
  cached = Object.freeze({
    name: 'grep',
    description,
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parse(args);
      const walked = await walkScopedFiles(context.workspace, context.mounts ?? [], {
        maxEntries: 50_000,
        signal: context.signal,
      });
      const matches: string[] = [];
      let truncated = walked.truncated;
      for (const file of walked.files) {
        if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'grep canceled');
        if (params.include !== null && !params.include.test(file.relative)) continue;
        const text = await fileText(file.absolute);
        if (text === null) continue;
        const lines = text.split(/\r?\n/);
        for (let index = 0; index < lines.length; index += 1) {
          if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'grep canceled');
          const line = lines[index];
          if (!params.pattern.test(line)) continue;
          if (matches.length >= params.limit) {
            truncated = true;
            break;
          }
          const display = line.length > MAX_LINE_LENGTH ? `${line.slice(0, MAX_LINE_LENGTH)}...` : line;
          matches.push(`${file.display}:${index + 1}:${display}`);
        }
        if (truncated) break;
      }
      if (matches.length === 0) return 'No matches found';
      const output = [...matches];
      if (truncated) output.push(`... [truncated: showing first ${params.limit} matches]`);
      return output.join('\n');
    },
  });
  return cached;
}