/**
 * Context budget thresholds and configuration.
 *
 * Defaults follow the context-management design:
 *   total window 128k, reserved output 16k, safety margin 8k -> B = 104k
 *   trigger at 80% B, target at 60% B.
 *
 * Operators can mirror these values in config/context.json; the loader merges
 * a partial file over the defaults. The kernel itself stays pure: tests and
 * embedders pass a partial config through AgentOptions.
 */

import { promises as fs } from 'node:fs';
import { KernelError, isPlainObject } from '../types.ts';

export const CONTEXT_STRATEGY_VERSION = 'ctx-v1';
export const SUMMARIZER_CONFIG_VERSION = 'summarizer-v1';

export interface ContextConfig {
  /** Model total context window. */
  readonly totalWindow: number;
  /** Tokens reserved for this step's output (includes reasoning overhead). */
  readonly reservedOutput: number;
  /** Estimation safety margin. */
  readonly safetyMargin: number;
  /** Optional provider input cap; min() with totalWindow - reserved - margin. */
  readonly inputLimit: number | null;
  /** Assemble summarised/previewed context when estimate reaches this ratio. */
  readonly triggerRatio: number;
  /** Compaction aims at this ratio. */
  readonly targetRatio: number;
  /** Complete assistant/tool groups always kept raw. */
  readonly minRecentGroups: number;
  /** Single tool output over this many tokens becomes a preview. */
  readonly previewThresholdTokens: number;
  /** Single tool output over this share of B also becomes a preview. */
  readonly previewThresholdBudgetRatio: number;
  /** Maximum tokens spent on one generated summary. */
  readonly summaryMaxTokens: number;
  /** Maximum tokens returned by history_query. */
  readonly historyQueryMaxTokens: number;
  /** Maximum tokens extracted per evidence line in a summary. */
  readonly evidenceLineMaxTokens: number;
  readonly strategyVersion: string;
  readonly summaryConfigVersion: string;
}

export const DEFAULT_CONTEXT_CONFIG: ContextConfig = Object.freeze({
  totalWindow: 128_000,
  reservedOutput: 16_000,
  safetyMargin: 8_000,
  inputLimit: null,
  triggerRatio: 0.8,
  targetRatio: 0.6,
  minRecentGroups: 2,
  previewThresholdTokens: 4_000,
  previewThresholdBudgetRatio: 0.05,
  summaryMaxTokens: 1_500,
  historyQueryMaxTokens: 2_000,
  evidenceLineMaxTokens: 60,
  strategyVersion: CONTEXT_STRATEGY_VERSION,
  summaryConfigVersion: SUMMARIZER_CONFIG_VERSION,
});

export interface ContextBudget {
  /** B: usable input budget for one request. */
  readonly inputBudget: number;
  readonly triggerTokens: number;
  readonly targetTokens: number;
  readonly previewThresholdTokens: number;
}

function positive(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', `${name} must be a positive safe integer`);
  }
  return value;
}

function ratio(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 1) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', `${name} must be a ratio in (0, 1)`);
  }
  return value;
}

export function resolveContextConfig(partial: Partial<ContextConfig> = {}): ContextConfig {
  if (!isPlainObject(partial)) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', 'context config must be an object');
  }
  const merged: ContextConfig = {
    ...DEFAULT_CONTEXT_CONFIG,
    ...partial,
    inputLimit: partial.inputLimit === undefined ? DEFAULT_CONTEXT_CONFIG.inputLimit : partial.inputLimit,
  };
  positive(merged.totalWindow, 'totalWindow');
  positive(merged.reservedOutput, 'reservedOutput');
  positive(merged.safetyMargin, 'safetyMargin');
  if (merged.inputLimit !== null) positive(merged.inputLimit, 'inputLimit');
  ratio(merged.triggerRatio, 'triggerRatio');
  ratio(merged.targetRatio, 'targetRatio');
  if (merged.targetRatio >= merged.triggerRatio) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', 'targetRatio must be below triggerRatio');
  }
  if (!Number.isSafeInteger(merged.minRecentGroups) || merged.minRecentGroups < 0) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', 'minRecentGroups must be a non-negative integer');
  }
  positive(merged.previewThresholdTokens, 'previewThresholdTokens');
  ratio(merged.previewThresholdBudgetRatio, 'previewThresholdBudgetRatio');
  positive(merged.summaryMaxTokens, 'summaryMaxTokens');
  positive(merged.historyQueryMaxTokens, 'historyQueryMaxTokens');
  positive(merged.evidenceLineMaxTokens, 'evidenceLineMaxTokens');
  if (typeof merged.strategyVersion !== 'string' || merged.strategyVersion.length === 0) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', 'strategyVersion is required');
  }
  if (typeof merged.summaryConfigVersion !== 'string' || merged.summaryConfigVersion.length === 0) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', 'summaryConfigVersion is required');
  }
  return Object.freeze(merged);
}

/**
 * Compute B and the two watermarks. A retry after an overlong rejection passes
 * a scale below 1; degradation is limited to one such retry by the driver.
 */
export function computeBudget(config: ContextConfig, scale = 1): ContextBudget {
  const base = config.inputLimit === null
    ? config.totalWindow - config.reservedOutput - config.safetyMargin
    : Math.min(
        config.inputLimit,
        config.totalWindow - config.reservedOutput - config.safetyMargin,
      );
  const inputBudget = Math.max(1, Math.floor(base * scale));
  return Object.freeze({
    inputBudget,
    triggerTokens: Math.floor(inputBudget * config.triggerRatio),
    targetTokens: Math.floor(inputBudget * config.targetRatio),
    previewThresholdTokens: Math.min(
      config.previewThresholdTokens,
      Math.floor(inputBudget * config.previewThresholdBudgetRatio),
    ),
  });
}

/** Load config/context.json-style partial overrides. Missing file is an error. */
export async function loadContextConfigFile(filePath: string): Promise<Partial<ContextConfig>> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('CONTEXT_CONFIG_MISSING', `cannot read context config ${filePath}: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('INVALID_CONTEXT_CONFIG', `context config is not JSON: ${detail}`);
  }
  if (!isPlainObject(parsed)) {
    throw new KernelError('INVALID_CONTEXT_CONFIG', 'context config must be a JSON object');
  }
  return parsed as Partial<ContextConfig>;
}