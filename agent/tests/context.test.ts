import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  AgentEvent,
  JsonValue,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  ModelUsage,
  Provider,
  Tool,
} from '../src/types.ts';
import type { ContextConfig } from '../src/context/config.ts';
import type { Summarizer } from '../src/context/summarizer.ts';
import { KernelError } from '../src/types.ts';
import { JsonlEventLog } from '../src/event-log.ts';
import { Session, replay } from '../src/session.ts';
import { createAgent, type AgentImpl } from '../src/agent.ts';
import { createRegistry } from '../src/tools/registry.ts';
import { createHistoryQueryTool, validateHistoryQueryArgs } from '../src/context/history.ts';
import { assembleContext, effectiveRequirements, planCompaction } from '../src/context/assembler.ts';
import { buildConversationView, businessSeqs } from '../src/context/units.ts';
import { generateRuleSummary } from '../src/context/summarizer.ts';
import {
  computeBudget,
  resolveContextConfig,
  DEFAULT_CONTEXT_CONFIG,
  loadContextConfigFile,
} from '../src/context/config.ts';
import { TokenCalibrator } from '../src/context/calibration.ts';
import { runContextComparison } from '../src/context/compare.ts';
import { estimateTextTokens } from '../src/context/tokens.ts';
import {
  DEFAULT_SYSTEM_PROMPT,
  MAX_SYSTEM_PROMPT_BYTES,
  loadSystemPrompt,
} from '../src/context/system-prompt.ts';
import { evaluatePermission } from '../src/permissions.ts';

const TINY: Partial<ContextConfig> = {
  totalWindow: 2_000,
  reservedOutput: 200,
  safetyMargin: 200,
  triggerRatio: 0.8,
  targetRatio: 0.6,
  minRecentGroups: 2,
  previewThresholdTokens: 100,
  previewThresholdBudgetRatio: 0.05,
  summaryMaxTokens: 300,
  historyQueryMaxTokens: 400,
  evidenceLineMaxTokens: 30,
};

function tinyConfig(): ContextConfig {
  return resolveContextConfig(TINY);
}

function plain<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value));
}

async function tempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'bjm-context-'));
}

function simpleTool(
  name: string,
  execute: (args: JsonValue) => Promise<string> | string,
  options: { readonly dangerous?: boolean; readonly outputSchema?: JsonValue } = {},
): Tool {
  return {
    name,
    description: `${name} context test tool`,
    inputSchema: (options.outputSchema as { [key: string]: JsonValue } | undefined) ?? {
      type: 'object',
      additionalProperties: true,
    },
    dangerous: options.dangerous ?? false,
    validate(): void {
      // Test tools accept anything JSON-serialisable.
    },
    async execute(args: JsonValue): Promise<string> {
      return execute(args);
    },
  };
}

interface ContextEnvOptions {
  readonly provider: Provider;
  readonly tools?: readonly Tool[];
  readonly context?: Partial<ContextConfig>;
  readonly summarizer?: Summarizer;
  readonly permissionRules?: readonly { readonly tool: string; readonly action: 'allow' | 'deny' | 'ask' }[];
}

interface ContextEnv {
  readonly root: string;
  readonly workspace: string;
  readonly logPath: string;
  readonly session: Session;
  readonly agent: AgentImpl;
  readonly events: AgentEvent[];
  readonly dispose: () => Promise<void>;
}

