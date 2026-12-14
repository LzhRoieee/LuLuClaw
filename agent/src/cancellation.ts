/**
 * Independent turn/step abort controllers with one-way turn -> step
 * propagation, immediate abort, first-cause-wins and listener cleanup.
 *
 * The manager never touches queues or session history.
 */

import type { CancelCause } from './types.ts';
import { KernelError } from './types.ts';

interface TurnActivity {
  readonly number: number;
  readonly controller: AbortController;
  cause: CancelCause | null;
}

interface StepActivity {
  readonly turn: number;
  readonly number: number;
  readonly controller: AbortController;
  cause: CancelCause | null;
  detach: () => void;
}

export interface CanceledTarget {
  readonly turn: number;
  readonly step: number | null;
}

export interface StepCanceledTarget {
  readonly turn: number;
  readonly step: number;
}

export function validateCause(cause: CancelCause, scope: 'turn' | 'step'): CancelCause {
  if (cause === null || typeof cause !== 'object') {
    throw new KernelError('INVALID_CANCEL_CAUSE', 'cancel cause must be an object');
  }
  if (cause.kind !== 'user' && cause.kind !== 'shutdown' && cause.kind !== 'superseded') {
    throw new KernelError('INVALID_CANCEL_CAUSE', `unknown cancel cause kind: ${String(cause.kind)}`);
  }
  if (typeof cause.message !== 'string') {
    throw new KernelError('INVALID_CANCEL_CAUSE', 'cancel cause message must be a string');
  }
  if (scope === 'step' && cause.kind === 'shutdown') {
    throw new KernelError(
      'INVALID_CANCEL_CAUSE',
      'shutdown cancellation is only valid for a whole turn, not a single step',
    );
  }
  return Object.freeze({ kind: cause.kind, message: cause.message });
}

export class ActivityCancellation {
  #turn: TurnActivity | null = null;
  #step: StepActivity | null = null;

  get activeTurn(): number | null {
    return this.#turn === null ? null : this.#turn.number;
  }

  get activeStep(): number | null {
    return this.#step === null ? null : this.#step.number;
  }

  get turnCause(): CancelCause | null {
    return this.#turn === null ? null : this.#turn.cause;
  }

  get stepCause(): CancelCause | null {
    if (this.#step !== null && this.#step.cause !== null) return this.#step.cause;
    return this.#turn === null ? null : this.#turn.cause;
  }

  beginTurn(turn: number): AbortSignal {
    if (this.#turn !== null) {
      throw new KernelError('INVALID_AGENT_STATE', 'a turn is already active');
    }
    const controller = new AbortController();
    this.#turn = { number: turn, controller, cause: null };
    return controller.signal;
  }

  /**
   * Create a fresh step controller linked to the current turn signal. The
   * forwarding listener is removed when the step ends.
   */
  beginStep(turn: number, step: number): AbortSignal {
    if (this.#turn === null || this.#turn.number !== turn) {
      throw new KernelError('INVALID_AGENT_STATE', 'cannot start a step without its turn');
    }
    if (this.#step !== null) {
      throw new KernelError('INVALID_AGENT_STATE', 'a step is already active');
    }
    if (this.#turn.controller.signal.aborted) {
      throw new KernelError('INVALID_AGENT_STATE', 'cannot start a step for a canceled turn');
    }
    const controller = new AbortController();
    const turnActivity = this.#turn;
    const turnSignal = turnActivity.controller.signal;
    const onAbort = (): void => {
      if (controller.signal.aborted) return;
      const cause = turnActivity.cause;
      if (cause !== null) {
        const activity = this.#step;
        if (activity !== null && activity.controller === controller && activity.cause === null) {
          activity.cause = cause;
        }
        controller.abort(cause);
      } else {
        controller.abort(new Error('turn canceled'));
      }
    };
    if (turnSignal.aborted) onAbort();
    else turnSignal.addEventListener('abort', onAbort, { once: true });
    this.#step = {
      turn: turnActivity.number,
      number: step,
      controller,
      cause: null,
      detach: () => turnSignal.removeEventListener('abort', onAbort),
    };
    return controller.signal;
  }

  endStep(): void {
    if (this.#step === null) return;
    this.#step.detach();
    this.#step = null;
  }

  endTurn(): void {
    this.endStep();
    this.#turn = null;
  }

  /** Abort immediately and return the ids captured at entry. */
  cancelTurn(cause: CancelCause): CanceledTarget | null {
    const turn = this.#turn;
    if (turn === null || turn.cause !== null) return null;
    turn.cause = cause;
    turn.controller.abort(cause);
    const step = this.#step;
    return { turn: turn.number, step: step === null ? null : step.number };
  }

  cancelStep(cause: CancelCause): StepCanceledTarget | null {
    const step = this.#step;
    if (step === null || step.cause !== null) return null;
    step.cause = cause;
    step.controller.abort(cause);
    return { turn: step.turn, step: step.number };
  }
}

/**
 * Await a promise but stop waiting as soon as the signal aborts. The original
 * promise always has a rejection handler attached so a late rejection cannot
 * become an unhandled rejection.
 */
export type RacedResult<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'canceled' };

export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<RacedResult<T>> {
  if (signal.aborted) {
    promise.then(
      () => undefined,
      () => undefined,
    );
    return Promise.resolve({ kind: 'canceled' });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: RacedResult<T>): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const onAbort = (): void => finish({ kind: 'canceled' });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish({ kind: 'value', value }),
      (error) => finish({ kind: 'error', error }),
    );
  });
}