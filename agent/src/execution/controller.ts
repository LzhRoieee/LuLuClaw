/**
 * The single execution-control decision point.
 *
 * The controller only judges: it never calls providers or tools. The driver
 * executes the returned action, and only when the corresponding rollout stage
 * is enabled. Stage 1 (`observe`) computes and logs every decision without
 * changing the loop; stage 2 (`deadlines`) adds the unified deadline and
 * receipts; stages 3 and 4 extend the same decision pipeline.
 */

import type {
  AgentEvent,
  DeadlinePhase,
  ExecutionDecisionAction,
  ExecutionDecisionPoint,
  ExecutionStage,
  ModelResponse,
  TurnResultKind,
} from '../types.ts';
import type { ExecutionConfig } from './config.ts';
import { phaseAt, remainingAt } from './deadline.ts';
import {
  TaskLedger,
  isRepairGuidance,
  type RequirementInput,
  type VerificationRecord,
} from './ledger.ts';
import { ProgressTracker, type CallDetail } from './progress.ts';
import { TaskPlan, type PlanTrigger } from './decomposition.ts';
import { FailureTracker, classifyFailure } from './failure.ts';

export interface ExecutionTurnState {
  readonly turn: number;
  readonly startedAt: number;
  /** Number of targeted repair prompts already sent. */
  repairs: number;
  /** Number of controlled truncated-response recoveries already used. */
  truncationRecoveries: number;
  /** Strategy used for the most recent truncation recovery. */
  lastTruncationStrategy: string | null;
  /** Strategies tried for truncation in this turn. */
  readonly truncationStrategies: string[];
  /** Sum of observed external call durations (model/tool/summary). */
  consumedMs: number;
  /** Model calls that reported no usage. */
  unknownUsageCalls: number;
  /** Internal bounded plan; null for short/non-verifiable tasks. */
  plan: TaskPlan | null;
  readonly failures: FailureTracker;
  /** Recent evidence/event seqs used for the logged progress window. */
  readonly recentSeqs: readonly number[];
  /** Files/artifacts known to exist because a tool wrote them. */
  readonly artifacts: string[];
  /** Requirement ids verified in this turn. */
  readonly verified: string[];
  /** Requirement ids that failed or remain unknown. */
  readonly unknown: string[];
  /** Verifiable-task ledger; null for Q&A and open-ended writing. */
  ledger: TaskLedger | null;
  readonly workspace: string;
  readonly progress: ProgressTracker;
}

export interface TurnInput {
  readonly instruction: string;
  readonly workspace: string;
  readonly events?: readonly AgentEvent[];
  readonly extraRequirements?: readonly RequirementInput[];
}

export interface DecisionInput {
  readonly lastSeq: number;
  readonly hasArtifacts?: boolean;
  readonly response?: ModelResponse;
  readonly calls?: number;
  readonly writeCalls?: number;
  readonly callsDetail?: readonly CallDetail[];
  readonly seqs?: readonly number[];
  readonly truncation?: TruncationInfo;
}

export interface ExecutionDecision {
  readonly action: ExecutionDecisionAction;
  /** Rollout stage that owns the behaviour of this action. */
  readonly requires: ExecutionStage;
  readonly reason: string;
  readonly point: ExecutionDecisionPoint;
  readonly stage: ExecutionStage;
  readonly deadlinePhase: DeadlinePhase;
  readonly remainingMs: number | null;
  readonly progressWindow: readonly number[];
  readonly basedOnSeqs: readonly number[];
  /** Optional model-facing instruction; never logged. */
  readonly guidance?: string;
  /** Optional user-facing receipt for deliver/stop. */
  readonly receipt?: string;
  /** Controlled recovery requested by the decision. */
  readonly recover?: 'truncated';
  readonly resultKind?: TurnResultKind;
  readonly errorCode?: string;
  /** v2 truncation/decomposition metadata. */
  readonly strategy?: string;
  readonly previousStrategy?: string;
  readonly reservedMs?: number;
  readonly truncationStage?: string;
  readonly methodChanges?: number;
  readonly actualMs?: number;
  readonly usageUnknown?: number;
  readonly subgoalId?: string | null;
  readonly parentId?: string | null;
}

