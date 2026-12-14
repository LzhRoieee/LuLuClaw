/** Small shared argument validators for built-in tools (no schema library). */

import type { JsonValue } from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';

export function asObject(args: JsonValue, tool: string): Record<string, JsonValue> {
  if (!isPlainObject(args)) {
    throw new KernelError('INVALID_TOOL_ARGS', `${tool} expects a JSON object`);
  }
  return args as Record<string, JsonValue>;
}

export function ensureFields(
  object: Record<string, JsonValue>,
  tool: string,
  allowed: readonly string[],
  required: readonly string[],
): void {
  const keys = Object.keys(object);
  for (const key of keys) {
    if (!allowed.includes(key)) {
      throw new KernelError('INVALID_TOOL_ARGS', `${tool} does not accept field: ${key}`);
    }
  }
  for (const key of required) {
    if (!(key in object)) {
      throw new KernelError('INVALID_TOOL_ARGS', `${tool} is missing field: ${key}`);
    }
  }
}

export function stringField(
  object: Record<string, JsonValue>,
  tool: string,
  key: string,
  options: { readonly allowEmpty?: boolean; readonly nonBlank?: boolean } = {},
): string {
  const value = object[key];
  if (typeof value !== 'string') {
    throw new KernelError('INVALID_TOOL_ARGS', `${tool}.${key} must be a string`);
  }
  if (options.allowEmpty !== true && value.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', `${tool}.${key} must not be empty`);
  }
  if (options.nonBlank === true && value.trim().length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', `${tool}.${key} must not be blank`);
  }
  return value;
}

export function optionalStringField(
  object: Record<string, JsonValue>,
  tool: string,
  key: string,
  options: { readonly allowEmpty?: boolean } = {},
): string | undefined {
  if (!(key in object) || object[key] === undefined) return undefined;
  return stringField(object, tool, key, options);
}

export function integerField(
  object: Record<string, JsonValue>,
  tool: string,
  key: string,
  options: { readonly fallback: number; readonly min: number; readonly max: number },
): number {
  if (!(key in object) || object[key] === undefined) return options.fallback;
  const value = object[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new KernelError('INVALID_TOOL_ARGS', `${tool}.${key} must be an integer`);
  }
  if (value < options.min || value > options.max) {
    throw new KernelError(
      'INVALID_TOOL_ARGS',
      `${tool}.${key} must be between ${options.min} and ${options.max}`,
    );
  }
  return value;
}

export function stringArrayField(
  object: Record<string, JsonValue>,
  tool: string,
  key: string,
): readonly string[] {
  const value = object[key];
  if (!Array.isArray(value) || value.length === 0) {
    throw new KernelError('INVALID_TOOL_ARGS', `${tool}.${key} must be a non-empty array`);
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) {
      throw new KernelError('INVALID_TOOL_ARGS', `${tool}.${key} entries must be strings`);
    }
    result.push(item);
  }
  return result;
}