/**
 * Coarse token estimator.
 *
 * This is deliberately approximate. It is not a tokenizer and does not import
 * one: ratios below are stable enough for budget decisions and tests, and the
 * estimate is calibrated from provider-reported usage when available.
 *
 *   ASCII / Latin characters   4 chars  ~= 1 token
 *   CJK and other non-ASCII    1.5 chars ~= 1 token
 *
 * Message and tool-definition wrapper costs are separate constants so a
 * provider format change can be tuned in one place.
 */

import type { ModelMessage, ToolDescriptor } from '../types.ts';

export const MESSAGE_OVERHEAD_TOKENS = 4;
export const TOOL_DEFINITION_OVERHEAD_TOKENS = 12;

/** Estimate one string. Empty strings cost nothing. */
export function estimateTextTokens(text: string): number {
  if (text.length === 0) return 0;
  let ascii = 0;
  let wide = 0;
  for (const char of text) {
    const code = char.codePointAt(0) as number;
    // Fast path: printable ASCII plus LF/TAB.
    if (code <= 0x7f) ascii += 1;
    else wide += 1;
  }
  return Math.ceil(ascii / 4 + wide / 1.5);
}

/** Estimate a JSON value by serializing it first. */
export function estimateJsonTokens(value: unknown): number {
  let json: string;
  try {
    json = JSON.stringify(value) ?? '';
  } catch {
    json = String(value);
  }
  return estimateTextTokens(json);
}

export function estimateMessageTokens(message: ModelMessage): number {
  if (message.role === 'assistant') {
    let tokens = MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.text);
    for (const call of message.calls) {
      tokens += 8 + estimateTextTokens(call.name) + estimateJsonTokens(call.args);
    }
    return tokens;
  }
  if (message.role === 'tool') {
    return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.text) + 4;
  }
  return MESSAGE_OVERHEAD_TOKENS + estimateTextTokens(message.text);
}

export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const message of messages) total += estimateMessageTokens(message);
  return total;
}

export function estimateToolTokens(tool: ToolDescriptor): number {
  return TOOL_DEFINITION_OVERHEAD_TOKENS +
    estimateTextTokens(tool.name) +
    estimateTextTokens(tool.description) +
    estimateJsonTokens(tool.inputSchema);
}

export function estimateToolsTokens(tools: readonly ToolDescriptor[]): number {
  let total = 0;
  for (const tool of tools) total += estimateToolTokens(tool);
  return total;
}

/** Full request estimate: messages plus tool definitions. */
export function estimateRequestTokens(
  messages: readonly ModelMessage[],
  tools: readonly ToolDescriptor[],
): number {
  return estimateMessagesTokens(messages) + estimateToolsTokens(tools);
}

/**
 * Apply a provider-observed calibration factor. The factor is the ratio of
 * actual input tokens to the estimate; a value above 1 means we undercounted.
 */
export function calibrateTokens(tokens: number, factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return tokens;
  return Math.ceil(tokens * factor);
}