export interface TruncationInfo {
  readonly stage: 'reasoning' | 'output' | 'tool_args' | 'unknown';
  readonly usableCalls: number;
  readonly validatedCalls: number;
  readonly callNames: readonly string[];
  readonly outputCap?: number;
}

export class ExecutionController {
  readonly #config: ExecutionConfig;
  readonly #clock: () => number;

  constructor(config: ExecutionConfig, clock: () => number = Date.now) {
    this.#config = config;
    this.#clock = clock;
  }

  get config(): ExecutionConfig {
    return this.#config;
  }

  now(): number {
    return this.#clock();
  }

  async beginTurn(turn: number, input: TurnInput): Promise<ExecutionTurnState> {
    let ledger: TaskLedger | null = null;
    if (this.#config.completion) {
      try {
        ledger = await TaskLedger.create({
          instruction: input.instruction,
          workspace: input.workspace,
          maxRequirements: this.#config.maxLedgerRequirements,
          artifactMaxBytes: this.#config.artifactMaxBytes,
          ...(input.extraRequirements === undefined
            ? {}
            : { extra: input.extraRequirements }),
        });
      } catch {
        // Verification must never prevent the task from running.
        ledger = null;
      }
    }
    const progress = new ProgressTracker(
      this.#config.repeatThreshold,
      this.#config.loopWindow,
      this.#config.maxStrategyAdjustments,
    );
    if (this.#config.progress) progress.restore(input.events ?? []);
    let plan: TaskPlan | null = null;
    if (this.#config.decompositionEnabled && ledger !== null) {
      const required = ledger.requirements.filter((requirement) => requirement.required);
      const descriptions = new Map(required.map((requirement) => [requirement.id, requirement.description]));
      plan = TaskPlan.create({
        enabled: true,
        instruction: input.instruction,
        requirementIds: required.map((requirement) => requirement.id),
        requirementDescriptions: descriptions,
        maxDepth: this.#config.decompositionMaxDepth,
        maxChildren: this.#config.decompositionMaxChildren,
        trigger: {},
      });
    }
    const failures = new FailureTracker(this.#config.maxMethodChanges);
    if (this.#config.progress) failures.restore(input.events ?? []);
    return {
      turn,
      startedAt: this.#clock(),
      repairs: 0,
      truncationRecoveries: 0,
      lastTruncationStrategy: null,
      truncationStrategies: [],
      consumedMs: 0,
      unknownUsageCalls: 0,
      plan,
      failures,
      recentSeqs: [],
      artifacts: [],
      verified: [],
      unknown: [],
      ledger,
      workspace: input.workspace,
      progress,
    };
  }

  /**
   * Time available for new actions after reserving verification/save/exit.
   * The reserve is the larger of the configured delivery reserve and the
   * share-based reserve, so it is never double-subtracted.
   */
  availableActionMs(turn: ExecutionTurnState, now = this.#clock()): number | null {
    if (!this.#config.deadlines) return null;
    const remaining = this.remainingMs(turn, now);
    if (remaining === null) return null;
    const reserve = Math.max(
      this.#config.deliveryReserveMs,
      Math.floor(remaining * this.#config.deliveryReserveRatio),
    );
    return Math.max(0, remaining - reserve);
  }

  /** 25% (configurable) of available action time, capped by the call limit. */
  recoveryBudgetMs(turn: ExecutionTurnState, now = this.#clock()): number | null {
    if (!this.#config.deadlines) return null;
    const available = this.availableActionMs(turn, now);
    if (available === null) return this.#config.modelTimeoutMs;
    const share = Math.floor(available * this.#config.truncationRecoveryBudgetRatio);
    if (this.#config.modelTimeoutMs === null) return share;
    return Math.min(share, this.#config.modelTimeoutMs);
  }

  /** Failed calls, compression and tool waits all count against the budget. */
  noteSpend(turn: ExecutionTurnState, durationMs: number, usageKnown: boolean): void {
    if (Number.isFinite(durationMs) && durationMs > 0) {
      turn.consumedMs += Math.round(durationMs);
    }
    if (!usageKnown) turn.unknownUsageCalls += 1;
  }

  markTruncationRecovery(turn: ExecutionTurnState, strategy: string): void {
    turn.truncationRecoveries += 1;
    turn.lastTruncationStrategy = strategy;
    turn.truncationStrategies.push(strategy);
  }

  noteSeq(turn: ExecutionTurnState, seq: number): void {
    const seqs = turn.recentSeqs as number[];
    if (seq >= 1 && !seqs.includes(seq)) {
      seqs.push(seq);
      while (seqs.length > 10) seqs.shift();
    }
  }

  async applyCorrection(
    turn: ExecutionTurnState,
    workspace: string,
    texts: readonly string[],
  ): Promise<void> {
    const corrections = texts.filter((text) => !isRepairGuidance(text));
    if (corrections.length === 0) return;
    if (turn.ledger === null) {
      try {
        turn.ledger = await TaskLedger.create({
          instruction: corrections.join('\n'),
          workspace,
          maxRequirements: this.#config.maxLedgerRequirements,
          artifactMaxBytes: this.#config.artifactMaxBytes,
        });
      } catch {
        turn.ledger = null;
      }
      return;
    }
    for (const text of corrections) turn.ledger.applyCorrection(text);
  }

  ensurePlan(turn: ExecutionTurnState, trigger: PlanTrigger): void {
    if (!this.#config.decompositionEnabled || turn.plan !== null || turn.ledger === null) return;
    const required = turn.ledger.requirements.filter((requirement) => requirement.required);
    const descriptions = new Map(required.map((requirement) => [requirement.id, requirement.description]));
    turn.plan = TaskPlan.create({
      enabled: true,
      instruction: turn.ledger.requirements.map((requirement) => requirement.description).join('；'),
      requirementIds: required.map((requirement) => requirement.id),
      requirementDescriptions: descriptions,
      maxDepth: this.#config.decompositionMaxDepth,
      maxChildren: this.#config.decompositionMaxChildren,
      trigger,
    });
  }

  async verify(
    turn: ExecutionTurnState,
    workspace: string,
    seq: number,
  ): Promise<readonly VerificationRecord[]> {
    if (!this.#config.completion || turn.ledger === null) return [];
    const records = await turn.ledger.verifyAll(workspace, seq, {
      artifactMaxBytes: this.#config.artifactMaxBytes,
    });
    turn.verified.length = 0;
    turn.verified.push(...turn.ledger.passedIds());
    turn.unknown.length = 0;
    turn.unknown.push(...turn.ledger.failedIds());
    turn.plan?.sync(
      new Set(turn.ledger.passedIds()),
      new Set(turn.ledger.failedIds()),
    );
    return records;
  }

  remainingMs(turn: ExecutionTurnState, now = this.#clock()): number | null {
    return remainingAt(this.#config, turn.startedAt, now);
  }

  phase(turn: ExecutionTurnState, now = this.#clock()): DeadlinePhase {
    return phaseAt(this.#config, turn.startedAt, now);
  }

  noteArtifact(turn: ExecutionTurnState, target: string): void {
    if (typeof target !== 'string' || target.length === 0) return;
    if (!turn.artifacts.includes(target)) {
      (turn.artifacts as string[]).push(target);
    }
  }

  beforeModel(turn: ExecutionTurnState, step: number, input: DecisionInput): ExecutionDecision {
    const phase = this.phase(turn);
    if (this.#config.deadlines && (phase === 'exit' || phase === 'expired')) {
      return this.#decision(turn, step, input, {
        action: 'timeout',
        requires: 'deadlines',
        reason: 'deadline_exit',
        point: 'model-before',
        stage: 'deadlines',
        resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
        errorCode: 'EXECUTION_TIMEOUT',
        receipt: this.receipt(turn, 'timeout', 'deadline_exit'),
      });
    }
    if (this.#config.completion && turn.ledger !== null && turn.ledger.isComplete() &&
      !turn.progress.hasUnknownSideEffects()) {
      return this.#decision(turn, step, input, {
        action: 'deliver',
        requires: 'completion',
        reason: 'requirements_verified',
        point: 'model-before',
        stage: 'completion',
        resultKind: 'verified_delivery',
        receipt: this.#deliveryReceipt(turn),
      });
    }
    return this.#decision(turn, step, input, {
      action: 'continue',
      requires: 'observe',
      reason: 'normal_execution',
      point: 'model-before',
      stage: 'observe',
    });
  }

  afterResponse(
    turn: ExecutionTurnState,
    step: number,
    input: DecisionInput & { readonly response: ModelResponse },
  ): ExecutionDecision {
    const response = input.response;
    const truncated = response.truncated === true ||
      (response.text.length === 0 && response.calls.length === 0);
    if (truncated) {
      this.ensurePlan(turn, { firstTruncation: true });
      const stage = input.truncation?.stage ??
        (response.text.length === 0 && response.calls.length === 0 ? 'reasoning' : 'output');
      if (turn.truncationRecoveries < this.#config.maxTruncationRecoveries) {
        // The first attempt shrinks the request; a second truncation switches
        // to a substantively different minimal-action strategy. Never replay
        // the same request with only a mechanically lower output cap.
        const strategy = turn.truncationRecoveries === 0
          ? 'shrink_request_keep_cap'
          : 'minimal_action_keep_cap';
        return this.#decision(turn, step, input, {
          action: 'continue',
          requires: 'deadlines',
          reason: 'truncated_recovery',
          point: 'model-after',
          stage: 'deadlines',
          recover: 'truncated',
          strategy,
          ...(turn.plan === null ? {} : { guidance: turn.plan.guidance() }),
          ...(turn.lastTruncationStrategy === null
            ? {}
            : { previousStrategy: turn.lastTruncationStrategy }),
          reservedMs: this.recoveryBudgetMs(turn) ?? undefined,
          truncationStage: stage,
        });
      }
      return this.#decision(turn, step, input, {
        action: 'stop',
        requires: 'deadlines',
        reason: 'truncation_wrap_up',
        point: 'model-after',
        stage: 'deadlines',
        resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
        errorCode: 'MODEL_OUTPUT_TRUNCATED',
        truncationStage: stage,
        strategy: 'wrap_up',
        ...(turn.lastTruncationStrategy === null
          ? {}
          : { previousStrategy: turn.lastTruncationStrategy }),
        receipt: this.receipt(turn, 'blocked', 'truncation_wrap_up'),
      });
    }
    const phase = this.phase(turn);
    if (this.#config.deadlines && (phase === 'exit' || phase === 'expired')) {
      return this.#decision(turn, step, input, {
        action: 'timeout',
        requires: 'deadlines',
        reason: 'deadline_exit',
        point: 'model-after',
        stage: 'deadlines',
        resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
        errorCode: 'EXECUTION_TIMEOUT',
        receipt: this.receipt(turn, 'timeout', 'deadline_exit'),
      });
    }
    if (this.#config.completion && turn.ledger !== null && response.calls.length === 0) {
      if (turn.ledger.isComplete() && !turn.progress.hasUnknownSideEffects()) {
        return this.#decision(turn, step, input, {
          action: 'deliver',
          requires: 'completion',
          reason: 'requirements_verified',
          point: 'model-after',
          stage: 'completion',
          resultKind: 'verified_delivery',
          receipt: this.#deliveryReceipt(turn),
        });
      }
      if (turn.repairs < this.#config.maxRepairRounds) {
        turn.repairs += 1;
        return this.#decision(turn, step, input, {
          action: 'intervene',
          requires: 'completion',
          reason: 'requirements_unmet',
          point: 'model-after',
          stage: 'completion',
          guidance: turn.plan === null
            ? turn.ledger.repairGuidance()
            : `${turn.ledger.repairGuidance()}\n${turn.plan.guidance()}`,
        });
      }
      return this.#decision(turn, step, input, {
        action: 'stop',
        requires: 'completion',
        reason: 'repair_limit_reached',
        point: 'model-after',
        stage: 'completion',
        resultKind: 'blocked',
        errorCode: 'EXECUTION_REQUIREMENTS_UNMET',
        receipt: this.receipt(turn, 'blocked', 'repair_limit_reached'),
      });
    }
    let reason = 'model_response_observed';
    if (response.calls.length === 0) reason = 'model_final_text';
    return this.#decision(turn, step, input, {
      action: 'continue',
      requires: 'observe',
      reason,
      point: 'model-after',
      stage: 'observe',
    });
  }

  /** Opt-in: a truncated response whose calls all validate may proceed. */
  allowTruncatedCalls(
    turn: ExecutionTurnState,
    step: number,
    input: DecisionInput,
  ): ExecutionDecision {
    return this.#decision(turn, step, input, {
      action: 'continue',
      requires: 'deadlines',
      reason: 'truncated_calls_allowed',
      point: 'model-after',
      stage: 'deadlines',
      strategy: 'validated_calls',
      truncationStage: input.truncation?.stage ?? 'tool_args',
    });
  }

  beforeTools(turn: ExecutionTurnState, step: number, input: DecisionInput): ExecutionDecision {
    const phase = this.phase(turn);
    if (this.#config.deadlines) {
      if (phase === 'exit' || phase === 'expired') {
        return this.#decision(turn, step, input, {
          action: 'timeout',
          requires: 'deadlines',
          reason: 'deadline_exit',
          point: 'model-after',
          stage: 'deadlines',
          resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
          errorCode: 'EXECUTION_TIMEOUT',
          receipt: this.receipt(turn, 'timeout', 'deadline_exit'),
        });
      }
      if (phase === 'stop_writes' && (input.writeCalls ?? 0) > 0) {
        return this.#decision(turn, step, input, {
          action: 'stop',
          requires: 'deadlines',
          reason: 'deadline_stop_writes',
          point: 'model-after',
          stage: 'deadlines',
          resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
          errorCode: 'EXECUTION_DEADLINE_STOP_WRITES',
          receipt: this.receipt(turn, 'partial', 'deadline_stop_writes'),
        });
      }
    }
    if (this.#config.progress && input.callsDetail !== undefined) {
      const verdict = turn.progress.checkBeforeExecution(step, input.callsDetail);
      if (verdict.action !== 'continue') {
        return this.#decision(turn, step, input, {
          action: verdict.action,
          requires: 'progress',
          reason: verdict.reason,
          point: 'model-after',
          stage: 'progress',
          ...(verdict.guidance === undefined ? {} : { guidance: verdict.guidance }),
          ...(verdict.action === 'stop'
            ? {
                resultKind: 'blocked' as const,
                errorCode: 'EXECUTION_NO_PROGRESS',
                receipt: this.receipt(turn, 'blocked', verdict.reason),
              }
            : {}),
        });
      }
    }
    return this.#decision(turn, step, input, {
      action: 'continue',
      requires: 'observe',
      reason: 'tool_batch_allowed',
      point: 'model-after',
      stage: 'observe',
    });
  }

  async afterTools(
    turn: ExecutionTurnState,
    step: number,
    input: DecisionInput,
  ): Promise<ExecutionDecision> {
    let newEvidence = false;
    if (this.#config.progress && input.callsDetail !== undefined && input.callsDetail.length > 0) {
      const record = await turn.progress.record(
        step,
        input.callsDetail,
        turn.workspace,
        this.#config.artifactMaxBytes,
      );
      newEvidence = record.newEvidence;
    }
    if (newEvidence) turn.failures.resetAll();
    let exhausted: ReturnType<FailureTracker['record']> | null = null;
    if (this.#config.progress && input.callsDetail !== undefined) {
      const seen = new Set<string>();
      for (const call of input.callsDetail) {
        if (call.status !== 'error' && call.status !== 'unknown') continue;
        const classification = classifyFailure({
          ...(call.errorCode === undefined ? {} : { errorCode: call.errorCode }),
          ...(call.status === 'unknown' ? { errorCode: 'TOOL_OUTCOME_UNKNOWN' } : {}),
          tool: call.tool,
        });
        if (seen.has(classification.blockerKey)) continue;
        seen.add(classification.blockerKey);
        const recorded = turn.failures.record(
          classification,
          `${call.tool}:${call.status}`,
          input.lastSeq,
          false,
        );
        if (recorded.exhausted) exhausted = recorded;
      }
    }
    const phase = this.phase(turn);
    if (this.#config.deadlines && (phase === 'exit' || phase === 'expired')) {
      return this.#decision(turn, step, input, {
        action: 'timeout',
        requires: 'deadlines',
        reason: 'deadline_exit',
        point: 'tools-after',
        stage: 'deadlines',
        resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
        errorCode: 'EXECUTION_TIMEOUT',
        receipt: this.receipt(turn, 'timeout', 'deadline_exit'),
      });
    }
    if (this.#config.completion && turn.ledger !== null && turn.ledger.isComplete() &&
      !turn.progress.hasUnknownSideEffects()) {
      return this.#decision(turn, step, input, {
        action: 'deliver',
        requires: 'completion',
        reason: 'requirements_verified',
        point: 'tools-after',
        stage: 'completion',
        resultKind: 'verified_delivery',
        receipt: this.#deliveryReceipt(turn),
      });
    }
    if (exhausted !== null) {
      return this.#decision(turn, step, input, {
        action: 'stop',
        requires: 'progress',
        reason: 'methods_exhausted',
        point: 'tools-after',
        stage: 'progress',
        resultKind: 'blocked',
        errorCode: 'EXECUTION_METHODS_EXHAUSTED',
        strategy: exhausted.triedMethods.at(-1) ?? 'unknown',
        methodChanges: exhausted.count,
        receipt: this.receipt(turn, 'blocked', 'methods_exhausted'),
      });
    }
    return this.#decision(turn, step, input, {
      action: 'continue',
      requires: 'observe',
      reason: 'tool_batch_observed',
      point: 'tools-after',
      stage: 'observe',
    });
  }

  /** Terminal decision for a call timeout or provider error. */
  terminal(
    turn: ExecutionTurnState,
    step: number,
    input: DecisionInput,
    reason: string,
    errorCode: string,
  ): ExecutionDecision {
    return this.#decision(turn, step, input, {
      action: 'stop',
      requires: 'deadlines',
      reason,
      point: 'terminal',
      stage: 'deadlines',
      resultKind: turn.artifacts.length > 0 ? 'partial' : 'failed',
      errorCode,
      receipt: this.receipt(turn, turn.artifacts.length > 0 ? 'partial' : 'failed', reason),
    });
  }

  /**
   * Honest receipt after a deadline stop. It lists what exists and explicitly
   * says which requirements are unverified; it never claims success.
   */
  receipt(
    turn: ExecutionTurnState,
    kind: 'timeout' | 'partial' | 'blocked' | 'failed',
    reason: string,
  ): string {
    const lines: string[] = [];
    if (kind === 'timeout') {
      lines.push(`执行在时限内结束（${reason}），未完成全部核验，不能视为成功。`);
    } else if (kind === 'blocked') {
      lines.push(`执行已停止（${reason}），未完成全部核验。`);
    } else {
      lines.push(`执行未完整完成（${reason}）。`);
    }
    lines.push(
      turn.artifacts.length === 0
        ? '已保存产物：无'
        : `已保存产物：${turn.artifacts.join(', ')}`,
    );
    const verified = turn.ledger?.passedIds() ?? turn.verified;
    lines.push(verified.length === 0 ? '已验证：无' : `已验证：${verified.join(', ')}`);
    const failures = turn.ledger?.failureDetails() ??
      turn.unknown.map((id) => ({ id, detail: 'not verified' }));
    lines.push(
      failures.length === 0
        ? '未知/未完成：其余要求未核验。'
        : `未知/未完成：${failures.map((item) => `${item.id}（${item.detail}）`).join(', ')}`,
    );
    if (turn.truncationStrategies.length > 0) {
      lines.push(`已尝试恢复策略：${turn.truncationStrategies.join(' → ')}`);
    }
    const failureEntries = turn.failures.entries().slice(0, 4);
    for (const entry of failureEntries) {
      lines.push(
        `已尝试失败方法（${entry.classification.class}）：${entry.methods.join(' → ')}；` +
        `替代：${entry.classification.policy.alternativeAction}`,
      );
    }
    return lines.join('\n');
  }

  #deliveryReceipt(turn: ExecutionTurnState): string {
    const passed = turn.ledger?.passedIds() ?? turn.verified;
    const lines = [
      '已验证交付：',
      ...passed.map((id) => `- ${id}（检查通过）`),
      turn.artifacts.length === 0
        ? '产物：见验证证据'
        : `产物：${turn.artifacts.join(', ')}`,
      '未验证项：无',
    ];
    return lines.join('\n');
  }

  #decision(
    turn: ExecutionTurnState,
    step: number,
    input: DecisionInput,
    parts: {
      readonly action: ExecutionDecisionAction;
      readonly requires: ExecutionStage;
      readonly reason: string;
      readonly point: ExecutionDecisionPoint;
      readonly stage: ExecutionStage;
      readonly guidance?: string;
      readonly receipt?: string;
      readonly recover?: 'truncated';
      readonly resultKind?: TurnResultKind;
      readonly errorCode?: string;
      readonly strategy?: string;
      readonly previousStrategy?: string;
      readonly reservedMs?: number;
      readonly truncationStage?: string;
      readonly methodChanges?: number;
    },
  ): ExecutionDecision {
    const now = this.#clock();
    const seqs = (input.seqs ?? []).filter(
      (seq) => Number.isSafeInteger(seq) && seq >= 1 && seq <= input.lastSeq,
    );
    const progressWindow = [...turn.recentSeqs];
    return Object.freeze({
      action: parts.action,
      requires: parts.requires,
      reason: parts.reason,
      point: parts.point,
      stage: parts.stage,
      deadlinePhase: this.phase(turn, now),
      remainingMs: this.remainingMs(turn, now),
      progressWindow: Object.freeze(progressWindow),
      basedOnSeqs: Object.freeze(seqs.length === 0 ? [input.lastSeq] : seqs),
      ...(parts.guidance === undefined ? {} : { guidance: parts.guidance }),
      ...(parts.receipt === undefined ? {} : { receipt: parts.receipt }),
      ...(parts.recover === undefined ? {} : { recover: parts.recover }),
      ...(parts.resultKind === undefined ? {} : { resultKind: parts.resultKind }),
      ...(parts.errorCode === undefined ? {} : { errorCode: parts.errorCode }),
      ...(parts.strategy === undefined ? {} : { strategy: parts.strategy }),
      ...(parts.previousStrategy === undefined ? {} : { previousStrategy: parts.previousStrategy }),
      ...(parts.reservedMs === undefined ? {} : { reservedMs: parts.reservedMs }),
      ...(parts.truncationStage === undefined ? {} : { truncationStage: parts.truncationStage }),
      ...(parts.methodChanges === undefined ? {} : { methodChanges: parts.methodChanges }),
      actualMs: turn.consumedMs,
      usageUnknown: turn.unknownUsageCalls,
      subgoalId: turn.plan?.current.id ?? null,
      parentId: turn.plan?.current.parentId ?? null,
    });
  }
}