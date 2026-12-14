/**
 * Deterministic structured summariser.
 *
 * v1 does not call another model: it reads the previous effective summary and
 * the newly settled event interval and extracts tagged facts with source seqs.
 * It never executes tools, consumes queued input, changes permissions, or marks
 * a task complete. Inferred statements are kept apart from confirmed ones.
 */

import type { AgentEvent, ContextCompactionRecord } from '../types.ts';
import type { ContextConfig } from './config.ts';
import { estimateTextTokens } from './tokens.ts';
import { isSummaryEvent } from './units.ts';

export interface SummarySource {
  readonly config: ContextConfig;
  readonly previous: ContextCompactionRecord | null;
  readonly events: readonly AgentEvent[];
  readonly coveredFromSeq: number;
  readonly coveredToSeq: number;
  readonly task: string;
  readonly tokensBefore: number;
  readonly turn: number;
  readonly step: number;
}

export interface GeneratedSummary {
  readonly summary: string;
  readonly evidenceSeqs: readonly number[];
  readonly coveredFromSeq: number;
  readonly coveredToSeq: number;
  readonly configVersion: string;
  readonly tokensAfter: number;
}

export type Summarizer = (source: SummarySource) => GeneratedSummary | Promise<GeneratedSummary>;

const INFERRED = /推测|可能|也许|大概|估计|maybe|perhaps|likely|probably|guess|assume/i;
const VERIFIED = /pass(?:ed)?|ok\b|成功|通过|verified|verified:|✓|✔/i;
const ERROR_LINE = /error|fail|failed|exception|错误|失败|异常/i;

function clip(text: string, maxTokens: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (estimateTextTokens(normalized) <= maxTokens) return normalized;
  let result = '';
  for (const char of normalized) {
    if (estimateTextTokens(`${result}${char}…`) > maxTokens) break;
    result += char;
  }
  return `${result}…`;
}

function toolFileNames(args: unknown): string {
  if (typeof args !== 'object' || args === null) return '';
  const record = args as Record<string, unknown>;
  const names: string[] = [];
  if (typeof record.path === 'string') names.push(record.path);
  if (Array.isArray(record.edits)) {
    for (const edit of record.edits) {
      if (typeof edit === 'object' && edit !== null && typeof (edit as { path?: unknown }).path === 'string') {
        names.push((edit as { path: string }).path);
      }
    }
  }
  if (typeof record.patch === 'string') {
    for (const line of record.patch.split('\n')) {
      const match = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line);
      if (match !== null) names.push(match[1]);
    }
  }
  return names.length === 0 ? '' : ` (${[...new Set(names)].join(', ')})`;
}

interface Buckets {
  confirmed: string[];
  inferred: string[];
  excluded: string[];
  changed: string[];
  verified: string[];
  unverified: string[];
}

function push(bucket: string[], text: string, seq: number, maxTokens: number): void {
  const line = clip(text, maxTokens);
  if (line.length > 0) bucket.push(`- ${line} [#${seq}]`);
}

function describeTool(
  event: AgentEvent & { type: 'tool.finished' },
  callInfo: { readonly name: string; readonly args: unknown } | undefined,
  maxTokens: number,
  buckets: Buckets,
): void {
  const data = event.data;
  const call = data.callId;
  const toolName = callInfo?.name ?? call;
  const error = data.error === undefined ? '' : ` ${data.error.code}: ${data.error.message}`;
  switch (data.status) {
    case 'ok': {
      const output = clip(data.output ?? '', maxTokens);
      if (data.origin === 'recovery') {
        push(buckets.unverified, `工具 ${toolName} 结果来自恢复流程，需核对`, event.seq, maxTokens);
        return;
      }
      if (toolName === 'write' || toolName === 'edit' ||
        toolName === 'multiedit' || toolName === 'apply_patch') {
        push(buckets.changed, `已修改${toolFileNames(callInfo?.args)}: ${output}`, event.seq, maxTokens);
      } else if (VERIFIED.test(output)) {
        push(buckets.verified, `验证通过: ${output}`, event.seq, maxTokens);
      } else if (ERROR_LINE.test(output)) {
        push(buckets.confirmed, `已观察到输出: ${output}`, event.seq, maxTokens);
      } else {
        push(buckets.confirmed, `工具执行完成: ${output}`, event.seq, maxTokens);
      }
      return;
    }
    case 'error':
      push(buckets.excluded, `失败的尝试${error}`, event.seq, maxTokens);
      return;
    case 'denied':
      push(buckets.excluded, `权限拒绝${error}`, event.seq, maxTokens);
      return;
    case 'canceled':
      push(buckets.unverified, `已取消${error}`, event.seq, maxTokens);
      return;
    case 'unknown':
      push(buckets.unverified, `结果未知${error}，需先核对实际状态`, event.seq, maxTokens);
      return;
    case 'not_started':
      push(buckets.unverified, `未开始${error}`, event.seq, maxTokens);
      return;
  }
}

