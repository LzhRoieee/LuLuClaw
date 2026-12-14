/**
 * Public contract for the LuLuClaw agent kernel.
 *
 * This module is intentionally free of runtime dependencies other than a small
 * KernelError helper. Every other module may import from here.
 */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type QueueTarget = 'next-turn' | 'next-step';

export interface AttachmentRef {
  readonly id: string;
  readonly mediaType: string;
  readonly name: string;
  readonly size: number;
}

export interface AttachmentImage {
  readonly mediaType: string;
  readonly dataBase64: string;
}

export interface QueuedInput {
  readonly id: string;
  readonly text: string;
  readonly attachments?: readonly AttachmentRef[];
}

export type CancelCauseKind = 'user' | 'shutdown' | 'superseded';

export interface CancelCause {
  readonly kind: CancelCauseKind;
  readonly message: string;
}

export interface Failure {
  readonly code: string;
  readonly message: string;
}

export type TurnStatus = 'completed' | 'canceled' | 'failed' | 'interrupted';
export type StepStatus = TurnStatus;

/**
 * Optional task outcome. Old logs omit it and keep their previous meaning.
 * verified_delivery  all hard requirements passed and no side effect is pending
 * text_answer        a normal final answer for a non-verifiable task
 * partial            some artifacts exist, but the task did not finish/verify
 * blocked            stopped on a blocker (unmet requirement, repeat, unknown effect)
 * failed             no usable artifact / hard failure
 * canceled           user or shutdown cancellation
 */
export type TurnResultKind =
  | 'verified_delivery'
  | 'text_answer'
  | 'partial'
  | 'blocked'
  | 'failed'
  | 'canceled';

export interface TurnResult {
  readonly turn: number;
  readonly status: TurnStatus;
  readonly finalText?: string;
  readonly error?: Failure;
  readonly cause?: CancelCause;
  readonly resultKind?: TurnResultKind;
}

export interface Agent {
  enqueue(text: string, target?: QueueTarget, attachments?: readonly AttachmentRef[]): Promise<string>;
  remove(target: QueueTarget, ids: readonly string[]): Promise<readonly QueuedInput[]>;
  run(): Promise<readonly TurnResult[]>;
  cancelTurn(cause: CancelCause): Promise<boolean>;
  cancelStep(cause: CancelCause): Promise<boolean>;
}

export interface Limits {
  readonly maxSteps: number;
  readonly maxParallelToolCalls: number;
  readonly readFileMaxBytes: number;
}

export type PermissionDecision = 'allow' | 'deny' | 'ask';

export interface PermissionRule {
  readonly tool: string;
  readonly action: PermissionDecision;
}

export interface PermissionConfig {
  readonly version: 1;
  readonly rules: readonly PermissionRule[];
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: JsonValue;
}

export interface ToolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: { readonly [key: string]: JsonValue };
  readonly dangerous: boolean;
}

/** Read-only view of the current session handed to history-aware tools. */
export interface HistoryAccess {
  readonly sessionId: string;
  readonly events: readonly AgentEvent[];
}

export interface ToolContext {
  readonly workspace: string;
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly readFileMaxBytes: number;
  /** Present only when the driver can expose the running session's history. */
  readonly history?: HistoryAccess;
  /** Canonical host directories mounted into this session. */
  readonly mounts?: readonly string[];
  /** Commit a mount.added event; returns false when it was already mounted. */
  readonly addMount?: (path: string) => Promise<boolean>;
}

export interface Tool extends ToolDescriptor {
  validate(args: JsonValue): void;
  execute(args: JsonValue, context: ToolContext): Promise<string>;
}

export type ToolSnapshot = ReadonlyMap<string, Readonly<Tool>>;

export interface ToolRegistry {
  register(tool: Tool): void;
  unregister(name: string): boolean;
  snapshot(): ToolSnapshot;
}

export type ModelMessage =
  | {
      readonly role: 'system' | 'user';
      readonly text: string;
      readonly attachments?: readonly AttachmentRef[];
      readonly images?: readonly AttachmentImage[];
    }
  | { readonly role: 'assistant'; readonly text: string; readonly calls: readonly ToolCall[] }
  | { readonly role: 'tool'; readonly callId: string; readonly status: string; readonly text: string };

