/**
 * Conversation units reconstructed from committed events.
 *
 * A complete group is one assistant message plus every tool result for its
 * calls. Groups are never split: an unfinished parallel call keeps its whole
 * group out of summarisation and out of preview-boundary choices.
 */

import type {
  AgentEvent,
  JsonValue,
  ToolCall,
  ToolTerminalStatus,
} from '../types.ts';

export interface UserUnit {
  readonly kind: 'user';
  readonly seq: number;
  readonly text: string;
  readonly inputId: string;
  readonly turn: number;
  readonly step: number | null;
}

export interface ToolResultUnit {
  readonly kind: 'tool';
  readonly seq: number;
  readonly callId: string;
  readonly name: string;
  readonly args: JsonValue;
  readonly status: ToolTerminalStatus;
  readonly text: string;
  readonly output?: string;
}

export interface AssistantGroup {
  readonly kind: 'group';
  readonly seq: number;
  readonly startSeq: number;
  readonly endSeq: number;
  readonly turn: number;
  readonly step: number;
  readonly text: string;
  readonly calls: readonly ToolCall[];
  readonly results: readonly ToolResultUnit[];
  /** Every declared call has a terminal tool.finished result. */
  readonly complete: boolean;
  /** The step/turn has ended, so no further result can arrive for it. */
  readonly settled: boolean;
}

export type ConversationUnit = UserUnit | AssistantGroup;

export interface ConversationView {
  readonly units: readonly ConversationUnit[];
  readonly inputs: ReadonlyMap<string, { readonly text: string; readonly seq: number }>;
  readonly groups: readonly AssistantGroup[];
}

const SUMMARY_EVENT_TYPES = new Set<string>([
  'queue.enqueued',
  'queue.removed',
  'turn.started',
  'step.started',
  'model.responded',
  'tool.finished',
  'cancel.requested',
  'step.ended',
  'turn.ended',
  'session.recovered',
]);

export function isSummaryEvent(event: AgentEvent): boolean {
  return SUMMARY_EVENT_TYPES.has(event.type);
}

export function businessSeqs(events: readonly AgentEvent[], fromSeq: number, toSeq: number): readonly number[] {
  const seqs: number[] = [];
  for (const event of events) {
    if (event.seq < fromSeq || event.seq > toSeq) continue;
    if (!isSummaryEvent(event)) continue;
    seqs.push(event.seq);
  }
  return Object.freeze(seqs);
}

function toolText(status: ToolTerminalStatus, output: string | undefined, errorCode: string | undefined, errorMessage: string | undefined): string {
  if (status === 'ok') return output ?? '';
  if (errorCode !== undefined) return `${errorCode}: ${errorMessage ?? ''}`;
  return status;
}