export function generateRuleSummary(source: SummarySource): GeneratedSummary {
  const { config, events, coveredFromSeq, coveredToSeq, previous } = source;
  const maxTokens = config.evidenceLineMaxTokens;
  const interval = events.filter((event) =>
    event.seq >= coveredFromSeq && event.seq <= coveredToSeq && isSummaryEvent(event));

  const callInfo = new Map<string, { readonly name: string; readonly args: unknown }>();
  for (const event of events) {
    if (event.seq > coveredToSeq) continue;
    if (event.type === 'model.responded') {
      for (const call of event.data.calls) callInfo.set(call.id, { name: call.name, args: call.args });
    }
  }

  const buckets: Buckets = {
    confirmed: [],
    inferred: [],
    excluded: [],
    changed: [],
    verified: [],
    unverified: [],
  };
  const evidence = new Set<number>();

  for (const event of interval) {
    switch (event.type) {
      case 'queue.enqueued': {
        // User requirements are rendered once by the assembler's requirement
        // section, which preserves the original words and seq. Repeating them
        // here would render the same input twice. Pending inputs never enter a
        // summary at all (only consumed ids are eligible).
        break;
      }
      case 'model.responded': {
        const text = event.data.text;
        if (text.length === 0) break;
        const target = INFERRED.test(text) ? buckets.inferred : buckets.confirmed;
        push(target, text, event.seq, maxTokens);
        evidence.add(event.seq);
        break;
      }
      case 'tool.finished':
        describeTool(event, callInfo.get(event.data.callId), maxTokens, buckets);
        evidence.add(event.seq);
        break;
      case 'cancel.requested':
        push(buckets.unverified, `取消请求: ${event.data.cause.message}`, event.seq, maxTokens);
        evidence.add(event.seq);
        break;
      case 'step.ended':
        if (event.data.status === 'failed') {
          push(buckets.excluded, `步骤失败: ${event.data.error?.message ?? '未知原因'}`, event.seq, maxTokens);
          evidence.add(event.seq);
        }
        break;
      default:
        break;
    }
  }

  const nextSteps: string[] = [];
  if (/只分析|只读|不要修改|read[- ]?only|don'?t (?:modify|edit|write)/i.test(source.task)) {
    nextSteps.push('- 保持只分析/只读，不执行写入或外部副作用 [#task-policy]');
  }
  if (buckets.unverified.length > 0) nextSteps.push('- 先核对未验证项和结果未知的调用 [#recovery-check]');
  if (buckets.excluded.length > 0) nextSteps.push('- 处理已排除尝试中的失败原因 [#failure-review]');
  if (nextSteps.length === 0) nextSteps.push('- 依据已证实证据继续当前任务 [#continue]');

  const sections: string[] = [];
  const addSection = (title: string, lines: string[]): void => {
    if (lines.length === 0) return;
    sections.push(title, ...lines);
  };

  const previousText = previous === null ? '' : previous.summary.trim();
  const summaryIntro = previousText.length === 0 ? [] : [
    `## 此前摘要（仍有效，来源 seq ≤ ${previous?.coveredToSeq ?? 0}）`,
    clip(previousText, Math.max(60, Math.floor(config.summaryMaxTokens / 2))),
  ];

  addSection('## 已证实的发现', buckets.confirmed);
  addSection('## 推测（未证实）', buckets.inferred);
  addSection('## 已排除', buckets.excluded);
  addSection('## 已修改', buckets.changed);
  addSection('## 已验证', buckets.verified);
  addSection('## 尚未验证', buckets.unverified);
  addSection('## 建议下一步', nextSteps);

  let body = [...summaryIntro, `## 覆盖事件 seq ${coveredFromSeq}–${coveredToSeq}`, ...sections].join('\n');
  if (sections.length === 0 && previousText.length === 0) {
    body = `## 覆盖事件 seq ${coveredFromSeq}–${coveredToSeq}\n无新增已结束工作。`;
  }
  // Enforce the configured output bound without dropping whole sections when
  // possible: keep cutting complete lines from the end.
  let lines = body.split('\n');
  while (estimateTextTokens(lines.join('\n')) > config.summaryMaxTokens && lines.length > 1) {
    lines = lines.slice(0, -1);
  }
  body = lines.join('\n');

  const evidenceSeqs = [...evidence].sort((left, right) => left - right);
  return {
    summary: body,
    evidenceSeqs: Object.freeze(evidenceSeqs) as readonly number[],
    coveredFromSeq,
    coveredToSeq,
    configVersion: config.summaryConfigVersion,
    tokensAfter: estimateTextTokens(body),
  };
}