export interface ModelRequest {
  readonly sessionId: string;
  readonly turn: number;
  readonly step: number;
  readonly turnInput: QueuedInput;
  readonly messages: readonly ModelMessage[];
  readonly tools: readonly ToolDescriptor[];
  readonly signal: AbortSignal;
  /** One controlled recovery after a truncated response, if supported. */
  readonly recoveryAttempt?: number;
  readonly maxOutputTokens?: number;
  /** Only sent when the provider explicitly supports a separate reasoning cap. */
  readonly reasoningBudget?: number;
  /**
   * Optional live text callback used by streaming providers. It is a display
   * side channel only: deltas are never committed as events, and the final
   * `model.responded` remains the single source of truth.
   */
  readonly onTextDelta?: (text: string) => void;
}

/** Optional usage reported by a provider; used to calibrate the estimate. */
export interface ModelUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface ModelResponse {
  readonly text: string;
  readonly calls: readonly ToolCall[];
  readonly usage?: ModelUsage;
  /** Provider-native stop reason, retained for request.record. */
  readonly rawStopReason?: string;
  /** Normalized: final text, tool use, output limit, error or unknown. */
  readonly stopReason?: string;
  /** True when the provider stopped on an output/token limit. */
  readonly truncated?: boolean;
}

export interface Provider {
  readonly id: string;
  /**
   * Optional capabilities. `reasoningBudget` must be true before the driver
   * sends a separate reasoning cap; otherwise it only shrinks the request.
   */
  readonly capabilities?: {
    readonly reasoningBudget?: boolean;
  };
  generate(request: ModelRequest): Promise<ModelResponse>;
}

export interface PermissionRequest {
  readonly turn: number;
  readonly step: number;
  readonly call: ToolCall;
  readonly tool: ToolDescriptor;
  readonly signal: AbortSignal;
}

export interface ToolSelectionInput {
  readonly turn: number;
  readonly step: number;
  readonly tools: readonly ToolDescriptor[];
}

export interface Hooks {
  selectTools?(input: ToolSelectionInput): readonly string[];
  askPermission?(request: PermissionRequest): Promise<'allow' | 'deny'>;
}

/* ------------------------------------------------------------------ */
/* Events                                                              */
/* ------------------------------------------------------------------ */

export interface EventEnvelope<T extends string, D> {
  readonly version: 1;
  readonly sessionId: string;
  readonly seq: number;
  readonly at: string;
  readonly type: T;
  readonly data: D;
}

export interface SessionCreatedData {
  readonly workspace: string;
  /** Absent on legacy logs; those are treated as admin-owned. */
  readonly owner?: string;
  readonly providerId: string;
  readonly limits: Limits;
  readonly permissionRules: readonly PermissionRule[];
}

export interface QueueEnqueuedData {
  readonly target: QueueTarget;
  readonly input: QueuedInput;
}

export interface QueueRemovedData {
  readonly target: QueueTarget;
  readonly inputIds: readonly string[];
  readonly reason: 'caller';
}

export interface TurnStartedData {
  readonly turn: number;
  readonly inputId: string;
}

export interface StepStartedData {
  readonly turn: number;
  readonly step: number;
  readonly inputIds: readonly string[];
  readonly registryVersion: number;
  readonly tools: readonly ToolDescriptor[];
}

export interface ModelRespondedData {
  readonly turn: number;
  readonly step: number;
  readonly messageId: string;
  readonly text: string;
  readonly calls: readonly ToolCall[];
  readonly usage?: ModelUsage;
  readonly stopReason?: string;
  readonly truncated?: boolean;
}

export interface PermissionCheckedData {
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly decision: PermissionDecision;
  readonly ruleIndex: number | null;
  readonly source: 'rule' | 'default';
}

export type PermissionResolvedReason =
  | 'hook_allow'
  | 'hook_deny'
  | 'no_hook'
  | 'hook_error'
  | 'canceled'
  | 'recovery';

export interface PermissionResolvedData {
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly decision: 'allow' | 'deny';
  readonly reason: PermissionResolvedReason;
}

export type ToolTerminalStatus =
  | 'ok'
  | 'error'
  | 'denied'
  | 'canceled'
  | 'unknown'
  | 'not_started';

export interface ToolFinishedData {
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly status: ToolTerminalStatus;
  readonly output?: string;
  readonly error?: Failure;
  readonly cause?: CancelCause;
  readonly origin: 'runtime' | 'recovery';
}

export interface MountAddedData {
  readonly path: string;
}

export interface MountRemovedData {
  readonly path: string;
}

export interface CancelRequestedData {
  readonly scope: 'turn' | 'step';
  readonly turn: number;
  readonly step?: number;
  readonly cause: CancelCause;
}

