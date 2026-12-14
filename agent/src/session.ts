/**
 * Session: serial command boundary, seq allocation, pure replay/reduction and
 * crash recovery. The session never executes tools or calls providers.
 */

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type {
  AgentEvent,
  AgentEventDraft,
  AskResolutionRecord,
  CallState,
  CancelCause,
  AttachmentRef,
  CancelRequestedData,
  ContextAssemblyRecord,
  ContextCompactionRecord,
  Failure,
  Limits,
  ModelMessage,
  PermissionCheckRecord,
  PermissionResolvedReason,
  PermissionRule,
  QueuedInput,
  SessionRecoveredData,
  SessionState,
  StepState,
  ToolCall,
  ToolDescriptor,
  ToolTerminalStatus,
  TurnState,
} from './types.ts';
import {
  KernelError,
  deepClone,
  deepFreeze,
  isKnownEventType,
  isPlainObject,
  isPositiveSafeInteger,
  isValidToolName,
} from './types.ts';
import { JsonlEventLog } from './event-log.ts';
import {
  appendQueuedInput,
  consumeStepInputs,
  consumeTurnInput,
  removeQueuedInputs,
  type QueueState,
} from './queue.ts';

export interface SessionConfig {
  readonly workspace: string;
  readonly owner: string | null;
  readonly providerId: string;
  readonly limits: Limits;
  readonly permissionRules: readonly PermissionRule[];
}

/** Public creation input: limits and permission rules may be omitted. */
export interface SessionConfigInput {
  readonly workspace: string;
  readonly owner?: string | null;
  readonly providerId: string;
  readonly limits?: Partial<Limits>;
  readonly permissionRules?: readonly PermissionRule[];
}

export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = Number.MAX_SAFE_INTEGER;
export const DEFAULT_READ_FILE_MAX_BYTES = 51200;

export const DEFAULT_PERMISSION_RULES: readonly PermissionRule[] = Object.freeze([]);

/**
 * Resolve optional product defaults. maxSteps is a hard 200 either way; the
 * defaults for the other knobs come from the decided Q1/Q2 answers.
 */
export function resolveLimits(input: Partial<Limits> = {}): Limits {
  const maxSteps = input.maxSteps ?? HARD_MAX_STEPS;
  const maxParallelToolCalls = input.maxParallelToolCalls ?? DEFAULT_MAX_PARALLEL_TOOL_CALLS;
  const readFileMaxBytes = input.readFileMaxBytes ?? DEFAULT_READ_FILE_MAX_BYTES;
  return Object.freeze({
    maxSteps,
    maxParallelToolCalls,
    readFileMaxBytes,
  });
}

export function resolveSessionConfig(input: SessionConfigInput): SessionConfig {
  return {
    workspace: input.workspace,
    owner: input.owner ?? null,
    providerId: input.providerId,
    limits: resolveLimits(input.limits),
    permissionRules: input.permissionRules ?? DEFAULT_PERMISSION_RULES,
  };
}

export interface CommandResult<T> {
  readonly drafts: readonly AgentEventDraft[];
  readonly value: T;
}

export type SessionCommand<T> = (state: Readonly<SessionState>) => CommandResult<T>;

export type SessionListener = (event: AgentEvent) => void;

const HARD_MAX_STEPS = 200;

/* ------------------------------------------------------------------ */
/* Public replay                                                       */
/* ------------------------------------------------------------------ */

export function replay(events: readonly AgentEvent[]): SessionState {
  if (!Array.isArray(events) || events.length === 0) {
    throw new KernelError('LOG_CORRUPT', 'log contains no events');
  }
  let state: SessionState | null = null;
  let sessionId: string | null = null;
  for (const event of events) {
    if (!isPlainObject(event as unknown)) {
      throw new KernelError('LOG_CORRUPT', 'event is not an object');
    }
    if (event.version !== 1) {
      throw new KernelError(
        'LOG_VERSION_UNSUPPORTED',
        `unsupported event version: ${String(event.version)}`,
      );
    }
    if (!isKnownEventType(event.type)) {
      throw new KernelError('LOG_CORRUPT', `unknown event type: ${String(event.type)}`);
    }
    if (typeof event.sessionId !== 'string' || event.sessionId.length === 0) {
      throw new KernelError('LOG_CORRUPT', 'event is missing sessionId');
    }
    if (typeof event.at !== 'string') {
      throw new KernelError('LOG_CORRUPT', 'event is missing at');
    }
    if (!isPlainObject(event.data)) {
      throw new KernelError('LOG_CORRUPT', 'event is missing data');
    }
    if (sessionId === null) {
      sessionId = event.sessionId;
    } else if (event.sessionId !== sessionId) {
      throw new KernelError('LOG_CORRUPT', 'sessionId changed within one log');
    }
    const expectedSeq = state === null ? 1 : state.lastSeq + 1;
    if (event.seq !== expectedSeq) {
      throw new KernelError(
        'LOG_CORRUPT',
        `sequence break: expected ${expectedSeq}, got ${event.seq}`,
      );
    }
    try {
      state = applyEvent(state, event);
    } catch (error) {
      if (
        error instanceof KernelError &&
        (error.code === 'INVALID_SESSION_CONFIG' || error.code === 'INVALID_PERMISSION_CONFIG')
      ) {
        throw new KernelError('LOG_CORRUPT', `invalid session config in log: ${error.message}`);
      }
      throw error;
    }
  }
  return state as SessionState;
}

export function activeTurn(state: Readonly<SessionState>): TurnState | null {
  if (state.activeTurn === null) return null;
  return state.turns.find((turn) => turn.turn === state.activeTurn) ?? null;
}

export function activeStep(state: Readonly<SessionState>): StepState | null {
  const turn = activeTurn(state);
  if (turn === null || state.activeStep === null) return null;
  return turn.steps.find((step) => step.step === state.activeStep) ?? null;
}

export function findTurn(state: Readonly<SessionState>, turnNumber: number): TurnState | null {
  return state.turns.find((turn) => turn.turn === turnNumber) ?? null;
}

export function findStep(
  state: Readonly<SessionState>,
  turnNumber: number,
  stepNumber: number,
): StepState | null {
  const turn = findTurn(state, turnNumber);
  if (turn === null) return null;
  return turn.steps.find((step) => step.step === stepNumber) ?? null;
}

export function findCall(step: Readonly<StepState>, callId: string): CallState | null {
  return step.calls.find((call) => call.callId === callId) ?? null;
}

export function permissionAllow(
  step: Readonly<StepState>,
  callId: string,
): boolean {
  const check = step.permission.find((item) => item.callId === callId);
  if (check === undefined) return false;
  if (check.decision === 'allow') return true;
  if (check.decision !== 'ask') return false;
  const resolution = step.resolutions.find((item) => item.callId === callId);
  return resolution !== undefined && resolution.decision === 'allow';
}

/* ------------------------------------------------------------------ */
/* Session                                                             */
/* ------------------------------------------------------------------ */

