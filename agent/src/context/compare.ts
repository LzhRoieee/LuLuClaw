/**
 * Controlled comparison experiment for docs/context-management.md.
 *
 * Same synthetic task fixtures and the same deterministic provider policy
 * (locate a marker from the assembled request, or fall back to history_query)
 * are run in three modes:
 *   full            complete conversation history, no previews/summary
 *   preview         tiny budget, tool results previewed, no summaries
 *   preview+summary tiny budget, previews plus structured compaction
 *
 * The report records estimated request tokens, model steps, retrieval steps
 * and task pass rate. It is synthetic: no real model is called, and the token
 * numbers come from src/context/tokens.ts (approximate, not a tokenizer).
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { AgentEvent, ContextConfig, JsonValue } from '../types.ts';
import { JsonlEventLog } from '../event-log.ts';
import { Session } from '../session.ts';
import { assembleContext, planCompaction } from './assembler.ts';
import { resolveContextConfig } from './config.ts';
import { createHistoryQueryTool } from './history.ts';
import { generateRuleSummary } from './summarizer.ts';
import { estimateTextTokens } from './tokens.ts';
import { businessSeqs } from './units.ts';

export type CompareMode = 'full' | 'preview' | 'preview+summary';

export const COMPARE_MODES: readonly CompareMode[] = Object.freeze([
  'full',
  'preview',
  'preview+summary',
]);

export interface CompareTaskDef {
  readonly name: string;
  readonly task: string;
  readonly outputs: readonly string[];
  readonly marker: string;
}

export interface CompareTaskResult {
  readonly task: string;
  readonly mode: CompareMode;
  readonly estimatedTokens: number;
  /** Tokens assembled for the final answer request, after any compaction. */
  readonly finalStepTokens: number;
  readonly modelSteps: number;
  readonly retrievalSteps: number;
  readonly passed: boolean;
  readonly evidence: 'assembled' | 'history_query' | 'missing';
}

export interface CompareModeSummary {
  readonly mode: CompareMode;
  readonly tasksPassed: number;
  readonly tasksTotal: number;
  readonly passRate: number;
  readonly totalEstimatedTokens: number;
  readonly totalModelSteps: number;
  readonly totalRetrievalSteps: number;
}

export interface CompareReport {
  readonly generatedAt: string;
  readonly estimator: string;
  readonly modes: readonly CompareModeSummary[];
  readonly results: readonly CompareTaskResult[];
  readonly notes: readonly string[];
}

const PROBE_TOOL = Object.freeze({
  name: 'probe',
  description: 'synthetic probe tool',
  inputSchema: Object.freeze({ type: 'object' }),
  dangerous: false,
});

/** Each step carries a little analysis text so previews alone stay over trigger. */
const STEP_ANALYSIS = 'analysis detail '.repeat(50);

const SMALL_CONFIG: ContextConfig = resolveContextConfig({
  totalWindow: 2_000,
  reservedOutput: 200,
  safetyMargin: 200,
  triggerRatio: 0.8,
  targetRatio: 0.6,
  minRecentGroups: 2,
  previewThresholdTokens: 100,
  previewThresholdBudgetRatio: 0.05,
  summaryMaxTokens: 300,
  historyQueryMaxTokens: 1_200,
  evidenceLineMaxTokens: 30,
});

const FULL_CONFIG: ContextConfig = resolveContextConfig({
  totalWindow: 10_000_000,
  reservedOutput: 1_000,
  safetyMargin: 1_000,
  triggerRatio: 0.8,
  targetRatio: 0.6,
  minRecentGroups: 2,
  previewThresholdTokens: 4_000,
  previewThresholdBudgetRatio: 0.05,
  summaryMaxTokens: 1_500,
  historyQueryMaxTokens: 2_000,
  evidenceLineMaxTokens: 60,
});

function logOutput(marker: string | null): string {
  const lines: string[] = [];
  for (let index = 0; index < 1_500; index += 1) {
    if (index === 750 && marker !== null) {
      lines.push(`${marker}: the decisive line at fixture line ${index}`);
    } else {
      lines.push(`log line ${index} ${'padding '.repeat(8)}`);
    }
  }
  return lines.join('\n');
}

