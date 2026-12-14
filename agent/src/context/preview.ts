/**
 * Tool-result previews.
 *
 * A preview replaces only the copy that would enter the model request. The
 * original stays in the session event log (tool.finished.output) and can be
 * retrieved by seq with history_query. Previews are deterministic and tool
 * aware: test logs keep failures, reads keep paths and heads, searches keep
 * counts, and edits keep the changed file list.
 */

import type { JsonValue } from '../types.ts';
import { estimateTextTokens } from './tokens.ts';

const ERROR_LINE = /error|fail|failed|failure|exception|traceback|panic|assert|错误|失败|异常|未通过|✖/i;
const ANSI = /\u001b\[[0-9;]*m/g;

export interface PreviewInput {
  readonly toolName: string;
  readonly args: JsonValue;
  readonly seq: number;
  readonly output: string;
  /** Upper bound for the preview body in estimated tokens. */
  readonly maxTokens: number;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI, '');
}

function asRecord(value: unknown): Record<string, JsonValue> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, JsonValue>
    : null;
}

function stringField(record: Record<string, JsonValue> | null, key: string): string | null {
  const value = record?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function clipToTokens(text: string, maxTokens: number): string {
  if (estimateTextTokens(text) <= maxTokens) return text;
  let result = '';
  for (const char of text) {
    if (estimateTextTokens(`${result}${char}…`) > maxTokens) break;
    result += char;
  }
  return `${result}…`;
}

function takeTokens(lines: readonly string[], maxTokens: number): string[] {
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const remaining = maxTokens - used;
    if (remaining < 8 && kept.length > 0) break;
    const clipped = clipToTokens(line, Math.max(8, remaining - 1));
    kept.push(clipped);
    used += estimateTextTokens(clipped) + 1;
    if (used >= maxTokens) break;
  }
  return kept;
}

function addUnique(target: string[], line: string): void {
  if (!target.includes(line)) target.push(line);
}

function numberedMatches(lines: readonly string[], limit: number): string[] {
  const result: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!ERROR_LINE.test(lines[index])) continue;
    result.push(`${index + 1}: ${lines[index].trimEnd()}`);
    if (result.length >= limit) break;
  }
  return result;
}

function truncateLine(line: string, maxChars: number): string {
  return line.length <= maxChars ? line : `${line.slice(0, maxChars)}…`;
}

function bashPreview(output: string, maxTokens: number): string {
  const lines = stripAnsi(output).split('\n');
  const exit = lines.find((line) => /^exit_code:/.test(line)) ?? 'exit_code: (not reported)';
  let passed = 0;
  let failed = 0;
  for (const line of lines) {
    if (/^\s*(✔|ok\b|PASS\b|passed\b)/.test(line)) passed += 1;
    if (/^\s*(✖|not ok\b|FAIL\b|failed\b)/.test(line)) failed += 1;
  }
  const failures = numberedMatches(lines, 20);
  const parts = [
    exit,
    `tests: passed≈${passed} failed≈${failed} lines=${lines.length}`,
  ];
  if (failures.length > 0) {
    parts.push('failure lines:', ...takeTokens(failures, Math.max(8, Math.floor(maxTokens / 2))));
  } else {
    parts.push('head:', ...takeTokens(lines.slice(0, 8), Math.max(8, Math.floor(maxTokens / 3))));
  }
  return parts.join('\n');
}

function readFilePreview(args: JsonValue, output: string, maxTokens: number): string {
  const record = asRecord(args);
  const file = stringField(record, 'path') ?? '(unknown path)';
  const lines = output.split('\n');
  const matches = numberedMatches(lines, 20);
  const parts = [
    `path: ${file}`,
    `lines: ${lines.length}`,
    'head:',
    ...takeTokens(lines.slice(0, 10).map((line, index) => `${index + 1}: ${truncateLine(line, 160)}`), Math.floor(maxTokens / 3)),
  ];
  if (matches.length > 0) {
    parts.push('matching lines (error/failure keywords):', ...takeTokens(matches, Math.floor(maxTokens / 2)));
  } else {
    parts.push('tail:', ...takeTokens(lines.slice(-4).map((line, index) => `${lines.length - 3 + index}: ${truncateLine(line, 160)}`), Math.floor(maxTokens / 4)));
  }
  return parts.join('\n');
}

