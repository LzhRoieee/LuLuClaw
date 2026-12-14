import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  AgentEvent,
  ExecutionDecisionData,
  JsonValue,
  ModelRequest,
  ModelResponse,
  Provider,
  Tool,
  TurnResult,
} from '../src/types.ts';
import { KernelError } from '../src/types.ts';
import { JsonlEventLog } from '../src/event-log.ts';
import { Session, replay } from '../src/session.ts';
import { createAgent, type AgentImpl } from '../src/agent.ts';
import { createRegistry } from '../src/tools/registry.ts';
import type { ExecutionConfig } from '../src/execution/config.ts';
import { TaskLedger, extractOutputPaths } from '../src/execution/ledger.ts';
import { ProgressTracker } from '../src/execution/progress.ts';
import { callBudgetMs, phaseAt } from '../src/execution/deadline.ts';
import { resolveExecutionConfig } from '../src/execution/config.ts';
import { ExecutionController } from '../src/execution/controller.ts';
import { FailureTracker, classifyFailure } from '../src/execution/failure.ts';

/* ------------------------------------------------------------------ */
/* Harness                                                             */
/* ------------------------------------------------------------------ */

type ToolHandler = (args: JsonValue, workspace: string) => Promise<string> | string;

interface ToolSpec {
  readonly name: string;
  readonly dangerous?: boolean;
  readonly handler: ToolHandler;
  readonly count?: { executions: number };
}

function makeTool(spec: ToolSpec): Tool {
  return {
    name: spec.name,
    description: `${spec.name} execution test tool`,
    inputSchema: { type: 'object', additionalProperties: true },
    dangerous: spec.dangerous ?? false,
    validate(): void {
      // Accept any JSON object.
    },
    async execute(args: JsonValue, context): Promise<string> {
      if (spec.count !== undefined) spec.count.executions += 1;
      return spec.handler(args, context.workspace);
    },
  };
}

function argsOf(args: JsonValue): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {};
}

