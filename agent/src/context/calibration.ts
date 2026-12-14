/**
 * Token-estimate calibration.
 *
 * Providers report actual input usage. We keep a bounded multiplicative
 * factor: 1 means the estimate is trusted; above 1 means we undercounted.
 * Updates are exponential moving averages so one odd request cannot swing
 * the budget, and the factor is clamped to [0.5, 2].
 */

import type { ModelUsage } from '../types.ts';

export const MIN_CALIBRATION = 0.5;
export const MAX_CALIBRATION = 2;
const SMOOTHING = 0.3;

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(MAX_CALIBRATION, Math.max(MIN_CALIBRATION, value));
}

export class TokenCalibrator {
  #factor: number;

  constructor(seed = 1) {
    this.#factor = clamp(seed);
  }

  get factor(): number {
    return this.#factor;
  }

  /**
   * `estimated` is the raw (uncalibrated) estimate for the request that
   * produced `usage`. A missing or zero usage leaves the factor unchanged.
   */
  observe(estimated: number, usage: ModelUsage | undefined): void {
    if (usage === undefined || usage.inputTokens === undefined) return;
    if (!Number.isSafeInteger(usage.inputTokens) || usage.inputTokens <= 0) return;
    if (!Number.isFinite(estimated) || estimated <= 0) return;
    const ratio = clamp(usage.inputTokens / estimated);
    this.#factor = clamp(this.#factor * (1 - SMOOTHING) + ratio * SMOOTHING);
  }
}