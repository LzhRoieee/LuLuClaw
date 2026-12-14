/**
 * Execution-control configuration.
 *
 * The four rollout stages are independent switches:
 *   observe    - compute and log decisions, change no loop behaviour
 *   deadlines  - unified deadline, call timers and reliable receipts
 *   completion - task ledger, verification and direct delivery
 *   progress   - repeat/loop detection, intervention and side-effect guards
 *
 * `enabled: false` is the legacy controller-off mode used by the comparison
 * experiment: no decisions, no timers, no verification.
 */

import { promises as fs } from 'node:fs';
import { KernelError, isPlainObject } from '../types.ts';

export interface PhaseRatios {
  /** Normal execution until this share of the turn budget has elapsed. */
  readonly normal: number;
  /** Only necessary actions and verification after this share. */
  readonly wrapUp: number;
  /** No new write/side-effect calls after this share. */
  readonly stopWrites: number;
  /** No new calls at all after this share; reserve process exit. */
  readonly exit: number;
}

export interface ExecutionConfig {
  readonly enabled: boolean;
  readonly observe: boolean;
  readonly deadlines: boolean;
  readonly completion: boolean;
  readonly progress: boolean;
  /** Absolute turn budget in ms; null disables the unified deadline. */
  readonly totalBudgetMs: number | null;
  readonly modelTimeoutMs: number | null;
  readonly toolTimeoutMs: number | null;
  readonly summaryTimeoutMs: number | null;
  readonly phaseRatios: PhaseRatios;
  /** Consecutive identical attempts before the next one is intercepted. */
  readonly repeatThreshold: number;
  /** Window used for alternating / no-evidence detection. */
  readonly loopWindow: number;
  /** One strategy change is allowed per blocker. */
  readonly maxStrategyAdjustments: number;
  /** How many targeted repair rounds a model may receive. */
  readonly maxRepairRounds: number;
  /** Controlled recovery attempts after a truncated response. */
  readonly maxTruncationRecoveries: number;
  /** Explicit recovery output cap; null keeps the original/provider cap. */
  readonly truncationRetryMaxOutputTokens: number | null;
  /** Recovery call time is capped to this share of available action time. */
  readonly truncationRecoveryBudgetRatio: number;
  /** Do not mechanically halve max_tokens when reasoning/output share it. */
  readonly truncationKeepOutputCap: boolean;
  /** Opt-in: execute truncated calls only when every call validates. */
  readonly allowValidatedTruncatedCalls: boolean;
  /** Context scale for the first recovery attempt. */
  readonly truncationRequestScale: number;
  /** Stronger scale for a second, substantively different attempt. */
  readonly truncationMinimalRequestScale: number;
  /** Reserve kept for verification/save/exit; merged with the wrap-up window. */
  readonly deliveryReserveMs: number;
  readonly deliveryReserveRatio: number;
  /** Maximum method changes per blocker. */
  readonly maxMethodChanges: number;
  /** Dynamic decomposition is opt-in and bounded. */
  readonly decompositionEnabled: boolean;
  readonly decompositionMaxDepth: number;
  readonly decompositionMaxChildren: number;
  /** Estimated output/available-visible-output pressure that triggers a plan. */
  readonly outputPressureRatio: number;
  readonly strategyVersion: string;
  /** Separate reasoning caps; only sent when the provider declares support. */
  readonly reasoningBudgetTokens: number | null;
  readonly reasoningBudgetRetryTokens: number | null;
  /** Files larger than this are fingerprinted by size/mtime only. */
  readonly artifactMaxBytes: number;
  /** Upper bound on ledger requirements extracted from one instruction. */
  readonly maxLedgerRequirements: number;
}

