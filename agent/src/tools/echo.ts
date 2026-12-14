/**
 * Minimal built-in tool: echo a string. No I/O beyond its own argument.
 */

import type { JsonValue, Tool } from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';
import { loadToolDescription } from './registry.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string' },
  },
  required: ['text'],
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

export function validateEchoArgs(args: JsonValue): { readonly text: string } {
  if (!isPlainObject(args)) {
    throw new KernelError('INVALID_TOOL_ARGS', 'echo expects an object with a text field');
  }
  const keys = Object.keys(args);
  if (keys.length !== 1 || keys[0] !== 'text') {
    throw new KernelError('INVALID_TOOL_ARGS', 'echo accepts exactly one field: text');
  }
  if (typeof args.text !== 'string') {
    throw new KernelError('INVALID_TOOL_ARGS', 'echo text must be a string');
  }
  return { text: args.text };
}

export async function createEchoTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./echo.txt', import.meta.url));
  cached = Object.freeze({
    name: 'echo',
    description,
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      validateEchoArgs(args);
    },
    async execute(args: JsonValue, context): Promise<string> {
      const { text } = validateEchoArgs(args);
      if (context.signal.aborted) {
        throw new KernelError('TOOL_CANCELED', 'echo canceled before execution');
      }
      if (context.signal.aborted) {
        throw new KernelError('TOOL_CANCELED', 'echo canceled after execution');
      }
      return text;
    },
  });
  return cached;
}