function writeTool(count: { executions: number }, name = 'write'): Tool {
  return makeTool({
    name,
    dangerous: true,
    count,
    async handler(args, workspace) {
      const record = argsOf(args);
      const rel = typeof record.path === 'string' ? record.path : 'out.txt';
      const content = typeof record.content === 'string' ? record.content : '';
      const target = path.resolve(workspace, rel);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, content, 'utf8');
      return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${rel}`;
    },
  });
}

function readTool(count: { executions: number }, name = 'read_file'): Tool {
  return makeTool({
    name,
    count,
    async handler(args, workspace) {
      const record = argsOf(args);
      const rel = typeof record.path === 'string' ? record.path : 'out.txt';
      return fs.readFile(path.resolve(workspace, rel), 'utf8');
    },
  });
}

function echoTool(count: { executions: number }, name = 'echo'): Tool {
  return makeTool({
    name,
    count,
    handler(args) {
      const record = argsOf(args);
      return typeof record.text === 'string' ? record.text : 'ok';
    },
  });
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolveFn: (value: T) => void = () => undefined;
  let rejectFn: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

class ScriptedProvider implements Provider {
  readonly id = 'scripted';
  readonly requests: ModelRequest[] = [];
  readonly capabilities?: { readonly reasoningBudget?: boolean };
  readonly #respond: (request: ModelRequest, index: number) => Promise<ModelResponse> | ModelResponse;

  constructor(
    respond: (request: ModelRequest, index: number) => Promise<ModelResponse> | ModelResponse,
    capabilities?: { readonly reasoningBudget?: boolean },
  ) {
    this.#respond = respond;
    if (capabilities !== undefined) this.capabilities = capabilities;
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.requests.length;
    this.requests.push(request);
    return Promise.resolve().then(() => this.#respond(request, index));
  }
}

interface ExecEnvOptions {
  readonly respond: (request: ModelRequest, index: number) => Promise<ModelResponse> | ModelResponse;
  readonly tools?: readonly Tool[];
  readonly execution?: Partial<ExecutionConfig>;
  readonly clock?: () => number;
  readonly requirements?: (
    input: { readonly instruction: string; readonly workspace: string },
  ) => readonly import('../src/execution/ledger.ts').RequirementInput[] |
    Promise<readonly import('../src/execution/ledger.ts').RequirementInput[]>;
  readonly capabilities?: { readonly reasoningBudget?: boolean };
}

interface ExecEnv {
  readonly root: string;
  readonly workspace: string;
  readonly session: Session;
  readonly agent: AgentImpl;
  readonly provider: ScriptedProvider;
  readonly events: AgentEvent[];
  readonly dispose: () => Promise<void>;
}

async function makeEnv(options: ExecEnvOptions): Promise<ExecEnv> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-exec-'));
  const workspace = await fs.realpath(root);
  const log = new JsonlEventLog(path.join(root, 'session.jsonl'));
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'execution-test',
    permissionRules: [{ tool: '*', action: 'allow' }],
  });
  const events: AgentEvent[] = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  const provider = new ScriptedProvider(options.respond, options.capabilities);
  const registry = createRegistry(options.tools ?? []);
  const agent = createAgent({
    session,
    provider,
    registry,
    execution: {
      ...(options.execution === undefined ? {} : { config: options.execution }),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.requirements === undefined ? {} : { requirements: options.requirements }),
    },
  });
  return {
    root,
    workspace,
    session,
    agent,
    provider,
    events,
    dispose: async () => {
      unsubscribe();
      await session.close().catch(() => undefined);
      await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

function decisions(events: readonly AgentEvent[]): ExecutionDecisionData[] {
  return events
    .filter((event): event is AgentEvent & { type: 'execution.decision' } =>
      event.type === 'execution.decision')
    .map((event) => event.data);
}

function calls(name: string, args: Record<string, JsonValue>, id: string) {
  return [{ id, name, args: args as JsonValue }];
}

async function runTurn(env: ExecEnv, text: string): Promise<readonly TurnResult[]> {
  await env.agent.enqueue(text, 'next-turn');
  return env.agent.run();
}

/* ------------------------------------------------------------------ */
/* Stage 1: observe only                                               */
/* ------------------------------------------------------------------ */

test('stage 1 logs decisions at every checkpoint without changing behaviour', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      enabled: true,
      observe: true,
      deadlines: false,
      completion: false,
      progress: false,
    },
    respond(_request, index) {
      if (index === 0) {
        return { text: '', calls: calls('write', { path: 'run_outputs/out.txt', content: 'alpha' }, 'c1') };
      }
      return { text: 'polished after the tool result', calls: [] };
    },
  });
  t.after(env.dispose);

  const results = await runTurn(env, '输出 run_outputs/out.txt');
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'polished after the tool result');
  // Behaviour is unchanged: the model still gets the follow-up turn even
  // though the artifact already exists.
  assert.equal(env.provider.requests.length, 2);
  assert.equal(writes.executions, 1);

  const logged = decisions(env.events);
  const points = logged.map((item) => item.point);
  assert.ok(points.includes('model-before'));
  assert.ok(points.includes('model-after'));
  assert.ok(points.includes('tools-after'));
  assert.ok(logged.every((item) => item.action === 'continue'));
  assert.ok(logged.some((item) => item.reason === 'tool_batch_observed'));
  assert.ok(logged.some((item) => item.reason === 'model_final_text'));
  // Observation only: no ledger/verification events exist in stage 1.
  assert.equal(env.events.filter((event) => event.type === 'verification.result').length, 0);
  assert.equal(env.provider.requests[1].messages.some(
    (message) => message.role === 'tool' && message.callId === 'c1',
  ), true);
});

test('stage 1 keeps legacy semantics when the controller is disabled', async (t) => {
  const env = await makeEnv({
    tools: [echoTool({ executions: 0 })],
    execution: { enabled: false },
    respond() {
      return { text: 'hello', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'hello');
  assert.equal(results[0].status, 'completed');
  assert.equal(decisions(env.events).length, 0);
  assert.equal(env.events.some((event) => event.type === 'request.record'), false);
});

/* ------------------------------------------------------------------ */
/* Stage 2: deadlines and reliable receipts                            */
/* ------------------------------------------------------------------ */

function never(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) {
      reject(new KernelError('PROVIDER_CANCELED', 'aborted'));
      return;
    }
    signal.addEventListener('abort', () => {
      reject(new KernelError('PROVIDER_CANCELED', 'aborted'));
    }, { once: true });
  });
}

test('case 6a: a hung first response is reported as a model-stage timeout', async (t) => {
  const env = await makeEnv({
    tools: [],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      modelTimeoutMs: 60,
    },
    respond(request) {
      // Ignore the abort signal on purpose: the driver must stop waiting.
      return new Promise<ModelResponse>(() => undefined) as Promise<ModelResponse>;
    },
  });
  t.after(env.dispose);
  void never;
  const results = await runTurn(env, 'answer me');
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].resultKind, 'failed');
  assert.match(results[0].error?.message ?? '', /model_timeout/);
  const record = env.events.find((event) => event.type === 'request.record');
  assert.ok(record !== undefined && record.type === 'request.record');
  assert.equal(record.data.kind, 'model');
  assert.equal(record.data.timedOut, true);
  assert.equal(record.data.stopReason, 'timeout');
  const decision = decisions(env.events).find((item) => item.reason === 'model_timeout');
  assert.ok(decision !== undefined);
  assert.equal(decision.action, 'stop');
  assert.equal(decision.stage, 'deadlines');
});

test('case 6b: a stream interruption is reported at the model stage and fails cleanly', async (t) => {
  const env = await makeEnv({
    tools: [echoTool({ executions: 0 })],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      modelTimeoutMs: 5_000,
    },
    respond() {
      throw new KernelError('PROVIDER_STREAM_INTERRUPTED', 'upstream stream closed');
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'answer me');
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].error?.code, 'PROVIDER_ERROR');
  const record = env.events.find((event) => event.type === 'request.record');
  assert.ok(record !== undefined && record.type === 'request.record');
  assert.equal(record.data.kind, 'model');
  assert.equal(record.data.stopReason, 'error');
  assert.equal(record.data.errorCode, 'PROVIDER_STREAM_INTERRUPTED');
  assert.equal(env.events.filter((event) => event.type === 'tool.started').length, 0);
});

test('case 6c: a hung tool is isolated while its parallel sibling completes', async (t) => {
  const quick = { executions: 0 };
  const tools: Tool[] = [
    makeTool({
      name: 'hang',
      async handler(_args, _workspace) {
        return new Promise<string>(() => undefined);
      },
    }),
    echoTool(quick, 'quick'),
  ];
  const env = await makeEnv({
    tools,
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      toolTimeoutMs: 60,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: [
            { id: 'c-hang', name: 'hang', args: {} },
            { id: 'c-quick', name: 'quick', args: { text: 'ok' } },
          ],
        };
      }
      return { text: 'done', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'call both');
  assert.equal(results[0].status, 'completed');
  assert.equal(quick.executions, 1);
  const finished = env.events.filter(
    (event): event is AgentEvent & { type: 'tool.finished' } => event.type === 'tool.finished',
  );
  const hang = finished.find((event) => event.data.callId === 'c-hang');
  const sibling = finished.find((event) => event.data.callId === 'c-quick');
  assert.equal(hang?.data.status, 'error');
  assert.equal(hang?.data.error?.code, 'TOOL_TIMEOUT');
  assert.equal(sibling?.data.status, 'ok');
  const record = env.events.find(
    (event): event is AgentEvent & { type: 'request.record' } =>
      event.type === 'request.record' && event.data.tool === 'hang',
  );
  assert.equal(record?.data.timedOut, true);
  assert.equal(record?.data.stopReason, 'timeout');
});

test('case 7a: reasoning-only truncation gets exactly one controlled recovery', async (t) => {
  const env = await makeEnv({
    tools: [],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      maxTruncationRecoveries: 1,
      truncationRetryMaxOutputTokens: 4096,
    },
    respond(_request, index) {
      if (index === 0) {
        return { text: '', calls: [], truncated: true, stopReason: 'length' };
      }
      return { text: 'recovered answer', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'think hard');
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'recovered answer');
  assert.equal(env.provider.requests.length, 2);
  assert.equal(env.provider.requests[1].recoveryAttempt, 1);
  assert.equal(env.provider.requests[1].maxOutputTokens, 4096);
  const recover = decisions(env.events).find((item) => item.reason === 'truncated_recovery');
  assert.ok(recover !== undefined);
  assert.equal(env.events.filter((event) => event.type === 'tool.started').length, 0);
});

test('case 7b: truncated output with tool calls never executes the partial call', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: calls('write', { path: 'out.txt', content: 'cut' }, 'c1'),
          truncated: true,
          stopReason: 'length',
        };
      }
      return { text: 'no write needed', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'write out.txt');
  assert.equal(results[0].status, 'completed');
  assert.equal(writes.executions, 0);
  assert.equal(env.events.filter((event) => event.type === 'tool.started').length, 0);
  assert.equal(env.provider.requests.length, 2);
});

test('case 7c: a second truncation stops without executing or a third request', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      maxTruncationRecoveries: 1,
    },
    respond(_request, index) {
      return {
        text: '',
        calls: calls('write', { path: 'out.txt', content: 'cut' }, `c-${index}`),
        truncated: true,
        stopReason: 'length',
      };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'write out.txt');
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].error?.code, 'MODEL_OUTPUT_TRUNCATED');
  assert.equal(env.provider.requests.length, 2);
  assert.equal(writes.executions, 0);
  assert.equal(decisions(env.events).some((item) => item.reason === 'truncation_wrap_up'), true);
});

test('case 8: user cancellation wins and a late response cannot start tools', async (t) => {
  const writes = { executions: 0 };
  const gate = deferred<ModelResponse>();
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
    },
    respond() {
      return gate.promise;
    },
  });
  t.after(env.dispose);
  void env.agent.enqueue('write now', 'next-turn');
  const running = env.agent.run();
  // Wait until the provider has actually been entered.
  for (let i = 0; i < 100 && env.provider.requests.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(env.provider.requests.length, 1);
  assert.equal(await env.agent.cancelTurn({ kind: 'user', message: 'stop' }), true);
  gate.resolve({ text: '', calls: calls('write', { path: 'out.txt', content: 'late' }, 'c-late') });
  const results = await running;
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'canceled');
  assert.equal(results[0].resultKind, 'canceled');
  assert.equal(writes.executions, 0);
  assert.equal(env.events.filter((event) => event.type === 'tool.started').length, 0);
  assert.equal(env.events.filter((event) => event.type === 'turn.ended').length, 1);
  const ended = env.events.findIndex((event) => event.type === 'turn.ended');
  const after = env.events.slice(ended + 1).filter(
    (event) => event.type !== 'session.recovered',
  );
  assert.deepEqual(after, []);
});
/* ------------------------------------------------------------------ */
/* Stage 3: completion check                                           */
/* ------------------------------------------------------------------ */

function verificationResults(events: readonly AgentEvent[]) {
  return events
    .filter((event): event is AgentEvent & { type: 'verification.result' } =>
      event.type === 'verification.result')
    .map((event) => event.data);
}

test('case 1: all checks pass and delivery never waits for model polish', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: false,
      completion: true,
      progress: false,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: 'writing',
          calls: calls('write', { path: 'run_outputs/out.txt', content: 'done' }, 'c1'),
        };
      }
      return { text: 'I can still polish the formatting', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, '保存到 run_outputs/out.txt');
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].resultKind, 'verified_delivery');
  assert.match(results[0].finalText ?? '', /已验证交付/);
  // Exactly one model request: the write batch already satisfied the task.
  assert.equal(env.provider.requests.length, 1);
  assert.equal(writes.executions, 1);
  assert.equal(
    await fs.readFile(path.join(env.workspace, 'run_outputs/out.txt'), 'utf8'),
    'done',
  );
  const verified = verificationResults(env.events);
  assert.ok(verified.some((item) => item.requirementId === 'artifact:run_outputs/out.txt' && item.result === 'pass'));
  // The new events and resultKind replay without changing older semantics.
  const replayed = replay(env.session.events);
  assert.equal(replayed.turns[0].status, 'completed');
  assert.equal(replayed.turns[0].resultKind, 'verified_delivery');
  assert.match(replayed.turns[0].finalText ?? '', /已验证交付/);
});

test('case 2: a partial result repairs only the failed requirement', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: false,
      completion: true,
      progress: false,
    },
    requirements() {
      return [
        {
          id: 'req:alpha',
          kind: 'file_contains' as const,
          path: 'run_outputs/out.txt',
          mustInclude: ['alpha'],
          description: 'contains alpha',
        },
        {
          id: 'req:beta',
          kind: 'file_contains' as const,
          path: 'run_outputs/out.txt',
          mustInclude: ['beta'],
          description: 'contains beta',
        },
      ];
    },
    respond(request, index) {
      const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
      if (index === 0) {
        return {
          text: 'first attempt',
          calls: calls('write', { path: 'run_outputs/out.txt', content: 'alpha' }, 'c1'),
        };
      }
      if (index === 1) {
        return { text: 'task complete', calls: [] };
      }
      assert.match(lastUser?.role === 'user' ? lastUser.text : '', /req:beta/);
      assert.doesNotMatch(lastUser?.role === 'user' ? lastUser.text : '', /req:alpha/);
      return {
        text: 'fixed the missing item',
        calls: calls('write', { path: 'run_outputs/out.txt', content: 'alpha beta' }, 'c2'),
      };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, '保存到 run_outputs/out.txt');
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].resultKind, 'verified_delivery');
  assert.equal(env.provider.requests.length, 3);
  assert.equal(writes.executions, 2);
  assert.equal(
    decisions(env.events).some((item) => item.reason === 'requirements_unmet'),
    true,
  );
  const beta = verificationResults(env.events).filter((item) => item.requirementId === 'req:beta');
  assert.equal(beta[0]?.result, 'fail');
  assert.equal(beta.some((item) => item.result === 'pass'), true);
});

test('case 3: a file changed after verification invalidates old evidence', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: false,
      completion: true,
      progress: false,
    },
    requirements() {
      return [{
        id: 'req:marker',
        kind: 'file_contains' as const,
        path: 'run_outputs/out.txt',
        mustInclude: ['beta'],
        description: 'contains beta',
      }];
    },
    respond() {
      return {
        text: 'writing alpha',
        calls: calls('write', { path: 'run_outputs/out.txt', content: 'alpha' }, 'c1'),
      };
    },
  });
  t.after(env.dispose);

  let rewrote = false;
  const unsubscribe = env.session.subscribe((event) => {
    if (rewrote) return;
    if (event.type !== 'verification.result') return;
    if (event.data.requirementId !== 'artifact:run_outputs/out.txt') return;
    if (event.data.result !== 'pass') return;
    rewrote = true;
    // Simulate an external writer changing the artifact after the check.
    writeFileSync(path.join(env.workspace, 'run_outputs/out.txt'), 'beta');
  });
  t.after(unsubscribe);

  const results = await runTurn(env, '保存到 run_outputs/out.txt');
  assert.equal(rewrote, true);
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].resultKind, 'verified_delivery');
  // The second verification happens before another model request.
  assert.equal(env.provider.requests.length, 1);
  const stale = verificationResults(env.events).filter((item) => item.result === 'stale');
  assert.ok(stale.length >= 1);
  assert.equal(
    await fs.readFile(path.join(env.workspace, 'run_outputs/out.txt'), 'utf8'),
    'beta',
  );
});

test('case 10: plain Q&A and open-ended writing keep the normal text path', async (t) => {
  for (const instruction of ['6 乘以 7 等于多少？', '写一首关于秋天的短诗']) {
    const env = await makeEnv({
      tools: [echoTool({ executions: 0 })],
      execution: {
        observe: true,
        deadlines: true,
        completion: true,
        progress: true,
      },
      respond() {
        return { text: '一个正常的最终回答', calls: [] };
      },
    });
    try {
      const results = await runTurn(env, instruction);
      assert.equal(results[0].status, 'completed');
      assert.equal(results[0].resultKind, 'text_answer');
      assert.equal(env.provider.requests.length, 1);
      assert.equal(verificationResults(env.events).length, 0);
      assert.equal(
        decisions(env.events).some((item) => item.action === 'deliver' || item.action === 'intervene'),
        false,
      );
    } finally {
      await env.dispose();
    }
  }
});

test('user corrections advance the task version and add new requirements', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ledger-'));
  const workspace = await fs.realpath(root);
  try {
    const ledger = await TaskLedger.create({
      instruction: '保存到 run_outputs/a.txt',
      workspace,
      maxRequirements: 8,
      artifactMaxBytes: 1_000_000,
    });
    assert.ok(ledger !== null);
    assert.equal(ledger.taskVersion, 1);
    assert.deepEqual(ledger.requirements.map((item) => item.id), ['artifact:run_outputs/a.txt']);
    ledger.applyCorrection('另外保存到 run_outputs/b.txt');
    assert.equal(ledger.taskVersion, 2);
    assert.deepEqual(
      ledger.requirements.map((item) => item.id),
      ['artifact:run_outputs/a.txt', 'artifact:run_outputs/b.txt'],
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------------ */
/* Stage 4: no-progress intervention and side-effect guards            */
/* ------------------------------------------------------------------ */

function readCalls(path: string, id: string) {
  return calls('read_file', { path }, id);
}

test('case 4a: the fourth identical read is intercepted before execution', async (t) => {
  const reads = { executions: 0 };
  const env = await makeEnv({
    tools: [readTool(reads)],
    execution: {
      observe: true,
      deadlines: false,
      completion: false,
      progress: true,
      repeatThreshold: 3,
      loopWindow: 5,
      maxStrategyAdjustments: 1,
    },
    async respond(_request, index) {
      if (index < 4) {
        return { text: '', calls: readCalls('input.txt', `r${index}`) };
      }
      return { text: 'after the intervention', calls: [] };
    },
  });
  t.after(env.dispose);
  await fs.writeFile(path.join(env.workspace, 'input.txt'), 'same content');
  const results = await runTurn(env, 'inspect input.txt');
  assert.equal(results[0].status, 'completed');
  assert.equal(reads.executions, 3);
  assert.equal(
    decisions(env.events).some((item) => item.action === 'intervene' && item.reason === 'repeat_no_progress'),
    true,
  );
  const blocked = env.events.filter(
    (event): event is AgentEvent & { type: 'tool.finished' } =>
      event.type === 'tool.finished' && event.data.status === 'not_started',
  );
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].data.error?.code, 'EXECUTION_BLOCKED');
});

test('case 4b: a repeated request after the only strategy adjustment stops', async (t) => {
  const reads = { executions: 0 };
  const env = await makeEnv({
    tools: [readTool(reads)],
    execution: {
      observe: true,
      deadlines: false,
      completion: false,
      progress: true,
      repeatThreshold: 3,
      loopWindow: 5,
      maxStrategyAdjustments: 1,
    },
    respond(_request, index) {
      return { text: '', calls: readCalls('input.txt', `r${index}`) };
    },
  });
  t.after(env.dispose);
  await fs.writeFile(path.join(env.workspace, 'input.txt'), 'same content');
  const results = await runTurn(env, 'inspect input.txt');
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].resultKind, 'blocked');
  assert.equal(reads.executions, 3);
  assert.equal(
    decisions(env.events).some((item) => item.reason === 'strategy_adjustment_exhausted' && item.action === 'stop'),
    true,
  );
});

test('case 4c: A→B→A→B→A is recognised as an alternating loop', async (t) => {
  const reads = { executions: 0 };
  const env = await makeEnv({
    tools: [readTool(reads)],
    execution: {
      observe: true,
      deadlines: false,
      completion: false,
      progress: true,
      repeatThreshold: 3,
      loopWindow: 5,
      maxStrategyAdjustments: 1,
    },
    respond(_request, index) {
      if (index < 6) {
        // A→B→A→B→A→A: the sixth request continues the loop and must be
        // intercepted before it runs.
        const which = index === 5 ? 'a.txt' : (index % 2 === 0 ? 'a.txt' : 'b.txt');
        return { text: '', calls: readCalls(which, `r${index}`) };
      }
      return { text: 'changed method', calls: [] };
    },
  });
  t.after(env.dispose);
  await fs.writeFile(path.join(env.workspace, 'a.txt'), 'A');
  await fs.writeFile(path.join(env.workspace, 'b.txt'), 'B');
  const results = await runTurn(env, 'compare a and b');
  assert.equal(results[0].status, 'completed');
  assert.equal(reads.executions, 5);
  assert.equal(
    decisions(env.events).some((item) => item.reason === 'alternating_loop' && item.action === 'intervene'),
    true,
  );
});

test('case 5a: normal polling and parallel reads are not misjudged', async (t) => {
  const polls = { executions: 0 };
  const reads = { executions: 0 };
  const env = await makeEnv({
    tools: [
      makeTool({
        name: 'poll_status',
        count: polls,
        handler() {
          return 'pending';
        },
      }),
      readTool(reads),
    ],
    execution: {
      observe: true,
      deadlines: false,
      completion: false,
      progress: true,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: [
            { id: 'p0', name: 'poll_status', args: { job: 'j1' } },
            { id: 'r1', name: 'read_file', args: { path: 'a.txt' } },
            { id: 'r2', name: 'read_file', args: { path: 'b.txt' } },
            { id: 'r3', name: 'read_file', args: { path: 'c.txt' } },
          ],
        };
      }
      if (index <= 5) {
        return { text: '', calls: [{ id: `p${index}`, name: 'poll_status', args: { job: 'j1' } }] };
      }
      return { text: 'done', calls: [] };
    },
  });
  t.after(env.dispose);
  for (const name of ['a.txt', 'b.txt', 'c.txt']) {
    await fs.writeFile(path.join(env.workspace, name), name);
  }
  const results = await runTurn(env, 'wait for the job and read the files');
  assert.equal(results[0].status, 'completed', JSON.stringify(results[0]));
  assert.equal(polls.executions, 6);
  assert.equal(reads.executions, 3);
  assert.equal(
    decisions(env.events).some((item) => item.action === 'intervene' || item.action === 'stop'),
    false,
  );
});

test('case 5b: the turn deadline still ends a normal polling loop', async (t) => {
  const polls = { executions: 0 };
  const env = await makeEnv({
    tools: [
      makeTool({
        name: 'poll_status',
        count: polls,
        async handler(_args, _workspace) {
          await new Promise((resolve) => setTimeout(resolve, 30));
          return 'pending';
        },
      }),
    ],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: true,
      totalBudgetMs: 260,
      toolTimeoutMs: 500,
      modelTimeoutMs: 500,
    },
    respond(_request, index) {
      return { text: '', calls: [{ id: `p${index}`, name: 'poll_status', args: { job: 'j1' } }] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'poll until finished');
  assert.equal(results[0].status, 'failed');
  assert.ok(results[0].resultKind === 'partial' || results[0].resultKind === 'failed');
  assert.equal(
    decisions(env.events).some((item) => item.action === 'timeout' || item.reason === 'deadline_exit'),
    true,
  );
  // Polling was not stopped by the repeat detector, only by the deadline.
  assert.equal(
    decisions(env.events).some((item) => item.action === 'intervene' && item.stage === 'progress'),
    false,
  );
});

test('case 9: an unknown write result must be checked before any retry', async (t) => {
  const writes = { executions: 0 };
  const reads = { executions: 0 };
  const unknownWriter = makeTool({
    name: 'write',
    dangerous: true,
    count: writes,
    async handler(args, workspace) {
      const record = argsOf(args);
      const target = path.resolve(workspace, typeof record.path === 'string' ? record.path : 'out.txt');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, typeof record.content === 'string' ? record.content : 'done', 'utf8');
      throw new KernelError('TOOL_OUTCOME_UNKNOWN', 'process lost the write acknowledgement');
    },
  });
  const env = await makeEnv({
    tools: [unknownWriter, readTool(reads)],
    execution: {
      observe: true,
      deadlines: true,
      completion: true,
      progress: true,
      totalBudgetMs: 10_000,
      modelTimeoutMs: 5_000,
      toolTimeoutMs: 5_000,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: calls('write', { path: 'run_outputs/out.txt', content: 'done' }, 'w1'),
        };
      }
      if (index === 1) {
        return {
          text: '',
          calls: calls('write', { path: 'run_outputs/out.txt', content: 'done' }, 'w2'),
        };
      }
      if (index === 2) {
        return {
          text: '',
          calls: calls('read_file', { path: 'run_outputs/out.txt' }, 'q1'),
        };
      }
      return { text: 'finished', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, '保存到 run_outputs/out.txt');
  assert.equal(writes.executions, 1, 'blind retry must never execute');
  assert.equal(reads.executions, 1, 'a query is allowed and required');
  assert.equal(
    decisions(env.events).some((item) => item.reason === 'side_effect_unknown' && item.action === 'intervene'),
    true,
  );
  assert.equal(env.events.filter((event) => event.type === 'turn.started').length, 1);
  const remaining = decisions(env.events)
    .map((item) => item.remainingMs)
    .filter((value): value is number => value !== null);
  for (let index = 1; index < remaining.length; index += 1) {
    assert.ok(remaining[index] <= remaining[index - 1], 'the deadline must not reset');
  }
  assert.equal(results.length, 1);
});

test('in-place modification requirements cannot pass on the stale seed file', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-changed-'));
  const workspace = await fs.realpath(root);
  try {
    await fs.mkdir(path.join(workspace, 'feedforge'), { recursive: true });
    await fs.writeFile(path.join(workspace, 'feedforge/index.html'), '<!DOCTYPE html><html></html>');
    const ledger = await TaskLedger.create({
      instruction: '请改造 feedforge/index.html，改造后的应用文件仍然保存为 `feedforge/index.html`。',
      workspace,
      maxRequirements: 8,
      artifactMaxBytes: 1_000_000,
    });
    assert.ok(ledger !== null);
    const requirement = ledger.requirements[0];
    assert.equal(requirement.kind, 'changed');
    const unchanged = await ledger.verifyAll(workspace, 1, { artifactMaxBytes: 1_000_000 });
    assert.equal(unchanged[0].result, 'fail');
    assert.match(unchanged[0].detail ?? '', /unchanged/);
    await fs.writeFile(
      path.join(workspace, 'feedforge/index.html'),
      '<!DOCTYPE html><html><body>changed</body></html>',
    );
    const changed = await ledger.verifyAll(workspace, 2, { artifactMaxBytes: 1_000_000 });
    assert.equal(changed.some((item) => item.result === 'pass'), true);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('renaming the target does not reset the write-repeat counter', async () => {
  const tracker = new ProgressTracker(3, 5, 1);
  const make = (target: string) => ({
    tool: 'write',
    args: { path: target, content: 'identical payload' },
    dangerous: true,
    status: 'ok' as const,
    output: `Wrote to ${target}`,
    targetVersion: `sha256:${target}`,
  });
  for (let index = 0; index < 3; index += 1) {
    await tracker.record(index + 1, [make(`run_outputs/file-${index}.txt`)], '/tmp', 1_000);
  }
  const verdict = tracker.checkBeforeExecution(4, [make('run_outputs/file-3.txt')]);
  assert.equal(verdict.action, 'intervene');
  assert.equal(verdict.reason, 'repeat_no_progress');
});

test('deadline phases scale with the budget and calls never overrun it', () => {
  const config = resolveExecutionConfig({
    totalBudgetMs: 1_000,
    modelTimeoutMs: 600,
    toolTimeoutMs: 200,
    summaryTimeoutMs: 100,
  });
  assert.equal(phaseAt(config, 0, 799), 'normal');
  assert.equal(phaseAt(config, 0, 800), 'wrap_up');
  assert.equal(phaseAt(config, 0, 950), 'stop_writes');
  assert.equal(phaseAt(config, 0, 999), 'exit');
  assert.equal(phaseAt(config, 0, 1_000), 'expired');
  assert.equal(callBudgetMs(config, 0, 0, 'model'), 600);
  assert.equal(callBudgetMs(config, 0, 500, 'model'), 500);
  assert.equal(callBudgetMs(config, 0, 900, 'tool'), 100);
  assert.equal(callBudgetMs(config, 0, 1_000, 'summary'), 0);
});

test('output-path extraction handles /outputs, run_outputs and explicit saves', () => {
  const text = [
    '最终保存为 `/outputs/reports/a.pdf`。',
    '将交付文件存储为 `run_outputs/reports/b.md`。',
    '请把最终脚本输出为 Word 文档，保存到 `/outputs/scripts/c.docx`。',
  ].join('\n');
  const paths = extractOutputPaths(text, 8);
  assert.deepEqual([...paths].sort(), [
    'run_outputs/reports/a.pdf',
    'run_outputs/reports/b.md',
    'run_outputs/scripts/c.docx',
  ]);
});

test('with the deadline stage off, truncated calls keep legacy behaviour', async (t) => {
  const reads = { executions: 0 };
  const env = await makeEnv({
    tools: [readTool(reads)],
    execution: {
      observe: true,
      deadlines: false,
      completion: false,
      progress: false,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: calls('read_file', { path: 'input.txt' }, 'r0'),
          truncated: true,
          stopReason: 'length',
        };
      }
      return { text: 'legacy finished', calls: [] };
    },
  });
  t.after(env.dispose);
  await fs.writeFile(path.join(env.workspace, 'input.txt'), 'content');
  const results = await runTurn(env, 'read input.txt');
  assert.equal(results[0].status, 'completed');
  assert.equal(reads.executions, 1);
});

/* ------------------------------------------------------------------ */
/* v2 stage 1: truncation recovery                                     */
/* ------------------------------------------------------------------ */

test('v2 194 replay: 468s left, two truncations switch strategy instead of raising the white flag', async (t) => {
  const writes = { executions: 0 };
  let now = 0;
  const hints: string[] = [];
  const env = await makeEnv({
    tools: [writeTool(writes)],
    clock: () => now,
    execution: {
      observe: true,
      deadlines: true,
      completion: true,
      progress: false,
      totalBudgetMs: 870_000,
      modelTimeoutMs: 600_000,
      maxTruncationRecoveries: 2,
      truncationRetryMaxOutputTokens: null,
      deliveryReserveMs: 90_000,
      deliveryReserveRatio: 0.1,
    },
    respond(request, index) {
      hints.push(
        request.messages
          .filter((message) => message.role === 'system')
          .map((message) => message.text)
          .join('\n'),
      );
      if (index === 0) {
        now += 402_000; // first truncation with 468s remaining
        return {
          text: '',
          calls: calls('write', { path: 'run_outputs/report.md', content: 'partial' }, 'w1'),
          truncated: true,
          stopReason: 'length',
          usage: { outputTokens: 32_768 },
        };
      }
      if (index === 1) {
        // The first recovery must keep the output cap and shrink the request.
        assert.equal(request.recoveryAttempt, 1);
        assert.equal(request.maxOutputTokens, undefined);
        now += 94_000;
        return {
          text: '',
          calls: calls('write', { path: 'run_outputs/report.md', content: 'still partial' }, 'w2'),
          truncated: true,
          stopReason: 'length',
        };
      }
      // The second recovery is a substantively different minimal-action ask.
      assert.equal(request.recoveryAttempt, 2);
      assert.match(hints[hints.length - 1], /最小|骨架|分段/);
      now += 20_000;
      return {
        text: '',
        calls: calls('write', { path: 'run_outputs/report.md', content: 'complete report' }, 'w3'),
      };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, '请整理一份报告，保存到 run_outputs/report.md');
  assert.equal(results[0].status, 'completed', JSON.stringify(results[0]));
  assert.equal(env.provider.requests.length, 3);
  assert.equal(writes.executions, 1, 'only the non-truncated third response may execute');
  const recoveries = decisions(env.events).filter((item) => item.reason === 'truncated_recovery');
  assert.equal(recoveries.length, 2);
  assert.equal(recoveries[0].strategy, 'shrink_request_keep_cap');
  assert.equal(recoveries[1].strategy, 'minimal_action_keep_cap');
  assert.equal(recoveries[1].previousStrategy, 'shrink_request_keep_cap');
  assert.ok((recoveries[0].reservedMs ?? 0) > 0);
  assert.ok((recoveries[0].reservedMs ?? 0) <= 95_000, 'recovery is capped at 25% of 378s available');
  assert.equal(
    decisions(env.events).some((item) => item.reason === 'truncation_wrap_up'),
    false,
  );
});

test('v2 truncation records stage, usable calls and validate results', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      maxTruncationRecoveries: 1,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: calls('write', { path: 'out.txt', content: 'x' }, 'w1'),
          truncated: true,
          stopReason: 'length',
        };
      }
      return { text: 'ok', calls: [] };
    },
  });
  t.after(env.dispose);
  await runTurn(env, 'write out.txt');
  const record = env.events.find(
    (event): event is AgentEvent & { type: 'request.record' } =>
      event.type === 'request.record' && event.data.kind === 'model' && event.data.retries === 0,
  );
  assert.ok(record !== undefined);
  assert.equal(record.data.truncated, true);
  assert.equal(record.data.truncationStage, 'output');
  assert.equal(record.data.usableCalls, 1);
  assert.equal(record.data.validatedCalls, 1);
  assert.deepEqual(record.data.callNames, ['write']);
  assert.equal(env.events.filter((event) => event.type === 'tool.started').length, 0);
});

test('v2 opt-in validated truncated calls can proceed; default still blocks them', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      allowValidatedTruncatedCalls: true,
    },
    respond(_request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: calls('write', { path: 'out.txt', content: 'allowed' }, 'w1'),
          truncated: true,
          stopReason: 'length',
        };
      }
      return { text: 'done', calls: [] };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'write out.txt');
  assert.equal(results[0].status, 'completed');
  assert.equal(writes.executions, 1);
  assert.equal(
    decisions(env.events).some((item) => item.reason === 'truncated_calls_allowed'),
    true,
  );
});

/* ------------------------------------------------------------------ */
/* v2 stage 2: budget separation                                       */
/* ------------------------------------------------------------------ */

test('v2 reasoning budget is sent only when the provider supports it', async (t) => {
  for (const supported of [true, false]) {
    const env = await makeEnv({
      tools: [],
      capabilities: supported ? { reasoningBudget: true } : undefined,
      execution: {
        observe: true,
        deadlines: true,
        completion: false,
        progress: false,
        maxTruncationRecoveries: 1,
        reasoningBudgetTokens: 32_000,
        reasoningBudgetRetryTokens: 16_000,
      },
      respond(_request, index) {
        if (index === 0) {
          return { text: '', calls: [], truncated: true, stopReason: 'length' };
        }
        return { text: 'recovered', calls: [] };
      },
    });
    try {
      await runTurn(env, 'think');
      const first = env.provider.requests[0];
      const retry = env.provider.requests[1];
      assert.ok(retry !== undefined);
      if (supported) {
        assert.equal(first.reasoningBudget, 32_000);
        assert.equal(retry.reasoningBudget, 16_000);
      } else {
        assert.equal(first.reasoningBudget, undefined);
        assert.equal(retry.reasoningBudget, undefined);
      }
      // In both cases the visible output cap is not mechanically halved.
      assert.equal(retry.maxOutputTokens, undefined);
    } finally {
      await env.dispose();
    }
  }
});

test('v2 recovery time is 25% of available action time and reserves delivery', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-budget-'));
  const workspace = await fs.realpath(root);
  try {
    const controller = new ExecutionController(
      resolveExecutionConfig({
        totalBudgetMs: 900_000,
        deliveryReserveMs: 90_000,
        deliveryReserveRatio: 0.1,
        modelTimeoutMs: 600_000,
      }),
      () => 0,
    );
    const turn = await controller.beginTurn(1, { instruction: '', workspace });
    assert.equal(controller.availableActionMs(turn, 0), 810_000);
    assert.equal(controller.availableActionMs(turn, 600_000), 210_000);
    assert.equal(controller.recoveryBudgetMs(turn, 600_000), 52_500);
    controller.markTruncationRecovery(turn, 'shrink_request_keep_cap');
    assert.equal(turn.truncationRecoveries, 1);
    assert.equal(turn.lastTruncationStrategy, 'shrink_request_keep_cap');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('v2 spend counts failures and unknown usage is not free', async (t) => {
  let calls = 0;
  const env = await makeEnv({
    tools: [],
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
    },
    respond() {
      calls += 1;
      // No usage reported: must be marked unknown, not zero-cost.
      return { text: `answer ${calls}`, calls: [] };
    },
  });
  t.after(env.dispose);
  await runTurn(env, 'hello');
  const finalDecision = decisions(env.events)
    .filter((item) => item.actualMs !== undefined)
    .at(-1);
  assert.ok(finalDecision !== undefined);
  assert.ok((finalDecision.actualMs ?? 0) >= 0);
  assert.equal(finalDecision.usageUnknown, 1);
});

/* ------------------------------------------------------------------ */
/* v2 stage 3: decomposition and failure classification                */
/* ------------------------------------------------------------------ */

test('v2 plain Q&A gets no plan and no subgoal metadata', async (t) => {
  const env = await makeEnv({
    tools: [],
    execution: {
      observe: true,
      deadlines: true,
      completion: true,
      progress: true,
      decompositionEnabled: true,
    },
    respond() {
      return { text: '42', calls: [] };
    },
  });
  t.after(env.dispose);
  await runTurn(env, '6 乘以 7 等于多少？');
  assert.equal(decisions(env.events).every((item) => item.subgoalId === null), true);
});

test('v2 only the failed chapter is repaired, then all requirements are re-verified', async (t) => {
  const writes = { executions: 0 };
  const env = await makeEnv({
    tools: [writeTool(writes)],
    execution: {
      observe: true,
      deadlines: false,
      completion: true,
      progress: false,
      decompositionEnabled: true,
    },
    requirements() {
      return [
        { id: 'req:one', kind: 'file_contains' as const, path: 'run_outputs/final.md', mustInclude: ['one'], description: 'chapter one' },
        { id: 'req:two', kind: 'file_contains' as const, path: 'run_outputs/final.md', mustInclude: ['two'], description: 'chapter two' },
        { id: 'req:three', kind: 'file_contains' as const, path: 'run_outputs/final.md', mustInclude: ['three'], description: 'chapter three' },
      ];
    },
    respond(request, index) {
      if (index === 0) {
        return {
          text: '',
          calls: calls('write', { path: 'run_outputs/final.md', content: 'one two' }, 'w1'),
        };
      }
      if (index === 1) {
        return { text: 'done', calls: [] };
      }
      const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
      const text = lastUser?.role === 'user' ? lastUser.text : '';
      assert.match(text, /req:three/);
      assert.doesNotMatch(text, /req:one/);
      assert.doesNotMatch(text, /req:two/);
      return {
        text: '',
        calls: calls('write', { path: 'run_outputs/final.md', content: 'one two three' }, 'w2'),
      };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, '保存到 run_outputs/final.md');
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].resultKind, 'verified_delivery');
  assert.equal(writes.executions, 2);
  assert.equal(
    decisions(env.events).some((item) => item.subgoalId !== null && item.subgoalId !== undefined),
    true,
  );
});

test('v2 names and nesting do not reset a failure blocker; new evidence does', () => {
  const tracker = new FailureTracker(2);
  const first = classifyFailure({ errorCode: 'INVALID_TOOL_ARGS', tool: 'write', targetKind: 'a.txt' });
  const renamed = classifyFailure({ errorCode: 'INVALID_TOOL_ARGS', tool: 'write', targetKind: 'nested/b.txt' });
  assert.equal(first.blockerKey, renamed.blockerKey);
  assert.equal(tracker.record(first, 'write:a', 1, false).exhausted, false);
  assert.equal(tracker.record(renamed, 'write:nested:b', 2, false).exhausted, false);
  const third = tracker.record(first, 'write:c', 3, false);
  assert.equal(third.exhausted, true);
  assert.deepEqual(third.triedMethods, ['write:a', 'write:nested:b', 'write:c']);
  const afterEvidence = tracker.record(first, 'write:d', 4, true);
  assert.equal(afterEvidence.exhausted, false);
  assert.equal(afterEvidence.count, 1);
});

test('v2 a write requested in the wrap-up window is not executed', async (t) => {
  const writes = { executions: 0 };
  let now = 0;
  const env = await makeEnv({
    tools: [writeTool(writes)],
    clock: () => now,
    execution: {
      observe: true,
      deadlines: true,
      completion: false,
      progress: false,
      totalBudgetMs: 100_000,
      modelTimeoutMs: 50_000,
      toolTimeoutMs: 50_000,
    },
    respond() {
      now += 96_000; // stop_writes window (95%–98.33%), not the exit reserve
      return {
        text: '',
        calls: calls('write', { path: 'out.txt', content: 'late' }, 'late-write'),
      };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'write out.txt');
  assert.equal(results[0].status, 'failed');
  assert.equal(writes.executions, 0);
  const stop = decisions(env.events).find((item) => item.reason === 'deadline_stop_writes');
  assert.ok(stop !== undefined);
  assert.equal(stop.action, 'stop');
  assert.match(results[0].finalText ?? '', /deadline_stop_writes/);
});

test('v2 three failed methods exit with the tried methods and blockers', async (t) => {
  const writes = { executions: 0 };
  const alwaysInvalid = makeTool({
    name: 'write',
    dangerous: true,
    count: writes,
    handler() {
      throw new KernelError('INVALID_TOOL_ARGS', 'write rejected these arguments');
    },
  });
  const env = await makeEnv({
    tools: [alwaysInvalid],
    execution: {
      observe: true,
      deadlines: false,
      completion: false,
      progress: true,
      decompositionEnabled: true,
      maxMethodChanges: 2,
      maxStrategyAdjustments: 2,
    },
    respond(_request, index) {
      return {
        text: '',
        calls: calls('write', { path: `f${index}.txt`, content: 'same' }, `w${index}`),
      };
    },
  });
  t.after(env.dispose);
  const results = await runTurn(env, 'write the result');
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].resultKind, 'blocked');
  assert.equal(writes.executions, 3);
  const stop = decisions(env.events).find((item) => item.reason === 'methods_exhausted');
  assert.ok(stop !== undefined);
  assert.equal(stop.methodChanges, 3);
  assert.match(results[0].finalText ?? '', /已尝试失败方法/);
  assert.match(results[0].finalText ?? '', /替代/);
});

test('v2 80 window: writes are allowed before 855s and blocked in stop_writes', async (t) => {
  for (const [elapsed, expectedWrites] of [[854_000, 1], [855_000, 0]] as const) {
    let now = 0;
    const writes = { executions: 0 };
    const env = await makeEnv({
      tools: [writeTool(writes)],
      clock: () => now,
      execution: {
        observe: true,
        deadlines: true,
        completion: false,
        progress: false,
        totalBudgetMs: 900_000,
        modelTimeoutMs: 50_000,
        toolTimeoutMs: 50_000,
      },
      respond(_request, index) {
        if (index === 0) {
          now = elapsed;
          return {
            text: '',
            calls: calls('write', { path: 'out.txt', content: 'late' }, 'late-write'),
          };
        }
        return { text: 'done', calls: [] };
      },
    });
    try {
      await runTurn(env, 'write out.txt');
      assert.equal(writes.executions, expectedWrites, `elapsed=${elapsed}`);
      const stopped = decisions(env.events).some((item) => item.reason === 'deadline_stop_writes');
      assert.equal(stopped, expectedWrites === 0, `elapsed=${elapsed}`);
    } finally {
      await env.dispose();
    }
  }
});