export const DEFAULT_EXECUTION_CONFIG: ExecutionConfig = Object.freeze({
  enabled: true,
  observe: true,
  deadlines: true,
  completion: true,
  // Stage 4 is the last rollout step. Embedders that do not load
  // config/execution.json keep legacy loop behaviour; the CLI config enables
  // it explicitly.
  progress: false,
  totalBudgetMs: null,
  modelTimeoutMs: null,
  toolTimeoutMs: null,
  summaryTimeoutMs: null,
  phaseRatios: Object.freeze({
    normal: 0.8,
    wrapUp: 0.95,
    stopWrites: 0.9833,
    exit: 1,
  }),
  repeatThreshold: 3,
  loopWindow: 5,
  maxStrategyAdjustments: 1,
  maxRepairRounds: 2,
  maxTruncationRecoveries: 2,
  truncationRetryMaxOutputTokens: null,
  truncationRecoveryBudgetRatio: 0.25,
  truncationKeepOutputCap: true,
  allowValidatedTruncatedCalls: false,
  truncationRequestScale: 0.7,
  truncationMinimalRequestScale: 0.5,
  deliveryReserveMs: 90_000,
  deliveryReserveRatio: 0.1,
  maxMethodChanges: 2,
  decompositionEnabled: false,
  decompositionMaxDepth: 2,
  decompositionMaxChildren: 4,
  outputPressureRatio: 0.7,
  strategyVersion: 'exec-v2',
  reasoningBudgetTokens: null,
  reasoningBudgetRetryTokens: null,
  artifactMaxBytes: 5_000_000,
  maxLedgerRequirements: 32,
});

function bool(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') {
    throw new KernelError('INVALID_EXECUTION_CONFIG', `${name} must be a boolean`);
  }
  return value;
}

function nonNegativeInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new KernelError('INVALID_EXECUTION_CONFIG', `${name} must be a non-negative integer`);
  }
  return value;
}

function positiveInt(value: unknown, name: string): number {
  const parsed = nonNegativeInt(value, name);
  if (parsed === 0) {
    throw new KernelError('INVALID_EXECUTION_CONFIG', `${name} must be positive`);
  }
  return parsed;
}

function optionalPositiveInt(value: unknown, name: string): number | null {
  if (value === null || value === undefined) return null;
  return positiveInt(value, name);
}

function ratio(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) {
    throw new KernelError('INVALID_EXECUTION_CONFIG', `${name} must be in (0, 1]`);
  }
  return value;
}

function unitRatio(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new KernelError('INVALID_EXECUTION_CONFIG', `${name} must be in [0, 1]`);
  }
  return value;
}

