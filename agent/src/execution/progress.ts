/**
 * Progress accounting for tool batches.
 *
 * A batch is one unit: ten parallel reads count once. Signatures normalize
 * arguments, drop volatile noise and include the target's resulting version
 * (for writes) or result fingerprint. Polling is exempt from repeat
 * intervention because identical status is expected; the unified deadline
 * still bounds it.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AgentEvent, JsonValue, ToolTerminalStatus } from '../types.ts';
import { fingerprintFile } from './verification.ts';

export interface CallDetail {
  readonly callId?: string;
  readonly tool: string;
  readonly args: JsonValue;
  readonly dangerous: boolean;
  readonly status?: ToolTerminalStatus | 'declared' | 'started';
  readonly output?: string;
  readonly errorCode?: string;
  /** Fingerprint of a file the call wrote, when known. */
  readonly targetVersion?: string | null;
}

export interface StepProgressRecord {
  readonly step: number;
  readonly requestKey: string;
  readonly resultFingerprint: string;
  readonly polling: boolean;
  readonly newEvidence: boolean;
  readonly summaries: readonly string[];
}

export interface ProgressVerdict {
  readonly action: 'continue' | 'intervene' | 'stop';
  readonly reason: string;
  readonly guidance?: string;
}

const VOLATILE_KEYS = new Set([
  'timestamp', 'time', 'ts', 'requestId', 'request_id', 'nonce', 'traceId', 'trace_id',
]);
const WRITE_TOOLS = new Set(['write', 'edit', 'multiedit', 'apply_patch', 'bash']);
const POLL_TOOL_PATTERN = /poll|wait|status|check|watch|sleep/i;
const POLL_ARG_KEYS = ['poll', 'intervalMs', 'expectedIntervalMs', 'waitMs'];
const REPAIR_PREFIX = '[execution-repair]';

function hash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