export interface StepEndedData {
  readonly turn: number;
  readonly step: number;
  readonly status: StepStatus;
  readonly error?: Failure;
  readonly cause?: CancelCause;
}

export interface TurnEndedData {
  readonly turn: number;
  readonly status: TurnStatus;
  readonly finalMessageId?: string;
  readonly error?: Failure;
  readonly cause?: CancelCause;
  readonly resultKind?: TurnResultKind;
  /**
   * Present when the controller delivers without a final model message
   * (verified delivery or a partial/blocked receipt).
   */
  readonly finalText?: string;
}

/* ------------------------------------------------------------------ */
/* Execution control events                                            */
/* ------------------------------------------------------------------ */

export type ExecutionDecisionAction = 'continue' | 'deliver' | 'intervene' | 'stop' | 'timeout';
export type ExecutionStage = 'observe' | 'deadlines' | 'completion' | 'progress';
export type ExecutionDecisionPoint = 'model-before' | 'model-after' | 'tools-after' | 'terminal';
export type DeadlinePhase = 'normal' | 'wrap_up' | 'stop_writes' | 'exit' | 'expired';

/**
 * Metadata for one controller decision. It never carries prompt text or tool
 * arguments, only the action, reason and the event window it relied on.
 */
export type RequestRecordKind = 'model' | 'tool' | 'summary' | 'verification';
export type NormalizedStopReason =
  | 'stop'
  | 'length'
  | 'tool_use'
  | 'error'
  | 'canceled'
  | 'timeout'
  | 'unknown';

/**
 * Timing and stop metadata for one external call. Only enums, durations and
 * usage counters are recorded; prompts, arguments and raw errors stay out.
 */
export interface RequestRecordData {
  readonly turn: number;
  readonly step: number;
  readonly kind: RequestRecordKind;
  readonly tool?: string;
  readonly callId?: string;
  readonly startedAt: string;
  readonly endedAt: string;
  readonly durationMs: number;
  readonly rawStopReason: string | null;
  readonly stopReason: NormalizedStopReason;
  readonly truncated: boolean;
  readonly canceled: boolean;
  readonly timedOut: boolean;
  readonly retries: number;
  readonly errorCode?: string;
  readonly usage?: ModelUsage;
  /** Output cap actually sent for this call. */
  readonly outputCap?: number;
  /** Separate reasoning cap, only when the provider supports it. */
  readonly reasoningCap?: number;
  readonly truncationStage?: 'reasoning' | 'output' | 'tool_args' | 'unknown';
  /** Calls present in a truncated response; names only, never arguments. */
  readonly usableCalls?: number;
  readonly callNames?: readonly string[];
  readonly validatedCalls?: number;
  /** Time budget reserved for a recovery call. */
  readonly reservedMs?: number;
}

export type VerificationResultStatus = 'pass' | 'fail' | 'stale' | 'unknown';

export interface VerificationResultData {
  readonly turn: number;
  readonly step: number;
  readonly requirementId: string;
  readonly taskVersion: number;
  readonly artifactVersion: string | null;
  readonly evidenceSeq: number | null;
  readonly result: VerificationResultStatus;
  readonly detail?: string;
}

export interface ExecutionDecisionData {
  readonly turn: number;
  readonly step: number;
  readonly point: ExecutionDecisionPoint;
  readonly stage: ExecutionStage;
  readonly action: ExecutionDecisionAction;
  readonly reason: string;
  readonly remainingMs: number | null;
  readonly deadlinePhase: DeadlinePhase;
  readonly progressWindow: readonly number[];
  readonly basedOnSeqs: readonly number[];
  readonly taskVersion: number | null;
  /** v2 recovery/decomposition metadata. */
  readonly strategy?: string;
  readonly previousStrategy?: string;
  readonly methodChanges?: number;
  readonly subgoalId?: string | null;
  readonly parentId?: string | null;
  readonly reservedMs?: number;
  readonly actualMs?: number;
  readonly truncationStage?: string;
  /** Model calls with no reported usage; treated as unknown, not free. */
  readonly usageUnknown?: number;
}

export interface SessionRecoveredData {
  readonly interruptedTurn: number | null;
  readonly lastValidSeqBeforeRecovery: number;
  readonly truncatedBytes: number;
}

/**
 * Metadata for one context assembly. It never carries message bodies: the
 * replayable request can be rebuilt from the event log plus this record.
 */
