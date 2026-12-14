/**
 * Read-only history_query tool.
 *
 * Two capabilities over the *current* session's committed events only:
 *   - keyword search that names the source seq of every hit;
 *   - direct reads by seq range and line range.
 *
 * It cannot address another session (there is no session parameter), respects
 * the read-only permission model (dangerous=false), truncates by token budget
 * and says explicitly when content is missing, cleaned up, or out of range.
 */

import type {
  AgentEvent,
  JsonValue,
  Tool,
  ToolContext,
} from '../types.ts';
import { KernelError, isPlainObject } from '../types.ts';
import { DEFAULT_CONTEXT_CONFIG } from './config.ts';
import { estimateTextTokens } from './tokens.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    fromSeq: { type: 'integer', minimum: 1 },
    toSeq: { type: 'integer', minimum: 1 },
    keyword: { type: 'string' },
    lineStart: { type: 'integer', minimum: 1 },
    lineEnd: { type: 'integer', minimum: 1 },
    limit: { type: 'integer', minimum: 1, maximum: 100 },
  },
  required: [],
  additionalProperties: false,
} as const;

export interface HistoryQueryArgs {
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly keyword?: string;
  readonly lineStart?: number;
  readonly lineEnd?: number;
  readonly limit?: number;
}

function integerField(
  record: Record<string, JsonValue>,
  key: keyof HistoryQueryArgs,
  min: number,
  max: number,
): number | undefined {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new KernelError('INVALID_TOOL_ARGS', `history_query ${key} must be an integer in [${min}, ${max}]`);
  }
  return value;
}

export function validateHistoryQueryArgs(args: JsonValue): HistoryQueryArgs {
  if (!isPlainObject(args)) {
    throw new KernelError('INVALID_TOOL_ARGS', 'history_query expects an object');
  }
  const allowed = new Set(['fromSeq', 'toSeq', 'keyword', 'lineStart', 'lineEnd', 'limit']);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      throw new KernelError('INVALID_TOOL_ARGS', `history_query does not accept field: ${key}`);
    }
  }
  const fromSeq = integerField(args, 'fromSeq', 1, Number.MAX_SAFE_INTEGER);
  const toSeq = integerField(args, 'toSeq', 1, Number.MAX_SAFE_INTEGER);
  if (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq) {
    throw new KernelError('INVALID_TOOL_ARGS', 'history_query fromSeq must not exceed toSeq');
  }
  const lineStart = integerField(args, 'lineStart', 1, Number.MAX_SAFE_INTEGER);
  const lineEnd = integerField(args, 'lineEnd', 1, Number.MAX_SAFE_INTEGER);
  if (lineStart !== undefined && lineEnd !== undefined && lineStart > lineEnd) {
    throw new KernelError('INVALID_TOOL_ARGS', 'history_query lineStart must not exceed lineEnd');
  }
  const keyword = args.keyword;
  if (keyword !== undefined && (typeof keyword !== 'string' || keyword.trim().length === 0)) {
    throw new KernelError('INVALID_TOOL_ARGS', 'history_query keyword must be a non-empty string');
  }
  return {
    ...(fromSeq === undefined ? {} : { fromSeq }),
    ...(toSeq === undefined ? {} : { toSeq }),
    ...(keyword === undefined ? {} : { keyword }),
    ...(lineStart === undefined ? {} : { lineStart }),
    ...(lineEnd === undefined ? {} : { lineEnd }),
    ...(integerField(args, 'limit', 1, 100) === undefined
      ? {}
      : { limit: integerField(args, 'limit', 1, 100) }),
  };
}

function textOf(event: AgentEvent, inputs: ReadonlyMap<string, string>): string {
  switch (event.type) {
    case 'tool.finished': {
      if (event.data.status === 'ok') return event.data.output ?? '';
      const error = event.data.error;
      return error === undefined ? event.data.status : `${error.code}: ${error.message}`;
    }
    case 'model.responded': {
      const calls = event.data.calls
        .map((call) => `tool_call ${call.name} ${JSON.stringify(call.args)}`)
        .join('\n');
      return [event.data.text, calls].filter((part) => part.length > 0).join('\n');
    }
    case 'queue.enqueued':
      return event.data.input.text;
    case 'turn.started':
      return inputs.get(event.data.inputId) ?? `(input ${event.data.inputId})`;
    case 'step.started':
      return event.data.inputIds
        .map((id) => inputs.get(id) ?? `(input ${id})`)
        .join('\n');
    case 'session.recovered':
      return JSON.stringify(event.data);
    default:
      return JSON.stringify(event.data);
  }
}

function boundedText(text: string, maxTokens: number): { text: string; truncated: boolean } {
  if (estimateTextTokens(text) <= maxTokens) return { text, truncated: false };
  const lines = text.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = estimateTextTokens(line) + 1;
    if (kept.length > 0 && used + cost > maxTokens) break;
    kept.push(line);
    used += cost;
    if (used >= maxTokens) break;
  }
  return {
    text: `${kept.join('\n')}\n[... truncated at the history_query length limit; narrow fromSeq/toSeq/keyword]`,
    truncated: true,
  };
}

