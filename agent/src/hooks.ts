/**
 * The only two extension points: synchronous tool selection at a step
 * boundary and an async permission ask bound to one call.
 */

import type {
  Hooks,
  ToolDescriptor,
} from './types.ts';
import { KernelError } from './types.ts';

export type { Hooks, PermissionRequest, ToolSelectionInput } from './types.ts';

function isThenable(value: unknown): boolean {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Run selectTools synchronously. No hook means "all tools in registry order".
 * The return value is only a list of names; tool metadata cannot be modified.
 */
export function selectToolDescriptors(
  hooks: Hooks | undefined,
  turn: number,
  step: number,
  tools: readonly ToolDescriptor[],
): readonly ToolDescriptor[] {
  if (hooks === undefined || hooks.selectTools === undefined) {
    return tools;
  }
  const byName = new Map<string, ToolDescriptor>();
  for (const tool of tools) byName.set(tool.name, tool);
  let selected: unknown;
  try {
    selected = hooks.selectTools({ turn, step, tools });
  } catch (error) {
    if (error instanceof KernelError && error.code === 'INVALID_HOOK_RESULT') throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('INVALID_HOOK_RESULT', `selectTools threw: ${detail}`);
  }
  if (isThenable(selected)) {
    // Never leave a rejected async hook result as an unhandled rejection.
    Promise.resolve(selected).catch(() => undefined);
    throw new KernelError('INVALID_HOOK_RESULT', 'selectTools must be synchronous');
  }
  if (!Array.isArray(selected)) {
    throw new KernelError('INVALID_HOOK_RESULT', 'selectTools must return an array of tool names');
  }
  const seen = new Set<string>();
  const result: ToolDescriptor[] = [];
  for (const name of selected) {
    if (typeof name !== 'string') {
      throw new KernelError('INVALID_HOOK_RESULT', 'selectTools returned a non-string tool name');
    }
    if (seen.has(name)) {
      throw new KernelError('INVALID_HOOK_RESULT', `selectTools returned a duplicate tool: ${name}`);
    }
    const descriptor = byName.get(name);
    if (descriptor === undefined) {
      throw new KernelError('INVALID_HOOK_RESULT', `selectTools returned an unknown tool: ${name}`);
    }
    seen.add(name);
    result.push(descriptor);
  }
  return Object.freeze(result) as readonly ToolDescriptor[];
}