export interface ContextAssembledData {
  readonly turn: number;
  readonly step: number;
  readonly estimatedInputTokens: number;
  readonly inputBudget: number;
  readonly triggerTokens: number;
  readonly targetTokens: number;
  readonly summaryIds: readonly string[];
  readonly previewSeqs: readonly number[];
  readonly previewedResults: number;
  readonly fullGroups: number;
  readonly messageCount: number;
  readonly toolCount: number;
  readonly strategyVersion: string;
  readonly calibration: number;
  readonly degraded: boolean;
  readonly historyIncomplete: boolean;
  readonly overBudget: boolean;
  readonly attempt: number;
}

/** One structured compaction: the summary plus the events it replaces. */
export interface ContextCompactedData {
  readonly id: string;
  readonly parentId: string | null;
  readonly coveredFromSeq: number;
  readonly coveredToSeq: number;
  readonly coveredSeqs: readonly number[];
  readonly summary: string;
  readonly evidenceSeqs: readonly number[];
  readonly configVersion: string;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  readonly turn: number;
  readonly step: number;
}

export interface ContextAssemblyRecord extends ContextAssembledData {
  readonly seq: number;
}

export interface ContextCompactionRecord extends ContextCompactedData {
  readonly seq: number;
}

export type SessionCreatedEvent = EventEnvelope<'session.created', SessionCreatedData>;
export type QueueEnqueuedEvent = EventEnvelope<'queue.enqueued', QueueEnqueuedData>;
export type QueueRemovedEvent = EventEnvelope<'queue.removed', QueueRemovedData>;
export type TurnStartedEvent = EventEnvelope<'turn.started', TurnStartedData>;
export type StepStartedEvent = EventEnvelope<'step.started', StepStartedData>;
export type ModelRespondedEvent = EventEnvelope<'model.responded', ModelRespondedData>;
export type PermissionCheckedEvent = EventEnvelope<'permission.checked', PermissionCheckedData>;
export type PermissionResolvedEvent = EventEnvelope<'permission.resolved', PermissionResolvedData>;
export type ToolStartedEvent = EventEnvelope<'tool.started', {
  readonly turn: number;
  readonly step: number;
  readonly callId: string;
  readonly toolName: string;
}>;
export type ToolFinishedEvent = EventEnvelope<'tool.finished', ToolFinishedData>;
export type MountAddedEvent = EventEnvelope<'mount.added', MountAddedData>;
export type MountRemovedEvent = EventEnvelope<'mount.removed', MountRemovedData>;
export type CancelRequestedEvent = EventEnvelope<'cancel.requested', CancelRequestedData>;
export type StepEndedEvent = EventEnvelope<'step.ended', StepEndedData>;
export type TurnEndedEvent = EventEnvelope<'turn.ended', TurnEndedData>;
export type SessionRecoveredEvent = EventEnvelope<'session.recovered', SessionRecoveredData>;
export type ContextAssembledEvent = EventEnvelope<'context.assembled', ContextAssembledData>;
export type ContextCompactedEvent = EventEnvelope<'context.compacted', ContextCompactedData>;
export type ExecutionDecisionEvent = EventEnvelope<'execution.decision', ExecutionDecisionData>;
export type RequestRecordEvent = EventEnvelope<'request.record', RequestRecordData>;
export type VerificationResultEvent = EventEnvelope<'verification.result', VerificationResultData>;

export type AgentEvent =
  | SessionCreatedEvent
  | QueueEnqueuedEvent
  | QueueRemovedEvent
  | TurnStartedEvent
  | StepStartedEvent
  | ModelRespondedEvent
  | PermissionCheckedEvent
  | PermissionResolvedEvent
  | ToolStartedEvent
  | ToolFinishedEvent
  | MountAddedEvent
  | MountRemovedEvent
  | CancelRequestedEvent
  | StepEndedEvent
  | TurnEndedEvent
  | SessionRecoveredEvent
  | ContextAssembledEvent
  | ContextCompactedEvent
  | ExecutionDecisionEvent
  | RequestRecordEvent
  | VerificationResultEvent;

export type AgentEventDraft = {
  [K in AgentEvent['type']]: {
    readonly type: K;
    readonly data: Extract<AgentEvent, { type: K }>['data'];
  };
}[AgentEvent['type']];

/* ------------------------------------------------------------------ */
/* Derived session state                                               */
/* ------------------------------------------------------------------ */

