/**
 * Adapt LocalMCP tool definitions into LuLuClaw kernel tools.
 *
 * Names are prefixed and sanitized so every bridged tool matches the kernel's
 * tool-name contract. Arguments are only checked for object shape here; the
 * LocalMCP server remains the source of truth for its JSON Schema.
 */

import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError, deepClone, isPlainObject } from '../types.ts';
import type {
  McpClient,
  McpContentBlock,
  McpToolCallResult,
  McpToolDefinition,
} from './client.ts';

const SAFE_MCP_TOOLS = new Set([
  'list_directory',
  'read_file',
  'search_files',
  'computer_status',
  'get_file_info',
]);

export const MCP_OUTPUT_MAX_BYTES = 64 * 1024;

export function isSafeMcpTool(name: string): boolean {
  return SAFE_MCP_TOOLS.has(name);
}

export function isMcpToolDangerous(name: string): boolean {
  return !isSafeMcpTool(name);
}

export function sanitizeMcpToolName(original: string, used: Set<string> = new Set()): string {
  const base = original.replace(/[^a-z0-9_]/g, '_');
  const body = base.length === 0 ? 'tool' : base;
  let candidate = `mcp_${body}`;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `mcp_${body}_${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

export function truncateMcpOutput(text: string): string {
  if (Buffer.byteLength(text, 'utf8') <= MCP_OUTPUT_MAX_BYTES) return text;
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const width = Buffer.byteLength(character, 'utf8');
    if (bytes + width > MCP_OUTPUT_MAX_BYTES) break;
    bytes += width;
    end += character.length;
  }
  return `${text.slice(0, end)}\n[truncated: output exceeded 64KB]`;
}

function formatMcpContent(content: readonly McpContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text') {
      if (typeof block.text === 'string') parts.push(block.text);
      continue;
    }
    if (block.type === 'image') {
      parts.push('[image]');
      continue;
    }
    if (block.type === 'resource') {
      parts.push('[resource]');
      continue;
    }
    parts.push(`[${block.type}]`);
  }
  return parts.join('\n');
}

export interface CreateMcpToolsOptions {
  /** Injectable for tests; defaults to client.callTool. */
  readonly callTool?: (
    name: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpToolCallResult>;
}

export function createMcpTools(
  client: McpClient,
  definitions: readonly McpToolDefinition[],
  options: CreateMcpToolsOptions = {},
): readonly Tool[] {
  const used = new Set<string>();
  const call = options.callTool ?? ((name, args, signal) => client.callTool(name, args, signal));
  const tools: Tool[] = [];
  for (const definition of definitions) {
    const name = sanitizeMcpToolName(definition.name, used);
    const originalName = definition.name;
    const dangerous = isMcpToolDangerous(originalName);
    const originalDescription = typeof definition.description === 'string'
      ? definition.description
      : '';
    const description = originalDescription.trim().length > 0
      ? `[LocalMCP] ${originalDescription}`
      : `[LocalMCP] ${originalName}`;
    const inputSchema = isPlainObject(definition.inputSchema)
      ? deepClone(definition.inputSchema) as { readonly [key: string]: JsonValue }
      : Object.freeze({ type: 'object', properties: {} }) as { readonly [key: string]: JsonValue };
    tools.push(Object.freeze({
      name,
      description,
      inputSchema,
      dangerous,
      validate(args: JsonValue): void {
        if (!isPlainObject(args)) {
          throw new KernelError('INVALID_TOOL_ARGS', `${name} expects a JSON object`);
        }
      },
      async execute(args: JsonValue, context: ToolContext): Promise<string> {
        if (!isPlainObject(args)) {
          throw new KernelError('INVALID_TOOL_ARGS', `${name} expects a JSON object`);
        }
        const result = await call(originalName, args, context.signal);
        const text = truncateMcpOutput(formatMcpContent(result.content));
        if (result.isError) {
          throw new KernelError('MCP_TOOL_ERROR', text.length > 0 ? text : 'LocalMCP tool returned an error');
        }
        return text;
      },
    }));
  }
  return Object.freeze(tools);
}