export function resolveExecutionConfig(partial: Partial<ExecutionConfig> = {}): ExecutionConfig {
  if (!isPlainObject(partial)) {
    throw new KernelError('INVALID_EXECUTION_CONFIG', 'execution config must be an object');
  }
  const rawRatios = isPlainObject(partial.phaseRatios)
    ? partial.phaseRatios
    : DEFAULT_EXECUTION_CONFIG.phaseRatios;
  const phaseRatios: PhaseRatios = Object.freeze({
    normal: ratio(rawRatios.normal ?? DEFAULT_EXECUTION_CONFIG.phaseRatios.normal, 'phaseRatios.normal'),
    wrapUp: ratio(rawRatios.wrapUp ?? DEFAULT_EXECUTION_CONFIG.phaseRatios.wrapUp, 'phaseRatios.wrapUp'),
    stopWrites: ratio(
      rawRatios.stopWrites ?? DEFAULT_EXECUTION_CONFIG.phaseRatios.stopWrites,
      'phaseRatios.stopWrites',
    ),
    exit: ratio(rawRatios.exit ?? DEFAULT_EXECUTION_CONFIG.phaseRatios.exit, 'phaseRatios.exit'),
  });
  if (!(phaseRatios.normal < phaseRatios.wrapUp &&
    phaseRatios.wrapUp < phaseRatios.stopWrites &&
    phaseRatios.stopWrites < phaseRatios.exit)) {
    throw new KernelError(
      'INVALID_EXECUTION_CONFIG',
      'phaseRatios must increase: normal < wrapUp < stopWrites < exit',
    );
  }
  const merged: ExecutionConfig = {
    enabled: bool(partial.enabled ?? DEFAULT_EXECUTION_CONFIG.enabled, 'enabled'),
    observe: bool(partial.observe ?? DEFAULT_EXECUTION_CONFIG.observe, 'observe'),
    deadlines: bool(partial.deadlines ?? DEFAULT_EXECUTION_CONFIG.deadlines, 'deadlines'),
    completion: bool(partial.completion ?? DEFAULT_EXECUTION_CONFIG.completion, 'completion'),
    progress: bool(partial.progress ?? DEFAULT_EXECUTION_CONFIG.progress, 'progress'),
    totalBudgetMs: optionalPositiveInt(
      partial.totalBudgetMs === undefined ? DEFAULT_EXECUTION_CONFIG.totalBudgetMs : partial.totalBudgetMs,
      'totalBudgetMs',
    ),
    modelTimeoutMs: optionalPositiveInt(
      partial.modelTimeoutMs === undefined ? DEFAULT_EXECUTION_CONFIG.modelTimeoutMs : partial.modelTimeoutMs,
      'modelTimeoutMs',
    ),
    toolTimeoutMs: optionalPositiveInt(
      partial.toolTimeoutMs === undefined ? DEFAULT_EXECUTION_CONFIG.toolTimeoutMs : partial.toolTimeoutMs,
      'toolTimeoutMs',
    ),
    summaryTimeoutMs: optionalPositiveInt(
      partial.summaryTimeoutMs === undefined ? DEFAULT_EXECUTION_CONFIG.summaryTimeoutMs : partial.summaryTimeoutMs,
      'summaryTimeoutMs',
    ),
    phaseRatios,
    repeatThreshold: positiveInt(
      partial.repeatThreshold ?? DEFAULT_EXECUTION_CONFIG.repeatThreshold,
      'repeatThreshold',
    ),
    loopWindow: positiveInt(partial.loopWindow ?? DEFAULT_EXECUTION_CONFIG.loopWindow, 'loopWindow'),
    maxStrategyAdjustments: nonNegativeInt(
      partial.maxStrategyAdjustments ?? DEFAULT_EXECUTION_CONFIG.maxStrategyAdjustments,
      'maxStrategyAdjustments',
    ),
    maxRepairRounds: nonNegativeInt(
      partial.maxRepairRounds ?? DEFAULT_EXECUTION_CONFIG.maxRepairRounds,
      'maxRepairRounds',
    ),
    maxTruncationRecoveries: nonNegativeInt(
      partial.maxTruncationRecoveries ?? DEFAULT_EXECUTION_CONFIG.maxTruncationRecoveries,
      'maxTruncationRecoveries',
    ),
    truncationRetryMaxOutputTokens: partial.truncationRetryMaxOutputTokens === undefined
      ? DEFAULT_EXECUTION_CONFIG.truncationRetryMaxOutputTokens
      : partial.truncationRetryMaxOutputTokens === null
        ? null
        : positiveInt(partial.truncationRetryMaxOutputTokens, 'truncationRetryMaxOutputTokens'),
    truncationRecoveryBudgetRatio: ratio(
      partial.truncationRecoveryBudgetRatio ?? DEFAULT_EXECUTION_CONFIG.truncationRecoveryBudgetRatio,
      'truncationRecoveryBudgetRatio',
    ),
    truncationKeepOutputCap: bool(
      partial.truncationKeepOutputCap ?? DEFAULT_EXECUTION_CONFIG.truncationKeepOutputCap,
      'truncationKeepOutputCap',
    ),
    allowValidatedTruncatedCalls: bool(
      partial.allowValidatedTruncatedCalls ?? DEFAULT_EXECUTION_CONFIG.allowValidatedTruncatedCalls,
      'allowValidatedTruncatedCalls',
    ),
    truncationRequestScale: ratio(
      partial.truncationRequestScale ?? DEFAULT_EXECUTION_CONFIG.truncationRequestScale,
      'truncationRequestScale',
    ),
    truncationMinimalRequestScale: ratio(
      partial.truncationMinimalRequestScale ?? DEFAULT_EXECUTION_CONFIG.truncationMinimalRequestScale,
      'truncationMinimalRequestScale',
    ),
    deliveryReserveMs: nonNegativeInt(
      partial.deliveryReserveMs ?? DEFAULT_EXECUTION_CONFIG.deliveryReserveMs,
      'deliveryReserveMs',
    ),
    deliveryReserveRatio: unitRatio(
      partial.deliveryReserveRatio ?? DEFAULT_EXECUTION_CONFIG.deliveryReserveRatio,
      'deliveryReserveRatio',
    ),
    maxMethodChanges: nonNegativeInt(
      partial.maxMethodChanges ?? DEFAULT_EXECUTION_CONFIG.maxMethodChanges,
      'maxMethodChanges',
    ),
    decompositionEnabled: bool(
      partial.decompositionEnabled ?? DEFAULT_EXECUTION_CONFIG.decompositionEnabled,
      'decompositionEnabled',
    ),
    decompositionMaxDepth: positiveInt(
      partial.decompositionMaxDepth ?? DEFAULT_EXECUTION_CONFIG.decompositionMaxDepth,
      'decompositionMaxDepth',
    ),
    decompositionMaxChildren: positiveInt(
      partial.decompositionMaxChildren ?? DEFAULT_EXECUTION_CONFIG.decompositionMaxChildren,
      'decompositionMaxChildren',
    ),
    outputPressureRatio: ratio(
      partial.outputPressureRatio ?? DEFAULT_EXECUTION_CONFIG.outputPressureRatio,
      'outputPressureRatio',
    ),
    strategyVersion: (() => {
      const value = partial.strategyVersion ?? DEFAULT_EXECUTION_CONFIG.strategyVersion;
      if (typeof value !== 'string' || value.length === 0) {
        throw new KernelError('INVALID_EXECUTION_CONFIG', 'strategyVersion is required');
      }
      return value;
    })(),
    reasoningBudgetTokens: optionalPositiveInt(
      partial.reasoningBudgetTokens === undefined
        ? DEFAULT_EXECUTION_CONFIG.reasoningBudgetTokens
        : partial.reasoningBudgetTokens,
      'reasoningBudgetTokens',
    ),
    reasoningBudgetRetryTokens: optionalPositiveInt(
      partial.reasoningBudgetRetryTokens === undefined
        ? DEFAULT_EXECUTION_CONFIG.reasoningBudgetRetryTokens
        : partial.reasoningBudgetRetryTokens,
      'reasoningBudgetRetryTokens',
    ),
    artifactMaxBytes: positiveInt(
      partial.artifactMaxBytes ?? DEFAULT_EXECUTION_CONFIG.artifactMaxBytes,
      'artifactMaxBytes',
    ),
    maxLedgerRequirements: positiveInt(
      partial.maxLedgerRequirements ?? DEFAULT_EXECUTION_CONFIG.maxLedgerRequirements,
      'maxLedgerRequirements',
    ),
  };
  if (merged.loopWindow < merged.repeatThreshold) {
    throw new KernelError(
      'INVALID_EXECUTION_CONFIG',
      'loopWindow must be at least repeatThreshold',
    );
  }
  return Object.freeze(merged);
}

/** Load config/execution.json-style partial overrides. Missing file is an error. */
export async function loadExecutionConfigFile(filePath: string): Promise<Partial<ExecutionConfig>> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('EXECUTION_CONFIG_MISSING', `cannot read execution config ${filePath}: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('INVALID_EXECUTION_CONFIG', `execution config is not JSON: ${detail}`);
  }
  if (!isPlainObject(parsed)) {
    throw new KernelError('INVALID_EXECUTION_CONFIG', 'execution config must be a JSON object');
  }
  return parsed as Partial<ExecutionConfig>;
}