export interface CallState {
  readonly callId: string;
  readonly name: string;
  readonly args: JsonValue;
  readonly status: 'declared' | ToolTerminalStatus;
  readonly output?: string;
  readonly error?: Failure;
  readonly cause?: CancelCause;
}

export interface PermissionCheckRecord {
  readonly callId: string;
  readonly decision: PermissionDecision;
  readonly ruleIndex: number | null;
  readonly source: 'rule' | 'default';
}

export interface AskResolutionRecord {
  readonly callId: string;
  readonly decision: 'allow' | 'deny';
  readonly reason: PermissionResolvedReason;
}

export interface StepState {
  readonly turn: number;
  readonly step: number;
  readonly inputIds: readonly string[];
  readonly registryVersion: number;
  readonly tools: readonly ToolDescriptor[];
  readonly status: 'active' | StepStatus;
  readonly calls: readonly CallState[];
  readonly permission: readonly PermissionCheckRecord[];
  readonly resolutions: readonly AskResolutionRecord[];
  readonly messageId?: string;
  readonly text?: string;
  readonly error?: Failure;
  readonly cause?: CancelCause;
  readonly cancelCause?: CancelCause;
}

export interface TurnState {
  readonly turn: number;
  readonly input: QueuedInput;
  readonly status: 'active' | TurnStatus;
  readonly steps: readonly StepState[];
  readonly finalMessageId?: string;
  readonly finalText?: string;
  readonly resultKind?: TurnResultKind;
  readonly error?: Failure;
  readonly cause?: CancelCause;
  readonly cancelCause?: CancelCause;
}

export interface SessionState {
  readonly sessionId: string;
  readonly workspace: string;
  /** null means a legacy log created before per-user ownership. */
  readonly owner: string | null;
  readonly mounts: readonly string[];
  readonly providerId: string;
  readonly limits: Limits;
  readonly permissionRules: readonly PermissionRule[];
  readonly lastSeq: number;
  readonly nextTurn: readonly QueuedInput[];
  readonly nextStep: readonly QueuedInput[];
  readonly messages: readonly ModelMessage[];
  readonly turns: readonly TurnState[];
  readonly inputIds: readonly string[];
  readonly callIds: readonly string[];
  readonly messageIds: readonly string[];
  readonly recoveries: readonly SessionRecoveredData[];
  readonly contextAssemblies: readonly ContextAssemblyRecord[];
  readonly compactions: readonly ContextCompactionRecord[];
  readonly activeTurn: number | null;
  readonly activeStep: number | null;
}

export interface LogReadResult {
  readonly events: readonly AgentEvent[];
  readonly committedBytes: number;
  readonly truncatedBytes: number;
}

/* ------------------------------------------------------------------ */
/* Errors                                                              */
/* ------------------------------------------------------------------ */

export class KernelError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'KernelError';
    this.code = code;
  }
}

export function isKernelError(value: unknown): value is KernelError {
  return value instanceof KernelError;
}

export function failureOf(value: unknown, fallbackCode: string): Failure {
  if (isKernelError(value)) {
    return { code: value.code, message: value.message };
  }
  if (value instanceof Error) {
    return { code: fallbackCode, message: value.message };
  }
  return { code: fallbackCode, message: String(value) };
}

export function kernelError(code: string, message: string): KernelError {
  return new KernelError(code, message);
}

/* ------------------------------------------------------------------ */
/* Small shared utilities                                              */
/* ------------------------------------------------------------------ */

export function deepClone<T>(value: T): T {
  return structuredClone(value);
}

export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value) as T;
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) deepFreeze(record[key]);
  return Object.freeze(value) as T;
}

const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]*$/;

export function isValidToolName(name: string): boolean {
  return TOOL_NAME_PATTERN.test(name);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

const EVENT_TYPES = new Set<string>([
  'session.created',
  'queue.enqueued',
  'queue.removed',
  'turn.started',
  'step.started',
  'model.responded',
  'permission.checked',
  'permission.resolved',
  'tool.started',
  'tool.finished',
  'mount.added',
  'mount.removed',
  'cancel.requested',
  'step.ended',
  'turn.ended',
  'session.recovered',
  'context.assembled',
  'context.compacted',
  'execution.decision',
  'request.record',
  'verification.result',
]);

export function isKnownEventType(type: string): boolean {
  return EVENT_TYPES.has(type);
}

export function isTerminalToolStatus(status: string): boolean {
  return status === 'ok' || status === 'error' || status === 'denied' ||
    status === 'canceled' || status === 'unknown' || status === 'not_started';
}