export const COMPARE_TASKS: readonly CompareTaskDef[] = Object.freeze([
  Object.freeze({
    name: 'visible-failure',
    task: '读取日志，定位失败行并在最终报告中引用证据；只分析，不修改',
    marker: 'KEY_ERROR_MARKER_1',
    outputs: Object.freeze([
      'small step 1 ok',
      'small step 2 ok',
      logOutput('KEY_ERROR_MARKER_1: refresh_expired failed'),
      'small step 4 ok',
      'small step 5 ok',
    ]),
  }),
  Object.freeze({
    name: 'hidden-trace',
    task: '读取日志，定位 TRACE 标记并在最终报告中引用证据；只分析，不修改',
    marker: 'TRACE_4471',
    outputs: Object.freeze([
      'small step 1 ok',
      logOutput('TRACE_4471 target'),
      'small step 3 ok',
      'small step 4 ok',
    ]),
  }),
  Object.freeze({
    name: 'short-task',
    task: '读取两个小文件并总结；只分析，不修改',
    marker: 'SHORT_TASK_RESULT',
    outputs: Object.freeze([
      'SHORT_TASK_RESULT alpha',
      'small step 2 ok',
      'small step 3 ok',
    ]),
  }),
]);

interface FixtureOptions {
  readonly task: CompareTaskDef;
  readonly mode: CompareMode;
}