export function buildConversationView(events: readonly AgentEvent[]): ConversationView {
  const inputs = new Map<string, { readonly text: string; readonly seq: number }>();
  const units: ConversationUnit[] = [];
  const groupsByStep = new Map<string, {
    group: Omit<AssistantGroup, 'results' | 'endSeq' | 'complete' | 'settled'>;
    results: ToolResultUnit[];
    settled: boolean;
  }>();

  for (const event of events) {
    if (event.type === 'queue.enqueued') {
      const data = event.data;
      inputs.set(data.input.id, Object.freeze({ text: data.input.text, seq: event.seq }));
      continue;
    }
    if (event.type === 'turn.started') {
      const data = event.data;
      const source = inputs.get(data.inputId);
      units.push(Object.freeze({
        kind: 'user',
        seq: event.seq,
        text: source?.text ?? `(input ${data.inputId})`,
        inputId: data.inputId,
        turn: data.turn,
        step: null,
      }));
      continue;
    }
    if (event.type === 'step.started') {
      const data = event.data;
      for (const inputId of data.inputIds) {
        const source = inputs.get(inputId);
        units.push(Object.freeze({
          kind: 'user',
          seq: event.seq,
          text: source?.text ?? `(input ${inputId})`,
          inputId,
          turn: data.turn,
          step: data.step,
        }));
      }
      continue;
    }
    if (event.type === 'model.responded') {
      const data = event.data;
      const key = `${data.turn}.${data.step}`;
      const record = {
        group: {
          kind: 'group' as const,
          seq: event.seq,
          startSeq: event.seq,
          turn: data.turn,
          step: data.step,
          text: data.text,
          calls: Object.freeze([...data.calls]) as readonly ToolCall[],
        },
        results: [] as ToolResultUnit[],
        settled: false,
      };
      groupsByStep.set(key, record);
      units.push({
        // Placeholder; replaced by a frozen view after results are collected.
        kind: 'group',
        seq: event.seq,
        startSeq: event.seq,
        endSeq: event.seq,
        turn: data.turn,
        step: data.step,
        text: data.text,
        calls: record.group.calls,
        results: Object.freeze([]) as readonly ToolResultUnit[],
        complete: false,
        settled: false,
      });
      continue;
    }
    if (event.type === 'tool.finished') {
      const data = event.data;
      const key = `${data.turn}.${data.step}`;
      const record = groupsByStep.get(key);
      if (record === undefined) continue;
      const call = record.group.calls.find((item) => item.id === data.callId);
      if (call === undefined) continue;
      record.results.push(Object.freeze({
        kind: 'tool',
        seq: event.seq,
        callId: data.callId,
        name: call.name,
        args: call.args,
        status: data.status,
        text: toolText(data.status, data.output, data.error?.code, data.error?.message),
        ...(data.output === undefined ? {} : { output: data.output }),
      }));
      continue;
    }
    if (event.type === 'step.ended' || event.type === 'turn.ended') {
      // A step.ended carries turn/step; a turn.ended settles all its steps.
      if (event.type === 'step.ended') {
        const record = groupsByStep.get(`${event.data.turn}.${event.data.step}`);
        if (record !== undefined) record.settled = true;
      } else {
        const prefix = `${event.data.turn}.`;
        for (const [key, record] of groupsByStep) {
          if (key.startsWith(prefix)) record.settled = true;
        }
      }
    }
  }

  // Replace group placeholders with complete frozen views.
  const finalGroups: AssistantGroup[] = [];
  for (const record of groupsByStep.values()) {
    const byCall = new Map(record.results.map((result) => [result.callId, result]));
    const ordered: ToolResultUnit[] = [];
    for (const call of record.group.calls) {
      const result = byCall.get(call.id);
      if (result !== undefined) ordered.push(result);
    }
    let endSeq = record.group.seq;
    for (const result of ordered) endSeq = Math.max(endSeq, result.seq);
    const group: AssistantGroup = Object.freeze({
      ...record.group,
      endSeq,
      results: Object.freeze(ordered) as readonly ToolResultUnit[],
      complete: ordered.length === record.group.calls.length,
      settled: record.settled,
    });
    finalGroups.push(group);
  }

  const groupsBySeq = new Map(finalGroups.map((group) => [group.seq, group]));
  const finalUnits: ConversationUnit[] = units.map((unit) =>
    unit.kind === 'group' ? groupsBySeq.get(unit.seq) ?? unit : unit,
  );

  return Object.freeze({
    units: Object.freeze(finalUnits) as readonly ConversationUnit[],
    inputs,
    groups: Object.freeze(finalGroups) as readonly AssistantGroup[],
  });
}

/** Last complete group that ends at or before `seq`, or null. */
export function lastCompleteGroupAtOrBefore(
  groups: readonly AssistantGroup[],
  seq: number,
): AssistantGroup | null {
  let found: AssistantGroup | null = null;
  for (const group of groups) {
    if (!group.complete || group.endSeq > seq) continue;
    if (found === null || group.endSeq > found.endSeq) found = group;
  }
  return found;
}