export class Session {
  readonly #log: JsonlEventLog;
  #state: SessionState;
  #events: readonly AgentEvent[];
  #chain: Promise<unknown> = Promise.resolve();
  #fatal: KernelError | null = null;
  #listeners = new Set<SessionListener>();
  #lastRecovery: {
    readonly interruptedTurn: number | null;
    readonly lastValidSeqBeforeRecovery: number;
    readonly truncatedBytes: number;
  } | null = null;
  #lastRead: { committedBytes: number; truncatedBytes: number } = {
    committedBytes: 0,
    truncatedBytes: 0,
  };

  private constructor(log: JsonlEventLog, state: SessionState, events: readonly AgentEvent[]) {
    this.#log = log;
    this.#state = state;
    this.#events = Object.freeze([...events]) as readonly AgentEvent[];
  }

  get state(): Readonly<SessionState> {
    return this.#state;
  }

  /**
   * Committed events in seq order. Read-only: tools such as history_query use
   * it to cite source seqs without opening the log again.
   */
  get events(): readonly AgentEvent[] {
    return this.#events;
  }

  get log(): JsonlEventLog {
    return this.#log;
  }

  get lastRead(): { readonly committedBytes: number; readonly truncatedBytes: number } {
    return Object.freeze({ ...this.#lastRead });
  }

  get lastRecovery(): {
    readonly interruptedTurn: number | null;
    readonly lastValidSeqBeforeRecovery: number;
    readonly truncatedBytes: number;
  } | null {
    return this.#lastRecovery;
  }

  subscribe(listener: SessionListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  static async startNew(log: JsonlEventLog, input: SessionConfigInput): Promise<Session> {
    const config = resolveSessionConfig(input);
    validateSessionConfig(config);
    let workspace: string;
    try {
      workspace = await fs.realpath(config.workspace);
      const stat = await fs.stat(workspace);
      if (!stat.isDirectory()) {
        throw new Error('not a directory');
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new KernelError(
        'INVALID_SESSION_CONFIG',
        `workspace cannot be canonicalized: ${config.workspace} (${detail})`,
      );
    }
    const effective: SessionConfig = { ...config, workspace };
    await log.openNew();
    const sessionId = randomUUID();
    const event = makeEnvelope(
      sessionId,
      1,
      'session.created',
      {
        workspace: effective.workspace,
        ...(effective.owner === null ? {} : { owner: effective.owner }),
        providerId: effective.providerId,
        limits: effective.limits,
        permissionRules: effective.permissionRules,
      },
    );
    const state = applyEvent(null, event);
    try {
      await log.append(event);
    } catch (error) {
      await log.close().catch(() => undefined);
      throw error;
    }
    const session = new Session(log, state, [event]);
    session.#emit(event);
    return session;
  }

  static async resume(
    log: JsonlEventLog,
    expected?: Partial<SessionConfig>,
  ): Promise<Session> {
    await log.openExisting();
    try {
      const read = await log.read();
      if (read.events.length === 0) {
        throw new KernelError('LOG_CORRUPT', 'log has no session.created event');
      }
      const state = replay(read.events);
      if (expected !== undefined) {
        assertConfigMatches(state, expected);
      }
      const session = new Session(log, state, read.events);
      session.#lastRead = {
        committedBytes: read.committedBytes,
        truncatedBytes: read.truncatedBytes,
      };
      await session.recover();
      return session;
    } catch (error) {
      await log.close().catch(() => undefined);
      throw error;
    }
  }

  commit(draft: AgentEventDraft): Promise<AgentEvent> {
    return this.#serial(async () => {
      const events = await this.#commitDrafts([draft]);
      return events[0];
    });
  }

  command<T>(fn: SessionCommand<T>): Promise<T> {
    return this.#serial(async () => {
      if (this.#fatal !== null) throw this.#fatal;
      const result = fn(this.#state);
      if (result === null || typeof result !== 'object' || !Array.isArray(result.drafts)) {
        throw new KernelError('INVALID_EVENT', 'session command returned an invalid result');
      }
      await this.#commitDrafts(result.drafts);
      return result.value;
    });
  }

  /**
   * Truncate a repairable tail, then append missing recovery events. Safe to
   * call repeatedly; a completed recovery appends nothing new.
   */
  recover(): Promise<void> {
    return this.#serial(async () => {
      if (this.#fatal !== null) throw this.#fatal;
      this.#lastRecovery = null;
      const read = await this.#log.read();
      if (read.events.length === 0) {
        throw new KernelError('LOG_CORRUPT', 'log has no session.created event');
      }
      const replayed = replay(read.events);
      if (replayed.sessionId !== this.#state.sessionId) {
        throw new KernelError('SESSION_CONFIG_MISMATCH', 'sessionId changed while reopening log');
      }
      this.#lastRead = {
        committedBytes: read.committedBytes,
        truncatedBytes: read.truncatedBytes,
      };
      if (read.truncatedBytes > 0) {
        await this.#log.truncate(read.committedBytes);
      }
      this.#state = replayed;
      this.#events = Object.freeze([...read.events]) as readonly AgentEvent[];
      const plan = planRecovery(replayed, read.truncatedBytes);
      if (plan.length > 0) {
        await this.#commitDrafts(plan);
        const recovered = plan.find((draft) => draft.type === 'session.recovered');
        if (recovered !== undefined) {
          this.#lastRecovery = deepFreeze(
            deepClone(recovered.data as {
              interruptedTurn: number | null;
              lastValidSeqBeforeRecovery: number;
              truncatedBytes: number;
            }),
          );
        }
      }
    });
  }

  close(): Promise<void> {
    return this.#serial(async () => {
      await this.#log.close();
    });
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(operation, operation);
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #commitDrafts(drafts: readonly AgentEventDraft[]): Promise<readonly AgentEvent[]> {
    if (this.#fatal !== null) throw this.#fatal;
    let simulated = this.#state;
    const events: AgentEvent[] = [];
    for (const draft of drafts) {
      if (!isKnownEventType(draft.type)) {
        throw new KernelError('INVALID_EVENT', `unknown event type: ${String(draft.type)}`);
      }
      if (!isPlainObject(draft.data)) {
        throw new KernelError('INVALID_EVENT', 'event data must be a plain object');
      }
      let data: unknown;
      try {
        data = deepFreeze(deepClone(draft.data));
      } catch {
        throw new KernelError('INVALID_EVENT', 'event data cannot be cloned');
      }
      try {
        JSON.stringify(data);
      } catch {
        throw new KernelError('INVALID_EVENT', 'event data is not JSON-serializable');
      }
      const event = makeEnvelope(
        simulated.sessionId,
        simulated.lastSeq + 1,
        draft.type,
        data,
      );
      simulated = applyEvent(simulated, event);
      events.push(event);
    }
    for (const event of events) {
      try {
        await this.#log.append(event);
      } catch (error) {
        if (error instanceof KernelError) {
          this.#fatal = error;
        } else {
          this.#fatal = new KernelError(
            'LOG_IO_FAILED',
            error instanceof Error ? error.message : String(error),
          );
        }
        throw error;
      }
    }
    this.#state = simulated;
    this.#events = Object.freeze([...this.#events, ...events]) as readonly AgentEvent[];
    for (const event of events) this.#emit(event);
    return events;
  }

  #emit(event: AgentEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Observers can never roll back or alter committed facts.
      }
    }
  }
}

/* ------------------------------------------------------------------ */
/* Config + envelope helpers                                           */
/* ------------------------------------------------------------------ */

function validateSessionConfig(config: SessionConfig): void {
  if (!isPlainObject(config)) {
    throw new KernelError('INVALID_SESSION_CONFIG', 'session config must be an object');
  }
  if (typeof config.workspace !== 'string' || !path.isAbsolute(config.workspace)) {
    throw new KernelError('INVALID_SESSION_CONFIG', 'workspace must be a canonical absolute path');
  }
  if (config.owner !== null &&
    (typeof config.owner !== 'string' || config.owner.trim().length === 0 ||
      config.owner.length > 128 || /[\u0000-\u001f\u007f]/.test(config.owner))) {
    throw new KernelError('INVALID_SESSION_CONFIG', 'owner must be a non-empty safe string');
  }
  if (typeof config.providerId !== 'string' || config.providerId.length === 0) {
    throw new KernelError('INVALID_SESSION_CONFIG', 'providerId must be a non-empty string');
  }
  validateLimits(config.limits);
  validatePermissionRules(config.permissionRules);
}

export function validateLimits(limits: Limits): void {
  if (!isPlainObject(limits)) {
    throw new KernelError('INVALID_SESSION_CONFIG', 'limits must be an object');
  }
  if (limits.maxSteps !== HARD_MAX_STEPS) {
    throw new KernelError('INVALID_SESSION_CONFIG', `maxSteps must be ${HARD_MAX_STEPS}`);
  }
  if (!isPositiveSafeInteger(limits.maxParallelToolCalls)) {
    throw new KernelError(
      'INVALID_SESSION_CONFIG',
      'maxParallelToolCalls must be a positive safe integer',
    );
  }
  if (!isPositiveSafeInteger(limits.readFileMaxBytes)) {
    throw new KernelError(
      'INVALID_SESSION_CONFIG',
      'readFileMaxBytes must be a positive safe integer',
    );
  }
}

