/**
 * Pure queue transitions. No I/O, no model calls, no clock.
 */

import type { QueuedInput, QueueTarget } from './types.ts';
import { KernelError } from './types.ts';

export interface QueueState {
  readonly nextTurn: readonly QueuedInput[];
  readonly nextStep: readonly QueuedInput[];
}

export interface QueueRemoval {
  readonly state: QueueState;
  readonly removed: readonly QueuedInput[];
}

export function emptyQueueState(): QueueState {
  return Object.freeze({
    nextTurn: Object.freeze([]) as readonly QueuedInput[],
    nextStep: Object.freeze([]) as readonly QueuedInput[],
  });
}

export function targetQueue(state: QueueState, target: QueueTarget): readonly QueuedInput[] {
  return target === 'next-turn' ? state.nextTurn : state.nextStep;
}

export function appendQueuedInput(
  state: QueueState,
  target: QueueTarget,
  input: QueuedInput,
): QueueState {
  if (target !== 'next-turn' && target !== 'next-step') {
    throw new KernelError('INVALID_QUEUE_TARGET', `unknown queue target: ${String(target)}`);
  }
  if (typeof input.text !== 'string' || input.text.trim().length === 0) {
    throw new KernelError('INVALID_INPUT', 'queued input text must be a non-empty string');
  }
  const next = target === 'next-turn'
    ? [...state.nextTurn, input]
    : [...state.nextStep, input];
  return Object.freeze({
    nextTurn: Object.freeze(target === 'next-turn' ? next : [...state.nextTurn]) as readonly QueuedInput[],
    nextStep: Object.freeze(target === 'next-step' ? next : [...state.nextStep]) as readonly QueuedInput[],
  });
}

/**
 * Remove queued inputs by ID from one target. IDs not currently pending are
 * ignored; duplicate IDs are de-duplicated. Returned inputs preserve queue
 * order, not caller order.
 */
export function removeQueuedInputs(
  state: QueueState,
  target: QueueTarget,
  ids: readonly string[],
): QueueRemoval {
  if (target !== 'next-turn' && target !== 'next-step') {
    throw new KernelError('INVALID_QUEUE_TARGET', `unknown queue target: ${String(target)}`);
  }
  const wanted = new Set<string>();
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) {
      throw new KernelError('INVALID_INPUT_ID', 'queue input IDs must be non-empty strings');
    }
    wanted.add(id);
  }
  const current = targetQueue(state, target);
  const removed = current.filter((input) => wanted.has(input.id));
  if (removed.length === 0) {
    return { state, removed: Object.freeze([]) as readonly QueuedInput[] };
  }
  const kept = current.filter((input) => !wanted.has(input.id));
  const nextState = Object.freeze({
    nextTurn: Object.freeze(target === 'next-turn' ? kept : [...state.nextTurn]) as readonly QueuedInput[],
    nextStep: Object.freeze(target === 'next-step' ? kept : [...state.nextStep]) as readonly QueuedInput[],
  });
  return { state: nextState, removed: Object.freeze(removed) as readonly QueuedInput[] };
}

/** Atomically consume the head of next-turn. */
export function consumeTurnInput(
  state: QueueState,
): { readonly state: QueueState; readonly input: QueuedInput | null } {
  if (state.nextTurn.length === 0) {
    return { state, input: null };
  }
  const input = state.nextTurn[0];
  return {
    state: Object.freeze({
      nextTurn: Object.freeze(state.nextTurn.slice(1)) as readonly QueuedInput[],
      nextStep: Object.freeze([...state.nextStep]) as readonly QueuedInput[],
    }),
    input,
  };
}

/** Atomically consume the entire next-step queue in FIFO order. */
export function consumeStepInputs(
  state: QueueState,
): { readonly state: QueueState; readonly inputs: readonly QueuedInput[] } {
  const inputs = Object.freeze([...state.nextStep]) as readonly QueuedInput[];
  if (inputs.length === 0) {
    return { state, inputs };
  }
  return {
    state: Object.freeze({
      nextTurn: Object.freeze([...state.nextTurn]) as readonly QueuedInput[],
      nextStep: Object.freeze([]) as readonly QueuedInput[],
    }),
    inputs,
  };
}