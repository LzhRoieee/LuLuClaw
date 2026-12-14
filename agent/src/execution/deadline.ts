/**
 * One absolute turn deadline plus per-call abort timers.
 *
 * The kernel owns the deadline; every provider, tool and summary call gets the
 * smaller of its own cap and the time left before the exit reserve. Timers are
 * cleared as soon as a call settles; a late response can never restart work
 * because the turn has already reached a terminal state.
 */

import type { DeadlinePhase } from '../types.ts';
import type { ExecutionConfig } from './config.ts';

export type CallKind = 'model' | 'tool' | 'summary';

export interface CallSignal {
  readonly signal: AbortSignal;
  /** Null when the deadline stage or the cap is disabled. */
  readonly budgetMs: number | null;
  timedOut(): boolean;
  cleanup(): void;
}

export function createCallSignal(base: AbortSignal, budgetMs: number | null): CallSignal {
  if (budgetMs === null) {
    return {
      signal: base,
      budgetMs: null,
      timedOut: () => false,
      cleanup: () => undefined,
    };
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('execution deadline'));
  }, Math.max(0, budgetMs));
  // `unref` keeps a settled call from pinning the process for its timer.
  (timer as { unref?: () => void }).unref?.();
  const signal = AbortSignal.any([base, controller.signal]);
  return {
    signal,
    budgetMs,
    timedOut: () => timedOut,
    cleanup: () => clearTimeout(timer),
  };
}

export function phaseAt(
  config: ExecutionConfig,
  startedAt: number,
  now: number,
): DeadlinePhase {
  const budget = config.totalBudgetMs;
  if (budget === null) return 'normal';
  const elapsed = Math.max(0, now - startedAt);
  if (elapsed >= budget * config.phaseRatios.exit) return 'expired';
  if (elapsed >= budget * config.phaseRatios.stopWrites) return 'exit';
  if (elapsed >= budget * config.phaseRatios.wrapUp) return 'stop_writes';
  if (elapsed >= budget * config.phaseRatios.normal) return 'wrap_up';
  return 'normal';
}

export function remainingAt(config: ExecutionConfig, startedAt: number, now: number): number | null {
  const budget = config.totalBudgetMs;
  if (budget === null) return null;
  return Math.max(0, startedAt + budget - now);
}

/**
 * Time a call may use: min(kind cap, time left before the exit reserve).
 * Returns null when the deadline stage is disabled or both caps are absent.
 */
export function callBudgetMs(
  config: ExecutionConfig,
  startedAt: number,
  now: number,
  kind: CallKind,
): number | null {
  if (!config.deadlines) return null;
  const cap = kind === 'model'
    ? config.modelTimeoutMs
    : kind === 'tool'
      ? config.toolTimeoutMs
      : config.summaryTimeoutMs;
  const remaining = remainingAt(config, startedAt, now);
  if (cap === null && remaining === null) return null;
  if (cap === null) return remaining as number;
  if (remaining === null) return cap;
  return Math.min(cap, remaining);
}

export function phaseAllowsNewCalls(phase: DeadlinePhase): boolean {
  return phase !== 'exit' && phase !== 'expired';
}

export function phaseAllowsWrites(phase: DeadlinePhase): boolean {
  return phase === 'normal' || phase === 'wrap_up';
}