export function validatePermissionRules(rules: readonly PermissionRule[]): void {
  if (!Array.isArray(rules)) {
    throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission rules must be an array');
  }
  for (const rule of rules) {
    if (!isPlainObject(rule)) {
      throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission rule must be an object');
    }
    const keys = Object.keys(rule);
    if (keys.length !== 2 || !keys.includes('tool') || !keys.includes('action')) {
      throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission rule has unknown fields');
    }
    if (rule.tool !== '*' && (typeof rule.tool !== 'string' || !isValidToolName(rule.tool))) {
      throw new KernelError('INVALID_PERMISSION_CONFIG', `invalid permission tool: ${String(rule.tool)}`);
    }
    if (rule.action !== 'allow' && rule.action !== 'deny' && rule.action !== 'ask') {
      throw new KernelError('INVALID_PERMISSION_CONFIG', `invalid permission action: ${String(rule.action)}`);
    }
  }
}

function assertConfigMatches(state: Readonly<SessionState>, expected: Partial<SessionConfig>): void {
  if (expected.workspace !== undefined && expected.workspace !== state.workspace) {
    throw new KernelError('SESSION_CONFIG_MISMATCH', 'workspace does not match the session log');
  }
  if (expected.owner !== undefined && expected.owner !== state.owner) {
    throw new KernelError('SESSION_CONFIG_MISMATCH', 'owner does not match the session log');
  }
  if (expected.providerId !== undefined && expected.providerId !== state.providerId) {
    throw new KernelError('SESSION_CONFIG_MISMATCH', 'providerId does not match the session log');
  }
  if (expected.limits !== undefined) {
    if (
      expected.limits.maxSteps !== state.limits.maxSteps ||
      expected.limits.maxParallelToolCalls !== state.limits.maxParallelToolCalls ||
      expected.limits.readFileMaxBytes !== state.limits.readFileMaxBytes
    ) {
      throw new KernelError('SESSION_CONFIG_MISMATCH', 'limits do not match the session log');
    }
  }
  if (expected.permissionRules !== undefined) {
    const left = JSON.stringify(expected.permissionRules);
    const right = JSON.stringify(state.permissionRules);
    if (left !== right) {
      throw new KernelError('SESSION_CONFIG_MISMATCH', 'permission rules do not match the session log');
    }
  }
}

function makeEnvelope<T extends string>(
  sessionId: string,
  seq: number,
  type: T,
  data: unknown,
): AgentEvent {
  return deepFreeze({
    version: 1,
    sessionId,
    seq,
    at: new Date().toISOString(),
    type,
    data: deepClone(data),
  }) as unknown as AgentEvent;
}

/* ------------------------------------------------------------------ */
/* Event application                                                   */
/* ------------------------------------------------------------------ */

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new KernelError('LOG_CORRUPT', message);
}

function assertSeq(state: SessionState | null, event: AgentEvent): void {
  const expected = state === null ? 1 : state.lastSeq + 1;
  assert(event.seq === expected, `sequence break: expected ${expected}, got ${event.seq}`);
}

function freezeState(state: SessionState): SessionState {
  return deepFreeze(state);
}

function baseState(event: AgentEvent & { type: 'session.created' }): SessionState {
  const data = event.data;
  assert(
    typeof data.workspace === 'string' && path.isAbsolute(data.workspace),
    'session.created workspace must be an absolute path',
  );
  assert(
    typeof data.providerId === 'string' && data.providerId.length > 0,
    'session.created providerId is required',
  );
  validateLimits(data.limits);
  validatePermissionRules(data.permissionRules);
  assert(
    data.owner === undefined ||
      (typeof data.owner === 'string' && data.owner.trim().length > 0 && data.owner.length <= 128),
    'session.created owner is invalid',
  );
  return freezeState({
    sessionId: event.sessionId,
    workspace: data.workspace,
    owner: typeof data.owner === 'string' ? data.owner : null,
    mounts: Object.freeze([]) as readonly string[],
    providerId: data.providerId,
    limits: deepFreeze(deepClone(data.limits)),
    permissionRules: deepFreeze(deepClone(data.permissionRules)),
    lastSeq: event.seq,
    nextTurn: Object.freeze([]) as readonly QueuedInput[],
    nextStep: Object.freeze([]) as readonly QueuedInput[],
    messages: Object.freeze([]) as readonly ModelMessage[],
    turns: Object.freeze([]) as readonly TurnState[],
    inputIds: Object.freeze([]) as readonly string[],
    callIds: Object.freeze([]) as readonly string[],
    messageIds: Object.freeze([]) as readonly string[],
    recoveries: Object.freeze([]) as readonly SessionRecoveredData[],
    contextAssemblies: Object.freeze([]) as readonly ContextAssemblyRecord[],
    compactions: Object.freeze([]) as readonly ContextCompactionRecord[],
    activeTurn: null,
    activeStep: null,
  });
}

function queueStateOf(state: SessionState): QueueState {
  return { nextTurn: state.nextTurn, nextStep: state.nextStep };
}

function replaceTurn(
  state: SessionState,
  turnNumber: number,
  updater: (turn: TurnState) => TurnState,
): readonly TurnState[] {
  return state.turns.map((turn) => (turn.turn === turnNumber ? updater(turn) : turn));
}

function replaceStep(
  state: SessionState,
  turnNumber: number,
  stepNumber: number,
  updater: (step: StepState) => StepState,
): readonly TurnState[] {
  return replaceTurn(state, turnNumber, (turn) => ({
    ...turn,
    steps: turn.steps.map((step) => (step.step === stepNumber ? updater(step) : step)),
  }));
}

function readQueuedInput(value: unknown, label: string): QueuedInput {
  assert(isPlainObject(value), `${label} must be an object`);
  assert(typeof value.id === 'string' && value.id.length > 0, `${label}.id is required`);
  assert(typeof value.text === 'string', `${label}.text is required`);
  let attachments: readonly AttachmentRef[] | undefined;
  if (value.attachments !== undefined) {
    assert(Array.isArray(value.attachments), `${label}.attachments must be an array`);
    assert(value.attachments.length <= 4, `${label}.attachments supports at most 4 items`);
    attachments = Object.freeze(value.attachments.map((item, index) => {
      const itemLabel = `${label}.attachments[${index}]`;
      assert(isPlainObject(item), `${itemLabel} must be an object`);
      assert(typeof item.id === 'string' && item.id.length > 0, `${itemLabel}.id is required`);
      assert(typeof item.mediaType === 'string' && item.mediaType.length > 0, `${itemLabel}.mediaType is required`);
      assert(typeof item.name === 'string' && item.name.length > 0, `${itemLabel}.name is required`);
      assert(typeof item.size === 'number' && Number.isSafeInteger(item.size) && item.size >= 0, `${itemLabel}.size is invalid`);
      return Object.freeze({
        id: item.id,
        mediaType: item.mediaType,
        name: item.name,
        size: item.size,
      });
    }));
  }
  assert(
    value.text.trim().length > 0 || (attachments !== undefined && attachments.length > 0),
    `${label}.text must not be blank unless attachments are present`,
  );
  return Object.freeze({ id: value.id, text: value.text, ...(attachments === undefined ? {} : { attachments }) });
}

function readCause(value: unknown, label: string): CancelCause {
  assert(isPlainObject(value), `${label} must be an object`);
  assert(
    value.kind === 'user' || value.kind === 'shutdown' || value.kind === 'superseded',
    `${label}.kind is invalid`,
  );
  assert(typeof value.message === 'string', `${label}.message is required`);
  return Object.freeze({ kind: value.kind, message: value.message });
}

function readFailure(value: unknown, label: string): Failure {
  assert(isPlainObject(value), `${label} must be an object`);
  assert(typeof value.code === 'string' && value.code.length > 0, `${label}.code is required`);
  assert(typeof value.message === 'string', `${label}.message is required`);
  return Object.freeze({ code: value.code, message: value.message });
}

function assertJsonValue(value: unknown, label: string, seen = new Set<unknown>()): asserts value {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    assert(Number.isFinite(value), `${label} contains a non-finite number`);
    return;
  }
  assert(typeof value === 'object', `${label} is not a JSON value`);
  assert(!seen.has(value), `${label} contains a cycle`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, label, seen);
  } else {
    assert(isPlainObject(value), `${label} is not a JSON object`);
    for (const key of Object.keys(value)) {
      assertJsonValue((value as Record<string, unknown>)[key], label, seen);
    }
  }
  seen.delete(value);
}

