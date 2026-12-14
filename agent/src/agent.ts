/**
 * The single turn/step driver.
 *
 * It only orchestrates: the session owns serialized state transitions, the
 * registry owns frozen tool snapshots, providers perform one generation and
 * tools execute one validated call.
 */

import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type {
  Agent,
  AgentEventDraft,
  AttachmentImage,
  AttachmentRef,
  CallState,
  CancelCause,
  Failure,
  Hooks,
  JsonValue,
  ModelMessage,
  ModelResponse,
  Provider,
  QueuedInput,
  QueueTarget,
  SessionState,
  StepState,
  Tool,
  ToolContext,
  ToolDescriptor,
  TurnResult,
  TurnState,
} from './types.ts';
import {
  KernelError,
  failureOf,
  isPositiveSafeInteger,
  isTerminalToolStatus,
} from './types.ts';
import {
  Session,
  activeStep,
  activeTurn,
  findCall,
  findStep,
  findTurn,
  permissionAllow,
  type CommandResult,
} from './session.ts';
import {
  ActivityCancellation,
  raceAbort,
  validateCause,
} from './cancellation.ts';
import {
  evaluatePermission,
} from './permissions.ts';
import { selectToolDescriptors } from './hooks.ts';
import {
  assembleContext,
  planCompaction,
  type AssembleResult,
} from './context/assembler.ts';
import {
  resolveContextConfig,
  type ContextConfig,
} from './context/config.ts';
import {
  generateRuleSummary,
  type GeneratedSummary,
  type Summarizer,
  type SummarySource,
} from './context/summarizer.ts';
import { businessSeqs } from './context/units.ts';
import { TokenCalibrator } from './context/calibration.ts';
import {
  normalizeModelResponse,
} from './providers/provider.ts';
import {
  ToolRegistryImpl,
  toolDescriptors,
} from './tools/registry.ts';
import {
  resolveExecutionConfig,
  type ExecutionConfig,
} from './execution/config.ts';
import {
  ExecutionController,
  type ExecutionDecision,
  type ExecutionTurnState,
  type TruncationInfo,
} from './execution/controller.ts';
import type { RequirementInput, VerificationRecord } from './execution/ledger.ts';
import {
  callBudgetMs,
  createCallSignal,
} from './execution/deadline.ts';

const HARD_MAX_STEPS = 200;

export interface ExecutionOptions {
  /** Partial config merged over the compiled defaults. */
  readonly config?: Partial<ExecutionConfig>;
  /** Injectable clock; tests use it to make deadline assertions deterministic. */
  readonly clock?: () => number;
  /**
   * Extra deterministic requirements (tests, product integrations). The model
   * can never remove a user requirement this way.
   */
  readonly requirements?: (
    input: { readonly instruction: string; readonly workspace: string },
  ) => readonly RequirementInput[] | Promise<readonly RequirementInput[]>;
}

export interface AgentOptions {
  readonly session: Session;
  readonly provider: Provider;
  readonly registry: ToolRegistryImpl;
  readonly hooks?: Hooks;
  /** Optional context-management overrides; defaults follow the design doc. */
  readonly context?: {
    readonly config?: Partial<ContextConfig>;
    /** Injectable summariser; the default is the deterministic rule-based one. */
    readonly summarizer?: Summarizer;
  };
  /** Optional execution-control overrides; defaults follow the design doc. */
  readonly execution?: ExecutionOptions;
  /**
   * Optional live display callback for streamed model text. It is never
   * committed as an event: `model.responded` stays the only durable fact.
   */
  readonly onModelDelta?: (info: {
    readonly turn: number;
    readonly step: number;
    readonly text: string;
  }) => void;
  /**
   * Identity system prompt prepended to every model request. It is never
   * written to the event log; callers load it from configuration.
   */
  readonly systemPrompt?: string;
  /** Optional attachment resolver used to attach image bytes at request time. */
  readonly resolveAttachment?: (id: string) => AttachmentImage | null;
}

interface TurnHandle {
  readonly turn: number;
  readonly input: QueuedInput;
}

type Generated =
  | { readonly kind: 'ok'; readonly response: ModelResponse; readonly truncation?: TruncationInfo }
  | {
      readonly kind: 'error';
      readonly error: unknown;
      readonly timedOut: boolean;
      readonly truncated: boolean;
      readonly truncation?: TruncationInfo;
    }
  | { readonly kind: 'canceled' };

type TruncationHandling =
  | { readonly kind: 'response'; readonly response: ModelResponse; readonly assembly: AssembleResult }
  | { readonly kind: 'allow'; readonly response: ModelResponse }
  | { readonly kind: 'terminal'; readonly decision: ExecutionDecision }
  | { readonly kind: 'canceled' }
  | { readonly kind: 'error'; readonly error: unknown };

interface GenerateOptions {
  readonly retryIndex: number;
  readonly recoveryAttempt?: number;
  readonly maxOutputTokens?: number;
  readonly reasoningBudget?: number;
  /** Hard per-call timeout for a recovery attempt. */
  readonly timeoutMs?: number;
  readonly validateCall?: (call: ModelResponse['calls'][number]) => boolean;
}

type StepBoundary =
  | {
      readonly kind: 'started';
      readonly step: number;
      readonly descriptors: readonly ToolDescriptor[];
      readonly snapshot: ReadonlyMap<string, Readonly<Tool>>;
    }
  | { readonly kind: 'turn-canceled'; readonly cause: CancelCause }
  | { readonly kind: 'step-limit' };

function requireActiveTurnState(state: Readonly<SessionState>, turnNumber: number): TurnState {
  const turn = findTurn(state, turnNumber);
  if (turn === null || turn.status !== 'active') {
    throw new KernelError('INVALID_AGENT_STATE', `turn ${turnNumber} is not active`);
  }
  return turn;
}

function requireActiveStepState(
  state: Readonly<SessionState>,
  turnNumber: number,
  stepNumber: number,
): StepState {
  const step = findStep(state, turnNumber, stepNumber);
  if (step === null || step.status !== 'active') {
    throw new KernelError(
      'INVALID_AGENT_STATE',
      `step ${turnNumber}.${stepNumber} is not active`,
    );
  }
  return step;
}

function isCancelValidationError(error: unknown): boolean {
  return error instanceof KernelError && error.code === 'LOG_CORRUPT';
}

/** Recognise provider errors that mean "this request is too long". */
export function isContextLengthError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return /context length|prompt is too long|maximum context/i.test(String(error));
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' &&
    /context_length_exceeded|context_too_long|too_many_tokens|request_too_large/i.test(code)) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /context (?:length|window)|prompt is too long|maximum context length|too many tokens|exceeds? (?:the )?(?:model'?s )?context|input is too long|request too large|context_length_exceeded|token limit exceeded/i.test(message);
}

type CompactionOutcome =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'committed' }
  | { readonly kind: 'canceled' }
  | { readonly kind: 'failed'; readonly error: Failure };

function validateGeneratedSummary(
  generated: GeneratedSummary,
  plan: ReturnType<typeof planCompaction>,
  maxSeq: number,
  config: ContextConfig,
): void {
  if (plan === null) throw new KernelError('CONTEXT_SUMMARY_INVALID', 'compaction plan disappeared');
  if (typeof generated.summary !== 'string' || generated.summary.trim().length === 0) {
    throw new KernelError('CONTEXT_SUMMARY_INVALID', 'summary body is empty');
  }
  if (generated.coveredFromSeq !== plan.coveredFromSeq || generated.coveredToSeq !== plan.coveredToSeq) {
    throw new KernelError('CONTEXT_SUMMARY_INVALID', 'summary coverage does not match the plan');
  }
  if (typeof generated.configVersion !== 'string' || generated.configVersion.length === 0) {
    throw new KernelError('CONTEXT_SUMMARY_INVALID', 'summary configVersion is required');
  }
  if (!Number.isFinite(generated.tokensAfter) || generated.tokensAfter < 0) {
    throw new KernelError('CONTEXT_SUMMARY_INVALID', 'summary tokensAfter is invalid');
  }
  if (!Array.isArray(generated.evidenceSeqs)) {
    throw new KernelError('CONTEXT_SUMMARY_INVALID', 'summary evidenceSeqs must be an array');
  }
  for (const seq of generated.evidenceSeqs) {
    if (!Number.isSafeInteger(seq) || seq < plan.coveredFromSeq || seq > plan.coveredToSeq || seq > maxSeq) {
      throw new KernelError(
        'CONTEXT_SUMMARY_INVALID',
        `summary cites an invalid evidence seq: ${String(seq)}`,
      );
    }
  }
  if (generated.tokensAfter > config.summaryMaxTokens * 2) {
    throw new KernelError(
      'CONTEXT_SUMMARY_INVALID',
      `summary exceeds the configured bound: ${generated.tokensAfter} tokens`,
    );
  }
}

export class AgentImpl implements Agent {
  readonly #session: Session;
  readonly #provider: Provider;
  readonly #registry: ToolRegistryImpl;
  readonly #hooks: Hooks | undefined;
  readonly #contextConfig: ContextConfig;
  readonly #summarizer: Summarizer;
  readonly #calibrator: TokenCalibrator;
  readonly #executionConfig: ExecutionConfig;
  readonly #executionController: ExecutionController;
  readonly #executionRequirements: ExecutionOptions['requirements'];
  readonly #onModelDelta: AgentOptions['onModelDelta'];
  readonly #systemPrompt: AgentOptions['systemPrompt'];
  readonly #resolveAttachment: AgentOptions['resolveAttachment'];
  readonly #cancellation = new ActivityCancellation();
  #executionTurn: ExecutionTurnState | null = null;
  #running = false;