function searchPreview(output: string, maxTokens: number): string {
  const lines = output.split('\n').filter((line) => line.length > 0);
  const files = new Set<string>();
  for (const line of lines) {
    const match = /^([^:\s]+):\d+/.exec(line);
    if (match !== null) files.add(match[1]);
  }
  return [
    `matches≈${Math.max(0, lines.length - (output.includes('No matches') ? 1 : 0))} files=${files.size}`,
    ...[...files].slice(0, 8).map((file) => `file: ${file}`),
    'first matches:',
    ...takeTokens(lines.slice(0, 20).map((line) => truncateLine(line, 180)), maxTokens),
  ].join('\n');
}

function changeFiles(args: JsonValue, output: string): string[] {
  const files: string[] = [];
  const record = asRecord(args);
  const direct = stringField(record, 'path');
  if (direct !== null) addUnique(files, direct);
  const edits = record?.edits;
  if (Array.isArray(edits)) {
    for (const edit of edits) {
      const file = stringField(asRecord(edit), 'path');
      if (file !== null) addUnique(files, file);
    }
  }
  const patch = stringField(record, 'patch');
  if (patch !== null) {
    for (const line of patch.split('\n')) {
      const match = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line);
      if (match !== null) addUnique(files, match[1]);
    }
  }
  if (files.length === 0) {
    for (const line of output.split('\n')) {
      const match = /\b(?:Wrote|Updated|Edited|Applied)\b.*?\bto\s+(.+)$/i.exec(line);
      if (match !== null) addUnique(files, match[1].trim());
    }
  }
  return files;
}

function changePreview(args: JsonValue, output: string, maxTokens: number): string {
  const files = changeFiles(args, output);
  const diffLines = output.split('\n').filter((line) => /^[+-]/.test(line) && !/^(\+\+\+|---)/.test(line));
  const added = diffLines.filter((line) => line.startsWith('+')).length;
  const removed = diffLines.filter((line) => line.startsWith('-')).length;
  return [
    `files: ${files.length === 0 ? '(reported below)' : files.join(', ')}`,
    `diff: +${added} -${removed}`,
    'result:',
    ...takeTokens(output.split('\n').slice(0, 12), maxTokens),
  ].join('\n');
}

function defaultPreview(output: string, maxTokens: number): string {
  const lines = stripAnsi(output).split('\n');
  const failures = numberedMatches(lines, 10);
  const parts = ['head:', ...takeTokens(lines.slice(0, 8), Math.floor(maxTokens * 0.7))];
  if (failures.length > 0) {
    parts.push('matching lines:', ...takeTokens(failures, Math.floor(maxTokens * 0.3)));
  } else if (lines.length > 8) {
    parts.push('tail:', ...takeTokens(lines.slice(-4), Math.floor(maxTokens * 0.25)));
  }
  return parts.join('\n');
}

/** Build a deterministic preview body plus a source pointer header. */
export function buildToolPreview(input: PreviewInput): string {
  const stripped = stripAnsi(input.output);
  const originalTokens = estimateTextTokens(stripped);
  const maxTokens = Math.max(16, input.maxTokens);
  let body: string;
  if (input.toolName === 'bash') body = bashPreview(stripped, maxTokens);
  else if (input.toolName === 'read_file') body = readFilePreview(input.args, stripped, maxTokens);
  else if (input.toolName === 'grep' || input.toolName === 'glob' || input.toolName === 'ls') {
    body = searchPreview(stripped, maxTokens);
  } else if (
    input.toolName === 'write' || input.toolName === 'edit' ||
    input.toolName === 'multiedit' || input.toolName === 'apply_patch'
  ) {
    body = changePreview(input.args, stripped, maxTokens);
  } else {
    body = defaultPreview(stripped, maxTokens);
  }
  const header = `[tool result preview seq=#${input.seq} tool=${input.toolName} ` +
    `original≈${originalTokens} tokens, truncated; full text: history_query seq=${input.seq}]`;
  return `${header}\n${body}`;
}

/** Decide whether one tool result is large enough to replace with a preview. */
export function shouldPreview(output: string, thresholdTokens: number): boolean {
  return estimateTextTokens(output) > thresholdTokens;
}