function readToolDescriptor(value: unknown, label: string): ToolDescriptor {
  assert(isPlainObject(value), `${label} must be an object`);
  assert(typeof value.name === 'string' && isValidToolName(value.name), `${label}.name is invalid`);
  assert(typeof value.description === 'string' && value.description.length > 0, `${label}.description is required`);
  assert(typeof value.dangerous === 'boolean', `${label}.dangerous is required`);
  assert(isPlainObject(value.inputSchema), `${label}.inputSchema must be an object`);
  assertJsonValue(value.inputSchema, `${label}.inputSchema`);
  return deepFreeze({
    name: value.name,
    description: value.description,
    inputSchema: deepClone(value.inputSchema),
    dangerous: value.dangerous,
  });
}

function readToolCall(value: unknown, label: string): ToolCall {
  assert(isPlainObject(value), `${label} must be an object`);
  assert(typeof value.id === 'string' && value.id.length > 0, `${label}.id is required`);
  assert(typeof value.name === 'string' && isValidToolName(value.name), `${label}.name is invalid`);
  assertJsonValue(value.args, `${label}.args`);
  return deepFreeze({ id: value.id, name: value.name, args: deepClone(value.args) });
}

function readStringArray(value: unknown, label: string): readonly string[] {
  assert(Array.isArray(value), `${label} must be an array`);
  const result: string[] = [];
  for (const item of value) {
    assert(typeof item === 'string' && item.length > 0, `${label} contains a non-string entry`);
    assert(!result.includes(item), `${label} contains duplicates`);
    result.push(item);
  }
  return Object.freeze(result);
}

function readSeqArray(value: unknown, label: string, maxSeq: number): readonly number[] {
  assert(Array.isArray(value), `${label} must be an array`);
  const result: number[] = [];
  for (const item of value) {
    assert(
      typeof item === 'number' && Number.isSafeInteger(item) && item >= 1 && item <= maxSeq,
      `${label} contains an invalid seq`,
    );
    assert(!result.includes(item), `${label} contains duplicates`);
    result.push(item);
  }
  return Object.freeze(result);
}

function readNonNegativeInt(value: unknown, label: string): number {
  assert(
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0,
    `${label} must be a non-negative safe integer`,
  );
  return value;
}

function toolMessageText(status: ToolTerminalStatus, output: string | undefined, error: Failure | undefined): string {
  if (status === 'ok') return output as string;
  assert(error !== undefined, 'non-ok tool result must carry an error');
  return `${error.code}: ${error.message}`;
}

function insertToolMessage(
  messages: readonly ModelMessage[],
  callId: string,
  status: ToolTerminalStatus,
  text: string,
): readonly ModelMessage[] {
  let assistantIndex = -1;
  let callIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const found = message.calls.findIndex((call) => call.id === callId);
    if (found >= 0) {
      assistantIndex = index;
      callIndex = found;
      break;
    }
  }
  const next = [...messages];
  const message: ModelMessage = { role: 'tool', callId, status, text };
  if (assistantIndex < 0) {
    next.push(message);
    return Object.freeze(next) as readonly ModelMessage[];
  }
  const assistant = next[assistantIndex] as Extract<ModelMessage, { role: 'assistant' }>;
  let insertAt = assistantIndex + 1;
  for (let index = 0; index < callIndex; index += 1) {
    const priorId = assistant.calls[index].id;
    const hasResult = next.some(
      (candidate, candidateIndex) =>
        candidateIndex > assistantIndex && candidate.role === 'tool' && candidate.callId === priorId,
    );
    if (hasResult) insertAt += 1;
  }
  next.splice(insertAt, 0, message);
  return Object.freeze(next) as readonly ModelMessage[];
}

function isTerminal(status: string): boolean {
  return status === 'ok' || status === 'error' || status === 'denied' ||
    status === 'canceled' || status === 'unknown' || status === 'not_started';
}