  constructor(options: AgentOptions) {
    this.#session = options.session;
    this.#provider = options.provider;
    this.#registry = options.registry;
    this.#hooks = options.hooks;
    this.#resolveAttachment = options.resolveAttachment;
    this.#contextConfig = resolveContextConfig(options.context?.config ?? {});
    this.#summarizer = options.context?.summarizer ?? generateRuleSummary;
    this.#executionConfig = resolveExecutionConfig(options.execution?.config ?? {});
    this.#executionController = new ExecutionController(
      this.#executionConfig,
      options.execution?.clock ?? Date.now,
    );
    this.#executionRequirements = options.execution?.requirements;
    this.#onModelDelta = options.onModelDelta;
    this.#systemPrompt = options.systemPrompt;
    const lastAssembly = options.session.state.contextAssemblies[
      options.session.state.contextAssemblies.length - 1
    ];
    this.#calibrator = new TokenCalibrator(lastAssembly?.calibration ?? 1);
  }

  get session(): Session {
    return this.#session;
  }

  get running(): boolean {
    return this.#running;
  }

  enqueue(
    text: string,
    target: QueueTarget = 'next-turn',
    attachments?: readonly AttachmentRef[],
  ): Promise<string> {
    if (typeof text !== 'string') {
      return Promise.reject(new KernelError('INVALID_INPUT', 'input text must be a string'));
    }
    if (text.trim().length === 0 && (attachments === undefined || attachments.length === 0)) {
      return Promise.reject(new KernelError('INVALID_INPUT', 'input text must not be blank'));
    }
    if (target !== 'next-turn' && target !== 'next-step') {
      return Promise.reject(new KernelError('INVALID_QUEUE_TARGET', `unknown queue target: ${String(target)}`));
    }
    const id = `input-${randomUUID()}`;
    return this.#session.command((state) => {
      if (state.inputIds.includes(id)) {
        throw new KernelError('DUPLICATE_INPUT_ID', `duplicate input id: ${id}`);
      }
      return {
        drafts: [
          {
            type: 'queue.enqueued',
            data: {
              target,
              input: {
                id,
                text,
                ...(attachments === undefined || attachments.length === 0 ? {} : { attachments }),
              },
            },
          },
        ],
        value: id,
      };
    });
  }

  remove(target: QueueTarget, ids: readonly string[]): Promise<readonly QueuedInput[]> {
    if (target !== 'next-turn' && target !== 'next-step') {
      return Promise.reject(new KernelError('INVALID_QUEUE_TARGET', `unknown queue target: ${String(target)}`));
    }
    if (!Array.isArray(ids)) {
      return Promise.reject(new KernelError('INVALID_INPUT_ID', 'ids must be an array'));
    }
    const unique: string[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || id.length === 0) {
        return Promise.reject(new KernelError('INVALID_INPUT_ID', 'input IDs must be non-empty strings'));
      }
      if (!unique.includes(id)) unique.push(id);
    }
    return this.#session.command((state) => {
      const current = target === 'next-turn' ? state.nextTurn : state.nextStep;
      const removed = current.filter((input) => unique.includes(input.id));
      if (removed.length === 0) {
        return { drafts: [], value: Object.freeze([]) as readonly QueuedInput[] };
      }
      return {
        drafts: [
          {
            type: 'queue.removed',
            data: {
              target,
              inputIds: removed.map((input) => input.id),
              reason: 'caller',
            },
          },
        ],
        value: Object.freeze(removed) as readonly QueuedInput[],
      };
    });
  }

  run(): Promise<readonly TurnResult[]> {
    if (this.#running) {
      return Promise.reject(new KernelError('AGENT_BUSY', 'an agent run is already active'));
    }
    this.#running = true;
    return this.#runLoop().finally(() => {
      this.#running = false;
    });
  }

  async cancelTurn(cause: CancelCause): Promise<boolean> {
    const validated = validateCause(cause, 'turn');
    const target = this.#cancellation.cancelTurn(validated);
    if (target === null) return false;
    const draft: AgentEventDraft = {
      type: 'cancel.requested',
      data: {
        scope: 'turn',
        turn: target.turn,
        ...(target.step === null ? {} : { step: target.step }),
        cause: validated,
      },
    };
    try {
      await this.#session.commit(draft);
      return true;
    } catch (error) {
      if (isCancelValidationError(error)) return false;
      throw error;
    }
  }

  async cancelStep(cause: CancelCause): Promise<boolean> {
    const validated = validateCause(cause, 'step');
    const target = this.#cancellation.cancelStep(validated);
    if (target === null) return false;
    const draft: AgentEventDraft = {
      type: 'cancel.requested',
      data: {
        scope: 'step',
        turn: target.turn,
        step: target.step,
        cause: validated,
      },
    };
    try {
      await this.#session.commit(draft);
      return true;
    } catch (error) {
      if (isCancelValidationError(error)) return false;
      throw error;
    }
  }

  async #runLoop(): Promise<readonly TurnResult[]> {
    const results: TurnResult[] = [];
    while (true) {
      const started = await this.#startTurn();
      if (started === null) break;
      const result = await this.#driveTurn(started);
      const turnState = findTurn(this.#session.state, started.turn);
      results.push(
        turnState?.resultKind === undefined
          ? result
          : { ...result, resultKind: turnState.resultKind },
      );
      if (result.status !== 'completed') break;
    }
    return Object.freeze(results) as readonly TurnResult[];
  }

  async #startTurn(): Promise<TurnHandle | null> {
    return this.#session.command((state) => {
      if (state.activeTurn !== null) {
        throw new KernelError('INVALID_AGENT_STATE', 'cannot start a turn while one is active');
      }
      const head = state.nextTurn[0];
      if (head === undefined) {
        return { drafts: [], value: null };
      }
      const turn = state.turns.length + 1;
      return {
        drafts: [
          {
            type: 'turn.started',
            data: { turn, inputId: head.id },
          },
        ],
        value: { turn, input: head },
      };
    });
  }

  async #driveTurn(handle: TurnHandle): Promise<TurnResult> {
    const turnSignal = this.#cancellation.beginTurn(handle.turn);
    if (this.#executionConfig.enabled) {
      let extraRequirements: readonly RequirementInput[] = [];
      if (this.#executionRequirements !== undefined) {
        try {
          extraRequirements = await this.#executionRequirements({
            instruction: handle.input.text,
            workspace: this.#session.state.workspace,
          });
        } catch {
          extraRequirements = [];
        }
      }
      this.#executionTurn = await this.#executionController.beginTurn(handle.turn, {
        instruction: handle.input.text,
        workspace: this.#session.state.workspace,
        events: this.#session.events,
        ...(extraRequirements.length === 0 ? {} : { extraRequirements }),
      });
    } else {
      this.#executionTurn = null;
    }
    try {
      while (true) {
        const state = this.#session.state;
        const turn = findTurn(state, handle.turn);
        if (turn === null || turn.status !== 'active') {
          throw new KernelError('INVALID_AGENT_STATE', 'turn disappeared while driving');
        }
        const turnCause = turn.cancelCause ??
          (turnSignal.aborted ? this.#cancellation.turnCause : null);
        if (turnCause !== null) {
          await this.#finishTurnCanceled(handle.turn, turnCause);
          return { turn: handle.turn, status: 'canceled', cause: turnCause };
        }
        if (turn.steps.length >= HARD_MAX_STEPS) {
          const failure: Failure = {
            code: 'STEP_LIMIT_EXCEEDED',
            message: `turn reached the hard limit of ${HARD_MAX_STEPS} started steps`,
          };
          await this.#failTurnWithoutStep(handle.turn, failure);
          return { turn: handle.turn, status: 'failed', error: failure };
        }

        const corrections = this.#session.state.nextStep.map((input) => input.text);
        let boundary: StepBoundary;
        try {
          boundary = await this.#startStep(handle.turn, turn.steps.length + 1);
        } catch (error) {
          if (error instanceof KernelError && error.code === 'INVALID_HOOK_RESULT') {
            const failure = failureOf(error, 'INVALID_HOOK_RESULT');
            await this.#failTurnWithoutStep(handle.turn, failure);
            return { turn: handle.turn, status: 'failed', error: failure };
          }
          throw error;
        }
        if (boundary.kind === 'turn-canceled') {
          await this.#finishTurnCanceled(handle.turn, boundary.cause);
          return { turn: handle.turn, status: 'canceled', cause: boundary.cause };
        }
        if (boundary.kind === 'step-limit') {
          const failure: Failure = {
            code: 'STEP_LIMIT_EXCEEDED',
            message: `turn reached the hard limit of ${HARD_MAX_STEPS} started steps`,
          };
          await this.#failTurnWithoutStep(handle.turn, failure);
          return { turn: handle.turn, status: 'failed', error: failure };
        }
        if (corrections.length > 0 && this.#executionTurn !== null) {
          await this.#executionController.applyCorrection(
            this.#executionTurn,
            this.#session.state.workspace,
            corrections,
          );
        }

        let stepSignal: AbortSignal;
        try {
          stepSignal = this.#cancellation.beginStep(handle.turn, boundary.step);
        } catch (error) {
          if (turnSignal.aborted) {
            const cause = this.#cancellation.turnCause ?? {
              kind: 'user' as const,
              message: 'turn canceled',
            };
            await this.#endStepCanceled(handle.turn, boundary.step, cause, true);
            return { turn: handle.turn, status: 'canceled', cause };
          }
          throw error;
        }

        const outcome = await this.#driveStep(
          handle,
          boundary.step,
          boundary.descriptors,
          boundary.snapshot,
          turnSignal,
          stepSignal,
        );
        this.#cancellation.endStep();
        if (outcome.kind === 'turn-completed') {
          return {
            turn: handle.turn,
            status: 'completed',
            finalText: outcome.finalText,
            ...(outcome.resultKind === undefined ? {} : { resultKind: outcome.resultKind }),
          };
        }
        if (outcome.kind === 'turn-canceled') {
          return {
            turn: handle.turn,
            status: 'canceled',
            cause: outcome.cause,
            resultKind: 'canceled',
          };
        }
        if (outcome.kind === 'turn-failed') {
          return {
            turn: handle.turn,
            status: 'failed',
            error: outcome.error,
            ...(outcome.resultKind === undefined ? {} : { resultKind: outcome.resultKind }),
            ...(outcome.finalText === undefined ? {} : { finalText: outcome.finalText }),
          };
        }
        // 'continue': the turn is still active; start the next step.
      }
    } finally {
      this.#cancellation.endTurn();
      this.#executionTurn = null;
    }
  }

  async #startStep(turnNumber: number, stepNumber: number): Promise<StepBoundary> {
    return this.#session.command((state) => {
      const turn = requireActiveTurnState(state, turnNumber);
      if (turn.cancelCause !== undefined) {
        return { drafts: [], value: { kind: 'turn-canceled', cause: turn.cancelCause } };
      }
      if (turn.steps.length >= HARD_MAX_STEPS) {
        return { drafts: [], value: { kind: 'step-limit' } };
      }
      const capture = this.#registry.capture();
      const all = toolDescriptors(capture.tools);
      const selected = selectToolDescriptors(this.#hooks, turnNumber, stepNumber, all);
      const inputIds = state.nextStep.map((input) => input.id);
      return {
        drafts: [
          {
            type: 'step.started',
            data: {
              turn: turnNumber,
              step: stepNumber,
              inputIds,
              registryVersion: capture.version,
              tools: selected,
            },
          },
        ],
        value: {
          kind: 'started',
          step: stepNumber,
          descriptors: selected,
          snapshot: capture.tools,
        },
      };
    });
  }

  async #driveStep(
    handle: TurnHandle,
    stepNumber: number,
    descriptors: readonly ToolDescriptor[],
    snapshot: ReadonlyMap<string, Readonly<Tool>>,
    turnSignal: AbortSignal,
    stepSignal: AbortSignal,
  ): Promise<
    | { readonly kind: 'continue' }
    | {
        readonly kind: 'turn-completed';
        readonly finalText: string;
        readonly resultKind?: TurnResult['resultKind'];
      }
    | { readonly kind: 'turn-canceled'; readonly cause: CancelCause }
    | {
        readonly kind: 'turn-failed';
        readonly error: Failure;
        readonly resultKind?: TurnResult['resultKind'];
        readonly finalText?: string;
      }
  > {
    const state = this.#session.state;
    const turn = requireActiveTurnState(state, handle.turn);
    const step = requireActiveStepState(state, handle.turn, stepNumber);
    // Re-check current evidence at every step boundary: a write from another
    // process invalidates the old pass before delivery is considered.
    await this.#verifyExecution(handle.turn, stepNumber);
    if (turnSignal.aborted || stepSignal.aborted) {
      return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
    }
    let assembly = this.#assemble(handle.turn, stepNumber);
    let summaryFailure: Failure | null = null;

    if (assembly.estimatedTokens > assembly.budget.triggerTokens || assembly.overBudget) {
      const compaction = await this.#compactContext(handle.turn, stepNumber, assembly, stepSignal);
      if (compaction.kind === 'canceled') {
        return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
      }
      if (compaction.kind === 'failed') {
        summaryFailure = compaction.error;
        assembly = this.#assemble(handle.turn, stepNumber, {
          degraded: true,
          historyIncomplete: true,
          forcePreviewAll: true,
        });
      } else if (compaction.kind === 'committed') {
        assembly = this.#assemble(handle.turn, stepNumber);
      }
    }

    try {
      await this.#commitAssembly(handle.turn, stepNumber, assembly, 0);
    } catch (error) {
      if (turnSignal.aborted || stepSignal.aborted) {
        return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
      }
      throw error;
    }
    if (assembly.overBudget) {
      const failure: Failure = {
        code: 'CONTEXT_OVER_BUDGET',
        message: `context assembly exceeds the input budget: ${assembly.bottleneck ?? 'unknown bottleneck'}` +
          (summaryFailure === null ? '' : `; summary failed: ${summaryFailure.message}`),
      };
      await this.#failActiveStep(handle.turn, stepNumber, failure);
      return { kind: 'turn-failed', error: failure };
    }

    const preDecision = await this.#evaluate('model-before', handle.turn, stepNumber, (turn) =>
      this.#executionController.beforeModel(turn, stepNumber, {
        lastSeq: this.#session.state.lastSeq,
        hasArtifacts: turn.artifacts.length > 0,
      }));
    const preAction = this.#effective(preDecision);
    if (preDecision !== null && preAction === 'deliver') {
      return this.#deliverTurn(handle.turn, stepNumber, preDecision);
    }
    if (preDecision !== null && preAction === 'intervene') {
      return this.#interveneTurn(handle.turn, stepNumber, preDecision);
    }
    if (preDecision !== null && (preAction === 'timeout' || preAction === 'stop')) {
      return this.#terminateWithDecision(handle.turn, stepNumber, preDecision);
    }

    const normalReasoning = this.#normalReasoningBudget();
    let generated = await this.#generateOnce(handle, stepNumber, assembly.messages, stepSignal, {
      retryIndex: 0,
      ...(normalReasoning === undefined ? {} : { reasoningBudget: normalReasoning }),
      validateCall: (call) => this.#validateCall(snapshot, call),
    });
    let effectiveAssembly = assembly;
    let response: ModelResponse | null = null;

    if (generated.kind === 'canceled') {
      return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
    }
    if (generated.kind === 'error') {
      if (turnSignal.aborted || stepSignal.aborted) {
        return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
      }
      if (generated.timedOut) {
        const decision = await this.#evaluate('terminal', handle.turn, stepNumber, (turn) =>
          this.#executionController.terminal(
            turn,
            stepNumber,
            { lastSeq: this.#session.state.lastSeq },
            'model_timeout',
            'EXECUTION_TIMEOUT',
          ));
        if (this.#effective(decision) === 'timeout' || this.#effective(decision) === 'stop') {
          return this.#terminateWithDecision(handle.turn, stepNumber, decision as ExecutionDecision);
        }
        const failure: Failure = { code: 'PROVIDER_ERROR', message: 'model call timed out' };
        await this.#failActiveStep(handle.turn, stepNumber, failure);
        return { kind: 'turn-failed', error: failure };
      }
      if (generated.truncated && this.#executionConfig.deadlines) {
        const synthetic: ModelResponse = {
          text: '',
          calls: [],
          truncated: true,
          stopReason: 'length',
        };
        const resolved = await this.#resolveTruncation(
          handle,
          stepNumber,
          effectiveAssembly,
          snapshot,
          turnSignal,
          stepSignal,
          {
            response: synthetic,
            truncation: generated.truncation ?? {
              stage: 'unknown',
              usableCalls: 0,
              validatedCalls: 0,
              callNames: [],
            },
          },
        );
        if (resolved.kind !== 'response') return resolved;
        response = resolved.response;
        effectiveAssembly = resolved.assembly;
      } else if (!isContextLengthError(generated.error)) {
        const truncated = generated.truncated;
        const failure: Failure = truncated
          ? {
              code: this.#executionConfig.deadlines
                ? 'MODEL_OUTPUT_TRUNCATED'
                : 'INVALID_MODEL_RESPONSE',
              message: 'model output was truncated; no tool call was executed',
            }
          : (() => {
              const failure = failureOf(generated.error, 'PROVIDER_ERROR');
              return {
                code: failure.code === 'INVALID_MODEL_RESPONSE'
                  ? 'INVALID_MODEL_RESPONSE'
                  : 'PROVIDER_ERROR',
                message: generated.error instanceof Error
                  ? generated.error.message
                  : String(generated.error),
              };
            })();
        await this.#evaluate('terminal', handle.turn, stepNumber, (executionTurn) =>
          this.#executionController.terminal(
            executionTurn,
            stepNumber,
            { lastSeq: this.#session.state.lastSeq },
            truncated && this.#executionConfig.deadlines
              ? 'truncation_wrap_up'
              : 'model_error',
            failure.code,
          ));
        await this.#failActiveStep(handle.turn, stepNumber, failure, { resultKind: 'failed' });
        return { kind: 'turn-failed', error: failure, resultKind: 'failed' };
      } else {
        // The provider rejected the request as too long. Lower the budget,
        // reassemble and resend at most once. No tool has run for this step.
        const tightened = this.#assemble(handle.turn, stepNumber, {
          budgetScale: 0.5,
          forcePreviewAll: true,
          degraded: true,
          historyIncomplete: true,
        });
        if (tightened.overBudget) {
          const failure: Failure = {
            code: 'CONTEXT_OVER_BUDGET',
            message: `provider rejected the request as too long; reassembly still exceeds the budget: ` +
              `${tightened.bottleneck ?? 'unknown bottleneck'}`,
          };
          await this.#failActiveStep(handle.turn, stepNumber, failure);
          return { kind: 'turn-failed', error: failure };
        }
        try {
          await this.#commitAssembly(handle.turn, stepNumber, tightened, 1);
        } catch (commitError) {
          if (turnSignal.aborted || stepSignal.aborted) {
            return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
          }
          throw commitError;
        }
        const retried = await this.#generateOnce(handle, stepNumber, tightened.messages, stepSignal, {
          retryIndex: 1,
          ...(normalReasoning === undefined ? {} : { reasoningBudget: normalReasoning }),
          validateCall: (call) => this.#validateCall(snapshot, call),
        });
        if (retried.kind === 'canceled') {
          return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
        }
        if (retried.kind === 'error') {
          const failure: Failure = {
            code: isContextLengthError(retried.error) ? 'CONTEXT_OVER_BUDGET' : 'PROVIDER_ERROR',
            message: `provider failed again after one budget-lowered retry: ` +
              `${retried.error instanceof Error ? retried.error.message : String(retried.error)}`,
          };
          await this.#failActiveStep(handle.turn, stepNumber, failure);
          return { kind: 'turn-failed', error: failure };
        }
        effectiveAssembly = tightened;
        response = retried.response;
      }
    } else {
      response = generated.response;
    }

    if (response === null) {
      throw new KernelError('INVALID_AGENT_STATE', 'model response disappeared');
    }
    if (this.#executionConfig.deadlines &&
      (response.truncated === true || (response.text.length === 0 && response.calls.length === 0))) {
      const info = generated.kind === 'ok' && generated.truncation !== undefined
        ? generated.truncation
        : this.#truncationInfo(
            response,
            this.#executionConfig.truncationRetryMaxOutputTokens ?? undefined,
            (call) => this.#validateCall(snapshot, call),
          );
      const resolved = await this.#resolveTruncation(
        handle,
        stepNumber,
        effectiveAssembly,
        snapshot,
        turnSignal,
        stepSignal,
        { response, truncation: info },
      );
      if (resolved.kind !== 'response') return resolved;
      response = resolved.response;
      effectiveAssembly = resolved.assembly;
    }
    if (response.text.length === 0 && response.calls.length === 0) {
      // Legacy shape check when the deadline stage is off: an empty response
      // is invalid and must not become an event.
      const failure: Failure = {
        code: 'INVALID_MODEL_RESPONSE',
        message: 'empty response must contain non-empty text',
      };
      await this.#failActiveStep(handle.turn, stepNumber, failure);
      return { kind: 'turn-failed', error: failure };
    }
    this.#calibrator.observe(
      Math.max(1, Math.ceil(effectiveAssembly.estimatedTokens / effectiveAssembly.calibration)),
      response.usage,
    );

    const selectedNames = new Set(descriptors.map((descriptor) => descriptor.name));
    for (const call of response.calls) {
      if (!selectedNames.has(call.name)) {
        const failure: Failure = {
          code: 'UNKNOWN_TOOL',
          message: `tool is not available in this step: ${call.name}`,
        };
        await this.#failActiveStep(handle.turn, stepNumber, failure);
        return { kind: 'turn-failed', error: failure };
      }
    }
    const batchIds = new Set<string>();
    for (const call of response.calls) {
      if (batchIds.has(call.id) || state.callIds.includes(call.id)) {
        const failure: Failure = {
          code: 'DUPLICATE_CALL_ID',
          message: `duplicate callId in model response: ${call.id}`,
        };
        await this.#failActiveStep(handle.turn, stepNumber, failure);
        return { kind: 'turn-failed', error: failure };
      }
      batchIds.add(call.id);
    }
    const limit = state.limits.maxParallelToolCalls;
    if (response.calls.length > limit) {
      const failure: Failure = {
        code: 'TOOL_CALL_LIMIT_EXCEEDED',
        message: `model returned ${response.calls.length} tool calls; the limit is ${limit}`,
      };
      await this.#failActiveStep(handle.turn, stepNumber, failure);
      return { kind: 'turn-failed', error: failure };
    }

    const messageId = `msg-${randomUUID()}`;
    try {
      await this.#session.commit({
        type: 'model.responded',
        data: {
          turn: handle.turn,
          step: stepNumber,
          messageId,
          text: response.text,
          calls: response.calls,
          ...(response.usage === undefined ? {} : { usage: response.usage }),
          ...(response.stopReason === undefined ? {} : { stopReason: response.stopReason }),
          ...(response.truncated === true ? { truncated: true } : {}),
        },
      });
    } catch (error) {
      if (turnSignal.aborted || stepSignal.aborted) {
        return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
      }
      throw error;
    }

    if (turnSignal.aborted || stepSignal.aborted) {
      return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
    }

    const responseDecision = await this.#evaluate('model-after', handle.turn, stepNumber, (turn) =>
      this.#executionController.afterResponse(turn, stepNumber, {
        lastSeq: this.#session.state.lastSeq,
        response,
      }));
    const responseAction = this.#effective(responseDecision);
    if (responseDecision !== null && responseAction === 'deliver') {
      return this.#deliverTurn(handle.turn, stepNumber, responseDecision);
    }
    if (responseDecision !== null && responseAction === 'intervene') {
      return this.#interveneTurn(handle.turn, stepNumber, responseDecision);
    }
    if (responseDecision !== null && (responseAction === 'timeout' || responseAction === 'stop')) {
      return this.#terminateWithDecision(handle.turn, stepNumber, responseDecision);
    }

    if (response.calls.length === 0) {
      return this.#decideCompletion(handle.turn, stepNumber, messageId, response.text);
    }

    let writeCalls = 0;
    const requestedDetails = response.calls.map((call) => ({
      callId: call.id,
      tool: call.name,
      args: call.args,
      dangerous: snapshot.get(call.name)?.dangerous === true,
    }));
    for (const detail of requestedDetails) {
      if (detail.dangerous) writeCalls += 1;
    }
    const toolsDecision = await this.#evaluate('model-after', handle.turn, stepNumber, (turn) =>
      this.#executionController.beforeTools(turn, stepNumber, {
        lastSeq: this.#session.state.lastSeq,
        calls: response.calls.length,
        writeCalls,
        callsDetail: requestedDetails,
      }));
    const toolsAction = this.#effective(toolsDecision);
    if (toolsDecision !== null && toolsAction === 'intervene') {
      await this.#blockCalls(handle.turn, stepNumber, toolsDecision.reason);
      return this.#interveneTurn(handle.turn, stepNumber, toolsDecision);
    }
    if (toolsDecision !== null && (toolsAction === 'timeout' || toolsAction === 'stop')) {
      await this.#blockCalls(handle.turn, stepNumber, toolsDecision.reason);
      return this.#terminateWithDecision(handle.turn, stepNumber, toolsDecision);
    }

    await this.#processToolCalls(
      handle.turn,
      stepNumber,
      response.calls,
      descriptors,
      snapshot,
      turnSignal,
      stepSignal,
    );

    await this.#verifyExecution(handle.turn, stepNumber);
    const settledStep = findStep(this.#session.state, handle.turn, stepNumber);
    const settledDetails = settledStep?.calls.map((call) => ({
      callId: call.callId,
      tool: call.name,
      args: call.args,
      dangerous: snapshot.get(call.name)?.dangerous === true,
      status: call.status,
      ...(call.output === undefined ? {} : { output: call.output }),
      ...(call.error === undefined ? {} : { errorCode: call.error.code }),
    })) ?? [];
    const postDecision = await this.#evaluate('tools-after', handle.turn, stepNumber, (turn) =>
      this.#executionController.afterTools(turn, stepNumber, {
        lastSeq: this.#session.state.lastSeq,
        calls: response.calls.length,
        callsDetail: settledDetails,
        hasArtifacts: turn.artifacts.length > 0,
      }));
    const postAction = this.#effective(postDecision);
    if (postDecision !== null && postAction === 'deliver') {
      return this.#deliverTurn(handle.turn, stepNumber, postDecision);
    }
    if (postDecision !== null && postAction === 'intervene') {
      return this.#interveneTurn(handle.turn, stepNumber, postDecision);
    }
    if (postDecision !== null && (postAction === 'timeout' || postAction === 'stop')) {
      return this.#terminateWithDecision(handle.turn, stepNumber, postDecision);
    }

    return this.#closeStep(handle.turn, stepNumber, turnSignal, stepSignal);
  }

  async #evaluate(
    point: ExecutionDecision['point'],
    turnNumber: number,
    stepNumber: number,
    compute: (turn: ExecutionTurnState) => ExecutionDecision | Promise<ExecutionDecision>,
  ): Promise<ExecutionDecision | null> {
    const turn = this.#executionTurn;
    if (turn === null) return null;
    this.#executionController.noteSeq(turn, this.#session.state.lastSeq);
    const decision = await compute(turn);
    if (!this.#executionConfig.observe) return decision;
    const state = this.#session.state;
    if (state.activeTurn !== turnNumber || state.activeStep !== stepNumber) return decision;
    await this.#session.commit({
      type: 'execution.decision',
      data: {
        turn: turnNumber,
        step: stepNumber,
        point,
        stage: decision.stage,
        action: decision.action,
        reason: decision.reason,
        remainingMs: decision.remainingMs,
        deadlinePhase: decision.deadlinePhase,
        progressWindow: [...decision.progressWindow],
        basedOnSeqs: [...decision.basedOnSeqs],
        taskVersion: turn.ledger?.taskVersion ?? null,
        ...(decision.strategy === undefined ? {} : { strategy: decision.strategy }),
        ...(decision.previousStrategy === undefined
          ? {}
          : { previousStrategy: decision.previousStrategy }),
        ...(decision.methodChanges === undefined
          ? {}
          : { methodChanges: decision.methodChanges }),
        ...(decision.reservedMs === undefined ? {} : { reservedMs: decision.reservedMs }),
        ...(decision.truncationStage === undefined
          ? {}
          : { truncationStage: decision.truncationStage }),
        ...(decision.actualMs === undefined ? {} : { actualMs: decision.actualMs }),
        ...(decision.usageUnknown === undefined
          ? {}
          : { usageUnknown: decision.usageUnknown }),
        ...(decision.subgoalId === undefined ? {} : { subgoalId: decision.subgoalId }),
        ...(decision.parentId === undefined ? {} : { parentId: decision.parentId }),
      },
    });
    return decision;
  }

  /**
   * Whether the owning rollout stage is enabled. `continue` always wins and a
   * disabled stage leaves legacy behaviour untouched.
   */
  #effective(decision: ExecutionDecision | null): ExecutionDecision['action'] {
    if (decision === null || !this.#executionConfig.enabled) return 'continue';
    if (decision.action === 'continue') return 'continue';
    if (decision.action === 'deliver') {
      return this.#executionConfig.completion ? 'deliver' : 'continue';
    }
    if (decision.action === 'intervene') {
      if (decision.requires === 'completion') {
        return this.#executionConfig.completion ? 'intervene' : 'continue';
      }
      return this.#executionConfig.progress ? 'intervene' : 'continue';
    }
    if (decision.requires === 'deadlines') {
      return this.#executionConfig.deadlines ? decision.action : 'continue';
    }
    if (decision.requires === 'completion') {
      return this.#executionConfig.completion ? decision.action : 'continue';
    }
    if (decision.requires === 'progress') {
      return this.#executionConfig.progress ? decision.action : 'continue';
    }
    return 'continue';
  }

  async #recordRequest(data: {
    readonly turn: number;
    readonly step: number;
    readonly kind: 'model' | 'tool' | 'summary';
    readonly tool?: string;
    readonly callId?: string;
    readonly startedAt: number;
    readonly endedAt: number;
    readonly rawStopReason: string | null;
    readonly stopReason: 'stop' | 'length' | 'tool_use' | 'error' | 'canceled' | 'timeout' | 'unknown';
    readonly truncated: boolean;
    readonly canceled: boolean;
    readonly timedOut: boolean;
    readonly retries: number;
    readonly errorCode?: string;
    readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
    readonly outputCap?: number;
    readonly reasoningCap?: number;
    readonly truncationStage?: 'reasoning' | 'output' | 'tool_args' | 'unknown';
    readonly usableCalls?: number;
    readonly callNames?: readonly string[];
    readonly validatedCalls?: number;
    readonly reservedMs?: number;
  }): Promise<void> {
    if (!this.#executionConfig.enabled || !this.#executionConfig.observe) return;
    await this.#session.commit({
      type: 'request.record',
      data: {
        turn: data.turn,
        step: data.step,
        kind: data.kind,
        ...(data.tool === undefined ? {} : { tool: data.tool }),
        ...(data.callId === undefined ? {} : { callId: data.callId }),
        startedAt: new Date(data.startedAt).toISOString(),
        endedAt: new Date(data.endedAt).toISOString(),
        durationMs: Math.max(0, Math.round(data.endedAt - data.startedAt)),
        rawStopReason: data.rawStopReason,
        stopReason: data.stopReason,
        truncated: data.truncated,
        canceled: data.canceled,
        timedOut: data.timedOut,
        retries: data.retries,
        ...(data.errorCode === undefined ? {} : { errorCode: data.errorCode }),
        ...(data.usage === undefined ? {} : { usage: data.usage }),
        ...(data.outputCap === undefined ? {} : { outputCap: data.outputCap }),
        ...(data.reasoningCap === undefined ? {} : { reasoningCap: data.reasoningCap }),
        ...(data.truncationStage === undefined ? {} : { truncationStage: data.truncationStage }),
        ...(data.usableCalls === undefined ? {} : { usableCalls: data.usableCalls }),
        ...(data.callNames === undefined ? {} : { callNames: data.callNames }),
        ...(data.validatedCalls === undefined ? {} : { validatedCalls: data.validatedCalls }),
        ...(data.reservedMs === undefined ? {} : { reservedMs: data.reservedMs }),
      },
    });
    const turn = this.#executionTurn;
    if (turn !== null) {
      const usageKnown = data.kind !== 'model' || data.usage !== undefined;
      this.#executionController.noteSpend(
        turn,
        Math.max(0, data.endedAt - data.startedAt),
        usageKnown,
      );
    }
  }

  async #verifyExecution(turnNumber: number, stepNumber: number): Promise<void> {
    const turn = this.#executionTurn;
    if (turn === null || !this.#executionConfig.completion) return;
    const workspace = this.#session.state.workspace;
    let records: readonly VerificationRecord[];
    try {
      records = await this.#executionController.verify(
        turn,
        workspace,
        this.#session.state.lastSeq,
      );
    } catch {
      // A verifier failure must not abort the task; the requirements simply
      // stay unverified and cannot trigger a direct delivery.
      return;
    }
    for (const record of records) {
      const state = this.#session.state;
      if (state.activeTurn !== turnNumber || state.activeStep !== stepNumber) return;
      await this.#session.commit({
        type: 'verification.result',
        data: {
          turn: turnNumber,
          step: stepNumber,
          requirementId: record.requirementId,
          taskVersion: record.taskVersion,
          artifactVersion: record.artifactVersion,
          evidenceSeq: record.evidenceSeq,
          result: record.result,
          ...(record.detail === undefined ? {} : { detail: record.detail.slice(0, 380) }),
        },
      });
    }
  }

  async #deliverTurn(
    turnNumber: number,
    stepNumber: number,
    decision: ExecutionDecision,
  ): Promise<{
    readonly kind: 'turn-completed';
    readonly finalText: string;
    readonly resultKind?: TurnResult['resultKind'];
  }> {
    const turn = this.#executionTurn;
    const finalText = decision.receipt ??
      turn?.ledger?.receipt() ??
      '已验证交付。';
    const resultKind = decision.resultKind ?? 'verified_delivery';
    await this.#session.command((state) => {
      requireActiveTurnState(state, turnNumber);
      requireActiveStepState(state, turnNumber, stepNumber);
      return {
        drafts: [
          {
            type: 'step.ended',
            data: { turn: turnNumber, step: stepNumber, status: 'completed' },
          },
          {
            type: 'turn.ended',
            data: {
              turn: turnNumber,
              status: 'completed',
              resultKind,
              finalText,
            },
          },
        ],
        value: undefined,
      };
    });
    return { kind: 'turn-completed', finalText, resultKind };
  }

  async #blockCalls(turnNumber: number, stepNumber: number, reason: string): Promise<void> {
    const step = findStep(this.#session.state, turnNumber, stepNumber);
    if (step === null) return;
    for (const call of step.calls) {
      if (isTerminalToolStatus(call.status)) continue;
      if (call.status !== 'declared') continue;
      await this.#commitToolFinished(turnNumber, stepNumber, call.callId, {
        status: 'not_started',
        error: {
          code: 'EXECUTION_BLOCKED',
          message: `tool call was not executed: ${reason}`,
        },
        origin: 'runtime',
      });
    }
  }

  async #interveneTurn(
    turnNumber: number,
    stepNumber: number,
    decision: ExecutionDecision,
  ): Promise<{ readonly kind: 'continue' }> {
    if (decision.guidance !== undefined && decision.guidance.length > 0) {
      await this.enqueue(decision.guidance, 'next-step');
    }
    await this.#session.command((state) => {
      requireActiveTurnState(state, turnNumber);
      requireActiveStepState(state, turnNumber, stepNumber);
      return {
        drafts: [
          {
            type: 'step.ended',
            data: { turn: turnNumber, step: stepNumber, status: 'completed' },
          },
        ],
        value: undefined,
      };
    });
    return { kind: 'continue' };
  }

  #isTruncationError(error: unknown): boolean {
    const failure = failureOf(error, 'INVALID_MODEL_RESPONSE');
    if (failure.code === 'MODEL_OUTPUT_TRUNCATED') return true;
    return failure.code === 'INVALID_MODEL_RESPONSE' &&
      /截断|max_tokens|truncat/i.test(failure.message);
  }

  #canRecoverTruncation(): boolean {
    const turn = this.#executionTurn;
    if (turn === null || !this.#executionConfig.deadlines) return false;
    return turn.truncationRecoveries < this.#executionConfig.maxTruncationRecoveries;
  }

  #useTruncationRecovery(): void {
    const turn = this.#executionTurn;
    if (turn === null) return;
    turn.truncationRecoveries += 1;
  }

  async #terminateWithDecision(
    turnNumber: number,
    stepNumber: number,
    decision: ExecutionDecision,
  ): Promise<{ readonly kind: 'turn-failed'; readonly error: Failure; readonly resultKind?: TurnResult['resultKind']; readonly finalText?: string }> {
    const turn = this.#executionTurn;
    const resultKind = decision.resultKind ?? (
      turn !== null && turn.artifacts.length > 0 ? 'partial' : 'failed'
    );
    const error: Failure = {
      code: decision.errorCode ?? 'EXECUTION_STOPPED',
      message: decision.reason,
    };
    const finalText = decision.receipt ?? (
      turn === null ? undefined : this.#executionController.receipt(
        turn,
        resultKind === 'partial' ? 'partial' : 'failed',
        decision.reason,
      )
    );
    await this.#failActiveStep(turnNumber, stepNumber, error, {
      resultKind,
      ...(finalText === undefined ? {} : { finalText }),
    });
    return {
      kind: 'turn-failed',
      error,
      resultKind,
      ...(finalText === undefined ? {} : { finalText }),
    };
  }

  #withImages(messages: readonly ModelMessage[]): readonly ModelMessage[] {
    const resolver = this.#resolveAttachment;
    if (resolver === undefined) return messages;
    return messages.map((message) => {
      if (message.role !== 'user' || message.attachments === undefined || message.attachments.length === 0) {
        return message;
      }
      const images: AttachmentImage[] = [];
      for (const attachment of message.attachments) {
        try {
          const resolved = resolver(attachment.id);
          if (resolved !== null) images.push(resolved);
        } catch {
          // Missing/unreadable attachments are skipped; metadata remains in state.
        }
      }
      return images.length === 0 ? message : Object.freeze({ ...message, images: Object.freeze(images) });
    });
  }

  #buildRequest(
    handle: TurnHandle,
    stepNumber: number,
    messages: readonly ModelMessage[],
    signal: AbortSignal,
    options: {
      readonly recoveryAttempt?: number;
      readonly maxOutputTokens?: number;
      readonly reasoningBudget?: number;
    } = {},
  ) {
    const state = this.#session.state;
    const step = requireActiveStepState(state, handle.turn, stepNumber);
    return {
      sessionId: state.sessionId,
      turn: handle.turn,
      step: stepNumber,
      turnInput: handle.input,
      messages: this.#withImages(messages),
      tools: step.tools,
      signal,
      ...(options.recoveryAttempt === undefined
        ? {}
        : { recoveryAttempt: options.recoveryAttempt }),
      ...(options.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: options.maxOutputTokens }),
      ...(options.reasoningBudget === undefined
        ? {}
        : { reasoningBudget: options.reasoningBudget }),
      // Live text is display-only: no event is written and no session state
      // changes here. Deltas stop once the call signal (step cancel, deadline)
      // aborts, so a canceled request never keeps painting the UI.
      ...(this.#onModelDelta === undefined
        ? {}
        : {
            onTextDelta: (text: string) => {
              if (text.length === 0 || signal.aborted) return;
              this.#onModelDelta?.({
                turn: handle.turn,
                step: stepNumber,
                text,
              });
            },
          }),
    };
  }

  /**
   * One provider generation with the unified deadline, one request.record and
   * response normalization. Recovery retries use the same path so every call
   * is timed and recorded independently.
   */
  async #generateOnce(
    handle: TurnHandle,
    stepNumber: number,
    messages: readonly ModelMessage[],
    stepSignal: AbortSignal,
    options: GenerateOptions,
  ): Promise<Generated> {
    const turn = this.#executionTurn;
    const now = this.#executionController.now();
    const baseBudget = turn === null
      ? null
      : callBudgetMs(this.#executionConfig, turn.startedAt, now, 'model');
    const budget = options.timeoutMs === undefined
      ? baseBudget
      : baseBudget === null
        ? options.timeoutMs
        : Math.min(baseBudget, options.timeoutMs);
    const callSignal = createCallSignal(stepSignal, budget);
    const startedAt = this.#executionController.now();
    let raw: unknown;
    let error: unknown = null;
    const invocation = Promise.resolve().then(() =>
      this.#provider.generate(
        this.#buildRequest(handle, stepNumber, messages, callSignal.signal, {
          ...(options.recoveryAttempt === undefined
            ? {}
            : { recoveryAttempt: options.recoveryAttempt }),
          ...(options.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: options.maxOutputTokens }),
          ...(options.reasoningBudget === undefined
            ? {}
            : { reasoningBudget: options.reasoningBudget }),
        }),
      ));
    const raced = await raceAbort(invocation, callSignal.signal);
    if (raced.kind === 'canceled') {
      error = new KernelError('PROVIDER_CANCELED', 'model call aborted');
    } else if (raced.kind === 'error') {
      error = raced.error;
    } else {
      raw = raced.value;
    }
    const timedOut = callSignal.timedOut();
    callSignal.cleanup();
    const endedAt = this.#executionController.now();
    const stopped = stepSignal.aborted;
    const outputCap = options.maxOutputTokens;

    if (error !== null) {
      const failure = failureOf(error, 'PROVIDER_ERROR');
      const truncated = this.#isTruncationError(error);
      const truncation = truncated
        ? this.#truncationInfoFromError(error, outputCap)
        : undefined;
      await this.#recordRequest({
        turn: handle.turn,
        step: stepNumber,
        kind: 'model',
        startedAt,
        endedAt,
        rawStopReason: truncated ? 'max_tokens' : null,
        stopReason: timedOut ? 'timeout' : stopped ? 'canceled' : truncated ? 'length' : 'error',
        truncated,
        canceled: stopped && !timedOut,
        timedOut,
        retries: options.retryIndex,
        ...(timedOut || stopped || truncated ? {} : { errorCode: failure.code }),
        ...this.#truncationRecordFields(truncation, outputCap, options),
      });
      if (stopped && !timedOut) return { kind: 'canceled' };
      return {
        kind: 'error',
        error,
        timedOut,
        truncated,
        ...(truncation === undefined ? {} : { truncation }),
      };
    }

    if (stopped) {
      await this.#recordRequest({
        turn: handle.turn,
        step: stepNumber,
        kind: 'model',
        startedAt,
        endedAt,
        rawStopReason: null,
        stopReason: 'canceled',
        truncated: false,
        canceled: true,
        timedOut: false,
        retries: options.retryIndex,
        ...this.#truncationRecordFields(undefined, outputCap, options),
      });
      return { kind: 'canceled' };
    }

    let response: ModelResponse;
    try {
      response = normalizeModelResponse(raw);
    } catch (normalizeError) {
      const truncated = this.#isTruncationError(normalizeError);
      const truncation = truncated
        ? this.#truncationInfoFromError(normalizeError, outputCap)
        : undefined;
      await this.#recordRequest({
        turn: handle.turn,
        step: stepNumber,
        kind: 'model',
        startedAt,
        endedAt,
        rawStopReason: truncated ? 'max_tokens' : null,
        stopReason: truncated ? 'length' : 'error',
        truncated,
        canceled: false,
        timedOut: false,
        retries: options.retryIndex,
        ...(truncated ? {} : { errorCode: failureOf(normalizeError, 'INVALID_MODEL_RESPONSE').code }),
        ...this.#truncationRecordFields(truncation, outputCap, options),
      });
      return {
        kind: 'error',
        error: normalizeError,
        timedOut: false,
        truncated,
        ...(truncation === undefined ? {} : { truncation }),
      };
    }

    const truncated = response.truncated === true;
    const truncation = truncated
      ? this.#truncationInfo(response, outputCap, options.validateCall)
      : undefined;
    await this.#recordRequest({
      turn: handle.turn,
      step: stepNumber,
      kind: 'model',
      startedAt,
      endedAt,
      rawStopReason: response.rawStopReason ?? (truncated ? 'max_tokens' : null),
      stopReason: truncated
        ? 'length'
        : response.stopReason === undefined
          ? (response.calls.length > 0 ? 'tool_use' : 'stop')
          : (response.stopReason as 'stop' | 'length' | 'tool_use'),
      truncated,
      canceled: false,
      timedOut: false,
      retries: options.retryIndex,
      ...(response.usage === undefined ? {} : { usage: response.usage }),
      ...this.#truncationRecordFields(truncation, outputCap, options),
    });
    return {
      kind: 'ok',
      response,
      ...(truncation === undefined ? {} : { truncation }),
    };
  }

  #truncationInfo(
    response: ModelResponse,
    outputCap: number | undefined,
    validate?: (call: ModelResponse['calls'][number]) => boolean,
  ): TruncationInfo {
    const calls = response.calls;
    const validatedCalls = validate === undefined
      ? 0
      : calls.reduce((count, call) => count + (validate(call) ? 1 : 0), 0);
    const stage: TruncationInfo['stage'] = calls.length > 0
      ? (validatedCalls < calls.length ? 'tool_args' : 'output')
      : (response.text.length === 0 ? 'reasoning' : 'output');
    return {
      stage,
      usableCalls: calls.length,
      validatedCalls,
      callNames: Object.freeze(calls.slice(0, 8).map((call) =>
        /^[a-z][a-z0-9_]*$/.test(call.name) ? call.name : 'invalid_name')),
      ...(outputCap === undefined ? {} : { outputCap }),
    };
  }

  #truncationInfoFromError(error: unknown, outputCap: number | undefined): TruncationInfo {
    const message = error instanceof Error ? error.message : String(error);
    const reasoning = /thinking|reasoning|思考|推理|空内容|only returned/i.test(message);
    return {
      stage: reasoning ? 'reasoning' : 'unknown',
      usableCalls: 0,
      validatedCalls: 0,
      callNames: Object.freeze([]) as readonly string[],
      ...(outputCap === undefined ? {} : { outputCap }),
    };
  }

  #truncationRecordFields(
    truncation: TruncationInfo | undefined,
    outputCap: number | undefined,
    options: GenerateOptions,
  ): {
    readonly outputCap?: number;
    readonly reasoningCap?: number;
    readonly truncationStage?: TruncationInfo['stage'];
    readonly usableCalls?: number;
    readonly callNames?: readonly string[];
    readonly validatedCalls?: number;
    readonly reservedMs?: number;
  } {
    return {
      ...(outputCap === undefined ? {} : { outputCap }),
      ...(options.reasoningBudget === undefined ? {} : { reasoningCap: options.reasoningBudget }),
      ...(truncation === undefined
        ? {}
        : {
            truncationStage: truncation.stage,
            usableCalls: truncation.usableCalls,
            callNames: truncation.callNames,
            validatedCalls: truncation.validatedCalls,
          }),
      ...(options.timeoutMs === undefined ? {} : { reservedMs: options.timeoutMs }),
    };
  }

  async #resolveTruncation(
    handle: TurnHandle,
    stepNumber: number,
    assembly: AssembleResult,
    snapshot: ReadonlyMap<string, Readonly<Tool>>,
    turnSignal: AbortSignal,
    stepSignal: AbortSignal,
    initial: { readonly response: ModelResponse; readonly truncation: TruncationInfo },
  ): Promise<
    | { readonly kind: 'response'; readonly response: ModelResponse; readonly assembly: AssembleResult }
    | { readonly kind: 'continue' }
    | { readonly kind: 'turn-canceled'; readonly cause: CancelCause }
    | {
        readonly kind: 'turn-failed';
        readonly error: Failure;
        readonly resultKind?: TurnResult['resultKind'];
        readonly finalText?: string;
      }
  > {
    const handling = await this.#handleTruncation(
      handle,
      stepNumber,
      assembly,
      snapshot,
      stepSignal,
      initial,
    );
    if (handling.kind === 'canceled') {
      return this.#handleStepCancellation(handle.turn, stepNumber, turnSignal, stepSignal);
    }
    if (handling.kind === 'terminal') {
      return this.#terminateWithDecision(handle.turn, stepNumber, handling.decision);
    }
    if (handling.kind === 'error') {
      const failure: Failure = {
        code: 'PROVIDER_ERROR',
        message: handling.error instanceof Error
          ? handling.error.message
          : String(handling.error),
      };
      await this.#failActiveStep(handle.turn, stepNumber, failure);
      return { kind: 'turn-failed', error: failure };
    }
    if (handling.kind === 'allow') {
      return { kind: 'response', response: handling.response, assembly };
    }
    return {
      kind: 'response',
      response: handling.response,
      assembly: handling.assembly,
    };
  }

  /** Only send a reasoning cap when the provider explicitly supports one. */
  #normalReasoningBudget(): number | undefined {
    if (this.#provider.capabilities?.reasoningBudget !== true) return undefined;
    return this.#executionConfig.reasoningBudgetTokens ?? undefined;
  }

  #validateCall(
    snapshot: ReadonlyMap<string, Readonly<Tool>>,
    call: ModelResponse['calls'][number],
  ): boolean {
    const tool = snapshot.get(call.name);
    if (tool === undefined) return false;
    try {
      tool.validate(call.args as JsonValue);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * v2 truncation handling: never mechanically halve the output cap. The
   * first recovery shrinks the request and keeps the cap; a second truncation
   * switches to a minimal-action strategy. Recovery time is capped at 25% of
   * available action time. A truncated call may proceed only when the opt-in
   * flag is set and every call validates.
   */
  async #handleTruncation(
    handle: TurnHandle,
    stepNumber: number,
    assembly: AssembleResult,
    snapshot: ReadonlyMap<string, Readonly<Tool>>,
    stepSignal: AbortSignal,
    initial: { readonly response: ModelResponse; readonly truncation: TruncationInfo },
  ): Promise<TruncationHandling> {
    const turn = this.#executionTurn;
    if (turn === null) {
      return { kind: 'response', response: initial.response, assembly };
    }
    if (this.#executionConfig.allowValidatedTruncatedCalls &&
      initial.truncation.usableCalls > 0 &&
      initial.truncation.validatedCalls === initial.truncation.usableCalls) {
      await this.#evaluate('model-after', handle.turn, stepNumber, (executionTurn) =>
        this.#executionController.allowTruncatedCalls(executionTurn, stepNumber, {
          lastSeq: this.#session.state.lastSeq,
          response: initial.response,
          truncation: initial.truncation,
        }));
      return { kind: 'allow', response: initial.response };
    }

    let response = initial.response;
    let truncation = initial.truncation;
    let currentAssembly = assembly;
    while (true) {
      const decision = await this.#evaluate('model-after', handle.turn, stepNumber, (executionTurn) =>
        this.#executionController.afterResponse(executionTurn, stepNumber, {
          lastSeq: this.#session.state.lastSeq,
          response,
          truncation,
        }));
      if (decision === null) return { kind: 'response', response, assembly: currentAssembly };
      const action = this.#effective(decision);
      if (action === 'stop' || action === 'timeout') {
        return { kind: 'terminal', decision };
      }
      if (decision.recover !== 'truncated') {
        return { kind: 'response', response, assembly: currentAssembly };
      }
      const strategy = decision.strategy ?? 'shrink_request_keep_cap';
      const timeout = this.#executionController.recoveryBudgetMs(turn);
      if (timeout !== null && timeout <= 0) {
        const wrap = await this.#evaluate('terminal', handle.turn, stepNumber, (executionTurn) =>
          this.#executionController.terminal(
            executionTurn,
            stepNumber,
            { lastSeq: this.#session.state.lastSeq },
            'truncation_no_budget',
            'MODEL_OUTPUT_TRUNCATED',
          ));
        return wrap === null
          ? { kind: 'error', error: new Error('truncation recovery has no time budget') }
          : { kind: 'terminal', decision: wrap };
      }
      this.#executionController.markTruncationRecovery(turn, strategy);
      const scale = strategy === 'minimal_action_keep_cap'
        ? this.#executionConfig.truncationMinimalRequestScale
        : this.#executionConfig.truncationRequestScale;
      let tightened = this.#assemble(handle.turn, stepNumber, {
        budgetScale: scale,
        forcePreviewAll: true,
        degraded: true,
        historyIncomplete: true,
      });
      if (tightened.overBudget) {
        tightened = this.#assemble(handle.turn, stepNumber, {
          budgetScale: 0.5,
          forcePreviewAll: true,
          degraded: true,
          historyIncomplete: true,
        });
      }
      if (tightened.overBudget) {
        const wrap = await this.#evaluate('terminal', handle.turn, stepNumber, (executionTurn) =>
          this.#executionController.terminal(
            executionTurn,
            stepNumber,
            { lastSeq: this.#session.state.lastSeq },
            'truncation_context_over_budget',
            'CONTEXT_OVER_BUDGET',
          ));
        return wrap === null
          ? { kind: 'error', error: new Error('recovery context exceeds the input budget') }
          : { kind: 'terminal', decision: wrap };
      }
      try {
        await this.#commitAssembly(
          handle.turn,
          stepNumber,
          tightened,
          turn.truncationRecoveries,
        );
      } catch (error) {
        if (stepSignal.aborted) return { kind: 'canceled' };
        throw error;
      }
      const hint = strategy === 'minimal_action_keep_cap'
        ? '上一次输出仍被截断。请只输出一个最小、完整的工具调用或简短文本；长文档先创建骨架，再分段生成，不要一次生成全文。'
        : '上一次输出被截断。请先只输出一个最小、完整的下一步（单个工具调用或简短文本），不要生成大段内容。';
      const hintText = decision.guidance === undefined
        ? hint
        : `${hint}\n${decision.guidance}`;
      // Order is identity → truncation hint → assembled history. Remove any
      // identity copy already present so a retry never stacks it twice.
      const identity = typeof this.#systemPrompt === 'string' ? this.#systemPrompt.trim() : '';
      const rest = tightened.messages.filter((message) =>
        !(identity.length > 0 && message.role === 'system' && message.text === identity));
      const messages: readonly ModelMessage[] = [
        ...(identity.length === 0
          ? []
          : [{ role: 'system' as const, text: identity }]),
        { role: 'system' as const, text: hintText },
        ...rest,
      ];
      const providerSupportsReasoning = this.#provider.capabilities?.reasoningBudget === true;
      const explicitCap = this.#executionConfig.truncationRetryMaxOutputTokens ?? (
        this.#executionConfig.truncationKeepOutputCap || providerSupportsReasoning
          ? null
          : 16_384
      );
      const reasoningBudget = this.#provider.capabilities?.reasoningBudget === true
        ? this.#executionConfig.reasoningBudgetRetryTokens ??
          this.#executionConfig.reasoningBudgetTokens ??
          undefined
        : undefined;
      const generated = await this.#generateOnce(handle, stepNumber, messages, stepSignal, {
        retryIndex: turn.truncationRecoveries,
        recoveryAttempt: turn.truncationRecoveries,
        ...(explicitCap === null ? {} : { maxOutputTokens: explicitCap }),
        ...(reasoningBudget === undefined ? {} : { reasoningBudget }),
        ...(timeout === null ? {} : { timeoutMs: timeout }),
        validateCall: (call) => this.#validateCall(snapshot, call),
      });
      if (generated.kind === 'canceled') return { kind: 'canceled' };
      if (generated.kind === 'error') {
        if (generated.timedOut) {
          const terminal = await this.#evaluate('terminal', handle.turn, stepNumber, (executionTurn) =>
            this.#executionController.terminal(
              executionTurn,
              stepNumber,
              { lastSeq: this.#session.state.lastSeq },
              'truncation_recovery_timeout',
              'EXECUTION_TIMEOUT',
            ));
          return terminal === null
            ? { kind: 'error', error: generated.error }
            : { kind: 'terminal', decision: terminal };
        }
        if (!generated.truncated) {
          return { kind: 'error', error: generated.error };
        }
        response = {
          text: '',
          calls: [],
          truncated: true,
          stopReason: 'length',
        };
        truncation = generated.truncation ?? {
          stage: 'unknown',
          usableCalls: 0,
          validatedCalls: 0,
          callNames: [],
        };
        currentAssembly = tightened;
        continue;
      }
      response = generated.response;
      currentAssembly = tightened;
      if (response.truncated !== true) {
        return { kind: 'response', response, assembly: currentAssembly };
      }
      truncation = generated.truncation ?? {
        stage: 'unknown',
        usableCalls: 0,
        validatedCalls: 0,
        callNames: [],
      };
    }
  }

  /**
   * Generate and commit one structured summary. The summariser only sees the
   * previous summary plus the settled interval; it can never run tools, touch
   * the queue, or end a task. Commit re-checks cancellation and that the
   * covered events are still the same facts.
   */
  async #compactContext(
    turnNumber: number,
    stepNumber: number,
    assembly: AssembleResult,
    stepSignal: AbortSignal,
  ): Promise<CompactionOutcome> {
    const state = this.#session.state;
    const turn = findTurn(state, turnNumber);
    if (turn === null || turn.status !== 'active') return { kind: 'canceled' };
    if (turn.cancelCause !== undefined) return { kind: 'canceled' };
    const step = findStep(state, turnNumber, stepNumber);
    if (step === null || step.status !== 'active' || step.cancelCause !== undefined) {
      return { kind: 'canceled' };
    }

    const plan = planCompaction({
      state,
      events: this.#session.events,
      config: this.#contextConfig,
      turn: turnNumber,
      step: stepNumber,
      estimatedTokens: assembly.estimatedTokens,
    });
    if (plan === null) return { kind: 'nothing' };

    const baseline = plan.candidateEvents.map((event) => `${event.seq}:${event.type}`).join('|');
    const previous = state.compactions[state.compactions.length - 1] ?? null;
    const source: SummarySource = {
      config: this.#contextConfig,
      previous,
      events: this.#session.events,
      coveredFromSeq: plan.coveredFromSeq,
      coveredToSeq: plan.coveredToSeq,
      task: turn.input.text,
      tokensBefore: assembly.estimatedTokens,
      turn: turnNumber,
      step: stepNumber,
    };

    let generated: GeneratedSummary;
    const executionTurn = this.#executionTurn;
    const budget = executionTurn === null
      ? null
      : callBudgetMs(
          this.#executionConfig,
          executionTurn.startedAt,
          this.#executionController.now(),
          'summary',
        );
    const callSignal = createCallSignal(stepSignal, budget);
    const startedAt = this.#executionController.now();
    try {
      const summaryPromise = Promise.resolve(this.#summarizer(source));
      const raced = await raceAbort(summaryPromise, callSignal.signal);
      const timedOut = callSignal.timedOut();
      if (raced.kind === 'canceled') {
        await this.#recordRequest({
          turn: turnNumber,
          step: stepNumber,
          kind: 'summary',
          startedAt,
          endedAt: this.#executionController.now(),
          rawStopReason: null,
          stopReason: timedOut ? 'timeout' : 'canceled',
          truncated: false,
          canceled: !timedOut,
          timedOut,
          retries: 0,
        });
        if (timedOut) {
          return {
            kind: 'failed',
            error: {
              code: 'CONTEXT_SUMMARY_TIMEOUT',
              message: 'summary call exceeded its deadline',
            },
          };
        }
        return { kind: 'canceled' };
      }
      if (raced.kind === 'error') {
        await this.#recordRequest({
          turn: turnNumber,
          step: stepNumber,
          kind: 'summary',
          startedAt,
          endedAt: this.#executionController.now(),
          rawStopReason: null,
          stopReason: 'error',
          truncated: false,
          canceled: false,
          timedOut: false,
          retries: 0,
          errorCode: failureOf(raced.error, 'CONTEXT_SUMMARY_FAILED').code,
        });
        throw raced.error;
      }
      generated = raced.value;
      await this.#recordRequest({
        turn: turnNumber,
        step: stepNumber,
        kind: 'summary',
        startedAt,
        endedAt: this.#executionController.now(),
        rawStopReason: null,
        stopReason: 'stop',
        truncated: false,
        canceled: false,
        timedOut: false,
        retries: 0,
      });
      validateGeneratedSummary(generated, plan, this.#session.state.lastSeq, this.#contextConfig);
    } catch (error) {
      return { kind: 'failed', error: failureOf(error, 'CONTEXT_SUMMARY_FAILED') };
    } finally {
      callSignal.cleanup();
    }

    const id = `ctx-${turnNumber}-${stepNumber}-${plan.coveredToSeq}-${state.compactions.length + 1}`;
    try {
      const committed = await this.#session.command<boolean>((current) => {
        const activeTurn = findTurn(current, turnNumber);
        if (activeTurn === null || activeTurn.status !== 'active') return { drafts: [], value: false };
        if (activeTurn.cancelCause !== undefined) return { drafts: [], value: false };
        const activeStep = findStep(current, turnNumber, stepNumber);
        if (activeStep === null || activeStep.status !== 'active' || activeStep.cancelCause !== undefined) {
          return { drafts: [], value: false };
        }
        if (plan.coveredToSeq > current.lastSeq) return { drafts: [], value: false };
        const types = new Map(this.#session.events.map((event) => [event.seq, event.type]));
        const currentBaseline = plan.candidateEvents
          .map((event) => `${event.seq}:${types.get(event.seq)}`)
          .join('|');
        if (currentBaseline !== baseline) return { drafts: [], value: false };
        return {
          drafts: [{
            type: 'context.compacted',
            data: {
              id,
              parentId: previous?.id ?? null,
              coveredFromSeq: plan.coveredFromSeq,
              coveredToSeq: plan.coveredToSeq,
              coveredSeqs: businessSeqs(this.#session.events, plan.coveredFromSeq, plan.coveredToSeq),
              summary: generated.summary,
              evidenceSeqs: generated.evidenceSeqs,
              configVersion: generated.configVersion,
              tokensBefore: assembly.estimatedTokens,
              tokensAfter: generated.tokensAfter,
              turn: turnNumber,
              step: stepNumber,
            },
          }],
          value: true,
        };
      });
      if (!committed) {
        const after = this.#session.state;
        const afterTurn = findTurn(after, turnNumber);
        const afterStep = findStep(after, turnNumber, stepNumber);
        if (afterTurn === null || afterTurn.status !== 'active' ||
          afterTurn.cancelCause !== undefined || afterStep === null ||
          afterStep.status !== 'active' || afterStep.cancelCause !== undefined) {
          return { kind: 'canceled' };
        }
        return {
          kind: 'failed',
          error: { code: 'CONTEXT_SUMMARY_BASELINE_CHANGED', message: 'summary baseline changed before commit' },
        };
      }
      return { kind: 'committed' };
    } catch (error) {
      return { kind: 'failed', error: failureOf(error, 'CONTEXT_SUMMARY_COMMIT_FAILED') };
    }
  }

  #assemble(
    turn: number,
    stepNumber: number,
    options: {
      readonly budgetScale?: number;
      readonly forcePreviewAll?: boolean;
      readonly degraded?: boolean;
      readonly historyIncomplete?: boolean;
    } = {},
  ): AssembleResult {
    const state = this.#session.state;
    const step = requireActiveStepState(state, turn, stepNumber);
    return assembleContext({
      state,
      events: this.#session.events,
      tools: step.tools,
      config: this.#contextConfig,
      turn,
      step: stepNumber,
      calibration: this.#calibrator.factor,
      systemPrompt: this.#systemPrompt,
      ...(options.budgetScale === undefined ? {} : { budgetScale: options.budgetScale }),
      ...(options.forcePreviewAll === undefined ? {} : { forcePreviewAll: options.forcePreviewAll }),
      ...(options.degraded === undefined ? {} : { degraded: options.degraded }),
      ...(options.historyIncomplete === undefined ? {} : { historyIncomplete: options.historyIncomplete }),
    });
  }

  async #commitAssembly(
    turn: number,
    stepNumber: number,
    assembly: AssembleResult,
    attempt: number,
  ): Promise<void> {
    const state = this.#session.state;
    const step = requireActiveStepState(state, turn, stepNumber);
    await this.#session.commit({
      type: 'context.assembled',
      data: {
        turn,
        step: stepNumber,
        estimatedInputTokens: assembly.estimatedTokens,
        inputBudget: assembly.budget.inputBudget,
        triggerTokens: assembly.budget.triggerTokens,
        targetTokens: assembly.budget.targetTokens,
        summaryIds: assembly.summaryIds,
        previewSeqs: assembly.previewSeqs,
        previewedResults: assembly.previewedResults,
        fullGroups: assembly.fullGroups,
        messageCount: assembly.messages.length,
        toolCount: step.tools.length,
        strategyVersion: this.#contextConfig.strategyVersion,
        calibration: assembly.calibration,
        degraded: assembly.degraded,
        historyIncomplete: assembly.historyIncomplete,
        overBudget: assembly.overBudget,
        attempt,
      },
    });
  }

  async #decideCompletion(
    turnNumber: number,
    stepNumber: number,
    messageId: string,
    finalText: string,
  ): Promise<
    | { readonly kind: 'continue' }
    | { readonly kind: 'turn-completed'; readonly finalText: string }
    | { readonly kind: 'turn-canceled'; readonly cause: CancelCause }
  > {
    return this.#session.command((state) => {
      const turn = requireActiveTurnState(state, turnNumber);
      const step = requireActiveStepState(state, turnNumber, stepNumber);
      if (turn.cancelCause !== undefined) {
        return {
          drafts: [
            {
              type: 'step.ended',
              data: {
                turn: turnNumber,
                step: stepNumber,
                status: 'canceled',
                cause: turn.cancelCause,
              },
            },
            {
              type: 'turn.ended',
              data: {
                turn: turnNumber,
                status: 'canceled',
                cause: turn.cancelCause,
                resultKind: 'canceled',
              },
            },
          ],
          value: { kind: 'turn-canceled', cause: turn.cancelCause },
        };
      }
      if (step.cancelCause !== undefined) {
        return {
          drafts: [
            {
              type: 'step.ended',
              data: {
                turn: turnNumber,
                step: stepNumber,
                status: 'canceled',
                cause: step.cancelCause,
              },
            },
          ],
          value: { kind: 'continue' },
        };
      }
      if (state.nextStep.length > 0) {
        return {
          drafts: [
            {
              type: 'step.ended',
              data: { turn: turnNumber, step: stepNumber, status: 'completed' },
            },
          ],
          value: { kind: 'continue' },
        };
      }
      return {
        drafts: [
          {
            type: 'step.ended',
            data: { turn: turnNumber, step: stepNumber, status: 'completed' },
          },
          {
            type: 'turn.ended',
            data: {
              turn: turnNumber,
              status: 'completed',
              finalMessageId: messageId,
              resultKind: 'text_answer',
            },
          },
        ],
        value: { kind: 'turn-completed', finalText },
      };
    });
  }

  async #processToolCalls(
    turnNumber: number,
    stepNumber: number,
    calls: ModelResponse['calls'],
    descriptors: readonly ToolDescriptor[],
    snapshot: ReadonlyMap<string, Readonly<Tool>>,
    turnSignal: AbortSignal,
    stepSignal: AbortSignal,
  ): Promise<void> {
    const descriptorByName = new Map<string, ToolDescriptor>();
    for (const descriptor of descriptors) descriptorByName.set(descriptor.name, descriptor);
    const ready: Array<{ readonly call: ModelResponse['calls'][number]; readonly tool: Readonly<Tool> }> = [];

    for (const call of calls) {
      if (turnSignal.aborted || stepSignal.aborted) break;
      const tool = snapshot.get(call.name);
      const descriptor = descriptorByName.get(call.name);
      if (tool === undefined || descriptor === undefined) {
        throw new KernelError('INVALID_AGENT_STATE', `tool vanished from step snapshot: ${call.name}`);
      }
      try {
        tool.validate(call.args as JsonValue);
      } catch (error) {
        const failure = failureOf(error, 'INVALID_TOOL_ARGS');
        await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
          status: 'error',
          error: failure,
          origin: 'runtime',
        });
        continue;
      }
      const state = this.#session.state;
      const evaluation = evaluatePermission(state.permissionRules, tool.name, tool.dangerous);
      await this.#session.commit({
        type: 'permission.checked',
        data: {
          turn: turnNumber,
          step: stepNumber,
          callId: call.id,
          decision: evaluation.decision,
          ruleIndex: evaluation.ruleIndex,
          source: evaluation.source,
        },
      });
      if (turnSignal.aborted || stepSignal.aborted) break;
      if (evaluation.decision === 'deny') {
        await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
          status: 'denied',
          error: { code: 'PERMISSION_DENIED', message: `permission denied by rule ${evaluation.ruleIndex}` },
          origin: 'runtime',
        });
        continue;
      }
      if (evaluation.decision === 'ask') {
        const resolved = await this.#askPermission(
          turnNumber,
          stepNumber,
          call,
          descriptor,
          stepSignal,
        );
        if (resolved === 'canceled') {
          break;
        }
        if (resolved === 'allow') {
          ready.push({ call, tool });
        }
        continue;
      }
      ready.push({ call, tool });
    }

    if (!turnSignal.aborted && !stepSignal.aborted) {
      await Promise.all(
        ready.map(async ({ call, tool }) => {
          await this.#executeTool(turnNumber, stepNumber, call, tool, turnSignal, stepSignal);
        }),
      );
    }

    const state = this.#session.state;
    const step = findStep(state, turnNumber, stepNumber);
    if (step === null) return;
    const canceled = turnSignal.aborted || stepSignal.aborted ||
      step.cancelCause !== undefined;
    if (!canceled) {
      for (const call of step.calls) {
        if (!isTerminalToolStatus(call.status)) {
          throw new KernelError(
            'INVALID_AGENT_STATE',
            `call ${call.callId} was left without a terminal result`,
          );
        }
      }
      return;
    }
    const cause = step.cancelCause ?? this.#cancellation.stepCause ?? {
      kind: 'user' as const,
      message: 'step canceled',
    };
    await this.#fillCanceledCalls(turnNumber, stepNumber, cause);
  }

  async #askPermission(
    turnNumber: number,
    stepNumber: number,
    call: ModelResponse['calls'][number],
    descriptor: ToolDescriptor,
    stepSignal: AbortSignal,
  ): Promise<'allow' | 'deny' | 'canceled'> {
    const hook = this.#hooks?.askPermission;
    if (hook === undefined) {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'no_hook');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'denied',
        error: { code: 'PERMISSION_DENIED', message: 'no permission hook is installed' },
        origin: 'runtime',
      });
      return 'deny';
    }
    if (stepSignal.aborted) {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'canceled');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: 'permission ask canceled' },
        cause: this.#cancellation.stepCause ?? { kind: 'user', message: 'canceled' },
        origin: 'runtime',
      });
      return 'canceled';
    }
    const askPromise = (async () => {
      try {
        return await hook({
          turn: turnNumber,
          step: stepNumber,
          call,
          tool: descriptor,
          signal: stepSignal,
        });
      } catch (error) {
        return { error };
      }
    })();
    const raced = await raceAbort(askPromise, stepSignal);
    if (raced.kind === 'canceled') {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'canceled');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: 'permission ask canceled' },
        cause: this.#cancellation.stepCause ?? { kind: 'user', message: 'canceled' },
        origin: 'runtime',
      });
      return 'canceled';
    }
    if (raced.kind === 'error') {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'hook_error');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'denied',
        error: { code: 'PERMISSION_DENIED', message: 'permission hook failed' },
        origin: 'runtime',
      });
      return 'deny';
    }
    const answer = raced.value as unknown;
    if (answer !== null && typeof answer === 'object' && 'error' in (answer as object)) {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'hook_error');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'denied',
        error: { code: 'PERMISSION_DENIED', message: 'permission hook failed' },
        origin: 'runtime',
      });
      return 'deny';
    }
    if (answer !== 'allow' && answer !== 'deny') {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'hook_error');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'denied',
        error: { code: 'PERMISSION_DENIED', message: 'permission hook returned an invalid decision' },
        origin: 'runtime',
      });
      return 'deny';
    }
    if (stepSignal.aborted) {
      await this.#resolveAsk(turnNumber, stepNumber, call.id, 'deny', 'canceled');
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: 'permission ask canceled before it could be applied' },
        cause: this.#cancellation.stepCause ?? { kind: 'user', message: 'canceled' },
        origin: 'runtime',
      });
      return 'canceled';
    }
    await this.#resolveAsk(
      turnNumber,
      stepNumber,
      call.id,
      answer,
      answer === 'allow' ? 'hook_allow' : 'hook_deny',
    );
    if (answer === 'deny') {
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'denied',
        error: { code: 'PERMISSION_DENIED', message: 'permission denied by hook' },
        origin: 'runtime',
      });
      return 'deny';
    }
    return 'allow';
  }

  async #resolveAsk(
    turnNumber: number,
    stepNumber: number,
    callId: string,
    decision: 'allow' | 'deny',
    reason: 'hook_allow' | 'hook_deny' | 'no_hook' | 'hook_error' | 'canceled' | 'recovery',
  ): Promise<void> {
    await this.#session.commit({
      type: 'permission.resolved',
      data: { turn: turnNumber, step: stepNumber, callId, decision, reason },
    });
  }

  async #executeTool(
    turnNumber: number,
    stepNumber: number,
    call: ModelResponse['calls'][number],
    tool: Readonly<Tool>,
    turnSignal: AbortSignal,
    stepSignal: AbortSignal,
  ): Promise<void> {
    const cancelCause = (): CancelCause =>
      this.#cancellation.stepCause ?? { kind: 'user', message: 'canceled' };
    if (turnSignal.aborted || stepSignal.aborted) {
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: 'canceled before tool start' },
        cause: cancelCause(),
        origin: 'runtime',
      });
      return;
    }
    await this.#session.commit({
      type: 'tool.started',
      data: { turn: turnNumber, step: stepNumber, callId: call.id, toolName: call.name },
    });
    if (turnSignal.aborted || stepSignal.aborted) {
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: 'canceled after tool.started but before execute' },
        cause: cancelCause(),
        origin: 'runtime',
      });
      return;
    }
    const state = this.#session.state;
    const turn = this.#executionTurn;
    const budget = turn === null
      ? null
      : callBudgetMs(this.#executionConfig, turn.startedAt, this.#executionController.now(), 'tool');
    const callSignal = createCallSignal(stepSignal, budget);
    const startedAt = this.#executionController.now();
    const addMount = async (mountPath: string): Promise<boolean> => {
      if (typeof mountPath !== 'string' || !path.isAbsolute(mountPath) ||
        mountPath.includes('\u0000')) {
        throw new KernelError('INVALID_MOUNT', 'mount path must be an absolute path');
      }
      return this.#session.command((current) => {
        if (current.mounts.includes(mountPath)) {
          return { drafts: [], value: false };
        }
        return {
          drafts: [{ type: 'mount.added', data: { path: mountPath } }],
          value: true,
        };
      });
    };
    const context: ToolContext = {
      workspace: state.workspace,
      mounts: state.mounts,
      addMount,
      turn: turnNumber,
      step: stepNumber,
      callId: call.id,
      signal: callSignal.signal,
      readFileMaxBytes: state.limits.readFileMaxBytes,
      // Only the read-only history tool receives the session event view; MCP
      // and third-party tools never see conversation history implicitly.
      ...(tool.name === 'history_query'
        ? { history: { sessionId: state.sessionId, events: this.#session.events } }
        : {}),
    };
    let output: string;
    try {
      const invocation = Promise.resolve().then(() => tool.execute(call.args as JsonValue, context));
      const raced = await raceAbort(invocation, callSignal.signal);
      if (raced.kind === 'canceled') {
        throw new KernelError('TOOL_CANCELED', 'tool call aborted');
      }
      if (raced.kind === 'error') throw raced.error;
      output = raced.value;
    } catch (error) {
      const timedOut = callSignal.timedOut();
      callSignal.cleanup();
      const endedAt = this.#executionController.now();
      const stopped = turnSignal.aborted || stepSignal.aborted;
      const failure = failureOf(error, 'TOOL_EXECUTION_FAILED');
      await this.#recordRequest({
        turn: turnNumber,
        step: stepNumber,
        kind: 'tool',
        tool: tool.name,
        callId: call.id,
        startedAt,
        endedAt,
        rawStopReason: null,
        stopReason: timedOut ? 'timeout' : stopped ? 'canceled' : 'error',
        truncated: false,
        canceled: stopped && !timedOut,
        timedOut,
        retries: 0,
        ...(timedOut || stopped ? {} : { errorCode: failure.code }),
      });
      if (timedOut) {
        // A side-effecting call that timed out may have run; report unknown
        // instead of pretending it failed cleanly.
        const target = this.#artifactTarget(call.args);
        if (tool.dangerous) {
          if (target !== null && this.#executionTurn !== null) {
            this.#executionController.noteArtifact(this.#executionTurn, target);
          }
          await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
            status: 'unknown',
            error: {
              code: 'TOOL_OUTCOME_UNKNOWN',
              message: 'tool timed out; side effects are unknown',
            },
            origin: 'runtime',
          });
        } else {
          await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
            status: 'error',
            error: { code: 'TOOL_TIMEOUT', message: 'tool did not finish before its call deadline' },
            origin: 'runtime',
          });
        }
        return;
      }
      if (stopped) {
        await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
          status: 'canceled',
          error: { code: 'TOOL_CANCELED', message: 'tool canceled while executing' },
          cause: cancelCause(),
          origin: 'runtime',
        });
        return;
      }
      if (failure.code === 'TOOL_OUTCOME_UNKNOWN') {
        const target = this.#artifactTarget(call.args);
        if (target !== null && this.#executionTurn !== null) {
          this.#executionController.noteArtifact(this.#executionTurn, target);
        }
        await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
          status: 'unknown',
          error: failure,
          origin: 'runtime',
        });
        return;
      }
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'error',
        error: failure,
        origin: 'runtime',
      });
      return;
    }
    const timedOut = callSignal.timedOut();
    callSignal.cleanup();
    const endedAt = this.#executionController.now();
    if (turnSignal.aborted || stepSignal.aborted) {
      await this.#recordRequest({
        turn: turnNumber,
        step: stepNumber,
        kind: 'tool',
        tool: tool.name,
        callId: call.id,
        startedAt,
        endedAt,
        rawStopReason: null,
        stopReason: timedOut ? 'timeout' : 'canceled',
        truncated: false,
        canceled: !timedOut,
        timedOut,
        retries: 0,
      });
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: 'tool completed after cancellation' },
        cause: cancelCause(),
        origin: 'runtime',
      });
      return;
    }
    if (typeof output !== 'string') {
      await this.#recordRequest({
        turn: turnNumber,
        step: stepNumber,
        kind: 'tool',
        tool: tool.name,
        callId: call.id,
        startedAt,
        endedAt,
        rawStopReason: null,
        stopReason: 'error',
        truncated: false,
        canceled: false,
        timedOut: false,
        retries: 0,
        errorCode: 'TOOL_EXECUTION_FAILED',
      });
      await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
        status: 'error',
        error: { code: 'TOOL_EXECUTION_FAILED', message: 'tool returned a non-string output' },
        origin: 'runtime',
      });
      return;
    }
    await this.#recordRequest({
      turn: turnNumber,
      step: stepNumber,
      kind: 'tool',
      tool: tool.name,
      callId: call.id,
      startedAt,
      endedAt,
      rawStopReason: null,
      stopReason: 'stop',
      truncated: false,
      canceled: false,
      timedOut: false,
      retries: 0,
    });
    if (tool.dangerous) {
      const target = this.#artifactTarget(call.args);
      if (target !== null && this.#executionTurn !== null) {
        this.#executionController.noteArtifact(this.#executionTurn, target);
      }
    }
    await this.#commitToolFinished(turnNumber, stepNumber, call.id, {
      status: 'ok',
      output,
      origin: 'runtime',
    });
  }

  #artifactTarget(args: JsonValue): string | null {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
    const record = args as Record<string, unknown>;
    for (const key of ['path', 'file', 'target', 'dest', 'destination']) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
    return null;
  }

  async #commitToolFinished(
    turnNumber: number,
    stepNumber: number,
    callId: string,
    payload: {
      readonly status: 'ok' | 'error' | 'denied' | 'canceled' | 'unknown' | 'not_started';
      readonly output?: string;
      readonly error?: Failure;
      readonly cause?: CancelCause;
      readonly origin: 'runtime' | 'recovery';
    },
  ): Promise<void> {
    await this.#session.commit({
      type: 'tool.finished',
      data: {
        turn: turnNumber,
        step: stepNumber,
        callId,
        status: payload.status,
        ...(payload.output === undefined ? {} : { output: payload.output }),
        ...(payload.error === undefined ? {} : { error: payload.error }),
        ...(payload.cause === undefined ? {} : { cause: payload.cause }),
        origin: payload.origin,
      },
    });
  }

  async #fillCanceledCalls(
    turnNumber: number,
    stepNumber: number,
    cause: CancelCause,
  ): Promise<void> {
    const step = findStep(this.#session.state, turnNumber, stepNumber);
    if (step === null) return;
    for (const call of step.calls) {
      if (isTerminalToolStatus(call.status)) continue;
      await this.#commitToolFinished(turnNumber, stepNumber, call.callId, {
        status: 'canceled',
        error: { code: 'TOOL_CANCELED', message: cause.message },
        cause,
        origin: 'runtime',
      });
    }
  }

  async #handleStepCancellation(
    turnNumber: number,
    stepNumber: number,
    turnSignal: AbortSignal,
    _stepSignal: AbortSignal,
  ): Promise<
    | { readonly kind: 'continue' }
    | { readonly kind: 'turn-canceled'; readonly cause: CancelCause }
  > {
    if (turnSignal.aborted) {
      const cause = this.#cancellation.turnCause ?? {
        kind: 'user' as const,
        message: 'turn canceled',
      };
      await this.#endStepCanceled(turnNumber, stepNumber, cause, true);
      return { kind: 'turn-canceled', cause };
    }
    const cause = this.#cancellation.stepCause ?? {
      kind: 'user' as const,
      message: 'step canceled',
    };
    await this.#endStepCanceled(turnNumber, stepNumber, cause, false);
    return { kind: 'continue' };
  }

  async #closeStep(
    turnNumber: number,
    stepNumber: number,
    turnSignal: AbortSignal,
    stepSignal: AbortSignal,
  ): Promise<
    | { readonly kind: 'continue' }
    | { readonly kind: 'turn-canceled'; readonly cause: CancelCause }
  > {
    const state = this.#session.state;
    const turn = findTurn(state, turnNumber);
    const step = findStep(state, turnNumber, stepNumber);
    const turnCause = turn?.cancelCause ??
      (turnSignal.aborted ? this.#cancellation.turnCause : null);
    if (turnCause !== null) {
      await this.#endStepCanceled(turnNumber, stepNumber, turnCause, true);
      return { kind: 'turn-canceled', cause: turnCause };
    }
    const stepCause = step?.cancelCause ??
      (stepSignal.aborted ? this.#cancellation.stepCause : null);
    if (stepCause !== null) {
      await this.#endStepCanceled(turnNumber, stepNumber, stepCause, false);
      return { kind: 'continue' };
    }
    await this.#session.command((current) => {
      requireActiveTurnState(current, turnNumber);
      requireActiveStepState(current, turnNumber, stepNumber);
      return {
        drafts: [
          {
            type: 'step.ended',
            data: { turn: turnNumber, step: stepNumber, status: 'completed' },
          },
        ],
        value: undefined,
      };
    });
    return { kind: 'continue' };
  }

  async #endStepCanceled(
    turnNumber: number,
    stepNumber: number,
    cause: CancelCause,
    endTurn: boolean,
  ): Promise<void> {
    const state = this.#session.state;
    const turn = findTurn(state, turnNumber);
    if (turn === null || turn.status !== 'active') return;
    const step = findStep(state, turnNumber, stepNumber);
    if (step !== null && step.status === 'active') {
      await this.#fillCanceledCalls(turnNumber, stepNumber, cause);
      await this.#session.command((current) => {
        requireActiveTurnState(current, turnNumber);
        const active = findStep(current, turnNumber, stepNumber);
        const drafts: AgentEventDraft[] = [];
        if (active !== null && active.status === 'active') {
          drafts.push({
            type: 'step.ended',
            data: { turn: turnNumber, step: stepNumber, status: 'canceled', cause },
          });
        }
        if (endTurn) {
          drafts.push({
            type: 'turn.ended',
            data: { turn: turnNumber, status: 'canceled', cause, resultKind: 'canceled' },
          });
        }
        return { drafts, value: undefined };
      });
      return;
    }
    if (endTurn) {
      await this.#session.command((current) => {
        const activeTurn = findTurn(current, turnNumber);
        if (activeTurn === null || activeTurn.status !== 'active') {
          return { drafts: [], value: undefined };
        }
        if (current.activeStep !== null) {
          throw new KernelError('INVALID_AGENT_STATE', 'cannot end a turn with an active step');
        }
        return {
          drafts: [
            {
              type: 'turn.ended',
              data: { turn: turnNumber, status: 'canceled', cause, resultKind: 'canceled' },
            },
          ],
          value: undefined,
        };
      });
    }
  }

  async #finishTurnCanceled(turnNumber: number, cause: CancelCause): Promise<void> {
    const state = this.#session.state;
    const step = activeStep(state);
    if (step !== null && step.turn === turnNumber) {
      await this.#endStepCanceled(turnNumber, step.step, cause, true);
      return;
    }
    await this.#session.command((current) => {
      const turn = findTurn(current, turnNumber);
      if (turn === null || turn.status !== 'active') {
        return { drafts: [], value: undefined };
      }
      if (current.activeStep !== null) {
        throw new KernelError('INVALID_AGENT_STATE', 'cannot end a canceled turn with an active step');
      }
      return {
        drafts: [
          {
            type: 'turn.ended',
            data: { turn: turnNumber, status: 'canceled', cause, resultKind: 'canceled' },
          },
        ],
        value: undefined,
      };
    });
  }

  async #failActiveStep(
    turnNumber: number,
    stepNumber: number,
    failure: Failure,
    options: {
      readonly resultKind?: TurnResult['resultKind'];
      readonly finalText?: string;
    } = {},
  ): Promise<void> {
    const state = this.#session.state;
    const step = findStep(state, turnNumber, stepNumber);
    if (step !== null && step.status === 'active') {
      for (const call of step.calls) {
        if (isTerminalToolStatus(call.status)) continue;
        const started = call.status === 'started';
        await this.#commitToolFinished(turnNumber, stepNumber, call.callId, {
          status: started ? 'unknown' : 'not_started',
          error: started
            ? { code: 'TOOL_OUTCOME_UNKNOWN', message: 'turn failed after tool.started' }
            : { code: 'TOOL_NOT_STARTED', message: 'turn failed before tool.started' },
          origin: 'runtime',
        });
      }
      await this.#session.command((current) => {
        const activeTurn = findTurn(current, turnNumber);
        if (activeTurn === null || activeTurn.status !== 'active') {
          return { drafts: [], value: undefined };
        }
        const drafts: AgentEventDraft[] = [
          {
            type: 'step.ended',
            data: { turn: turnNumber, step: stepNumber, status: 'failed', error: failure },
          },
          {
            type: 'turn.ended',
            data: {
              turn: turnNumber,
              status: 'failed',
              error: failure,
              ...(options.resultKind === undefined ? {} : { resultKind: options.resultKind }),
              ...(options.finalText === undefined ? {} : { finalText: options.finalText }),
            },
          },
        ];
        return { drafts, value: undefined };
      });
      return;
    }
    await this.#failTurnWithoutStep(turnNumber, failure, options);
  }

  async #failTurnWithoutStep(
    turnNumber: number,
    failure: Failure,
    options: {
      readonly resultKind?: TurnResult['resultKind'];
      readonly finalText?: string;
    } = {},
  ): Promise<void> {
    const state = this.#session.state;
    const step = activeStep(state);
    if (step !== null && step.turn === turnNumber) {
      await this.#failActiveStep(turnNumber, step.step, failure, options);
      return;
    }
    await this.#session.command((current) => {
      const turn = findTurn(current, turnNumber);
      if (turn === null || turn.status !== 'active') {
        return { drafts: [], value: undefined };
      }
      if (current.activeStep !== null) {
        throw new KernelError('INVALID_AGENT_STATE', 'cannot fail a turn with an active step');
      }
      return {
        drafts: [
          {
            type: 'turn.ended',
            data: {
              turn: turnNumber,
              status: 'failed',
              error: failure,
              ...(options.resultKind === undefined ? {} : { resultKind: options.resultKind }),
              ...(options.finalText === undefined ? {} : { finalText: options.finalText }),
            },
          },
        ],
        value: undefined,
      };
    });
  }
}

export function createAgent(options: AgentOptions): AgentImpl {
  return new AgentImpl(options);
}