async function makeContextEnv(options: ContextEnvOptions): Promise<ContextEnv> {
  const root = await tempDir();
  const workspace = await fs.realpath(root);
  const logPath = path.join(root, 'session.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'context-test',
    permissionRules: options.permissionRules ?? [],
  });
  const events: AgentEvent[] = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  const tools: Tool[] = [...(options.tools ?? []), createHistoryQueryTool({ maxTokens: 600 })];
  const registry = createRegistry(tools);
  const agent = createAgent({
    session,
    provider: options.provider,
    registry,
    context: {
      config: options.context ?? TINY,
      ...(options.summarizer === undefined ? {} : { summarizer: options.summarizer }),
    },
  });
  return {
    root,
    workspace,
    logPath,
    session,
    agent,
    events,
    dispose: async () => {
      unsubscribe();
      await session.close().catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

class SequenceProvider implements Provider {
  readonly id = 'sequence';
  readonly requests: ModelRequest[] = [];
  readonly #respond: (request: ModelRequest, index: number) => Promise<ModelResponse> | ModelResponse;

  constructor(respond: (request: ModelRequest, index: number) => Promise<ModelResponse> | ModelResponse) {
    this.#respond = respond;
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.requests.length;
    this.requests.push(request);
    return Promise.resolve().then(() => this.#respond(request, index));
  }
}

function toolResult(messages: readonly ModelMessage[], callId: string): ModelMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'tool' && message.callId === callId) return message;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Manual event builders for recovery/summary tests                   */
/* ------------------------------------------------------------------ */

const ECHO_DESCRIPTOR = Object.freeze({
  name: 'echo',
  description: 'echo test tool',
  inputSchema: Object.freeze({ type: 'object' }),
  dangerous: false,
});

async function startTurn(session: Session, turn: number, text: string): Promise<string> {
  const inputId = `in-${turn}`;
  await session.commit({
    type: 'queue.enqueued',
    data: { target: 'next-turn', input: { id: inputId, text } },
  });
  await session.commit({ type: 'turn.started', data: { turn, inputId } });
  return inputId;
}

async function commitToolStep(
  session: Session,
  turn: number,
  step: number,
  callId: string,
  output: string,
): Promise<void> {
  await session.commit({
    type: 'step.started',
    data: { turn, step, inputIds: [], registryVersion: 1, tools: [ECHO_DESCRIPTOR] },
  });
  await session.commit({
    type: 'model.responded',
    data: {
      turn,
      step,
      messageId: `m-${turn}-${step}`,
      text: '',
      calls: [{ id: callId, name: 'echo', args: { text: output.slice(0, 8) } }],
    },
  });
  await session.commit({
    type: 'permission.checked',
    data: { turn, step, callId, decision: 'allow', ruleIndex: null, source: 'default' },
  });
  await session.commit({
    type: 'tool.started',
    data: { turn, step, callId, toolName: 'echo' },
  });
  await session.commit({
    type: 'tool.finished',
    data: { turn, step, callId, status: 'ok', output, origin: 'runtime' },
  });
  await session.commit({ type: 'step.ended', data: { turn, step, status: 'completed' } });
}

async function commitFinalStep(session: Session, turn: number, step: number): Promise<void> {
  await session.commit({
    type: 'step.started',
    data: { turn, step, inputIds: [], registryVersion: 1, tools: [ECHO_DESCRIPTOR] },
  });
  await session.commit({
    type: 'model.responded',
    data: { turn, step, messageId: `m-${turn}-${step}`, text: 'done', calls: [] },
  });
  await session.commit({ type: 'step.ended', data: { turn, step, status: 'completed' } });
  await session.commit({
    type: 'turn.ended',
    data: { turn, status: 'completed', finalMessageId: `m-${turn}-${step}` },
  });
}

async function commitCompaction(
  session: Session,
  options: {
    readonly id: string;
    readonly parentId: string | null;
    readonly coveredToSeq: number;
    readonly summary: string;
    readonly evidenceSeqs?: readonly number[];
  },
): Promise<void> {
  await session.commit({
    type: 'context.compacted',
    data: {
      id: options.id,
      parentId: options.parentId,
      coveredFromSeq: 1,
      coveredToSeq: options.coveredToSeq,
      coveredSeqs: businessSeqs(session.events, 1, options.coveredToSeq),
      summary: options.summary,
      evidenceSeqs: options.evidenceSeqs ?? [options.coveredToSeq],
      configVersion: 'test-summary',
      tokensBefore: 5_000,
      tokensAfter: 100,
      turn: 1,
      step: 1,
    },
  });
}

function seqOfToolFinished(session: Session, callId: string): number {
  const event = session.events.find((candidate) =>
    candidate.type === 'tool.finished' && candidate.data.callId === callId);
  return event?.seq ?? 0;
}

function occurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index >= 0) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

/* ------------------------------------------------------------------ */
/* Estimator + config                                                 */
/* ------------------------------------------------------------------ */

test('context tokens: ASCII/CJK ratios, message and tool overhead', () => {
  assert.equal(estimateTextTokens('abcd'), 1);
  assert.equal(estimateTextTokens('abcde'), 2);
  assert.equal(estimateTextTokens('中文'), 2); // 2 chars / 1.5 -> 2
  assert.equal(estimateTextTokens('中文字'), 2);
  assert.ok(estimateTextTokens('中'.repeat(15)) === 10);

  const config = resolveContextConfig();
  assert.equal(config.totalWindow, 128_000);
  const budget = computeBudget(config);
  assert.equal(budget.inputBudget, 104_000);
  assert.equal(budget.triggerTokens, 83_200);
  assert.equal(budget.targetTokens, 62_400);
  assert.equal(budget.previewThresholdTokens, Math.min(4_000, 5_200));

  const scaled = computeBudget(config, 0.5);
  assert.equal(scaled.inputBudget, 52_000);
  assert.throws(() => resolveContextConfig({ triggerRatio: 0.6, targetRatio: 0.7 }), /targetRatio/);
  assert.equal(DEFAULT_CONTEXT_CONFIG.strategyVersion, 'ctx-v1');
});

/* ------------------------------------------------------------------ */
/* history_query: dual capability, isolation, permission, limits      */
/* ------------------------------------------------------------------ */

test('history_query is read-only and allows keyword, seq and line-range reads', async (t) => {
  const env = await makeContextEnv({
    provider: new SequenceProvider(() => ({ text: 'unused', calls: [] })),
  });
  t.after(env.dispose);
  await env.agent.enqueue('请只分析并定位 KEY_ERROR_MARKER', 'next-turn');
  // Commit a synthetic tool result through the normal session command path.
  await env.session.commit({
    type: 'queue.enqueued',
    data: { target: 'next-step', input: { id: 'i-q', text: '补充：读取日志' } },
  });
  const tool = createHistoryQueryTool({ maxTokens: 400 });
  assert.equal(tool.dangerous, false);
  assert.equal(evaluatePermission([], tool.name, tool.dangerous).decision, 'allow');
  assert.throws(
    () => validateHistoryQueryArgs({ session: 'other' } as never),
    (error: unknown) => error instanceof KernelError && error.code === 'INVALID_TOOL_ARGS',
  );

  const context = {
    workspace: env.workspace,
    turn: 1,
    step: 1,
    callId: 'c1',
    signal: new AbortController().signal,
    readFileMaxBytes: 1024,
    history: { sessionId: env.session.state.sessionId, events: env.session.events },
  };
  const keyword = await tool.execute({ keyword: 'KEY_ERROR_MARKER' }, context);
  assert.match(keyword, /\[#\d+\]/);
  assert.match(keyword, /KEY_ERROR_MARKER/);
  assert.match(keyword, new RegExp(`session=${env.session.state.sessionId}`));

  const bySeq = await tool.execute({ fromSeq: 1, toSeq: 3, lineStart: 1, lineEnd: 1 }, context);
  assert.match(bySeq, /\[#1\] session\.created/);
  assert.match(bySeq, /^1: /m);
  const missing = await tool.execute({ fromSeq: 9999 }, context);
  assert.match(missing, /未找到匹配内容/);
  assert.match(missing, /超出当前会话最后事件|不存在或已被清理/);

  // No session argument exists: events from another session are unreachable.
  const otherRoot = await tempDir();
  t.after(async () => fs.rm(otherRoot, { recursive: true, force: true }));
  const otherLog = new JsonlEventLog(path.join(otherRoot, 'other.jsonl'));
  const other = await Session.startNew(otherLog, { workspace: await fs.realpath(otherRoot), providerId: 'other' });
  t.after(async () => other.close().catch(() => undefined));
  await other.commit({
    type: 'queue.enqueued',
    data: { target: 'next-turn', input: { id: 'other-input', text: 'OTHER_SESSION_SECRET' } },
  });
  const isolated = await tool.execute({ keyword: 'OTHER_SESSION_SECRET' }, context);
  assert.doesNotMatch(isolated, /OTHER_SESSION_SECRET/);
  assert.match(isolated, /未找到匹配内容/);

  // Token bound is enforced and explicitly marked.
  const longText = 'line of long history text\n'.repeat(400);
  await env.session.commit({
    type: 'queue.enqueued',
    data: { target: 'next-step', input: { id: 'i-long', text: longText } },
  });
  const freshContext = { ...context, history: { sessionId: env.session.state.sessionId, events: env.session.events } };
  const bounded = await tool.execute({ keyword: 'line of long history text' }, freshContext);
  assert.ok(estimateTextTokens(bounded) <= 700);
  assert.match(bounded, /truncated/);
});

/* ------------------------------------------------------------------ */
/* A3: 30k-token log, key error in the middle, preview + history_query */
/* ------------------------------------------------------------------ */

test('A3 a 30k-token log is previewed once and history_query locates the middle error', async (t) => {
  let executions = 0;
  const lines: string[] = [];
  for (let index = 0; index < 6_000; index += 1) {
    lines.push(index === 3_000
      ? 'KEY_ERROR_MARKER: refresh_expired assertion failed at auth.ts:88'
      : `log line ${index} ${'padding '.repeat(12)}`);
  }
  const longLog = simpleTool('long_log', () => {
    executions += 1;
    return lines.join('\n');
  });
  const provider = new SequenceProvider((request) => {
    if (request.step === 1) {
      return { text: '', calls: [{ id: 'call-log', name: 'long_log', args: {} }] };
    }
    if (request.step === 2) {
      return { text: '', calls: [{ id: 'call-history', name: 'history_query', args: { keyword: 'KEY_ERROR_MARKER' } }] };
    }
    const found = toolResult(request.messages, 'call-history');
    const snippet = found !== null && found.role === 'tool' ? found.text : '';
    const evidence = /\[#\d+\]/.exec(found === null ? '' : found.text)?.[0] ?? '[#0]';
    return { text: `验收报告：已定位失败行 ${evidence}\n${snippet.split('\n')[0]}`, calls: [] };
  });
  const env = await makeContextEnv({ provider, tools: [longLog] });
  t.after(env.dispose);

  await env.agent.enqueue('第1步禁止修改接口；只读取日志并定位中间的错误行', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'completed');
  assert.equal(executions, 1, 'the long operation must not run twice');

  const stepOne = provider.requests[0];
  assert.equal(stepOne.step, 1);
  assert.match((stepOne.messages[0] as { text: string }).text, /禁止修改接口/);

  const stepTwo = provider.requests[1];
  const preview = toolResult(stepTwo.messages, 'call-log');
  assert.ok(preview !== null && preview.role === 'tool');
  if (preview.role === 'tool') {
    assert.match(preview.text, /tool result preview seq=#\d+/);
    assert.match(preview.text, /KEY_ERROR_MARKER/);
    assert.match(preview.text, /history_query seq=\d+/);
    assert.ok(estimateTextTokens(preview.text) < 1_000, 'preview must be much smaller than the raw log');
  }
  const stepThree = provider.requests[2];
  const history = toolResult(stepThree.messages, 'call-history');
  assert.ok(history !== null && history.role === 'tool');
  if (history.role === 'tool') {
    assert.match(history.text, /\[#\d+\]/);
    assert.match(history.text, /KEY_ERROR_MARKER/);
    assert.match(history.text, /3001: /);
  }
  assert.match(results[0].finalText ?? '', /验收报告/);
  assert.match(results[0].finalText ?? '', /\[#\d+\]/);

  // context.assembled carries metadata only, never message bodies.
  const assembled = env.events.filter((event) => event.type === 'context.assembled');
  assert.ok(assembled.length >= 3);
  const body = JSON.stringify(assembled);
  assert.doesNotMatch(body, /padding padding/);
  assert.match(body, /estimatedInputTokens/);
});

/* ------------------------------------------------------------------ */
/* A2: change "modify" to "analyse only" mid-flight                   */
/* ------------------------------------------------------------------ */

test('A2 a replacement requirement stops writes; queued input is not rendered early', async (t) => {
  let writes = 0;
  const writer = simpleTool('writer_note', () => {
    writes += 1;
    return `Wrote 12 bytes to answer.txt\n${'diff line unchanged\n'.repeat(400)}`;
  });
  let env: ContextEnv | null = null;
  const provider = new SequenceProvider(async (request) => {
    if (request.step === 1) {
      assert.equal(request.messages.some((message) =>
        message.role === 'user' && message.text.includes('改为只分析')), false,
      'a queued next-step input must not appear in the current request');
      await (env as ContextEnv).agent.enqueue('改为只分析，不要写入任何文件', 'next-step');
      return { text: '', calls: [{ id: 'write-1', name: 'writer_note', args: {} }] };
    }
    const hasNewRequirement = request.messages.some((message) =>
      message.role === 'user' && message.text.includes('改为只分析'));
    assert.equal(hasNewRequirement, true);
    return { text: '新要求已生效：只分析，不写入', calls: [] };
  });
  env = await makeContextEnv({ provider, tools: [writer] });
  t.after((env as ContextEnv).dispose);

  await env.agent.enqueue('直接修改 answer.txt', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(writes, 1, 'no write may run after the analyse-only requirement');

  const stepTwo = provider.requests[1];
  const requirements = effectiveRequirements(buildConversationView(env.session.events));
  assert.equal(requirements.length, 2);
  assert.equal(requirements[0].supersededBy, requirements[1].seq);
  assert.match((stepTwo.messages[0] as { text: string }).text, /已被 seq \d+ 替代/);
  assert.match((stepTwo.messages[0] as { text: string }).text, /改为只分析/);
  assert.match(results[0].finalText ?? '', /只分析/);
});

/* ------------------------------------------------------------------ */
/* Stage 3: calibration, config file, controlled comparison            */
/* ------------------------------------------------------------------ */

test('stage3 provider usage calibrates the next assembly, bounded to [0.5, 2]', async (t) => {
  const unit = new TokenCalibrator();
  unit.observe(100, { inputTokens: 200 });
  assert.ok(unit.factor > 1 && unit.factor < 2);
  unit.observe(100, { inputTokens: 10 });
  unit.observe(100, { inputTokens: 10 });
  unit.observe(100, { inputTokens: 10 });
  assert.ok(unit.factor >= 0.5);

  const usage: ModelUsage = { inputTokens: 10_000 };
  const provider = new SequenceProvider(() => ({ text: 'ok', calls: [], usage }));
  const env = await makeContextEnv({ provider });
  t.after(env.dispose);

  await env.agent.enqueue('first', 'next-turn');
  const first = await env.agent.run();
  assert.equal(first[0].status, 'completed');
  await env.agent.enqueue('second', 'next-turn');
  const second = await env.agent.run();
  assert.equal(second[0].status, 'completed');

  const assemblies = env.session.state.contextAssemblies;
  assert.equal(assemblies[0].calibration, 1);
  assert.ok(assemblies[assemblies.length - 1].calibration > 1, 'usage must move the estimate factor');
  assert.match(JSON.stringify(env.events.filter((event) => event.type === 'context.assembled')), /"calibration":/);
});

test('stage3 config/context.json mirrors the compiled defaults', async () => {
  const configPath = path.resolve(import.meta.dirname, '..', 'config', 'context.json');
  const loaded = await loadContextConfigFile(configPath);
  assert.deepEqual(resolveContextConfig(loaded), DEFAULT_CONTEXT_CONFIG);
});

test('stage3 controlled comparison keeps pass rate while cutting final-step tokens', async () => {
  const report = await runContextComparison();
  assert.equal(report.modes.length, 3);
  for (const mode of report.modes) {
    assert.equal(mode.passRate, 1, `${mode.mode} should still pass every fixture`);
  }
  const full = report.modes.find((mode) => mode.mode === 'full');
  const preview = report.modes.find((mode) => mode.mode === 'preview');
  const combined = report.modes.find((mode) => mode.mode === 'preview+summary');
  assert.ok(full !== undefined && preview !== undefined && combined !== undefined);
  assert.ok(full.totalEstimatedTokens > preview.totalEstimatedTokens);
  assert.ok(full.totalEstimatedTokens > combined.totalEstimatedTokens);

  const resultFor = (task: string, mode: string) =>
    report.results.find((result) => result.task === task && result.mode === mode);
  const fullFinal = resultFor('visible-failure', 'full')?.finalStepTokens ?? 0;
  const previewFinal = resultFor('visible-failure', 'preview')?.finalStepTokens ?? 0;
  const summaryFinal = resultFor('visible-failure', 'preview+summary')?.finalStepTokens ?? 0;
  assert.ok(fullFinal > previewFinal);
  assert.ok(summaryFinal < previewFinal, 'a summary should beat previews alone on the final request');

  const hiddenPreview = resultFor('hidden-trace', 'preview');
  assert.equal(hiddenPreview?.evidence, 'history_query');
  assert.equal(hiddenPreview?.retrievalSteps, 1);
  assert.equal(hiddenPreview?.passed, true);
});

test('summariser ignores context events and pending inputs, and cites each fact seq', () => {
  const config = tinyConfig();
  const events = [
    {
      version: 1,
      sessionId: 's',
      seq: 1,
      at: '2026-01-01T00:00:00.000Z',
      type: 'queue.enqueued',
      data: { target: 'next-next', input: { id: 'pending', text: 'PENDING_SECRET' } },
    },
    {
      version: 1,
      sessionId: 's',
      seq: 2,
      at: '2026-01-01T00:00:00.000Z',
      type: 'queue.enqueued',
      data: { target: 'next-turn', input: { id: 'used', text: 'USED_TASK' } },
    },
    {
      version: 1,
      sessionId: 's',
      seq: 3,
      at: '2026-01-01T00:00:00.000Z',
      type: 'turn.started',
      data: { turn: 1, inputId: 'used' },
    },
    {
      version: 1,
      sessionId: 's',
      seq: 4,
      at: '2026-01-01T00:00:00.000Z',
      type: 'context.compacted',
      data: { summary: 'SHOULD_NOT_BE_FED_BACK' },
    },
    {
      version: 1,
      sessionId: 's',
      seq: 5,
      at: '2026-01-01T00:00:00.000Z',
      type: 'tool.finished',
      data: {
        turn: 1,
        step: 1,
        callId: 'c1',
        status: 'error',
        error: { code: 'FAIL', message: 'boom' },
        origin: 'runtime',
      },
    },
  ] as unknown as AgentEvent[];
  const summary = generateRuleSummary({
    config,
    previous: null,
    events,
    coveredFromSeq: 1,
    coveredToSeq: 5,
    task: 'USED_TASK',
    tokensBefore: 1_000,
    turn: 1,
    step: 1,
  });
  assert.doesNotMatch(summary.summary, /PENDING_SECRET/);
  assert.doesNotMatch(summary.summary, /SHOULD_NOT_BE_FED_BACK/);
  assert.match(summary.summary, /已排除/);
  assert.match(summary.summary, /\[#5\]/);
  assert.deepEqual([...summary.evidenceSeqs], [5]);
});

/* ------------------------------------------------------------------ */
/* A1: long task, three-plus compactions, requirement survives        */
/* ------------------------------------------------------------------ */

test('A1 a 100-step task keeps the interface constraint and reports evidence after compactions', async (t) => {
  let noteExecutions = 0;
  const note = simpleTool('note', (args) => {
    noteExecutions += 1;
    const record = args as { n?: number };
    return `note ${record.n ?? '?'}: 接口保持不变；evidence ${'e'.repeat(160)}`;
  });
  const provider = new SequenceProvider((request) => {
    if (request.step < 99) {
      return { text: '', calls: [{ id: `note-${request.step}`, name: 'note', args: { n: request.step } }] };
    }
    if (request.step === 99) {
      return { text: '', calls: [{ id: 'hq-final', name: 'history_query', args: { keyword: '接口' } }] };
    }
    const found = toolResult(request.messages, 'hq-final');
    const evidence = /\[#\d+\]/.exec(found === null ? '' : found.text)?.[0] ?? '[#0]';
    return { text: `验收报告：接口差异检查通过，测试证据 ${evidence}`, calls: [] };
  });
  const env = await makeContextEnv({ provider, tools: [note] });
  t.after(env.dispose);

  await env.agent.enqueue('第 1 步禁止修改接口；第 100 步必须验收接口差异，且报告中带测试证据', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'completed');
  assert.equal(noteExecutions, 98);
  assert.equal(provider.requests.length, 100);

  const compactions = env.events.filter((event) => event.type === 'context.compacted');
  assert.ok(compactions.length >= 3, `expected at least 3 compactions, got ${compactions.length}`);
  const lastSummary = (compactions[compactions.length - 1].data as { summary: string }).summary;
  assert.match(lastSummary, /接口/);
  assert.match(lastSummary, /\[#\d+\]/);

  for (const index of [40, 70, 98]) {
    const messages = provider.requests[index].messages;
    assert.ok(
      messages.some((message) => message.role === 'user' && message.text.includes('禁止修改接口')),
      `request ${index + 1} must retain the interface constraint`,
    );
    assert.equal(
      occurrences(JSON.stringify(messages), '禁止修改接口'), 1,
      'the same user input must be rendered exactly once after compaction',
    );
  }
  assert.match(results[0].finalText ?? '', /接口差异检查通过/);
  assert.match(results[0].finalText ?? '', /\[#\d+\]/);

  // Metadata only: no message bodies in context.assembled.
  const assembledBody = JSON.stringify(env.events.filter((event) => event.type === 'context.assembled'));
  assert.doesNotMatch(assembledBody, /evidence eeeeee/);
});

/* ------------------------------------------------------------------ */
/* A5: process interruption after tool.started keeps "unknown"        */
/* ------------------------------------------------------------------ */

test('A5 recovery after a started write keeps unknown, exposes it, and never re-executes', async (t) => {
  const root = await tempDir();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = await fs.realpath(root);
  const logPath = path.join(root, 'session.jsonl');
  const writeDescriptor = Object.freeze({
    name: 'write',
    description: 'write test tool',
    inputSchema: Object.freeze({ type: 'object' }),
    dangerous: true,
  });
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'context-test',
    permissionRules: [{ tool: 'write', action: 'allow' }],
  });
  await startTurn(session, 1, 'write answer.txt');
  await session.commit({
    type: 'step.started',
    data: { turn: 1, step: 1, inputIds: [], registryVersion: 1, tools: [writeDescriptor] },
  });
  await session.commit({
    type: 'model.responded',
    data: {
      turn: 1,
      step: 1,
      messageId: 'm-write',
      text: '',
      calls: [{ id: 'w-1', name: 'write', args: { path: 'answer.txt' } }],
    },
  });
  await session.commit({
    type: 'permission.checked',
    data: { turn: 1, step: 1, callId: 'w-1', decision: 'allow', ruleIndex: 0, source: 'rule' },
  });
  await session.commit({ type: 'tool.started', data: { turn: 1, step: 1, callId: 'w-1', toolName: 'write' } });
  await session.close();

  const resumedLog = new JsonlEventLog(logPath);
  const resumed = await Session.resume(resumedLog);
  t.after(async () => resumed.close().catch(() => undefined));
  const turn = resumed.state.turns[0];
  const call = turn.steps[0].calls[0];
  assert.equal(call.status, 'unknown');
  assert.equal((resumed.state.recoveries ?? []).length, 1);
  assert.equal(turn.status, 'interrupted');

  const assembly = assembleContext({
    state: resumed.state,
    events: resumed.events,
    tools: [writeDescriptor],
    config: tinyConfig(),
    turn: 1,
    step: 1,
    forcePreviewAll: true,
  });
  const body = JSON.stringify(assembly.messages);
  assert.match(body, /结果未知/);
  assert.match(body, /先核对实际文件/);
  assert.match(body, /不要盲目重写/);
  assert.equal(resumed.events.filter((event) => event.type === 'tool.started').length, 1);

  // A follow-up turn runs and must not replay the write.
  const provider = new SequenceProvider(() => ({ text: '已先核对文件，再继续', calls: [] }));
  const registry = createRegistry([]);
  const agent = createAgent({ session: resumed, provider, registry, context: { config: TINY } });
  await agent.enqueue('请先核对 answer.txt 后继续', 'next-turn');
  const results = await agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(resumed.events.filter((event) => event.type === 'tool.started').length, 1);
  assert.equal(resumed.state.turns[0].steps[0].calls[0].status, 'unknown');
});

/* ------------------------------------------------------------------ */
/* A6: crash before/after summary commit                              */
/* ------------------------------------------------------------------ */

test('A6 a crash before summary commit keeps the old summary; after commit reads the new one once', async (t) => {
  const root = await tempDir();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = await fs.realpath(root);
  const logPath = path.join(root, 'session.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, { workspace, providerId: 'context-test' });
  await startTurn(session, 1, 'collect evidence for the report');
  for (let step = 1; step <= 5; step += 1) {
    await commitToolStep(session, 1, step, `call-${step}`, `RESULT_${step}_MARKER payload`);
  }
  await commitFinalStep(session, 1, 6);
  const oldCoveredTo = seqOfToolFinished(session, 'call-2');
  const newCoveredTo = seqOfToolFinished(session, 'call-4');
  await commitCompaction(session, {
    id: 'summary-old',
    parentId: null,
    coveredToSeq: oldCoveredTo,
    summary: 'OLD SUMMARY: RESULT_1_MARKER and RESULT_2_MARKER were verified [#2]',
  });
  await session.close();

  // Simulate a crash mid-write of a newer summary: append an unterminated line.
  await fs.appendFile(logPath, '{"version":1,"sessionId":"x","seq":9999,"type":"context.compacted","data":{');
  const resumedLog = new JsonlEventLog(logPath);
  const resumed = await Session.resume(resumedLog);
  assert.equal(resumed.state.compactions.length, 1);
  assert.equal(resumed.state.compactions[0].id, 'summary-old');
  const oldAssembly = assembleContext({
    state: resumed.state,
    events: resumed.events,
    tools: [ECHO_DESCRIPTOR],
    config: tinyConfig(),
    turn: 1,
    step: 6,
  });
  const oldBody = JSON.stringify(oldAssembly.messages);
  assert.match(oldBody, /OLD SUMMARY/);
  assert.equal(occurrences(oldBody, 'RESULT_1_MARKER'), 1);
  assert.equal(occurrences(oldBody, 'RESULT_3_MARKER'), 1, 'events after the covered range stay raw exactly once');
  assert.equal(oldAssembly.summaryIds.includes('summary-old'), true);
  await resumed.close();

  // Commit the new summary, then reopen: the new one wins and nothing duplicates.
  const writtenLog = new JsonlEventLog(logPath);
  const written = await Session.resume(writtenLog);
  await commitCompaction(written, {
    id: 'summary-new',
    parentId: 'summary-old',
    coveredToSeq: newCoveredTo,
    summary: 'NEW SUMMARY: RESULT_3_MARKER was verified and RESULT_4_MARKER was changed [#4]',
  });
  await written.close();

  const finalLog = new JsonlEventLog(logPath);
  const finalSession = await Session.resume(finalLog);
  t.after(async () => finalSession.close().catch(() => undefined));
  assert.equal(finalSession.state.compactions.length, 2);
  assert.equal(finalSession.state.compactions[1].id, 'summary-new');
  const newAssembly = assembleContext({
    state: finalSession.state,
    events: finalSession.events,
    tools: [ECHO_DESCRIPTOR],
    config: tinyConfig(),
    turn: 1,
    step: 6,
  });
  const newBody = JSON.stringify(newAssembly.messages);
  assert.match(newBody, /NEW SUMMARY/);
  assert.doesNotMatch(newBody, /OLD SUMMARY/);
  assert.equal(occurrences(newBody, 'RESULT_3_MARKER'), 1, 'covered result is summarised, not duplicated');
  assert.equal(occurrences(newBody, 'RESULT_5_MARKER'), 1, 'post-coverage result stays raw exactly once');
  assert.deepEqual(
    newAssembly.summaryIds,
    ['summary-old', 'summary-new'],
  );
});

/* ------------------------------------------------------------------ */
/* A7: input arriving during summary generation                       */
/* ------------------------------------------------------------------ */

test('A7 input queued while the summariser runs is processed once at its original step', async (t) => {
  let summaryCalls = 0;
  let envRef: ContextEnv | null = null;
  const note = simpleTool('note', () => `note: ${'n'.repeat(400)}`);
  const provider = new SequenceProvider((request) => {
    if (request.step <= 10) {
      return { text: '', calls: [{ id: `note-${request.step}`, name: 'note', args: {} }] };
    }
    return { text: '完成', calls: [] };
  });
  const summarizer: Summarizer = async (source) => {
    summaryCalls += 1;
    if (summaryCalls === 1) {
      await (envRef as ContextEnv).agent.enqueue('摘要生成期间的新输入', 'next-step');
      throw new KernelError('SIMULATED_SUMMARY_CRASH', 'crash before commit');
    }
    return generateRuleSummary(source);
  };
  const env = await makeContextEnv({ provider, tools: [note], summarizer });
  envRef = env;
  t.after(env.dispose);

  await env.agent.enqueue('长任务主输入', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed', JSON.stringify(results[0].error));
  assert.ok(summaryCalls >= 1);
  assert.ok(env.events.some((event) =>
    event.type === 'context.assembled' && event.data.degraded), 'the failed summary must degrade, not abort');

  const queued = env.events.filter((event) =>
    event.type === 'queue.enqueued' && event.data.input.text === '摘要生成期间的新输入');
  assert.equal(queued.length, 1);
  const inputId = queued[0].data.input.id;
  const consumedById = env.events.filter((event) =>
    event.type === 'step.started' && event.data.inputIds.includes(inputId));
  assert.equal(consumedById.length, 1);
  assert.equal(env.session.state.messages.filter((message) =>
    message.role === 'user' && message.text === '摘要生成期间的新输入').length, 1);

  // Reopening the log keeps exactly one copy.
  await env.session.close();
  const resumed = await Session.resume(new JsonlEventLog(env.logPath));
  t.after(async () => resumed.close().catch(() => undefined));
  assert.equal(resumed.state.messages.filter((message) =>
    message.role === 'user' && message.text === '摘要生成期间的新输入').length, 1);
});

/* ------------------------------------------------------------------ */
/* A8: bounded degradation and overlong retry                         */
/* ------------------------------------------------------------------ */

test('A8a summary failure degrades predictably while keeping user requirements', async (t) => {
  let summaryCalls = 0;
  const summarizer: Summarizer = () => {
    summaryCalls += 1;
    throw new KernelError('SIMULATED_SUMMARY_FAILURE', 'summary backend unavailable');
  };
  const note = simpleTool('note', () => `note: ${'z'.repeat(1_200)}`);
  const provider = new SequenceProvider((request) => {
    if (request.step <= 8) {
      return {
        text: 'analysis '.repeat(24),
        calls: [{ id: `note-${request.step}`, name: 'note', args: {} }],
      };
    }
    return { text: '在降级模式下完成', calls: [] };
  });
  const env = await makeContextEnv({ provider, tools: [note], summarizer });
  t.after(env.dispose);

  await env.agent.enqueue('必须保留这条用户要求：不得删除', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed', JSON.stringify(results[0].error));
  assert.ok(summaryCalls >= 1);
  assert.equal(env.events.filter((event) => event.type === 'context.compacted').length, 0);
  const degraded = env.events.filter((event) =>
    event.type === 'context.assembled' && event.data.degraded);
  assert.ok(degraded.length >= 1);
  assert.equal((degraded[0].data as { historyIncomplete: boolean }).historyIncomplete, true);
  for (const request of provider.requests) {
    assert.ok(request.messages.some((message) =>
      message.role === 'user' && message.text.includes('必须保留这条用户要求')));
  }
});

test('A8b an oversized requirement fails the model call instead of silently dropping it', async (t) => {
  const provider = new SequenceProvider(() => ({ text: 'should not run', calls: [] }));
  const env = await makeContextEnv({ provider });
  t.after(env.dispose);
  await env.agent.enqueue('要求'.repeat(4_000), 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].error?.code, 'CONTEXT_OVER_BUDGET');
  assert.match(results[0].error?.message ?? '', /输入预算|exceeds the input budget|要求/);
  assert.equal(provider.requests.length, 0, 'no provider call may be attempted when requirements alone overflow');
});

test('A8c provider context errors trigger exactly one lower-budget resend', async (t) => {
  let calls = 0;
  const provider = new SequenceProvider(() => {
    calls += 1;
    if (calls === 1) {
      throw new KernelError('PROVIDER_ERROR', 'prompt is too long: context window exceeded');
    }
    return { text: '第二次成功', calls: [] };
  });
  const env = await makeContextEnv({ provider });
  t.after(env.dispose);
  await env.agent.enqueue('简单任务', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(calls, 2);
  const attempts = env.events
    .filter((event) => event.type === 'context.assembled')
    .map((event) => (event.data as { attempt: number }).attempt);
  assert.deepEqual(attempts, [0, 1]);
});

test('A8d repeated overlong rejections stop after one retry', async (t) => {
  let calls = 0;
  const provider = new SequenceProvider(() => {
    calls += 1;
    throw new KernelError('PROVIDER_ERROR', 'maximum context length exceeded for this model');
  });
  const env = await makeContextEnv({ provider });
  t.after(env.dispose);
  await env.agent.enqueue('简单任务', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].error?.code, 'CONTEXT_OVER_BUDGET');
  assert.equal(calls, 2, 'exactly one retry, never an infinite loop');
});

/* ------------------------------------------------------------------ */
/* A4: parallel calls that are not all finished stay in one group     */
/* ------------------------------------------------------------------ */

test('A4 an unfinished parallel call keeps the group intact and protocol-valid', async (t) => {
  const root = await tempDir();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = await fs.realpath(root);
  const log = new JsonlEventLog(path.join(root, 'session.jsonl'));
  const session = await Session.startNew(log, { workspace, providerId: 'context-test' });
  t.after(async () => session.close().catch(() => undefined));

  const tools = [
    { name: 'alpha', description: 'alpha test tool', inputSchema: { type: 'object' }, dangerous: false },
    { name: 'beta', description: 'beta test tool', inputSchema: { type: 'object' }, dangerous: false },
  ];
  await session.commit({
    type: 'queue.enqueued',
    data: { target: 'next-turn', input: { id: 'i-1', text: 'run both in parallel' } },
  });
  await session.commit({ type: 'turn.started', data: { turn: 1, inputId: 'i-1' } });
  await session.commit({
    type: 'step.started',
    data: { turn: 1, step: 1, inputIds: [], registryVersion: 1, tools },
  });
  await session.commit({
    type: 'model.responded',
    data: {
      turn: 1,
      step: 1,
      messageId: 'm-1',
      text: 'calling both',
      calls: [
        { id: 'a', name: 'alpha', args: {} },
        { id: 'b', name: 'beta', args: {} },
      ],
    },
  });
  for (const callId of ['a', 'b']) {
    await session.commit({
      type: 'permission.checked',
      data: { turn: 1, step: 1, callId, decision: 'allow', ruleIndex: null, source: 'default' },
    });
  }
  await session.commit({ type: 'tool.started', data: { turn: 1, step: 1, callId: 'a', toolName: 'alpha' } });
  await session.commit({
    type: 'tool.finished',
    data: { turn: 1, step: 1, callId: 'a', status: 'ok', output: 'alpha done', origin: 'runtime' },
  });

  const config = tinyConfig();
  const assembly = assembleContext({
    state: session.state,
    events: session.events,
    tools,
    config,
    turn: 1,
    step: 1,
  });
  const assistantIndex = assembly.messages.findIndex((message) => message.role === 'assistant');
  assert.ok(assistantIndex >= 0);
  const assistant = assembly.messages[assistantIndex];
  assert.ok(assistant.role === 'assistant');
  if (assistant.role === 'assistant') {
    assert.deepEqual(assistant.calls.map((call) => call.id), ['a', 'b']);
  }
  const following = assembly.messages.slice(assistantIndex + 1, assistantIndex + 3);
  assert.deepEqual(following.map((message) => message.role), ['tool', 'tool']);
  assert.deepEqual(following.map((message) => (message as { callId: string }).callId), ['a', 'b']);
  assert.equal((following[1] as { status: string }).status, 'not_started');
  assert.equal(assembly.incompleteGroups, 1);

  // The incomplete group can never be chosen as a compaction boundary.
  const plan = planCompaction({
    state: session.state,
    events: session.events,
    config,
    turn: 1,
    step: 1,
    estimatedTokens: 10_000,
  });
  assert.equal(plan, null);
});
/* ------------------------------------------------------------------ */
/* Identity system prompt                                              */
/* ------------------------------------------------------------------ */

test('system prompt is prepended on short and layered assemblies and counts toward the budget', async (t) => {
  const root = await tempDir();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = await fs.realpath(root);
  const log = new JsonlEventLog(path.join(root, 'session.jsonl'));
  const session = await Session.startNew(log, { workspace, providerId: 'context-test' });
  t.after(async () => session.close().catch(() => undefined));

  await startTurn(session, 1, 'hello');
  await commitToolStep(session, 1, 1, 'echo-1', 'small result');
  await commitFinalStep(session, 1, 2);

  const base = {
    state: session.state,
    events: session.events,
    tools: [ECHO_DESCRIPTOR],
    config: tinyConfig(),
    turn: 2,
    step: 1,
  };
  const short = assembleContext({ ...base, systemPrompt: DEFAULT_SYSTEM_PROMPT });
  assert.equal(short.usedFullHistory, true, 'this is the short/full-history path');
  assert.equal(short.messages[0].role, 'system');
  assert.equal(short.messages[0].role === 'system' ? short.messages[0].text : '', DEFAULT_SYSTEM_PROMPT);

  const layered = assembleContext({
    ...base,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    forcePreviewAll: true,
  });
  assert.equal(layered.usedFullHistory, false, 'forcePreviewAll uses the layered path');
  assert.equal(layered.messages[0].role, 'system');
  assert.equal(layered.messages[0].role === 'system' ? layered.messages[0].text : '', DEFAULT_SYSTEM_PROMPT);
  assert.equal(
    layered.messages.filter((message) =>
      message.role === 'system' && message.text === DEFAULT_SYSTEM_PROMPT).length,
    1,
  );

  const withoutPrompt = assembleContext({ ...base, forcePreviewAll: true });
  assert.ok(
    layered.estimatedTokens > withoutPrompt.estimatedTokens,
    'the identity prompt is included in the token estimate',
  );
});

test('system prompt loader trims, falls back, enforces the 4KB cap and supports off', async (t) => {
  const root = await tempDir();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'system-prompt.md');

  assert.equal(await loadSystemPrompt(file), DEFAULT_SYSTEM_PROMPT, 'missing file uses the default');

  await fs.writeFile(file, '  custom identity  \n');
  assert.equal(await loadSystemPrompt(file), 'custom identity');

  await fs.writeFile(file, '   \n\n');
  assert.equal(await loadSystemPrompt(file), DEFAULT_SYSTEM_PROMPT, 'blank file uses the default');

  await fs.writeFile(file, 'x'.repeat(MAX_SYSTEM_PROMPT_BYTES + 1));
  try {
    await loadSystemPrompt(file);
    assert.fail('oversized prompt must be rejected');
  } catch (error) {
    assert.ok(error instanceof KernelError);
    assert.equal(error.code, 'INVALID_SYSTEM_PROMPT');
  }

  await fs.writeFile(file, 'disabled identity');
  process.env.LULUCLAW_SYSTEM_PROMPT = 'off';
  try {
    assert.equal(await loadSystemPrompt(file), '');
  } finally {
    delete process.env.LULUCLAW_SYSTEM_PROMPT;
  }
});