function applyEvent(state: SessionState | null, event: AgentEvent): SessionState {
  if (state === null) {
    if (event.type !== 'session.created') {
      throw new KernelError('LOG_CORRUPT', 'first event must be session.created');
    }
    assertSeq(null, event);
    return baseState(event as AgentEvent & { type: 'session.created' });
  }
  assertSeq(state, event);
  if (event.type === 'session.created') {
    throw new KernelError('LOG_CORRUPT', 'session.created may only appear once');
  }
  const data = event.data as Record<string, unknown>;
  let next: SessionState;

  switch (event.type) {
    case 'mount.added': {
      const mountPath = data.path;
      assert(
        typeof mountPath === 'string' && path.isAbsolute(mountPath) && !mountPath.includes('\u0000'),
        'mount.added.path must be an absolute path',
      );
      if (state.mounts.includes(mountPath)) {
        next = state;
        break;
      }
      next = {
        ...state,
        mounts: Object.freeze([...state.mounts, mountPath]) as readonly string[],
      };
      break;
    }
    case 'mount.removed': {
      const mountPath = data.path;
      assert(
        typeof mountPath === 'string' && state.mounts.includes(mountPath),
        'mount.removed.path must reference a mounted path',
      );
      next = {
        ...state,
        mounts: Object.freeze(state.mounts.filter((item) => item !== mountPath)) as readonly string[],
      };
      break;
    }
    case 'queue.enqueued': {
      const target = data.target;
      assert(target === 'next-turn' || target === 'next-step', 'queue.enqueued target is invalid');
      const input = readQueuedInput(data.input, 'queue.enqueued.input');
      assert(!state.inputIds.includes(input.id), `duplicate input id: ${input.id}`);
      const queues = appendQueuedInput(queueStateOf(state), target, input);
      next = {
        ...state,
        nextTurn: queues.nextTurn,
        nextStep: queues.nextStep,
        inputIds: Object.freeze([...state.inputIds, input.id]) as readonly string[],
      };
      break;
    }
    case 'queue.removed': {
      const target = data.target;
      assert(target === 'next-turn' || target === 'next-step', 'queue.removed target is invalid');
      assert(data.reason === 'caller', 'queue.removed reason must be caller');
      assert(Array.isArray(data.inputIds), 'queue.removed.inputIds must be an array');
      const ids: string[] = [];
      for (const id of data.inputIds) {
        assert(typeof id === 'string' && id.length > 0, 'queue.removed input id is invalid');
        assert(!ids.includes(id), 'queue.removed inputIds contains duplicates');
        ids.push(id);
      }
      const current = target === 'next-turn' ? state.nextTurn : state.nextStep;
      for (const id of ids) {
        assert(current.some((input) => input.id === id), `queue.removed references a non-pending id: ${id}`);
      }
      const removal = removeQueuedInputs(queueStateOf(state), target, ids);
      next = { ...state, nextTurn: removal.state.nextTurn, nextStep: removal.state.nextStep };
      break;
    }
    case 'turn.started': {
      assert(state.activeTurn === null, 'turn.started while a turn is active');
      const inputId = data.inputId;
      assert(typeof inputId === 'string', 'turn.started.inputId is required');
      const head = state.nextTurn[0];
      assert(head !== undefined && head.id === inputId, 'turn.started must consume the next-turn head');
      const turnNumber = data.turn;
      assert(
        typeof turnNumber === 'number' && Number.isSafeInteger(turnNumber),
        'turn.started.turn is invalid',
      );
      const expectedTurn = state.turns.length + 1;
      assert(turnNumber === expectedTurn, `turn.started must use turn ${expectedTurn}`);
      const consumed = consumeTurnInput(queueStateOf(state));
      const input = consumed.input as QueuedInput;
      const userMessage: ModelMessage = { role: 'user', text: input.text, ...(input.attachments === undefined ? {} : { attachments: input.attachments }) };
      const turn: TurnState = {
        turn: turnNumber,
        input,
        status: 'active',
        steps: Object.freeze([]) as readonly StepState[],
      };
      next = {
        ...state,
        nextTurn: consumed.state.nextTurn,
        nextStep: consumed.state.nextStep,
        turns: Object.freeze([...state.turns, turn]) as readonly TurnState[],
        messages: Object.freeze([...state.messages, userMessage]) as readonly ModelMessage[],
        activeTurn: turnNumber,
        activeStep: null,
      };
      break;
    }
    case 'step.started': {
      const turn = findTurn(state, data.turn as number);
      assert(turn !== null && turn.status === 'active', 'step.started requires an active turn');
      assert(state.activeTurn === turn.turn, 'step.started turn is not active');
      assert(state.activeStep === null, 'step.started while a step is active');
      const stepNumber = data.step;
      assert(
        typeof stepNumber === 'number' && Number.isSafeInteger(stepNumber),
        'step.started.step is invalid',
      );
      assert(stepNumber === turn.steps.length + 1, 'step.started must use the next step number');
      assert(stepNumber <= HARD_MAX_STEPS, 'step.started exceeds the 200 step hard limit');
      assert(Array.isArray(data.inputIds), 'step.started.inputIds must be an array');
      const ids = data.inputIds;
      const expectedIds = state.nextStep.map((input) => input.id);
      assert(ids.length === expectedIds.length, 'step.started must consume the entire next-step queue');
      for (let index = 0; index < ids.length; index += 1) {
        assert(ids[index] === expectedIds[index], 'step.started inputIds must match queue order');
      }
      assert(
        typeof data.registryVersion === 'number' &&
          Number.isSafeInteger(data.registryVersion) &&
          data.registryVersion >= 0,
        'step.started.registryVersion is invalid',
      );
      assert(Array.isArray(data.tools), 'step.started.tools must be an array');
      const tools = data.tools.map((tool, index) => readToolDescriptor(tool, `step.started.tools[${index}]`));
      const names = new Set<string>();
      for (const tool of tools) {
        assert(!names.has(tool.name), `duplicate tool descriptor: ${tool.name}`);
        names.add(tool.name);
      }
      const consumed = consumeStepInputs(queueStateOf(state));
      const userMessages: ModelMessage[] = consumed.inputs.map((input) => ({
        role: 'user',
        text: input.text,
        ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
      }));
      const step: StepState = {
        turn: turn.turn,
        step: stepNumber,
        inputIds: Object.freeze(consumed.inputs.map((input) => input.id)) as readonly string[],
        registryVersion: data.registryVersion,
        tools: Object.freeze(tools) as readonly ToolDescriptor[],
        status: 'active',
        calls: Object.freeze([]) as readonly CallState[],
        permission: Object.freeze([]) as readonly PermissionCheckRecord[],
        resolutions: Object.freeze([]) as readonly AskResolutionRecord[],
      };
      next = {
        ...state,
        nextStep: consumed.state.nextStep,
        nextTurn: consumed.state.nextTurn,
        messages: Object.freeze([...state.messages, ...userMessages]) as readonly ModelMessage[],
        turns: replaceTurn(state, turn.turn, (current) => ({
          ...current,
          steps: Object.freeze([...current.steps, step]) as readonly StepState[],
        })),
        activeStep: stepNumber,
      };
      break;
    }
    case 'model.responded': {
      const turn = findTurn(state, data.turn as number);
      assert(turn !== null && turn.status === 'active', 'model.responded requires an active turn');
      const step = findStep(state, data.turn as number, data.step as number);
      assert(step !== null && step.status === 'active', 'model.responded requires an active step');
      assert(step.messageId === undefined, 'model.responded may appear at most once per step');
      assert(typeof data.messageId === 'string' && data.messageId.length > 0, 'messageId is required');
      assert(!state.messageIds.includes(data.messageId), `duplicate message id: ${data.messageId}`);
      assert(typeof data.text === 'string', 'model.responded.text must be a string');
      assert(Array.isArray(data.calls), 'model.responded.calls must be an array');
      if (data.calls.length === 0) {
        assert(data.text.length > 0, 'an empty response must have non-empty text');
      }
      const calls = data.calls.map((call, index) => readToolCall(call, `model.responded.calls[${index}]`));
      const seen = new Set<string>();
      for (const call of calls) {
        assert(!seen.has(call.id), `duplicate callId in response: ${call.id}`);
        assert(!state.callIds.includes(call.id), `callId already used in session: ${call.id}`);
        seen.add(call.id);
      }
      const callStates: CallState[] = calls.map((call) => ({
        callId: call.id,
        name: call.name,
        args: call.args,
        status: 'declared',
      }));
      const assistant: ModelMessage = {
        role: 'assistant',
        text: data.text,
        calls: Object.freeze(calls) as readonly ToolCall[],
      };
      next = {
        ...state,
        messages: Object.freeze([...state.messages, assistant]) as readonly ModelMessage[],
        messageIds: Object.freeze([...state.messageIds, data.messageId]) as readonly string[],
        callIds: Object.freeze([...state.callIds, ...calls.map((call) => call.id)]) as readonly string[],
        turns: replaceStep(state, turn.turn, step.step, (current) => ({
          ...current,
          messageId: data.messageId as string,
          text: data.text as string,
          calls: Object.freeze(callStates) as readonly CallState[],
        })),
      };
      break;
    }
    case 'permission.checked': {
      const step = requireActiveStep(state, data, 'permission.checked');
      const call = findCall(step, data.callId as string);
      assert(call !== null, 'permission.checked references an unknown callId');
      assert(
        !step.permission.some((item) => item.callId === call.callId),
        'permission.checked may appear once per call',
      );
      assert(
        data.decision === 'allow' || data.decision === 'deny' || data.decision === 'ask',
        'permission.checked decision is invalid',
      );
      assert(data.source === 'rule' || data.source === 'default', 'permission.checked source is invalid');
      if (data.source === 'rule') {
        assert(
          typeof data.ruleIndex === 'number' && Number.isSafeInteger(data.ruleIndex) && data.ruleIndex >= 0,
          'permission.checked ruleIndex is required for rule source',
        );
      } else {
        assert(data.ruleIndex === null, 'permission.checked default source must have null ruleIndex');
      }
      const record: PermissionCheckRecord = {
        callId: call.callId,
        decision: data.decision,
        ruleIndex: data.ruleIndex as number | null,
        source: data.source,
      };
      next = {
        ...state,
        turns: replaceStep(state, step.turn, step.step, (current) => ({
          ...current,
          permission: Object.freeze([...current.permission, record]) as readonly PermissionCheckRecord[],
        })),
      };
      break;
    }
    case 'permission.resolved': {
      const step = requireActiveStep(state, data, 'permission.resolved');
      const call = findCall(step, data.callId as string);
      assert(call !== null, 'permission.resolved references an unknown callId');
      const check = step.permission.find((item) => item.callId === call.callId);
      assert(check !== undefined && check.decision === 'ask', 'permission.resolved requires an ask decision');
      assert(
        !step.resolutions.some((item) => item.callId === call.callId),
        'permission.resolved may appear once per ask',
      );
      assert(data.decision === 'allow' || data.decision === 'deny', 'permission.resolved decision is invalid');
      const reasons: PermissionResolvedReason[] = [
        'hook_allow',
        'hook_deny',
        'no_hook',
        'hook_error',
        'canceled',
        'recovery',
      ];
      assert(reasons.includes(data.reason as PermissionResolvedReason), 'permission.resolved reason is invalid');
      const record: AskResolutionRecord = {
        callId: call.callId,
        decision: data.decision,
        reason: data.reason as PermissionResolvedReason,
      };
      next = {
        ...state,
        turns: replaceStep(state, step.turn, step.step, (current) => ({
          ...current,
          resolutions: Object.freeze([...current.resolutions, record]) as readonly AskResolutionRecord[],
        })),
      };
      break;
    }
    case 'tool.started': {
      const step = requireActiveStep(state, data, 'tool.started');
      const call = findCall(step, data.callId as string);
      assert(call !== null, 'tool.started references an unknown callId');
      assert(call.status === 'declared', 'tool.started requires a declared call');
      assert(data.toolName === call.name, 'tool.started toolName does not match the call');
      assert(permissionAllow(step, call.callId), 'tool.started requires a final allow decision');
      next = {
        ...state,
        turns: replaceStep(state, step.turn, step.step, (current) => ({
          ...current,
          calls: current.calls.map((item) =>
            item.callId === call.callId ? { ...item, status: 'started' } : item,
          ),
        })),
      };
      break;
    }
    case 'tool.finished': {
      const step = requireActiveStep(state, data, 'tool.finished');
      const call = findCall(step, data.callId as string);
      assert(call !== null, 'tool.finished references an unknown callId');
      assert(!isTerminal(call.status), 'tool.finished may appear once per call');
      assert(data.origin === 'runtime' || data.origin === 'recovery', 'tool.finished origin is invalid');
      const status = data.status as ToolTerminalStatus;
      const allowed = ['ok', 'error', 'denied', 'canceled', 'unknown', 'not_started'];
      assert(allowed.includes(status), 'tool.finished status is invalid');
      let output: string | undefined;
      let error: Failure | undefined;
      let cause: CancelCause | undefined;
      if (status === 'ok') {
        assert(typeof data.output === 'string', 'tool.finished(ok) requires output');
        assert(data.error === undefined, 'tool.finished(ok) cannot carry an error');
        assert(call.status === 'started', 'tool.finished(ok) requires tool.started');
        output = data.output;
      } else {
        error = readFailure(data.error, 'tool.finished.error');
        if (status === 'denied') {
          assert(call.status !== 'started', 'tool.finished(denied) cannot follow tool.started');
          assert(!permissionAllow(step, call.callId), 'tool.finished(denied) requires a deny decision');
        }
        if (status === 'unknown' || status === 'not_started') {
          assert(call.status === (status === 'unknown' ? 'started' : 'declared'), `invalid state for ${status}`);
        }
        if (data.cause !== undefined) cause = readCause(data.cause, 'tool.finished.cause');
      }
      const updatedCall: CallState = {
        ...call,
        status,
        output,
        error,
        cause,
      };
      const text = toolMessageText(status, output, error);
      next = {
        ...state,
        messages: insertToolMessage(state.messages, call.callId, status, text),
        turns: replaceStep(state, step.turn, step.step, (current) => ({
          ...current,
          calls: current.calls.map((item) => (item.callId === call.callId ? updatedCall : item)),
        })),
      };
      break;
    }
    case 'cancel.requested': {
      const turn = findTurn(state, data.turn as number);
      assert(turn !== null && turn.status === 'active', 'cancel.requested requires an active turn');
      const cause = readCause(data.cause, 'cancel.requested.cause');
      if (data.scope === 'turn') {
        assert(turn.cancelCause === undefined, 'turn was already canceled');
        if (data.step !== undefined) {
          assert(data.step === state.activeStep, 'cancel.requested step does not match the active step');
        }
        next = {
          ...state,
          turns: replaceTurn(state, turn.turn, (current) => ({
            ...current,
            cancelCause: cause,
            steps:
              state.activeStep === null
                ? current.steps
                : current.steps.map((step) =>
                    step.step === state.activeStep && step.cancelCause === undefined
                      ? { ...step, cancelCause: cause }
                      : step,
                  ),
          })),
        };
      } else {
        assert(data.scope === 'step', 'cancel.requested scope is invalid');
        assert(
          typeof data.step === 'number' && Number.isSafeInteger(data.step),
          'cancel.requested step scope requires a step',
        );
        assert(cause.kind !== 'shutdown', 'shutdown cancellation is not valid for a step');
        assert(state.activeStep === data.step, 'cancel.requested requires the active step');
        const step = activeStep(state) as StepState;
        assert(step.cancelCause === undefined, 'step was already canceled');
        next = {
          ...state,
          turns: replaceStep(state, turn.turn, step.step, (current) => ({
            ...current,
            cancelCause: cause,
          })),
        };
      }
      break;
    }
    case 'step.ended': {
      const step = requireActiveStep(state, data, 'step.ended');
      for (const call of step.calls) {
        assert(isTerminal(call.status), `call ${call.callId} has no terminal result before step.ended`);
      }
      assert(
        data.status === 'completed' || data.status === 'canceled' ||
          data.status === 'failed' || data.status === 'interrupted',
        'step.ended status is invalid',
      );
      let error: Failure | undefined;
      let cause: CancelCause | undefined;
      if (data.status === 'canceled') {
        cause = readCause(data.cause, 'step.ended.cause');
      } else if (data.status === 'failed' || data.status === 'interrupted') {
        error = readFailure(data.error, 'step.ended.error');
        if (data.status === 'interrupted') {
          assert(error.code === 'PROCESS_INTERRUPTED', 'interrupted step must use PROCESS_INTERRUPTED');
        }
      }
      next = {
        ...state,
        turns: replaceStep(state, step.turn, step.step, (current) => ({
          ...current,
          status: data.status,
          error,
          cause,
        })),
        activeStep: null,
      };
      break;
    }
    case 'turn.ended': {
      const turn = findTurn(state, data.turn as number);
      assert(turn !== null && turn.status === 'active', 'turn.ended requires an active turn');
      assert(state.activeStep === null, 'turn.ended requires that no step is active');
      assert(
        data.status === 'completed' || data.status === 'canceled' ||
          data.status === 'failed' || data.status === 'interrupted',
        'turn.ended status is invalid',
      );
      let error: Failure | undefined;
      let cause: CancelCause | undefined;
      let resultKind: TurnState['resultKind'];
      if (data.resultKind !== undefined) {
        const kinds = ['verified_delivery', 'text_answer', 'partial', 'blocked', 'failed', 'canceled'];
        assert(kinds.includes(data.resultKind), 'turn.ended.resultKind is invalid');
        resultKind = data.resultKind as TurnState['resultKind'];
      }
      if (data.status === 'completed') {
        if (data.finalMessageId !== undefined || data.finalText === undefined) {
          assert(typeof data.finalMessageId === 'string', 'completed turn requires finalMessageId or finalText');
          const lastStep = turn.steps[turn.steps.length - 1];
          assert(lastStep !== undefined, 'completed turn requires at least one step');
          assert(lastStep.messageId === data.finalMessageId, 'finalMessageId must be the last step response');
          assert(lastStep.calls.length === 0, 'completed final response must not contain tool calls');
        } else {
          // Controller delivery: the receipt is the final text and needs no
          // extra model message. Only an explicit result kind may use this.
          assert(
            resultKind === 'verified_delivery' || resultKind === 'text_answer',
            'completed turn without finalMessageId requires a verified/text result kind',
          );
          assert(typeof data.finalText === 'string' && data.finalText.length > 0, 'finalText must be non-empty');
          assert(
            data.finalMessageId === undefined,
            'finalText delivery must not also carry a finalMessageId',
          );
        }
      } else if (data.status === 'canceled') {
        cause = readCause(data.cause, 'turn.ended.cause');
      } else {
        error = readFailure(data.error, 'turn.ended.error');
        if (data.status === 'interrupted') {
          assert(error.code === 'PROCESS_INTERRUPTED', 'interrupted turn must use PROCESS_INTERRUPTED');
        }
      }
      next = {
        ...state,
        turns: replaceTurn(state, turn.turn, (current) => ({
          ...current,
          status: data.status,
          finalMessageId: data.finalMessageId as string | undefined,
          finalText: data.finalText as string | undefined,
          resultKind,
          error,
          cause,
        })),
        activeTurn: null,
        activeStep: null,
      };
      break;
    }
    case 'session.recovered': {
      assert(data.interruptedTurn === null || Number.isSafeInteger(data.interruptedTurn), 'interruptedTurn is invalid');
      assert(
        typeof data.lastValidSeqBeforeRecovery === 'number' &&
          Number.isSafeInteger(data.lastValidSeqBeforeRecovery) &&
          data.lastValidSeqBeforeRecovery >= 0 &&
          data.lastValidSeqBeforeRecovery <= state.lastSeq,
        'lastValidSeqBeforeRecovery is invalid',
      );
      assert(
        typeof data.truncatedBytes === 'number' &&
          Number.isSafeInteger(data.truncatedBytes) &&
          data.truncatedBytes >= 0,
        'truncatedBytes is invalid',
      );
      if (data.interruptedTurn !== null) {
        const interrupted = findTurn(state, data.interruptedTurn);
        assert(
          interrupted !== null && interrupted.status === 'interrupted',
          'session.recovered interruptedTurn must refer to an interrupted turn',
        );
      }
      const record = {
        interruptedTurn: data.interruptedTurn as number | null,
        lastValidSeqBeforeRecovery: data.lastValidSeqBeforeRecovery,
        truncatedBytes: data.truncatedBytes,
      };
      next = {
        ...state,
        recoveries: Object.freeze([...state.recoveries, record]) as readonly SessionRecoveredData[],
      };
      break;
    }
    case 'context.assembled': {
      const turnNumber = data.turn;
      const stepNumber = data.step;
      assert(
        typeof turnNumber === 'number' && Number.isSafeInteger(turnNumber) && turnNumber >= 1,
        'context.assembled.turn is invalid',
      );
      assert(
        typeof stepNumber === 'number' && Number.isSafeInteger(stepNumber) && stepNumber >= 1,
        'context.assembled.step is invalid',
      );
      assert(
        typeof data.strategyVersion === 'string' && data.strategyVersion.length > 0,
        'context.assembled.strategyVersion is required',
      );
      assert(
        typeof data.calibration === 'number' && Number.isFinite(data.calibration) && data.calibration > 0,
        'context.assembled.calibration is invalid',
      );
      assert(typeof data.degraded === 'boolean', 'context.assembled.degraded is required');
      assert(typeof data.historyIncomplete === 'boolean', 'context.assembled.historyIncomplete is required');
      assert(typeof data.overBudget === 'boolean', 'context.assembled.overBudget is required');
      const record: ContextAssemblyRecord = {
        seq: event.seq,
        turn: turnNumber,
        step: stepNumber,
        estimatedInputTokens: readNonNegativeInt(data.estimatedInputTokens, 'context.assembled.estimatedInputTokens'),
        inputBudget: readNonNegativeInt(data.inputBudget, 'context.assembled.inputBudget'),
        triggerTokens: readNonNegativeInt(data.triggerTokens, 'context.assembled.triggerTokens'),
        targetTokens: readNonNegativeInt(data.targetTokens, 'context.assembled.targetTokens'),
        summaryIds: readStringArray(data.summaryIds, 'context.assembled.summaryIds'),
        previewSeqs: readSeqArray(data.previewSeqs, 'context.assembled.previewSeqs', state.lastSeq),
        previewedResults: readNonNegativeInt(data.previewedResults, 'context.assembled.previewedResults'),
        fullGroups: readNonNegativeInt(data.fullGroups, 'context.assembled.fullGroups'),
        messageCount: readNonNegativeInt(data.messageCount, 'context.assembled.messageCount'),
        toolCount: readNonNegativeInt(data.toolCount, 'context.assembled.toolCount'),
        strategyVersion: data.strategyVersion,
        calibration: data.calibration,
        degraded: data.degraded,
        historyIncomplete: data.historyIncomplete,
        overBudget: data.overBudget,
        attempt: readNonNegativeInt(data.attempt, 'context.assembled.attempt'),
      };
      next = {
        ...state,
        contextAssemblies: Object.freeze([...state.contextAssemblies, record]) as readonly ContextAssemblyRecord[],
      };
      break;
    }
    case 'context.compacted': {
      assert(typeof data.id === 'string' && data.id.length > 0, 'context.compacted.id is required');
      assert(
        data.parentId === null || (typeof data.parentId === 'string' && data.parentId.length > 0),
        'context.compacted.parentId is invalid',
      );
      assert(
        typeof data.summary === 'string' && data.summary.length > 0,
        'context.compacted.summary is required',
      );
      assert(
        typeof data.configVersion === 'string' && data.configVersion.length > 0,
        'context.compacted.configVersion is required',
      );
      const coveredFromSeq = data.coveredFromSeq;
      const coveredToSeq = data.coveredToSeq;
      assert(
        typeof coveredFromSeq === 'number' && Number.isSafeInteger(coveredFromSeq) && coveredFromSeq >= 1,
        'context.compacted.coveredFromSeq is invalid',
      );
      assert(
        typeof coveredToSeq === 'number' && Number.isSafeInteger(coveredToSeq) &&
          coveredToSeq >= coveredFromSeq && coveredToSeq <= state.lastSeq,
        'context.compacted.coveredToSeq is invalid',
      );
      const coveredSeqs = readSeqArray(data.coveredSeqs, 'context.compacted.coveredSeqs', state.lastSeq);
      for (const seq of coveredSeqs) {
        assert(
          seq >= coveredFromSeq && seq <= coveredToSeq,
          'context.compacted.coveredSeqs must fall inside the covered range',
        );
      }
      const evidenceSeqs = readSeqArray(data.evidenceSeqs, 'context.compacted.evidenceSeqs', state.lastSeq);
      const record: ContextCompactionRecord = {
        seq: event.seq,
        id: data.id,
        parentId: data.parentId as string | null,
        coveredFromSeq,
        coveredToSeq,
        coveredSeqs,
        summary: data.summary,
        evidenceSeqs,
        configVersion: data.configVersion,
        tokensBefore: readNonNegativeInt(data.tokensBefore, 'context.compacted.tokensBefore'),
        tokensAfter: readNonNegativeInt(data.tokensAfter, 'context.compacted.tokensAfter'),
        turn: readNonNegativeInt(data.turn, 'context.compacted.turn'),
        step: readNonNegativeInt(data.step, 'context.compacted.step'),
      };
      next = {
        ...state,
        compactions: Object.freeze([...state.compactions, record]) as readonly ContextCompactionRecord[],
      };
      break;
    }
    case 'request.record': {
      const kinds = ['model', 'tool', 'summary', 'verification'];
      const stops = ['stop', 'length', 'tool_use', 'error', 'canceled', 'timeout', 'unknown'];
      assert(
        typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 1,
        'request.record.turn is invalid',
      );
      assert(
        typeof data.step === 'number' && Number.isSafeInteger(data.step) && data.step >= 0,
        'request.record.step is invalid',
      );
      assert(kinds.includes(data.kind as string), 'request.record.kind is invalid');
      assert(stops.includes(data.stopReason as string), 'request.record.stopReason is invalid');
      assert(
        data.rawStopReason === null || typeof data.rawStopReason === 'string',
        'request.record.rawStopReason is invalid',
      );
      assert(
        typeof data.startedAt === 'string' && typeof data.endedAt === 'string',
        'request.record timestamps are required',
      );
      for (const key of ['durationMs', 'retries'] as const) {
        assert(
          typeof data[key] === 'number' && Number.isSafeInteger(data[key]) && data[key] >= 0,
          `request.record.${key} is invalid`,
        );
      }
      for (const key of ['truncated', 'canceled', 'timedOut'] as const) {
        assert(typeof data[key] === 'boolean', `request.record.${key} is required`);
      }
      if (data.tool !== undefined) {
        assert(typeof data.tool === 'string' && isValidToolName(data.tool), 'request.record.tool is invalid');
      }
      if (data.callId !== undefined) {
        assert(typeof data.callId === 'string' && data.callId.length > 0, 'request.record.callId is invalid');
      }
      if (data.errorCode !== undefined) {
        assert(typeof data.errorCode === 'string' && data.errorCode.length > 0, 'request.record.errorCode is invalid');
      }
      if (data.usage !== undefined) {
        assert(isPlainObject(data.usage), 'request.record.usage must be an object');
      }
      for (const key of ['outputCap', 'reasoningCap', 'usableCalls', 'validatedCalls', 'reservedMs'] as const) {
        if (data[key] === undefined) continue;
        assert(
          typeof data[key] === 'number' && Number.isSafeInteger(data[key]) && data[key] >= 0,
          `request.record.${key} is invalid`,
        );
      }
      if (data.truncationStage !== undefined) {
        assert(
          ['reasoning', 'output', 'tool_args', 'unknown'].includes(data.truncationStage as string),
          'request.record.truncationStage is invalid',
        );
      }
      if (data.callNames !== undefined) {
        assert(Array.isArray(data.callNames), 'request.record.callNames must be an array');
        for (const name of data.callNames) {
          assert(typeof name === 'string' && isValidToolName(name), 'request.record.callNames contains an invalid name');
        }
      }
      next = state;
      break;
    }
    case 'verification.result': {
      const results = ['pass', 'fail', 'stale', 'unknown'];
      assert(
        typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 1,
        'verification.result.turn is invalid',
      );
      assert(
        typeof data.step === 'number' && Number.isSafeInteger(data.step) && data.step >= 0,
        'verification.result.step is invalid',
      );
      assert(
        typeof data.requirementId === 'string' && data.requirementId.length > 0 &&
          data.requirementId.length <= 200,
        'verification.result.requirementId is invalid',
      );
      assert(
        typeof data.taskVersion === 'number' && Number.isSafeInteger(data.taskVersion) &&
          data.taskVersion >= 0,
        'verification.result.taskVersion is invalid',
      );
      assert(results.includes(data.result as string), 'verification.result.result is invalid');
      assert(
        data.artifactVersion === null || (typeof data.artifactVersion === 'string' && data.artifactVersion.length <= 300),
        'verification.result.artifactVersion is invalid',
      );
      assert(
        data.evidenceSeq === null ||
          (typeof data.evidenceSeq === 'number' && Number.isSafeInteger(data.evidenceSeq) &&
            data.evidenceSeq >= 1 && data.evidenceSeq <= state.lastSeq),
        'verification.result.evidenceSeq is invalid',
      );
      if (data.detail !== undefined) {
        assert(
          typeof data.detail === 'string' && data.detail.length <= 400,
          'verification.result.detail is invalid',
        );
      }
      next = state;
      break;
    }
    case 'execution.decision': {
      const points = ['model-before', 'model-after', 'tools-after', 'terminal'];
      const stages = ['observe', 'deadlines', 'completion', 'progress'];
      const actions = ['continue', 'deliver', 'intervene', 'stop', 'timeout'];
      const phases = ['normal', 'wrap_up', 'stop_writes', 'exit', 'expired'];
      assert(
        typeof data.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn >= 1,
        'execution.decision.turn is invalid',
      );
      assert(
        typeof data.step === 'number' && Number.isSafeInteger(data.step) && data.step >= 0,
        'execution.decision.step is invalid',
      );
      assert(points.includes(data.point as string), 'execution.decision.point is invalid');
      assert(stages.includes(data.stage as string), 'execution.decision.stage is invalid');
      assert(actions.includes(data.action as string), 'execution.decision.action is invalid');
      assert(phases.includes(data.deadlinePhase as string), 'execution.decision.deadlinePhase is invalid');
      assert(
        typeof data.reason === 'string' && data.reason.length > 0 && data.reason.length <= 200,
        'execution.decision.reason is invalid',
      );
      assert(
        data.remainingMs === null ||
          (typeof data.remainingMs === 'number' && Number.isFinite(data.remainingMs) && data.remainingMs >= 0),
        'execution.decision.remainingMs is invalid',
      );
      assert(
        data.taskVersion === null ||
          (typeof data.taskVersion === 'number' && Number.isSafeInteger(data.taskVersion) && data.taskVersion >= 0),
        'execution.decision.taskVersion is invalid',
      );
      readSeqArray(data.progressWindow, 'execution.decision.progressWindow', state.lastSeq);
      readSeqArray(data.basedOnSeqs, 'execution.decision.basedOnSeqs', state.lastSeq);
      for (const key of ['strategy', 'previousStrategy', 'truncationStage'] as const) {
        if (data[key] === undefined) continue;
        assert(
          typeof data[key] === 'string' && data[key].length > 0 && data[key].length <= 80,
          `execution.decision.${key} is invalid`,
        );
      }
      for (const key of ['methodChanges', 'reservedMs', 'actualMs', 'usageUnknown'] as const) {
        if (data[key] === undefined) continue;
        assert(
          typeof data[key] === 'number' && Number.isSafeInteger(data[key]) && data[key] >= 0,
          `execution.decision.${key} is invalid`,
        );
      }
      for (const key of ['subgoalId', 'parentId'] as const) {
        if (data[key] === undefined || data[key] === null) continue;
        assert(
          typeof data[key] === 'string' && data[key].length > 0 && data[key].length <= 120,
          `execution.decision.${key} is invalid`,
        );
      }
      next = state;
      break;
    }
    default: {
      throw new KernelError('LOG_CORRUPT', `unhandled event type: ${String(event.type)}`);
    }
  }

  return freezeState({ ...next, lastSeq: event.seq });
}

