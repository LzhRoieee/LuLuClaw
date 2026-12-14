/**
 * Provider contract helpers. A provider performs exactly one generation per
 * step; it never executes tools or drives the loop.
 */

import type {
  JsonValue,
  ModelResponse,
  Provider,
  ToolCall,
} from '../types.ts';
import {
  KernelError,
  deepClone,
  deepFreeze,
  isPlainObject,
} from '../types.ts';

export type {
  ModelMessage,
  ModelRequest,
  ModelResponse,
  Provider,
  ToolCall,
} from '../types.ts';

function assertJsonValue(value: unknown, label: string, seen = new Set<unknown>()): asserts value {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `${label} contains a non-finite number`);
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new KernelError('INVALID_MODEL_RESPONSE', `${label} is not a JSON value`);
  }
  if (seen.has(value)) {
    throw new KernelError('INVALID_MODEL_RESPONSE', `${label} contains a cycle`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, label, seen);
  } else {
    if (!isPlainObject(value)) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `${label} is not a JSON object`);
    }
    for (const key of Object.keys(value)) {
      assertJsonValue((value as Record<string, unknown>)[key], label, seen);
    }
  }
  seen.delete(value);
}

/**
 * Validate a raw provider response before any part of it can become an event.
 * Empty text with no calls is invalid; text may be empty when calls exist.
 */
export function normalizeModelResponse(value: unknown): ModelResponse {
  if (!isPlainObject(value)) {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'provider response must be an object');
  }
  if (typeof value.text !== 'string') {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'provider response text must be a string');
  }
  if (!Array.isArray(value.calls)) {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'provider response calls must be an array');
  }
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'truncated must be a boolean');
  }
  if (value.rawStopReason !== undefined && typeof value.rawStopReason !== 'string') {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'rawStopReason must be a string');
  }
  if (value.stopReason !== undefined && typeof value.stopReason !== 'string') {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'stopReason must be a string');
  }
  const truncated = value.truncated === true;
  if (value.calls.length === 0 && value.text.length === 0 && !truncated) {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'empty response must contain non-empty text');
  }
  const calls: ToolCall[] = value.calls.map((raw, index) => {
    if (!isPlainObject(raw)) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `calls[${index}] must be an object`);
    }
    const keys = Object.keys(raw);
    if (
      keys.length !== 3 ||
      !keys.includes('id') ||
      !keys.includes('name') ||
      !keys.includes('args')
    ) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `calls[${index}] has an invalid shape`);
    }
    if (typeof raw.id !== 'string' || raw.id.length === 0) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `calls[${index}].id must be a non-empty string`);
    }
    if (typeof raw.name !== 'string' || raw.name.length === 0) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `calls[${index}].name must be a non-empty string`);
    }
    assertJsonValue(raw.args, `calls[${index}].args`);
    return deepFreeze({
      id: raw.id,
      name: raw.name,
      args: deepClone(raw.args) as JsonValue,
    });
  });
  let usage: { readonly inputTokens?: number; readonly outputTokens?: number } | undefined;
  if (value.usage !== undefined) {
    if (!isPlainObject(value.usage)) {
      throw new KernelError('INVALID_MODEL_RESPONSE', 'usage must be an object');
    }
    const rawUsage = value.usage;
    const readUsage = (key: string): number | undefined => {
      const raw = rawUsage[key];
      if (raw === undefined) return undefined;
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) {
        throw new KernelError('INVALID_MODEL_RESPONSE', `usage.${key} must be a non-negative integer`);
      }
      return raw;
    };
    const inputTokens = readUsage('inputTokens');
    const outputTokens = readUsage('outputTokens');
    if (inputTokens === undefined && outputTokens === undefined) {
      throw new KernelError('INVALID_MODEL_RESPONSE', 'usage must include inputTokens or outputTokens');
    }
    usage = Object.freeze({
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
    });
  }
  return deepFreeze({
    text: value.text,
    calls: Object.freeze(calls) as readonly ToolCall[],
    ...(usage === undefined ? {} : { usage }),
    ...(value.rawStopReason === undefined ? {} : { rawStopReason: value.rawStopReason as string }),
    ...(value.stopReason === undefined ? {} : { stopReason: value.stopReason as string }),
    ...(truncated ? { truncated: true } : {}),
  });
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof KernelError) return error.code === 'TOOL_CANCELED';
  return (
    error instanceof Error &&
    (error.name === 'AbortError' || (error as { code?: string }).code === 'ABORT_ERR')
  );
}

export type { Provider as AgentProvider };