function canonical(value: JsonValue, depth = 0): string {
  if (value === null) return 'null';
  if (typeof value === 'string') {
    return value.length > 200 ? `str:${hash(value)}` : JSON.stringify(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (depth > 6) return '"<deep>"';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonical(item, depth + 1)).join(',')}]`;
  }
  const record = value as { readonly [key: string]: JsonValue };
  const keys = Object.keys(record).filter((key) => !VOLATILE_KEYS.has(key)).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key], depth + 1)}`).join(',')}}`;
}

/**
 * The payload a write tool produces, independent of its target path. Changing
 * only the filename must not look like progress, so this replaces the full
 * argument signature for content-writing tools.
 */
function writeContentKey(tool: string, args: JsonValue): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  if (tool === 'write' && typeof record.content === 'string') return record.content;
  if (tool === 'edit' && typeof record.newString === 'string') return record.newString;
  if (tool === 'multiedit' && Array.isArray(record.edits)) {
    return JSON.stringify(record.edits.map((edit) =>
      isRecord(edit) ? { oldString: edit.oldString, newString: edit.newString } : edit));
  }
  if (tool === 'apply_patch' && typeof record.patch === 'string') return record.patch;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function actionSignature(tool: string, args: JsonValue): string {
  const content = WRITE_TOOLS.has(tool) ? writeContentKey(tool, args) : null;
  if (content !== null) return `${tool}:content:${hash(content)}`;
  return `${tool}:${hash(canonical(args))}`;
}

export function targetOf(args: JsonValue): string | null {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  for (const key of ['path', 'file', 'target', 'dest', 'destination', 'url']) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

export function isPollingCall(tool: string, args: JsonValue): boolean {
  if (POLL_TOOL_PATTERN.test(tool)) return true;
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  if (record.poll === true) return true;
  return POLL_ARG_KEYS.some((key) => key in record);
}

function canonicalOutput(output: string): string {
  // A write result may embed the target path; changing only the filename must
  // not look like progress.
  return output.replace(/[^\s]+[/\\][^\s]+/g, '<path>').slice(0, 200);
}

function callResultFingerprint(call: CallDetail): string {
  const status = call.status ?? 'declared';
  const written = status === 'ok' && WRITE_TOOLS.has(call.tool)
    ? writeContentKey(call.tool, call.args)
    : null;
  const detail = call.errorCode ??
    (written !== null
      ? `content:${hash(written)}`
      : call.dangerous
        ? call.targetVersion ?? canonicalOutput(call.output ?? '')
        : hash(call.output ?? ''));
  return hash(`${status}|${detail}`);
}

export class ProgressTracker {
  readonly #history: StepProgressRecord[] = [];
  readonly #seenResults = new Set<string>();
  readonly #unknownTargets = new Map<string, { tool: string; step: number }>();
  readonly #sideEffectBlocks = new Map<string, number>();
  #adjustments = 0;
  readonly #repeatThreshold: number;
  readonly #loopWindow: number;
  readonly #maxAdjustments: number;

  constructor(repeatThreshold: number, loopWindow: number, maxAdjustments: number) {
    this.#repeatThreshold = repeatThreshold;
    this.#loopWindow = loopWindow;
    this.#maxAdjustments = maxAdjustments;
  }

  get adjustments(): number {
    return this.#adjustments;
  }

  get historyKeys(): readonly string[] {
    return this.#history.slice(-this.#loopWindow).map((record) => record.requestKey);
  }

  hasUnknownSideEffects(): boolean {
    return this.#unknownTargets.size > 0;
  }

  /**
   * Rebuild pending side-effect guards from a previous process. A tool that
   * started and never finished is recorded as `unknown`, so a restarted turn
   * must query before writing the same target again.
   */
  restore(events: readonly AgentEvent[]): void {
    const calls = new Map<string, { name: string; args: JsonValue }>();
    for (const event of events) {
      if (event.type === 'model.responded') {
        for (const call of event.data.calls) calls.set(call.id, { name: call.name, args: call.args });
        continue;
      }
      if (event.type !== 'tool.finished') continue;
      const call = calls.get(event.data.callId);
      if (call === undefined) continue;
      const target = targetOf(call.args);
      const key = target ?? actionSignature(call.name, call.args);
      if (event.data.status === 'unknown' && (WRITE_TOOLS.has(call.name) || target !== null)) {
        this.#unknownTargets.set(key, { tool: call.name, step: event.data.step });
      } else if (event.data.status === 'ok' && !WRITE_TOOLS.has(call.name) && target !== null) {
        this.#unknownTargets.delete(target);
      }
    }
  }

  async record(
    step: number,
    calls: readonly CallDetail[],
    workspace: string,
    artifactMaxBytes: number,
  ): Promise<StepProgressRecord> {
    const signatures: string[] = [];
    const results: string[] = [];
    const summaries: string[] = [];
    let polling = calls.length > 0;
    let newEvidence = false;
    for (const call of calls) {
      const isPoll = isPollingCall(call.tool, call.args);
      polling = polling && isPoll;
      signatures.push(actionSignature(call.tool, call.args));
      const target = targetOf(call.args);
      let version: string | null | undefined = call.targetVersion;
      if (version === undefined && call.dangerous && target !== null &&
        !/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) {
        const absolute = path.resolve(workspace, target.replace(/^\.\//, ''));
        const relative = path.relative(workspace, absolute);
        version = relative.startsWith('..') || path.isAbsolute(relative)
          ? null
          : await fingerprintFile(absolute, artifactMaxBytes);
      }
      const effective: CallDetail = version === undefined ? call : { ...call, targetVersion: version };
      const fingerprint = callResultFingerprint(effective);
      results.push(fingerprint);
      summaries.push(`${call.tool}:${call.status ?? 'declared'}${call.errorCode ? `:${call.errorCode}` : ''}`);
      const status = call.status ?? 'declared';
      if (status === 'ok' && !isPoll && !this.#seenResults.has(fingerprint)) {
        newEvidence = true;
      }
      this.#seenResults.add(fingerprint);
      if (target !== null) {
        const key = target;
        if (status === 'unknown' && (call.dangerous || WRITE_TOOLS.has(call.tool))) {
          this.#unknownTargets.set(key, { tool: call.tool, step });
          this.#sideEffectBlocks.delete(key);
        } else if (status === 'ok' && !call.dangerous && this.#unknownTargets.has(key)) {
          this.#unknownTargets.delete(key);
          this.#sideEffectBlocks.delete(key);
        }
      }
    }
    if (newEvidence) {
      // Progress resets the strategy-adjustment budget, but not the guard on
      // a target whose write outcome is still unknown. Only a matching query
      // clears that guard below.
      this.#adjustments = 0;
    }
    const stepRecord: StepProgressRecord = {
      step,
      requestKey: hash(signatures.sort().join('|')),
      resultFingerprint: hash(results.join('|')),
      polling,
      newEvidence,
      summaries: Object.freeze(summaries),
    };
    this.#history.push(stepRecord);
    while (this.#history.length > 20) this.#history.shift();
    return stepRecord;
  }

  /** Decide before executing the next model-requested tool batch. */
  checkBeforeExecution(step: number, calls: readonly CallDetail[]): ProgressVerdict {
    if (calls.length === 0) return { action: 'continue', reason: 'empty_batch' };
    if (calls.every((call) => isPollingCall(call.tool, call.args))) {
      return { action: 'continue', reason: 'polling_exempt' };
    }

    const sideEffect = this.#sideEffectVerdict(calls);
    if (sideEffect !== null) return sideEffect;

    const requestKey = hash(
      calls.map((call) => actionSignature(call.tool, call.args)).sort().join('|'),
    );
    const repeat = this.#repeatVerdict(requestKey);
    if (repeat !== null) return repeat;
    const alternating = this.#alternatingVerdict(requestKey);
    if (alternating !== null) return alternating;
    const stagnant = this.#stagnationVerdict(requestKey);
    if (stagnant !== null) return stagnant;
    return { action: 'continue', reason: 'progressing' };
  }

  #sideEffectVerdict(calls: readonly CallDetail[]): ProgressVerdict | null {
    for (const call of calls) {
      const target = targetOf(call.args);
      if (target === null) continue;
      if (!this.#unknownTargets.has(target)) continue;
      // A read/query is exactly what we want next; allow it.
      if (!call.dangerous && !WRITE_TOOLS.has(call.tool)) continue;
      const count = this.#sideEffectBlocks.get(target) ?? 0;
      if (count >= 1) {
        return {
          action: 'stop',
          reason: 'side_effect_retry_blocked',
          guidance: this.#guidance('side_effect_retry_blocked'),
        };
      }
      this.#sideEffectBlocks.set(target, count + 1);
      return {
        action: 'intervene',
        reason: 'side_effect_unknown',
        guidance: [
          `${REPAIR_PREFIX} 上一次写入 ${target} 的结果未知，禁止盲目重试。`,
          `请先读取或查询 ${target} 的当前状态，确认后再决定是否写入。`,
        ].join('\n'),
      };
    }
    return null;
  }

  #repeatVerdict(requestKey: string): ProgressVerdict | null {
    const window = this.#history.slice(-this.#repeatThreshold);
    if (window.length < this.#repeatThreshold) return null;
    const allSame = window.every((record, index) =>
      record.requestKey === requestKey &&
      record.resultFingerprint === window[0].resultFingerprint &&
      // The first occurrence legitimately added evidence; every later
      // repetition must add none for this to be a stalled loop.
      (index === 0 || !record.newEvidence));
    if (!allSame) return null;
    return this.#block('repeat_no_progress');
  }

  #alternatingVerdict(requestKey: string): ProgressVerdict | null {
    if (this.#history.length < this.#loopWindow) return null;
    const window = this.#history.slice(-this.#loopWindow);
    const keys = window.map((record) => record.requestKey);
    if (keys[0] === keys[1]) return null;
    for (let index = 2; index < keys.length; index += 1) {
      if (keys[index] !== keys[index - 2]) return null;
    }
    if (requestKey !== keys[keys.length - 1]) return null;
    return this.#block('alternating_loop');
  }

  #stagnationVerdict(requestKey: string): ProgressVerdict | null {
    if (this.#history.length < this.#loopWindow) return null;
    const window = this.#history.slice(-this.#loopWindow);
    if (window.some((record) => record.newEvidence)) return null;
    const distinct = new Set(window.map((record) => record.requestKey));
    if (distinct.size >= this.#loopWindow) return null;
    if (!window.some((record) => record.requestKey === requestKey)) return null;
    return this.#block('no_progress_window');
  }

  #block(reason: string): ProgressVerdict {
    if (this.#adjustments >= this.#maxAdjustments) {
      return {
        action: 'stop',
        reason: 'strategy_adjustment_exhausted',
        guidance: this.#guidance('strategy_adjustment_exhausted'),
      };
    }
    this.#adjustments += 1;
    return {
      action: 'intervene',
      reason,
      guidance: this.#guidance(reason),
    };
  }

  #guidance(reason: string): string {
    const known = this.#history
      .slice(-3)
      .flatMap((record) => record.summaries)
      .slice(0, 6);
    return [
      `${REPAIR_PREFIX} 检测到无进展（${reason}）。`,
      known.length === 0 ? '已知结果：无。' : `已知结果：${known.join('; ')}。`,
      '请更换方法；若缺少外部条件，请明确说明缺少什么。不要重复相同调用。',
    ].join('\n');
  }
}