function requireActiveStep(
  state: SessionState,
  data: Record<string, unknown>,
  eventType: string,
): StepState {
  const step = findStep(state, data.turn as number, data.step as number);
  assert(step !== null && step.status === 'active', `${eventType} requires an active step`);
  assert(state.activeTurn === step.turn, `${eventType} turn is not active`);
  assert(state.activeStep === step.step, `${eventType} step is not active`);
  return step;
}

/* ------------------------------------------------------------------ */
/* Recovery planning                                                   */
/* ------------------------------------------------------------------ */

function planRecovery(state: SessionState, truncatedBytes: number): AgentEventDraft[] {
  const turn = activeTurn(state);
  const step = activeStep(state);
  const drafts: AgentEventDraft[] = [];
  if (turn !== null) {
    if (step !== null) {
      const recoveredAsks = new Set<string>();
      for (const check of step.permission) {
        if (check.decision !== 'ask') continue;
        if (step.resolutions.some((item) => item.callId === check.callId)) continue;
        drafts.push({
          type: 'permission.resolved',
          data: {
            turn: turn.turn,
            step: step.step,
            callId: check.callId,
            decision: 'deny',
            reason: 'recovery',
          },
        });
        recoveredAsks.add(check.callId);
      }
      for (const call of step.calls) {
        if (isTerminal(call.status)) continue;
        const started = call.status === 'started';
        const askDenied = recoveredAsks.has(call.callId) || step.resolutions.some(
          (item) => item.callId === call.callId && item.decision === 'deny',
        );
        drafts.push({
          type: 'tool.finished',
          data: {
            turn: turn.turn,
            step: step.step,
            callId: call.callId,
            status: started ? 'unknown' : 'not_started',
            error: started
              ? { code: 'TOOL_OUTCOME_UNKNOWN', message: 'process ended after tool.started; side effects are unknown' }
              : {
                  code: askDenied ? 'PERMISSION_DENIED' : 'TOOL_NOT_STARTED',
                  message: askDenied
                    ? 'process ended with an unresolved permission ask'
                    : 'process ended before the tool started',
                },
            origin: 'recovery',
          },
        });
      }
      drafts.push({
        type: 'step.ended',
        data: {
          turn: turn.turn,
          step: step.step,
          status: 'interrupted',
          error: { code: 'PROCESS_INTERRUPTED', message: 'process terminated during an active step' },
        },
      });
    }
    drafts.push({
      type: 'turn.ended',
      data: {
        turn: turn.turn,
        status: 'interrupted',
        error: { code: 'PROCESS_INTERRUPTED', message: 'process terminated during an active turn' },
      },
    });
  }
  const coveredTurns = new Set<number>();
  for (const recovery of state.recoveries) {
    if (recovery.interruptedTurn !== null) coveredTurns.add(recovery.interruptedTurn);
  }
  if (turn !== null) coveredTurns.add(turn.turn);
  for (const previous of state.turns) {
    if (previous.status !== 'interrupted') continue;
    if (coveredTurns.has(previous.turn)) continue;
    // A prior recovery attempt can crash after turn.ended(interrupted) but
    // before session.recovered. Record that fact without repeating endings.
    drafts.push({
      type: 'session.recovered',
      data: {
        interruptedTurn: previous.turn,
        lastValidSeqBeforeRecovery: state.lastSeq,
        truncatedBytes: 0,
      },
    });
    coveredTurns.add(previous.turn);
  }
  if (turn !== null || truncatedBytes > 0) {
    drafts.push({
      type: 'session.recovered',
      data: {
        interruptedTurn: turn === null ? null : turn.turn,
        lastValidSeqBeforeRecovery: state.lastSeq,
        truncatedBytes,
      },
    });
  }
  return drafts;
}

/** Human-readable helper used by the CLI replay output. */
export function activeSummary(state: SessionState): {
  readonly turn: number | null;
  readonly step: number | null;
} {
  return { turn: state.activeTurn, step: state.activeStep };
}