async function runFixture(options: FixtureOptions): Promise<CompareTaskResult> {
  const { task, mode } = options;
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-compare-'));
  const workspace = await fs.realpath(root);
  const log = new JsonlEventLog(path.join(root, 'session.jsonl'));
  const session = await Session.startNew(log, { workspace, providerId: 'compare' });
  const config = mode === 'full' ? FULL_CONFIG : SMALL_CONFIG;
  const tools = [PROBE_TOOL];
  const assemble = (step: number) => assembleContext({
    state: session.state,
    events: session.events,
    tools,
    config,
    turn: 1,
    step,
  });

  let totalTokens = 0;
  try {
    await session.commit({
      type: 'queue.enqueued',
      data: { target: 'next-turn', input: { id: 'task-input', text: task.task } },
    });
    await session.commit({ type: 'turn.started', data: { turn: 1, inputId: 'task-input' } });

    const maybeCompact = async (step: number, estimated: number): Promise<void> => {
      if (mode !== 'preview+summary') return;
      const plan = planCompaction({
        state: session.state,
        events: session.events,
        config,
        turn: 1,
        step,
        estimatedTokens: estimated,
      });
      if (plan === null) return;
      const previous = session.state.compactions[session.state.compactions.length - 1] ?? null;
      const generated = generateRuleSummary({
        config,
        previous,
        events: session.events,
        coveredFromSeq: plan.coveredFromSeq,
        coveredToSeq: plan.coveredToSeq,
        task: task.task,
        tokensBefore: estimated,
        turn: 1,
        step,
      });
      await session.commit({
        type: 'context.compacted',
        data: {
          id: `cmp-${task.name}-${step}-${plan.coveredToSeq}-${session.state.compactions.length + 1}`,
          parentId: previous?.id ?? null,
          coveredFromSeq: plan.coveredFromSeq,
          coveredToSeq: plan.coveredToSeq,
          coveredSeqs: businessSeqs(session.events, plan.coveredFromSeq, plan.coveredToSeq),
          summary: generated.summary,
          evidenceSeqs: generated.evidenceSeqs,
          configVersion: generated.configVersion,
          tokensBefore: estimated,
          tokensAfter: generated.tokensAfter,
          turn: 1,
          step,
        },
      });
    };

    for (let index = 0; index < task.outputs.length; index += 1) {
      const step = index + 1;
      await session.commit({
        type: 'step.started',
        data: { turn: 1, step, inputIds: [], registryVersion: 1, tools },
      });
      let assembly = assemble(step);
      if (mode === 'preview+summary' &&
        (assembly.estimatedTokens > assembly.budget.triggerTokens || assembly.overBudget)) {
        await maybeCompact(step, assembly.estimatedTokens);
        assembly = assemble(step);
      }
      totalTokens += assembly.estimatedTokens;
      await session.commit({
        type: 'model.responded',
        data: {
          turn: 1,
          step,
          messageId: `m-${step}`,
          text: STEP_ANALYSIS,
          calls: [{ id: `call-${step}`, name: 'probe', args: { step } as JsonValue }],
        },
      });
      const callId = `call-${step}`;
      await session.commit({
        type: 'permission.checked',
        data: { turn: 1, step, callId, decision: 'allow', ruleIndex: null, source: 'default' },
      });
      await session.commit({
        type: 'tool.started',
        data: { turn: 1, step, callId, toolName: 'probe' },
      });
      await session.commit({
        type: 'tool.finished',
        data: { turn: 1, step, callId, status: 'ok', output: task.outputs[index], origin: 'runtime' },
      });
      await session.commit({ type: 'step.ended', data: { turn: 1, step, status: 'completed' } });
    }

    const answerStep = task.outputs.length + 1;
    await session.commit({
      type: 'step.started',
      data: { turn: 1, step: answerStep, inputIds: [], registryVersion: 1, tools },
    });
    let assembly = assemble(answerStep);
    if (mode === 'preview+summary' &&
      (assembly.estimatedTokens > assembly.budget.triggerTokens || assembly.overBudget)) {
      await maybeCompact(answerStep, assembly.estimatedTokens);
      assembly = assemble(answerStep);
    }
    totalTokens += assembly.estimatedTokens;
    const finalStepTokens = assembly.estimatedTokens;

    let passed = JSON.stringify(assembly.messages).includes(task.marker);
    let retrievalSteps = 0;
    let evidence: CompareTaskResult['evidence'] = passed ? 'assembled' : 'missing';
    if (!passed) {
      const history = createHistoryQueryTool({ maxTokens: config.historyQueryMaxTokens });
      const result = await history.execute(
        { keyword: task.marker },
        {
          workspace,
          turn: 1,
          step: answerStep,
          callId: 'history-lookup',
          signal: new AbortController().signal,
          readFileMaxBytes: 65_536,
          history: { sessionId: session.state.sessionId, events: session.events },
        },
      );
      if (result.includes(task.marker)) {
        passed = true;
        retrievalSteps = 1;
        evidence = 'history_query';
        totalTokens += assembly.estimatedTokens + estimateTextTokens(result);
      }
    }

    await session.commit({
      type: 'model.responded',
      data: {
        turn: 1,
        step: answerStep,
        messageId: `m-${answerStep}`,
        text: passed ? `found ${task.marker}` : 'marker not found',
        calls: [],
      },
    });
    await session.commit({ type: 'step.ended', data: { turn: 1, step: answerStep, status: 'completed' } });
    await session.commit({
      type: 'turn.ended',
      data: { turn: 1, status: 'completed', finalMessageId: `m-${answerStep}` },
    });

    return Object.freeze({
      task: task.name,
      mode,
      estimatedTokens: totalTokens,
      finalStepTokens,
      modelSteps: task.outputs.length + 1 + retrievalSteps,
      retrievalSteps,
      passed,
      evidence,
    });
  } finally {
    await session.close().catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function runContextComparison(): Promise<CompareReport> {
  const results: CompareTaskResult[] = [];
  for (const mode of COMPARE_MODES) {
    for (const task of COMPARE_TASKS) {
      results.push(await runFixture({ task, mode }));
    }
  }
  const modes: CompareModeSummary[] = COMPARE_MODES.map((mode) => {
    const subset = results.filter((result) => result.mode === mode);
    const passed = subset.filter((result) => result.passed).length;
    return Object.freeze({
      mode,
      tasksPassed: passed,
      tasksTotal: subset.length,
      passRate: subset.length === 0 ? 0 : passed / subset.length,
      totalEstimatedTokens: subset.reduce((sum, result) => sum + result.estimatedTokens, 0),
      totalModelSteps: subset.reduce((sum, result) => sum + result.modelSteps, 0),
      totalRetrievalSteps: subset.reduce((sum, result) => sum + result.retrievalSteps, 0),
    });
  });
  return Object.freeze({
    generatedAt: new Date().toISOString(),
    estimator: 'approx: ascii/4 + non-ascii/1.5; message/tool overhead constants; not a tokenizer',
    modes: Object.freeze(modes) as readonly CompareModeSummary[],
    results: Object.freeze(results.map((result) => Object.freeze(result))) as readonly CompareTaskResult[],
    notes: Object.freeze([
      'Synthetic fixtures and deterministic provider policy; no real model was called.',
      'Pass means the marker is visible in the assembled request or retrievable exactly once via history_query.',
      'Token values are estimates from src/context/tokens.ts and are not provider bills.',
      'Real long-task pass rate, real provider usage and cross-session memory remain unverified.',
    ]),
  });
}

export function renderCompareMarkdown(report: CompareReport): string {
  const lines: string[] = [
    '# Context comparison experiment',
    '',
    `Generated: ${report.generatedAt}`,
    '',
    `Estimator: ${report.estimator}`,
    '',
    '| mode | pass rate | est. tokens | model steps | retrieval steps |',
    '|---|---|---|---|---|',
  ];
  for (const mode of report.modes) {
    lines.push(
      `| ${mode.mode} | ${mode.tasksPassed}/${mode.tasksTotal} (${Math.round(mode.passRate * 100)}%) | ` +
      `${mode.totalEstimatedTokens} | ${mode.totalModelSteps} | ${mode.totalRetrievalSteps} |`,
    );
  }
  lines.push('', '## Per task', '', '| task | mode | passed | evidence | total tokens | final-step tokens | steps |', '|---|---|---|---|---|---|---|');
  for (const result of report.results) {
    lines.push(
      `| ${result.task} | ${result.mode} | ${result.passed ? 'yes' : 'no'} | ${result.evidence} | ` +
      `${result.estimatedTokens} | ${result.finalStepTokens} | ${result.modelSteps} |`,
    );
  }
  lines.push('', '## Notes');
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push('');
  return lines.join('\n');
}