function selectLines(
  text: string,
  args: HistoryQueryArgs,
): string {
  if (args.keyword === undefined && args.lineStart === undefined && args.lineEnd === undefined) {
    return text;
  }
  const lines = text.split('\n');
  if (args.lineStart !== undefined || args.lineEnd !== undefined) {
    const start = (args.lineStart ?? 1) - 1;
    const end = Math.min(lines.length, args.lineEnd ?? lines.length);
    if (start >= lines.length) {
      return `[requested lines ${args.lineStart}–${args.lineEnd ?? lines.length} are outside this event (${lines.length} lines)]`;
    }
    return lines.slice(start, end).map((line, index) => `${start + index + 1}: ${line}`).join('\n');
  }
  const needle = (args.keyword ?? '').toLowerCase();
  const indexes: number[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].toLowerCase().includes(needle)) indexes.push(index);
  }
  if (indexes.length === 0) return '[keyword matched event metadata only; showing first lines]\n' +
    lines.slice(0, 20).map((line, index) => `${index + 1}: ${line}`).join('\n');
  const wanted = new Set<number>();
  for (const index of indexes) {
    for (let offset = -2; offset <= 2; offset += 1) {
      const candidate = index + offset;
      if (candidate >= 0 && candidate < lines.length) wanted.add(candidate);
    }
  }
  return [...wanted].sort((left, right) => left - right)
    .map((index) => `${index + 1}: ${lines[index]}`)
    .join('\n');
}

function query(events: readonly AgentEvent[], args: HistoryQueryArgs, maxTokens: number): string {
  const inputs = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'queue.enqueued') inputs.set(event.data.input.id, event.data.input.text);
  }
  const lastSeq = events.length === 0 ? 0 : events[events.length - 1].seq;
  const fromSeq = args.fromSeq ?? 1;
  const toSeq = args.toSeq ?? lastSeq;
  const limit = args.limit ?? 20;
  const needle = args.keyword?.toLowerCase();

  const inRange = events.filter((event) => event.seq >= fromSeq && event.seq <= toSeq);
  const matches = needle === undefined
    ? inRange
    : inRange.filter((event) => {
        const text = textOf(event, inputs);
        return text.toLowerCase().includes(needle) ||
          JSON.stringify(event.data).toLowerCase().includes(needle);
      });

  if (matches.length === 0) {
    const rangeNote = fromSeq > lastSeq
      ? `请求的 seq ${fromSeq}–${toSeq} 超出当前会话最后事件 seq ${lastSeq}，内容不存在或已被清理。`
      : `当前会话 seq ${fromSeq}–${toSeq} 中没有匹配内容。`;
    return `history_query: 未找到匹配内容。${rangeNote}（只查询当前会话；跨会话查找被禁止）`;
  }

  const selected = matches.slice(0, limit);
  const parts: string[] = [
    `history_query: session=${events[0]?.sessionId ?? '(empty)'} range=${fromSeq}–${toSeq}` +
    `${needle === undefined ? '' : ` keyword=${JSON.stringify(args.keyword)}`} ` +
    `matches=${matches.length} returned=${selected.length}`,
  ];
  let used = 0;
  for (const event of selected) {
    const body = selectLines(textOf(event, inputs), args);
    const block = `[#${event.seq}] ${event.type}\n${body}`;
    const cost = estimateTextTokens(block) + 1;
    if (used + cost > maxTokens && parts.length > 1) {
      parts.push(`[... truncated at the history_query length limit; ${matches.length - selected.indexOf(event)} more match(es); narrow the query]`);
      break;
    }
    const bounded = boundedText(block, Math.max(16, maxTokens - used));
    parts.push(bounded.text);
    used += estimateTextTokens(bounded.text);
    if (bounded.truncated) break;
  }
  if (matches.length > selected.length) {
    parts.push(`[... ${matches.length - selected.length} more match(es) not shown; use limit or narrow the range]`);
  }
  return parts.join('\n\n');
}

export interface HistoryQueryToolOptions {
  readonly maxTokens?: number;
}

export function createHistoryQueryTool(options: HistoryQueryToolOptions = {}): Tool {
  const maxTokens = options.maxTokens ?? DEFAULT_CONTEXT_CONFIG.historyQueryMaxTokens;
  return Object.freeze({
    name: 'history_query',
    description:
      'Read-only search over the current session history. Use keyword to locate events, ' +
      'or fromSeq/toSeq plus lineStart/lineEnd to read original text. Returns source seqs. ' +
      'Cannot query other sessions. Full tool outputs keep their source seq.',
    inputSchema: SCHEMA,
    dangerous: false,
    validate(args: JsonValue): void {
      validateHistoryQueryArgs(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const parsed = validateHistoryQueryArgs(args);
      const access = context.history;
      if (access === undefined) {
        throw new KernelError(
          'HISTORY_UNAVAILABLE',
          'history_query requires the running session history; it is unavailable in this context',
        );
      }
      if (context.signal.aborted) {
        throw new KernelError('TOOL_CANCELED', 'history_query canceled before execution');
      }
      return query(access.events, parsed, maxTokens);
    },
  });
}