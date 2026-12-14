import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import type {
  AgentEvent,
  CancelCause,
  Hooks,
  JsonValue,
  ModelRequest,
  ModelResponse,
  PermissionRule,
  Provider,
  Tool,
  TurnResult,
} from '../src/types.ts';
import { KernelError, failureOf } from '../src/types.ts';
import { JsonlEventLog } from '../src/event-log.ts';
import {
  DEFAULT_MAX_PARALLEL_TOOL_CALLS,
  DEFAULT_READ_FILE_MAX_BYTES,
  Session,
  replay,
  resolveLimits,
} from '../src/session.ts';
import { createAgent, type AgentImpl, type AgentOptions } from '../src/agent.ts';
import { FakeProvider } from '../src/providers/fake.ts';
import { DEFAULT_SYSTEM_PROMPT } from '../src/context/system-prompt.ts';
import { createEchoTool } from '../src/tools/echo.ts';
import { createReadFileTool } from '../src/tools/read_file.ts';
import { createMountDirectoryTool } from '../src/tools/mount_directory.ts';
import {
  ToolRegistryImpl,
  createRegistry,
  loadToolDescription,
} from '../src/tools/registry.ts';
import {
  loadPermissionConfig,
  parsePermissionConfig,
} from '../src/permissions.ts';

const NODE = '/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node';
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'src', 'cli.ts');

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
  readonly reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolveFn: (value: T | PromiseLike<T>) => void = () => undefined;
  let rejectFn: (reason?: unknown) => void = () => undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function plain<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value));
}

async function tempDir(prefix = 'bjm-agent-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function canonical(dir: string): Promise<string> {
  return fs.realpath(dir);
}

async function waitForEvent(
  session: Session,
  predicate: (event: AgentEvent) => boolean,
  label = 'event',
  timeoutMs = 15000,
): Promise<AgentEvent> {
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = session.subscribe((event) => {
      if (!predicate(event)) return;
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
      resolve(event);
    });
    timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`timed out waiting for ${label}`));
    }, timeoutMs);
  });
}

async function waitForEventWhere<T extends AgentEvent>(
  session: Session,
  predicate: (event: AgentEvent) => event is T,
  label = 'event',
): Promise<T> {
  return (await waitForEvent(session, predicate, label)) as T;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function eventsOfType(events: readonly AgentEvent[], type: AgentEvent['type']): AgentEvent[] {
  return events.filter((event) => event.type === type);
}

async function rejectsWithCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof KernelError, `expected KernelError ${code}`);
    assert.equal(error.code, code);
    return;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function readLogEvents(logPath: string): Promise<{
  readonly events: readonly AgentEvent[];
  readonly committedBytes: number;
  readonly truncatedBytes: number;
}> {
  const log = new JsonlEventLog(logPath);
  await log.openExisting({ readOnly: true });
  try {
    return await log.read();
  } finally {
    await log.close();
  }
}

async function waitGate(gate: Promise<void>, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new KernelError('PROVIDER_CANCELED', 'aborted before wait');
  await new Promise<void>((resolve, reject) => {
    const onAbort = (): void => reject(new KernelError('PROVIDER_CANCELED', 'aborted while waiting'));
    signal.addEventListener('abort', onAbort, { once: true });
    gate.then(
      () => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function abortableForever(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(new KernelError('PROVIDER_CANCELED', 'aborted'));
      return;
    }
    signal.addEventListener(
      'abort',
      () => reject(new KernelError('PROVIDER_CANCELED', 'aborted')),
      { once: true },
    );
  });
}

function simpleTool(
  name: string,
  output: string,
  options: { readonly dangerous?: boolean; readonly description?: string } = {},
): Tool {
  return {
    name,
    description: options.description ?? `${name} test tool`,
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: true,
    },
    dangerous: options.dangerous ?? false,
    validate(): void {
      // Accepts an empty object in these tests.
    },
    async execute(): Promise<string> {
      return output;
    },
  };
}

function countedTool(tool: Tool, counter: { executions: number }): Tool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    dangerous: tool.dangerous,
    validate(args: JsonValue): void {
      tool.validate(args);
    },
    async execute(args: JsonValue, context): Promise<string> {
      counter.executions += 1;
      return tool.execute(args, context);
    },
  };
}

interface TestProviderOptions {
  readonly respond: (request: ModelRequest, index: number) => Promise<ModelResponse> | ModelResponse;
}

class TestProvider implements Provider {
  readonly id: string;
  readonly requests: ModelRequest[] = [];
  readonly #respond: TestProviderOptions['respond'];

  constructor(respond: TestProviderOptions['respond'], id = 'test-provider') {
    this.#respond = respond;
    this.id = id;
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    const index = this.requests.length;
    this.requests.push(request);
    return Promise.resolve().then(() => this.#respond(request, index));
  }
}

class CountingProvider implements Provider {
  readonly id = 'counting-provider';
  calls = 0;
  readonly inner: Provider;

  constructor(inner: Provider) {
    this.inner = inner;
  }

  generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    return this.inner.generate(request);
  }
}

interface EnvOptions {
  readonly limits?: {
    readonly maxSteps?: number;
    readonly maxParallelToolCalls?: number;
    readonly readFileMaxBytes?: number;
  };
  readonly permissionRules?: readonly PermissionRule[];
  readonly tools?: readonly Tool[];
  readonly provider?: Provider;
  readonly hooks?: Hooks;
  readonly countBuiltins?: boolean;
  readonly onModelDelta?: (info: {
    readonly turn: number;
    readonly step: number;
    readonly text: string;
  }) => void;
  readonly systemPrompt?: string;
  readonly execution?: AgentOptions['execution'];
}

interface TestEnv {
  readonly root: string;
  readonly workspace: string;
  readonly logPath: string;
  readonly log: JsonlEventLog;
  readonly session: Session;
  readonly registry: ToolRegistryImpl;
  readonly agent: AgentImpl;
  readonly provider: Provider;
  readonly events: AgentEvent[];
  readonly counts: { echo: number; readFile: number };
  readonly unsubscribe: () => void;
}

async function makeEnv(options: EnvOptions = {}): Promise<TestEnv> {
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'hello.txt'), 'Hello LuLuClaw');
  const workspace = await canonical(root);
  const logPath = path.join(root, 'session.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    ...(options.limits === undefined ? {} : { limits: options.limits }),
    permissionRules: options.permissionRules ?? [],
  });
  const events: AgentEvent[] = [];
  const unsubscribe = session.subscribe((event) => events.push(event));
  const counts = { echo: 0, readFile: 0 };
  const echo = await createEchoTool();
  const readFile = await createReadFileTool();
  const tools: Tool[] = [
    options.countBuiltins === false ? echo : countedTool(echo, { get executions() { return counts.echo; }, set executions(value: number) { counts.echo = value; } }),
    options.countBuiltins === false ? readFile : countedTool(readFile, { get executions() { return counts.readFile; }, set executions(value: number) { counts.readFile = value; } }),
  ];
  if (options.tools !== undefined) tools.push(...options.tools);
  const registry = createRegistry(tools);
  const provider = options.provider ?? new FakeProvider();
  const agent = createAgent({
    session,
    provider,
    registry,
    ...(options.hooks === undefined ? {} : { hooks: options.hooks }),
    ...(options.onModelDelta === undefined ? {} : { onModelDelta: options.onModelDelta }),
    ...(options.systemPrompt === undefined ? {} : { systemPrompt: options.systemPrompt }),
    ...(options.execution === undefined ? {} : { execution: options.execution }),
  });
  return {
    root,
    workspace,
    logPath,
    log,
    session,
    registry,
    agent,
    provider,
    events,
    counts,
    unsubscribe,
  };
}

async function disposeEnv(env: TestEnv): Promise<void> {
  env.unsubscribe();
  await env.session.close().catch(() => undefined);
  await fs.rm(env.root, { recursive: true, force: true }).catch(() => undefined);
}

async function finish(t: {
  after: (fn: () => Promise<void> | void) => void;
}, env: TestEnv): Promise<void> {
  t.after(async () => {
    await disposeEnv(env);
  });
}

/* ------------------------------------------------------------------ */
/* A01 - one complete turn                                             */
/* ------------------------------------------------------------------ */

test('A01 one turn runs through fake + echo and replay matches live state', async (t) => {
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
    countBuiltins: true,
  });
  await finish(t, env);

  const inputId = await env.agent.enqueue('你好', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results.length, 1);
  assert.equal(results[0].turn, 1);
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, '总结：你好');

  assert.equal(env.events.filter((event) => event.type === 'turn.started').length, 1);
  assert.equal(env.events.filter((event) => event.type === 'step.started').length, 2);
  const started = eventsOfType(env.events, 'tool.started');
  const finished = eventsOfType(env.events, 'tool.finished');
  assert.equal(started.length, 1);
  assert.equal(finished.length, 1);
  assert.equal((finished[0].data as { status: string }).status, 'ok');
  assert.equal(env.counts.echo, 1);
  assert.equal(env.counts.readFile, 0);

  const live = plain(env.session.state);
  assert.equal(env.session.state.activeTurn, null);
  assert.equal(env.session.state.activeStep, null);
  assert.deepEqual(env.session.state.nextTurn, []);
  assert.deepEqual(env.session.state.nextStep, []);
  assert.equal((env.session.state.messages[0] as { role: string }).role, 'user');
  assert.equal(env.session.state.turns[0].steps.length, 2);
  assert.equal(env.session.state.turns[0].input.id, inputId);

  await env.session.close();
  const read = await readLogEvents(env.logPath);
  const replayed = replay(read.events);
  assert.deepEqual(plain(replayed), live);
  const replayedAgain = replay(read.events);
  assert.deepEqual(plain(replayedAgain), plain(replayed));
  env.unsubscribe();
});

/* ------------------------------------------------------------------ */
/* A02 - dual queue FIFO                                              */
/* ------------------------------------------------------------------ */

test('A02 next-turn and next-step queues stay FIFO without losing IDs', async (t) => {
  const env = await makeEnv({ limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 } });
  await finish(t, env);

  const a = await env.agent.enqueue('A', 'next-turn');
  const b = await env.agent.enqueue('B', 'next-turn');
  const c = await env.agent.enqueue('C', 'next-step');
  const d = await env.agent.enqueue('D', 'next-step');
  const results = await env.agent.run();
  assert.equal(results.length, 2);
  assert.deepEqual(results.map((result) => result.status), ['completed', 'completed']);
  assert.equal(results[0].finalText, '总结：A\n补充：C | D');
  assert.equal(results[1].finalText, '总结：B');

  const started = eventsOfType(env.events, 'step.started');
  assert.equal(started.length, 4);
  assert.deepEqual((started[0].data as { inputIds: string[] }).inputIds, [c, d]);
  for (const event of started.slice(1)) {
    assert.deepEqual((event.data as { inputIds: string[] }).inputIds, []);
  }
  const enqueuedIds = eventsOfType(env.events, 'queue.enqueued')
    .map((event) => (event.data as { input: { id: string } }).input.id);
  assert.deepEqual(new Set(enqueuedIds), new Set([a, b, c, d]));
  assert.equal(new Set(enqueuedIds).size, 4);
  assert.deepEqual(env.session.state.nextTurn, []);
  assert.deepEqual(env.session.state.nextStep, []);
  const users = env.session.state.messages.filter((message) => message.role === 'user');
  assert.deepEqual(users.map((message) => (message as { text: string }).text), ['A', 'C', 'D', 'B']);
});

test('M1-M2 queue removal, next-step-only runs and snapshot immutability', async (t) => {
  const testProvider = new TestProvider(() => ({ text: 'answer', calls: [] }));
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    provider: testProvider,
  });
  await finish(t, env);

  const onlyStep = await env.agent.enqueue('supplement', 'next-step');
  assert.deepEqual(await env.agent.run(), []);
  assert.equal(testProvider.requests.length, 0, 'next-step alone must not create a turn');
  assert.deepEqual(env.session.state.nextStep.map((input) => input.id), [onlyStep]);

  const a = await env.agent.enqueue('a', 'next-turn');
  const b = await env.agent.enqueue('b', 'next-turn');
  const c = await env.agent.enqueue('c', 'next-turn');
  const removed = await env.agent.remove('next-turn', [c, a, c, 'missing']);
  assert.deepEqual(removed.map((input) => input.id), [a, c]);
  const removedEvent = eventsOfType(env.events, 'queue.removed');
  assert.equal(removedEvent.length, 1);
  assert.deepEqual((removedEvent[0].data as { inputIds: string[] }).inputIds, [a, c]);
  assert.deepEqual(env.session.state.nextTurn.map((input) => input.id), [b]);
  const eventCount = env.events.length;
  assert.deepEqual(await env.agent.remove('next-turn', [a, 'missing']), []);
  assert.equal(env.events.length, eventCount, 'a no-op removal writes no event');

  const snapshot = env.registry.snapshot();
  assert.ok(snapshot.get('echo') !== undefined);
  assert.throws(
    () => (snapshot as unknown as Map<string, Tool>).set('injected', simpleTool('injected', 'x')),
    (error: unknown) => error instanceof KernelError && error.code === 'READONLY_SNAPSHOT',
  );
  env.registry.unregister('echo');
  assert.ok(snapshot.get('echo') !== undefined, 'old snapshots survive registry updates');
  await rejectsWithCode(
    env.agent.cancelStep({ kind: 'shutdown', message: 'not a step cancel' }),
    'INVALID_CANCEL_CAUSE',
  );
});

/* ------------------------------------------------------------------ */
/* A03 - interjection while a model call is in flight                 */
/* ------------------------------------------------------------------ */

test('A03 next-step enqueued during a model call is invisible to that call and consumed once', async (t) => {
  const gate = deferred();
  const entered = deferred();
  const requests: ModelRequest[] = [];
  const provider: Provider = {
    id: 'gated-provider',
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      if (requests.length === 1) {
        entered.resolve();
        await waitGate(gate.promise, request.signal);
        return { text: '', calls: [{ id: 'call-1', name: 'echo', args: { text: 'x' } }] };
      }
      return { text: 'final', calls: [] };
    },
  };
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    provider,
  });
  await finish(t, env);

  const stepWait = waitForEvent(env.session, (event) => event.type === 'step.started', 'first step.started');
  await env.agent.enqueue('你好', 'next-turn');
  const runPromise = env.agent.run();
  await stepWait;
  await entered.promise;

  assert.equal(requests[0].messages.some((message) => message.role === 'user' && message.text === '插话'), false);
  const supplementId = await env.agent.enqueue('插话', 'next-step');
  gate.resolve();
  const results = await runPromise;
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'final');

  const second = requests[1];
  assert.ok(second !== undefined);
  const supplements = second.messages.filter((message) => message.role === 'user' && message.text === '插话');
  assert.equal(supplements.length, 1);
  const stepEvents = eventsOfType(env.events, 'step.started');
  const consumers = stepEvents.filter((event) =>
    (event.data as { inputIds: string[] }).inputIds.includes(supplementId),
  );
  assert.equal(consumers.length, 1);
  assert.equal(stepEvents.length, 2);
});

/* ------------------------------------------------------------------ */
/* A04 - step-local tool snapshot                                     */
/* ------------------------------------------------------------------ */

test('A04 a step keeps its old tool execution and schema after registry changes', async (t) => {
  const gate = deferred();
  const entered = deferred();
  let descriptionReads = 0;
  const v1Executions: string[] = [];
  const v2Executions: string[] = [];
  const v1: Tool = {
    name: 'snap_tool',
    get description(): string {
      descriptionReads += 1;
      return 'snapshot v1 description';
    },
    inputSchema: { type: 'object', properties: { version: { type: 'string', const: 'v1' } } },
    dangerous: false,
    validate(args: JsonValue): void {
      if (!isRecord(args) || args.version !== 'v1') {
        throw new KernelError('INVALID_TOOL_ARGS', 'expected v1 args');
      }
    },
    async execute(): Promise<string> {
      v1Executions.push('v1');
      return 'result-v1';
    },
  };
  const v2: Tool = {
    name: 'snap_tool',
    get description(): string {
      descriptionReads += 1;
      return 'snapshot v2 description';
    },
    inputSchema: { type: 'object', properties: { version: { type: 'string', const: 'v2' } } },
    dangerous: false,
    validate(args: JsonValue): void {
      if (!isRecord(args) || args.version !== 'v2') {
        throw new KernelError('INVALID_TOOL_ARGS', 'expected v2 args');
      }
    },
    async execute(): Promise<string> {
      v2Executions.push('v2');
      return 'result-v2';
    },
  };
  const requests: ModelRequest[] = [];
  const provider: Provider = {
    id: 'snapshot-provider',
    async generate(request: ModelRequest): Promise<ModelResponse> {
      requests.push(request);
      if (requests.length === 1) {
        entered.resolve();
        await waitGate(gate.promise, request.signal);
        return { text: '', calls: [{ id: 'snap-1', name: 'snap_tool', args: { version: 'v1' } }] };
      }
      if (requests.length === 2) {
        return { text: '', calls: [{ id: 'snap-2', name: 'snap_tool', args: { version: 'v2' } }] };
      }
      return { text: 'done', calls: [] };
    },
  };
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [v1],
    provider,
  });
  await finish(t, env);

  assert.equal(descriptionReads, 1);
  const stepWait = waitForEvent(env.session, (event) => event.type === 'step.started', 'first step');
  await env.agent.enqueue('go', 'next-turn');
  const runPromise = env.agent.run();
  await stepWait;
  await entered.promise;
  env.registry.unregister('snap_tool');
  env.registry.register(v2);
  assert.equal(descriptionReads, 2);
  gate.resolve();
  const results = await runPromise;
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'done');
  assert.deepEqual(v1Executions, ['v1']);
  assert.deepEqual(v2Executions, ['v2']);
  const stepEvents = eventsOfType(env.events, 'step.started').map(
    (event) => event.data as {
      registryVersion: number;
      tools: readonly { name: string; description: string; inputSchema: unknown }[];
    },
  );
  assert.equal(stepEvents.length, 3);
  const firstSnap = stepEvents[0].tools.find((tool) => tool.name === 'snap_tool');
  const secondSnap = stepEvents[1].tools.find((tool) => tool.name === 'snap_tool');
  const thirdSnap = stepEvents[2].tools.find((tool) => tool.name === 'snap_tool');
  assert.equal(firstSnap?.description, 'snapshot v1 description');
  assert.equal(firstSnap?.inputSchema !== undefined, true);
  assert.equal(secondSnap?.description, 'snapshot v2 description');
  assert.equal(thirdSnap?.description, 'snapshot v2 description');
  assert.ok(stepEvents[1].registryVersion > stepEvents[0].registryVersion);
  assert.equal(descriptionReads, 2, 'prompts are not re-read per step');
});

/* ------------------------------------------------------------------ */
/* A05 - turn cancellation in three phases                            */
/* ------------------------------------------------------------------ */

test('A05a cancelTurn during model wait propagates and preserves queues', async (t) => {
  const entered = deferred();
  let providedSignal: AbortSignal | null = null;
  const provider: Provider = {
    id: 'wait-provider',
    async generate(request: ModelRequest): Promise<ModelResponse> {
      providedSignal = request.signal;
      entered.resolve();
      await abortableForever(request.signal);
      return { text: 'never', calls: [] };
    },
  };
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    provider,
  });
  await finish(t, env);

  const stepWait = waitForEvent(env.session, (event) => event.type === 'step.started', 'step');
  await env.agent.enqueue('A', 'next-turn');
  const runPromise = env.agent.run();
  await stepWait;
  await entered.promise;
  const pendingId = await env.agent.enqueue('B', 'next-turn');
  const pendingStepId = await env.agent.enqueue('S', 'next-step');
  const canceled = await env.agent.cancelTurn({ kind: 'user', message: 'stop' });
  assert.equal(canceled, true);
  assert.equal(providedSignal?.aborted, true);
  const results = await runPromise;
  assert.equal(results[0].status, 'canceled');
  assert.equal(results[0].cause?.kind, 'user');
  assert.equal(eventsOfType(env.events, 'cancel.requested').length, 1);
  assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
  assert.equal(eventsOfType(env.events, 'step.started').length, 1, 'no step may start after turn cancellation');
  const stepEnd = eventsOfType(env.events, 'step.ended')[0];
  const turnEnd = eventsOfType(env.events, 'turn.ended')[0];
  assert.equal((stepEnd.data as { status: string }).status, 'canceled');
  assert.equal((turnEnd.data as { status: string }).status, 'canceled');
  assert.deepEqual(env.session.state.nextTurn.map((input) => input.id), [pendingId]);
  assert.deepEqual(env.session.state.nextStep.map((input) => input.id), [pendingStepId]);
  assert.equal(await env.agent.cancelTurn({ kind: 'user', message: 'again' }), false);
});

test('A05b cancelTurn during tool execution settles the tool and skips later steps', async (t) => {
  const started = deferred();
  let executeCount = 0;
  const slow: Tool = {
    name: 'slow_tool',
    description: 'blocks until canceled',
    inputSchema: { type: 'object', properties: {} },
    dangerous: false,
    validate(): void {},
    async execute(_args: JsonValue, context): Promise<string> {
      executeCount += 1;
      started.resolve();
      await abortableForever(context.signal);
      return 'never';
    },
  };
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return { text: '', calls: [{ id: 'slow-1', name: 'slow_tool', args: {} }] };
    }
    return { text: 'should not happen', calls: [] };
  });
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [slow],
    provider,
  });
  await finish(t, env);

  const toolWait = waitForEvent(env.session, (event) => event.type === 'tool.started', 'tool.started');
  await env.agent.enqueue('A', 'next-turn');
  const runPromise = env.agent.run();
  await toolWait;
  await started.promise;
  assert.equal(await env.agent.cancelTurn({ kind: 'user', message: 'stop tool' }), true);
  const results = await runPromise;
  assert.equal(results[0].status, 'canceled');
  assert.equal(executeCount, 1);
  const finished = eventsOfType(env.events, 'tool.finished')[0];
  assert.equal((finished.data as { status: string }).status, 'canceled');
  assert.equal(eventsOfType(env.events, 'step.started').length, 1);
  assert.equal(env.session.state.turns[0].steps.length, 1);
  assert.equal(env.session.state.turns[0].steps[0].status, 'canceled');
});

test('A05c cancelTurn during an ask denies the call and ignores a late allow', async (t) => {
  const askEntered = deferred();
  const lateAnswer = deferred<'allow' | 'deny'>();
  let askSignal: AbortSignal | null = null;
  let executeCount = 0;
  let askCount = 0;
  const tool = countedTool(simpleTool('ask_tool', 'executed', { dangerous: true }), {
    get executions() {
      return executeCount;
    },
    set executions(value: number) {
      executeCount = value;
    },
  });
  const hooks: Hooks = {
    async askPermission(request) {
      askCount += 1;
      askSignal = request.signal;
      askEntered.resolve();
      return lateAnswer.promise;
    },
  };
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return { text: '', calls: [{ id: 'ask-1', name: 'ask_tool', args: {} }] };
    }
    return { text: 'should not happen', calls: [] };
  });
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [tool],
    provider,
    hooks,
  });
  await finish(t, env);

  const checkedWait = waitForEvent(
    env.session,
    (event) => event.type === 'permission.checked' && (event.data as { decision: string }).decision === 'ask',
    'ask decision',
  );
  await env.agent.enqueue('A', 'next-turn');
  const runPromise = env.agent.run();
  await checkedWait;
  await askEntered.promise;
  assert.equal(await env.agent.cancelTurn({ kind: 'user', message: 'stop ask' }), true);
  assert.equal(askSignal?.aborted, true);
  lateAnswer.resolve('allow');
  const results = await runPromise;
  assert.equal(results[0].status, 'canceled');
  assert.equal(executeCount, 0);
  assert.equal(askCount, 1);
  assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
  const resolutions = eventsOfType(env.events, 'permission.resolved');
  assert.equal(resolutions.length, 1);
  assert.equal((resolutions[0].data as { decision: string; reason: string }).decision, 'deny');
  assert.equal((resolutions[0].data as { decision: string; reason: string }).reason, 'canceled');
  const finished = eventsOfType(env.events, 'tool.finished');
  assert.equal(finished.length, 1);
  assert.equal((finished[0].data as { status: string }).status, 'canceled');
});

/* ------------------------------------------------------------------ */
/* A06 - step cancellation                                             */
/* ------------------------------------------------------------------ */

test('A06 cancelStep cancels only the step and the turn can complete normally', async (t) => {
  const started = deferred();
  let executeCount = 0;
  let settled = false;
  const slow: Tool = {
    name: 'slow_tool',
    description: 'blocks until the step is canceled',
    inputSchema: { type: 'object', properties: {} },
    dangerous: false,
    validate(): void {},
    async execute(_args: JsonValue, context): Promise<string> {
      executeCount += 1;
      started.resolve();
      try {
        await new Promise<void>((resolve) => {
          if (context.signal.aborted) {
            resolve();
            return;
          }
          context.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        // A cooperative tool settles normally after cancellation; the driver
        // must still record canceled rather than ok.
        return 'late-normal-result';
      } finally {
        settled = true;
      }
    },
  };
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return { text: '', calls: [{ id: 'slow-step-1', name: 'slow_tool', args: {} }] };
    }
    return { text: 'after-cancel', calls: [] };
  });
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [slow],
    provider,
  });
  await finish(t, env);

  const toolWait = waitForEvent(env.session, (event) => event.type === 'tool.started', 'tool.started');
  await env.agent.enqueue('A', 'next-turn');
  const runPromise = env.agent.run();
  await toolWait;
  await started.promise;
  assert.equal(await env.agent.cancelStep({ kind: 'user', message: 'skip step' }), true);
  const results = await runPromise;
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'after-cancel');
  assert.equal(executeCount, 1);
  assert.equal(settled, true);
  assert.equal(eventsOfType(env.events, 'cancel.requested').length, 1);
  assert.equal(env.session.state.turns[0].cancelCause, undefined);
  assert.equal(env.session.state.turns[0].steps.length, 2);
  assert.equal(env.session.state.turns[0].steps[0].status, 'canceled');
  assert.equal(env.session.state.turns[0].steps[1].status, 'completed');
  const finished = eventsOfType(env.events, 'tool.finished')[0];
  assert.equal((finished.data as { status: string }).status, 'canceled');
  assert.equal((finished.data as { status: string; error?: { code: string } }).error?.code, 'TOOL_CANCELED');
  assert.equal((provider.requests[1].signal as AbortSignal).aborted, false);
});

/* ------------------------------------------------------------------ */
/* A07 - recovery from real written prefixes                           */
/* ------------------------------------------------------------------ */

type PrefixPoint = 'turn-started' | 'step-started' | 'ask' | 'tool-started' | 'tool-finished';

interface PrefixLog {
  readonly root: string;
  readonly logPath: string;
}

async function buildPrefix(point: PrefixPoint): Promise<PrefixLog> {
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'hello.txt'), 'Hello LuLuClaw');
  const workspace = await canonical(root);
  const logPath = path.join(root, 'session.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
  });
  try {
    await session.commit({
      type: 'queue.enqueued',
      data: { target: 'next-turn', input: { id: 'input-1', text: 'hello' } },
    });
    await session.commit({
      type: 'turn.started',
      data: { turn: 1, inputId: 'input-1' },
    });
    if (point !== 'turn-started') {
      await session.commit({
        type: 'step.started',
        data: {
          turn: 1,
          step: 1,
          inputIds: [],
          registryVersion: 1,
          tools: [],
        },
      });
    }
    if (point === 'ask' || point === 'tool-started' || point === 'tool-finished') {
      await session.commit({
        type: 'model.responded',
        data: {
          turn: 1,
          step: 1,
          messageId: 'msg-1',
          text: '',
          calls: [{ id: 'call-1', name: 'echo', args: { text: 'x' } }],
        },
      });
      await session.commit({
        type: 'permission.checked',
        data: {
          turn: 1,
          step: 1,
          callId: 'call-1',
          decision: 'ask',
          ruleIndex: null,
          source: 'default',
        },
      });
    }
    if (point === 'tool-started' || point === 'tool-finished') {
      await session.commit({
        type: 'permission.resolved',
        data: {
          turn: 1,
          step: 1,
          callId: 'call-1',
          decision: 'allow',
          reason: 'hook_allow',
        },
      });
      await session.commit({
        type: 'tool.started',
        data: { turn: 1, step: 1, callId: 'call-1', toolName: 'echo' },
      });
    }
    if (point === 'tool-finished') {
      await session.commit({
        type: 'tool.finished',
        data: {
          turn: 1,
          step: 1,
          callId: 'call-1',
          status: 'ok',
          output: 'x',
          origin: 'runtime',
        },
      });
    }
    await session.commit({
      type: 'queue.enqueued',
      data: { target: 'next-step', input: { id: 'input-pending', text: 'pending' } },
    });
  } finally {
    await session.close();
  }
  return { root, logPath };
}

for (const point of ['turn-started', 'step-started', 'ask', 'tool-started', 'tool-finished'] as const) {
  test(`A07 recovery at ${point} is idempotent and never re-executes`, async (t) => {
    const prefix = await buildPrefix(point);
    const before = await readLogEvents(prefix.logPath);
    const log = new JsonlEventLog(prefix.logPath);
    let session: Session | null = null;
    try {
      session = await Session.resume(log);
      const state = session.state;
      assert.equal(state.activeTurn, null);
      assert.equal(state.activeStep, null);
      assert.equal(state.turns[0].status, 'interrupted');
      assert.equal(state.turns[0].steps.length, point === 'turn-started' ? 0 : 1);
      if (point !== 'turn-started') {
        assert.equal(state.turns[0].steps[0].status, 'interrupted');
      }
      assert.deepEqual(state.nextStep.map((input) => input.id), ['input-pending']);
      assert.deepEqual(state.nextTurn, []);
      assert.equal(state.messages[0].role, 'user');
      assert.equal(state.recoveries.length, 1);
      assert.equal(state.recoveries[0].interruptedTurn, 1);
      assert.equal(state.recoveries[0].truncatedBytes, 0);

      const finishedBefore = (await readLogEvents(prefix.logPath)).events
        .filter((event) => event.type === 'tool.finished');
      if (point === 'ask') {
        const resolution = finishedBefore.length;
        assert.equal(resolution, 1);
        const data = finishedBefore[0].data as { status: string; error?: { code: string }; origin: string };
        assert.equal(data.status, 'not_started');
        assert.equal(data.error?.code, 'PERMISSION_DENIED');
        assert.equal(data.origin, 'recovery');
      } else if (point === 'tool-started') {
        assert.equal(finishedBefore.length, 1);
        const data = finishedBefore[0].data as { status: string; error?: { code: string }; origin: string };
        assert.equal(data.status, 'unknown');
        assert.equal(data.error?.code, 'TOOL_OUTCOME_UNKNOWN');
        assert.equal(data.origin, 'recovery');
      } else if (point === 'tool-finished') {
        assert.equal(finishedBefore.length, 1, 'a committed tool result must not be duplicated');
      } else {
        assert.equal(finishedBefore.length, 0);
      }

      // Recovery must not call a provider or execute any tool.
      const countingProvider = new CountingProvider(new FakeProvider());
      let executions = 0;
      const probe = countedTool(simpleTool('probe', 'x'), {
        get executions() {
          return executions;
        },
        set executions(value: number) {
          executions = value;
        },
      });
      createAgent({
        session,
        provider: countingProvider,
        registry: createRegistry([probe]),
      });
      assert.equal(countingProvider.calls, 0);
      assert.equal(executions, 0);

      const afterFirst = (await readLogEvents(prefix.logPath)).events.length;
      await session.recover();
      const afterSecond = (await readLogEvents(prefix.logPath)).events.length;
      assert.equal(afterSecond, afterFirst, 'second recover must append no events');
    } finally {
      if (session !== null) await session.close().catch(() => undefined);
      else await log.close().catch(() => undefined);
      await fs.rm(prefix.root, { recursive: true, force: true }).catch(() => undefined);
    }
    void before;
    void t;
  });
}

/* ------------------------------------------------------------------ */
/* A08 - tail vs middle corruption                                     */
/* ------------------------------------------------------------------ */

async function buildCompletedLog(): Promise<{ root: string; logPath: string; workspace: string }> {
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'hello.txt'), 'Hello LuLuClaw');
  const workspace = await canonical(root);
  const logPath = path.join(root, 'complete.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
  });
  const registry = createRegistry([await createEchoTool(), await createReadFileTool()]);
  const agent = createAgent({ session, provider: new FakeProvider(), registry });
  await agent.enqueue('你好', 'next-turn');
  await agent.run();
  await session.close();
  return { root, logPath, workspace };
}

test('A08 only an unterminated tail is repaired; middle/header/LF-tailed corruption is fatal', async (t) => {
  const built = await buildCompletedLog();
  try {
    const original = await fs.readFile(built.logPath);
    const fragment = Buffer.from('{"unterminated":true}', 'utf8');
    await fs.appendFile(built.logPath, fragment);

    const read = await readLogEvents(built.logPath);
    assert.equal(read.truncatedBytes, fragment.length);
    assert.equal(read.committedBytes, original.length);
    assert.equal(read.events[read.events.length - 1].type, 'turn.ended');
    assert.equal((await fs.stat(built.logPath)).size, original.length + fragment.length, 'read/replay never trims');

    const log = new JsonlEventLog(built.logPath);
    const session = await Session.resume(log);
    try {
      assert.equal(session.state.recoveries.length, 1);
      assert.equal(session.state.recoveries[0].truncatedBytes, fragment.length);
      const repaired = await fs.readFile(built.logPath);
      assert.equal(repaired[repaired.length - 1], 0x0a);
      assert.equal(repaired.includes(Buffer.from('unterminated')), false);
      await session.commit({
        type: 'queue.enqueued',
        data: { target: 'next-turn', input: { id: 'after-repair', text: 'more' } },
      });
    } finally {
      await session.close();
    }
    const afterAppend = await readLogEvents(built.logPath);
    assert.equal(afterAppend.truncatedBytes, 0);
    assert.equal(afterAppend.events[afterAppend.events.length - 1].type, 'queue.enqueued');

    const copy = async (name: string): Promise<string> => {
      const target = path.join(built.root, name);
      await fs.copyFile(built.logPath, target);
      return target;
    };
    const lines = (await fs.readFile(built.logPath, 'utf8')).split('\n');
    lines.pop();
    assert.ok(lines.length >= 4);

    // Middle complete line made invalid.
    const middlePath = await copy('middle-bad.jsonl');
    const middleLines = [...lines];
    middleLines[Math.floor(middleLines.length / 2)] = '{bad middle';
    await fs.writeFile(middlePath, `${middleLines.join('\n')}\n`);
    const middleSize = (await fs.stat(middlePath)).size;
    const middleLog = new JsonlEventLog(middlePath);
    await middleLog.openExisting();
    await rejectsWithCode(middleLog.read(), 'LOG_CORRUPT');
    await middleLog.close();
    assert.equal((await fs.stat(middlePath)).size, middleSize, 'middle corruption is not trimmed');

    // A complete bad line at the tail is not a repairable tail.
    const badTailPath = await copy('bad-tail.jsonl');
    await fs.appendFile(badTailPath, '{bad tail\n');
    const badTailSize = (await fs.stat(badTailPath)).size;
    const badTailLog = new JsonlEventLog(badTailPath);
    await badTailLog.openExisting();
    await rejectsWithCode(badTailLog.read(), 'LOG_CORRUPT');
    await badTailLog.close();
    assert.equal((await fs.stat(badTailPath)).size, badTailSize);

    // Corrupt header.
    const badHeaderPath = await copy('bad-header.jsonl');
    const headerLines = [...lines];
    headerLines[0] = '{bad header';
    await fs.writeFile(badHeaderPath, `${headerLines.join('\n')}\n`);
    const badHeaderSize = (await fs.stat(badHeaderPath)).size;
    const badHeaderLog = new JsonlEventLog(badHeaderPath);
    await badHeaderLog.openExisting();
    await rejectsWithCode(badHeaderLog.read(), 'LOG_CORRUPT');
    await badHeaderLog.close();
    assert.equal((await fs.stat(badHeaderPath)).size, badHeaderSize);
  } finally {
    await fs.rm(built.root, { recursive: true, force: true }).catch(() => undefined);
  }
});

/* ------------------------------------------------------------------ */
/* A09 - permission decisions                                         */
/* ------------------------------------------------------------------ */

test('A09a a deny rule records denied and never executes read_file', async (t) => {
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [
      { tool: 'read_file', action: 'deny' },
      { tool: 'echo', action: 'allow' },
    ],
    countBuiltins: true,
  });
  await finish(t, env);
  await env.agent.enqueue('read:hello.txt', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, '总结：工具未成功（PERMISSION_DENIED）');
  assert.equal(env.counts.readFile, 0);
  const checked = eventsOfType(env.events, 'permission.checked')[0];
  const checkedData = checked.data as { decision: string; ruleIndex: number; source: string };
  assert.equal(checkedData.decision, 'deny');
  assert.equal(checkedData.ruleIndex, 0);
  assert.equal(checkedData.source, 'rule');
  const finished = eventsOfType(env.events, 'tool.finished')[0];
  assert.equal((finished.data as { status: string }).status, 'denied');
  assert.equal((finished.data as { error: { code: string } }).error.code, 'PERMISSION_DENIED');
  assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
});

test('A09b dangerous tool with no rule asks by default and denies without a hook', async (t) => {
  let executions = 0;
  const dangerous = countedTool(simpleTool('danger_tool', 'oops', { dangerous: true }), {
    get executions() {
      return executions;
    },
    set executions(value: number) {
      executions = value;
    },
  });
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return { text: '', calls: [{ id: 'danger-1', name: 'danger_tool', args: {} }] };
    }
    return { text: 'done', calls: [] };
  });
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [dangerous],
    permissionRules: [],
    provider,
  });
  await finish(t, env);
  await env.agent.enqueue('x', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(executions, 0);
  const checked = eventsOfType(env.events, 'permission.checked')[0];
  const checkedData = checked.data as { decision: string; ruleIndex: null; source: string };
  assert.equal(checkedData.decision, 'ask');
  assert.equal(checkedData.ruleIndex, null);
  assert.equal(checkedData.source, 'default');
  const resolved = eventsOfType(env.events, 'permission.resolved')[0];
  assert.equal((resolved.data as { decision: string; reason: string }).decision, 'deny');
  assert.equal((resolved.data as { decision: string; reason: string }).reason, 'no_hook');
  assert.equal((eventsOfType(env.events, 'tool.finished')[0].data as { status: string }).status, 'denied');
  assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
});

test('A09c the first matching rule wins over a later wildcard', async (t) => {
  let executions = 0;
  const dangerous = countedTool(simpleTool('danger_tool', 'allowed', { dangerous: true }), {
    get executions() {
      return executions;
    },
    set executions(value: number) {
      executions = value;
    },
  });
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return { text: '', calls: [{ id: 'danger-2', name: 'danger_tool', args: {} }] };
    }
    return { text: 'done', calls: [] };
  });
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [dangerous],
    permissionRules: [
      { tool: 'danger_tool', action: 'allow' },
      { tool: '*', action: 'deny' },
    ],
    provider,
  });
  await finish(t, env);
  await env.agent.enqueue('x', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(executions, 1);
  const checked = eventsOfType(env.events, 'permission.checked')[0];
  const data = checked.data as { decision: string; ruleIndex: number; source: string };
  assert.equal(data.decision, 'allow');
  assert.equal(data.ruleIndex, 0);
  assert.equal(data.source, 'rule');
  assert.equal(eventsOfType(env.events, 'tool.started').length, 1);
});

test('A09d first matching exact rule keeps deny even when a later rule allows', async (t) => {
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [
      { tool: 'echo', action: 'deny' },
      { tool: 'echo', action: 'allow' },
    ],
    countBuiltins: true,
  });
  await finish(t, env);
  await env.agent.enqueue('你好', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, '总结：工具未成功（PERMISSION_DENIED）');
  assert.equal(env.counts.echo, 0);
  const checked = eventsOfType(env.events, 'permission.checked')[0];
  assert.equal((checked.data as { decision: string; ruleIndex: number }).decision, 'deny');
  assert.equal((checked.data as { decision: string; ruleIndex: number }).ruleIndex, 0);
});

test('A09e a leading wildcard ask shadows a later exact allow', async (t) => {
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [
      { tool: '*', action: 'ask' },
      { tool: 'echo', action: 'allow' },
    ],
    countBuiltins: true,
  });
  await finish(t, env);
  await env.agent.enqueue('你好', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(env.counts.echo, 0);
  const checked = eventsOfType(env.events, 'permission.checked')[0];
  const data = checked.data as { decision: string; ruleIndex: number; source: string };
  assert.equal(data.decision, 'ask');
  assert.equal(data.ruleIndex, 0);
  assert.equal(data.source, 'rule');
  assert.equal(
    (eventsOfType(env.events, 'permission.resolved')[0].data as { reason: string }).reason,
    'no_hook',
  );
});

/* ------------------------------------------------------------------ */
/* A10 - askPermission hook                                           */
/* ------------------------------------------------------------------ */

function askSetup(hook: Hooks['askPermission']): {
  readonly provider: Provider;
  readonly envPromise: Promise<TestEnv>;
  readonly executions: () => number;
} {
  let executions = 0;
  const dangerous = countedTool(simpleTool('ask_tool', 'executed', { dangerous: true }), {
    get executions() {
      return executions;
    },
    set executions(value: number) {
      executions = value;
    },
  });
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return { text: '', calls: [{ id: `ask-${index}`, name: 'ask_tool', args: {} }] };
    }
    return { text: 'done', calls: [] };
  });
  const envPromise = makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [dangerous],
    permissionRules: [],
    provider,
    hooks: { askPermission: hook },
  });
  return { provider, envPromise, executions: () => executions };
}

test('A10a ask allow executes exactly once', async (t) => {
  let asks = 0;
  const setup = askSetup(async () => {
    asks += 1;
    return 'allow';
  });
  const env = await setup.envPromise;
  await finish(t, env);
  await env.agent.enqueue('x', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(asks, 1);
  assert.equal(setup.executions(), 1);
  const resolved = eventsOfType(env.events, 'permission.resolved');
  assert.equal(resolved.length, 1);
  assert.equal((resolved[0].data as { decision: string; reason: string }).decision, 'allow');
  assert.equal((resolved[0].data as { decision: string; reason: string }).reason, 'hook_allow');
  assert.equal(eventsOfType(env.events, 'tool.started').length, 1);
});

test('A10b ask deny and a throwing hook both prevent execution', async (t) => {
  await t.test('deny', async (t2) => {
    let asks = 0;
    const setup = askSetup(async () => {
      asks += 1;
      return 'deny';
    });
    const env = await setup.envPromise;
    await finish(t2, env);
    await env.agent.enqueue('x', 'next-turn');
    await env.agent.run();
    assert.equal(asks, 1);
    assert.equal(setup.executions(), 0);
    const resolved = eventsOfType(env.events, 'permission.resolved');
    assert.equal(resolved.length, 1);
    assert.equal((resolved[0].data as { decision: string; reason: string }).reason, 'hook_deny');
    assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
  });
  await t.test('hook_error', async (t2) => {
    let asks = 0;
    const setup = askSetup(async () => {
      asks += 1;
      throw new Error('hook exploded');
    });
    const env = await setup.envPromise;
    await finish(t2, env);
    await env.agent.enqueue('x', 'next-turn');
    await env.agent.run();
    assert.equal(asks, 1);
    assert.equal(setup.executions(), 0);
    const resolved = eventsOfType(env.events, 'permission.resolved');
    assert.equal(resolved.length, 1);
    assert.equal((resolved[0].data as { decision: string; reason: string }).reason, 'hook_error');
    assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
  });
});

test('A10c canceling while an ask is pending excludes a late allow', async (t) => {
  const entered = deferred();
  const late = deferred<'allow' | 'deny'>();
  let asks = 0;
  let signal: AbortSignal | null = null;
  const setup = askSetup(async (request) => {
    asks += 1;
    signal = request.signal;
    entered.resolve();
    return late.promise;
  });
  const env = await setup.envPromise;
  await finish(t, env);
  const checkedWait = waitForEvent(
    env.session,
    (event) => event.type === 'permission.checked' && (event.data as { decision: string }).decision === 'ask',
    'ask',
  );
  await env.agent.enqueue('x', 'next-turn');
  const runPromise = env.agent.run();
  await checkedWait;
  await entered.promise;
  assert.equal(await env.agent.cancelStep({ kind: 'user', message: 'skip ask' }), true);
  assert.equal(signal?.aborted, true);
  late.resolve('allow');
  const results = await runPromise;
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'done');
  assert.equal(asks, 1);
  assert.equal(setup.executions(), 0);
  const resolved = eventsOfType(env.events, 'permission.resolved');
  assert.equal(resolved.length, 1);
  assert.equal((resolved[0].data as { decision: string; reason: string }).reason, 'canceled');
  assert.equal(env.session.state.turns[0].steps[0].status, 'canceled');
  assert.equal(env.session.state.turns[0].steps[1].status, 'completed');
});

/* ------------------------------------------------------------------ */
/* A11 - 200 step hard limit                                          */
/* ------------------------------------------------------------------ */

test('A11 exactly 200 generations run; a pending interjection survives step-limit failure', { timeout: 120000 }, async (t) => {
  const reached200 = deferred();
  const gate = deferred();
  let generated = 0;
  const provider: Provider = {
    id: 'endless-provider',
    async generate(request: ModelRequest): Promise<ModelResponse> {
      generated += 1;
      if (generated === 200) {
        reached200.resolve();
        await waitGate(gate.promise, request.signal);
      }
      if (request.signal.aborted) throw new KernelError('PROVIDER_CANCELED', 'aborted');
      return {
        text: '',
        calls: [{ id: `call-${request.turn}-${request.step}`, name: 'echo', args: { text: 'x' } }],
      };
    },
  };
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    provider,
  });
  await finish(t, env);
  const inputId = await env.agent.enqueue('A', 'next-turn');
  const runPromise = env.agent.run();
  await reached200.promise;
  const pendingId = await env.agent.enqueue('keep me', 'next-step');
  gate.resolve();
  const results = await runPromise;
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].error?.code, 'STEP_LIMIT_EXCEEDED');
  assert.equal(generated, 200);
  assert.equal(eventsOfType(env.events, 'step.started').length, 200);
  assert.equal(env.session.state.turns[0].steps.length, 200);
  assert.deepEqual(env.session.state.nextStep.map((input) => input.id), [pendingId]);
  assert.equal(env.session.state.turns[0].input.id, inputId);
  assert.equal(eventsOfType(env.events, 'turn.ended').length, 1);
  assert.equal((eventsOfType(env.events, 'turn.ended')[0].data as { status: string }).status, 'failed');
});

/* ------------------------------------------------------------------ */
/* A12 - batch limit is all-or-nothing                                */
/* ------------------------------------------------------------------ */

test('A12 a batch over maxParallelToolCalls executes nothing', async (t) => {
  let executions = 0;
  const tool = countedTool(simpleTool('batch_tool', 'x'), {
    get executions() {
      return executions;
    },
    set executions(value: number) {
      executions = value;
    },
  });
  const provider = new TestProvider(() => ({
    text: '',
    calls: [
      { id: 'b1', name: 'batch_tool', args: {} },
      { id: 'b2', name: 'batch_tool', args: {} },
      { id: 'b3', name: 'batch_tool', args: {} },
    ],
  }));
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    tools: [tool],
    provider,
  });
  await finish(t, env);
  await env.agent.enqueue('x', 'next-turn');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].error?.code, 'TOOL_CALL_LIMIT_EXCEEDED');
  assert.match(results[0].error?.message ?? '', /3/);
  assert.match(results[0].error?.message ?? '', /2/);
  assert.equal(executions, 0);
  assert.equal(eventsOfType(env.events, 'model.responded').length, 0);
  assert.equal(eventsOfType(env.events, 'permission.checked').length, 0);
  assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
  assert.equal(eventsOfType(env.events, 'tool.finished').length, 0);
  assert.equal((eventsOfType(env.events, 'step.ended')[0].data as { status: string }).status, 'failed');
});

/* ------------------------------------------------------------------ */
/* A13 - read_file workspace boundary                                 */
/* ------------------------------------------------------------------ */

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof KernelError, 'expected KernelError');
    return error.code;
  }
  assert.fail('expected rejection');
}

test('A13 read_file accepts only plain in-workspace text files', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const base = path.join(root, 'base');
  const work = path.join(base, 'work');
  const similar = path.join(base, 'work-other');
  const outside = path.join(base, 'outside');
  await fs.mkdir(work, { recursive: true });
  await fs.mkdir(similar, { recursive: true });
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(work, 'valid.txt'), 'line1\nline2');
  await fs.writeFile(path.join(similar, 'secret.txt'), 'SECRET-SIMILAR');
  await fs.writeFile(path.join(outside, 'secret.txt'), 'SECRET-OUTSIDE');
  await fs.symlink(path.join(outside, 'secret.txt'), path.join(work, 'link.txt'));
  await fs.symlink(outside, path.join(work, 'linkdir'));
  await fs.mkdir(path.join(work, 'dir'));
  await fs.writeFile(path.join(work, 'big.txt'), 'x'.repeat(32));
  await fs.writeFile(path.join(work, 'binary.bin'), Buffer.from([0xff, 0xfe, 0xfd]));
  await fs.writeFile(path.join(work, 'nul.txt'), Buffer.from('a\u0000b', 'utf8'));
  const workspace = await canonical(work);
  const tool = await createReadFileTool();
  const signal = new AbortController().signal;
  const context = (readFileMaxBytes = 65536) => ({
    workspace,
    turn: 1,
    step: 1,
    callId: 'read-call',
    signal,
    readFileMaxBytes,
  });

  assert.equal(await tool.execute({ path: 'valid.txt' }, context()), 'line1\nline2');
  assert.equal(
    await tool.execute({ path: path.join(workspace, 'valid.txt') }, context()),
    'line1\nline2',
  );
  const outsideRelative = `../${path.basename(similar)}/secret.txt`;
  for (const candidate of [
    outsideRelative,
    '../outside/secret.txt',
    path.join(outside, 'secret.txt'),
  ]) {
    const code = await codeOf(tool.execute({ path: candidate }, context()));
    assert.equal(code, 'PATH_OUTSIDE_WORKSPACE', candidate);
  }
  assert.equal(await codeOf(tool.execute({ path: 'link.txt' }, context())), 'SYMLINK_NOT_ALLOWED');
  assert.equal(await codeOf(tool.execute({ path: 'linkdir/secret.txt' }, context())), 'SYMLINK_NOT_ALLOWED');
  assert.equal(await codeOf(tool.execute({ path: 'dir' }, context())), 'NOT_REGULAR_FILE');
  assert.equal(await codeOf(tool.execute({ path: 'big.txt' }, context(8))), 'FILE_TOO_LARGE');
  assert.equal(await codeOf(tool.execute({ path: 'binary.bin' }, context())), 'INVALID_UTF8');
  assert.equal(await codeOf(tool.execute({ path: 'nul.txt' }, context())), 'INVALID_UTF8');
  assert.equal(await codeOf(tool.execute({ path: 'missing.txt' }, context())), 'FILE_NOT_FOUND');
  assert.equal(await codeOf(tool.execute({ path: 'a\u0000b' }, context())), 'INVALID_TOOL_ARGS');

  for (const candidate of ['../outside/secret.txt', 'link.txt', 'linkdir/secret.txt']) {
    try {
      await tool.execute({ path: candidate }, context());
      assert.fail('expected failure');
    } catch (error) {
      assert.equal((error as Error).message.includes('SECRET'), false);
    }
  }
});

/* ------------------------------------------------------------------ */
/* A14 - serialized appends and persistence failure                   */
/* ------------------------------------------------------------------ */

test('A14 concurrent enqueues have contiguous seq and no interleaved bytes', async (t) => {
  const env = await makeEnv({ limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 } });
  await finish(t, env);
  const ids = await Promise.all(
    Array.from({ length: 40 }, (_value, index) => env.agent.enqueue(`message-${index}`, 'next-turn')),
  );
  assert.equal(new Set(ids).size, 40);
  assert.equal(env.session.state.nextTurn.length, 40);
  const liveQueue = plain(env.session.state.nextTurn);
  await env.session.close();

  const raw = await fs.readFile(env.logPath, 'utf8');
  const lines = raw.split('\n');
  assert.equal(lines.pop(), '');
  assert.equal(lines.length, 41);
  const parsed = lines.map((line) => JSON.parse(line) as AgentEvent);
  parsed.forEach((event, index) => assert.equal(event.seq, index + 1));
  assert.equal(parsed[0].type, 'session.created');
  assert.ok(parsed.slice(1).every((event) => event.type === 'queue.enqueued'));
  for (let index = 1; index < parsed.length; index += 1) {
    assert.equal(parsed[index].sessionId, parsed[0].sessionId);
  }
  const replayed = replay(parsed);
  assert.deepEqual(plain(replayed.nextTurn), liveQueue);
  env.unsubscribe();
});

test('A14 a write failure stops writes and never publishes in-memory state', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await canonical(root);
  const logPath = path.join(root, 'write-fail.jsonl');
  const log = new JsonlEventLog(logPath, {
    faults: {
      beforeWrite(_event, index) {
        if (index === 3) throw new Error('injected write failure');
      },
    },
  });
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
  });
  try {
    await session.commit({
      type: 'queue.enqueued',
      data: { target: 'next-turn', input: { id: 'i-1', text: 'one' } },
    });
    await session.commit({
      type: 'queue.enqueued',
      data: { target: 'next-turn', input: { id: 'i-2', text: 'two' } },
    });
    await rejectsWithCode(
      session.commit({
        type: 'queue.enqueued',
        data: { target: 'next-turn', input: { id: 'i-3', text: 'three' } },
      }),
      'LOG_IO_FAILED',
    );
    assert.equal(session.state.nextTurn.length, 2);
    assert.equal(session.state.lastSeq, 3);
    await rejectsWithCode(
      session.commit({
        type: 'queue.enqueued',
        data: { target: 'next-turn', input: { id: 'i-4', text: 'four' } },
      }),
      'LOG_IO_FAILED',
    );
  } finally {
    await session.close();
  }
  const read = await readLogEvents(logPath);
  assert.equal(read.events.length, 3);
  read.events.forEach((event, index) => assert.equal(event.seq, index + 1));
  assert.equal(read.truncatedBytes, 0);
});

test('A14 a sync failure rejects the event but can leave a valid prefix on disk', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await canonical(root);
  const logPath = path.join(root, 'sync-fail.jsonl');
  const log = new JsonlEventLog(logPath, {
    faults: {
      beforeSync(_event, index) {
        if (index === 1) throw new Error('injected sync failure');
      },
    },
  });
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
  });
  try {
    await rejectsWithCode(
      session.commit({
        type: 'queue.enqueued',
        data: { target: 'next-turn', input: { id: 's-1', text: 'one' } },
      }),
      'LOG_IO_FAILED',
    );
    assert.equal(session.state.nextTurn.length, 0);
    assert.equal(session.state.lastSeq, 1);
  } finally {
    await session.close();
  }
  const read = await readLogEvents(logPath);
  assert.ok(read.events.length >= 1 && read.events.length <= 2);
  read.events.forEach((event, index) => assert.equal(event.seq, index + 1));
  assert.equal(read.events[0].type, 'session.created');
  assert.equal(read.truncatedBytes, 0);
});

test('A14 an agent run rejects when a later state commit fails', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await canonical(root);
  const logPath = path.join(root, 'run-fail.jsonl');
  const log = new JsonlEventLog(logPath, {
    faults: {
      beforeWrite(_event, index) {
        // session.created, queue.enqueued, turn.started, then fail step.started.
        if (index === 3) throw new Error('injected step write failure');
      },
    },
  });
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
  });
  try {
    const registry = createRegistry([await createEchoTool(), await createReadFileTool()]);
    const agent = createAgent({ session, provider: new FakeProvider(), registry });
    await agent.enqueue('x', 'next-turn');
    await rejectsWithCode(agent.run(), 'LOG_IO_FAILED');
    assert.equal(session.state.activeTurn, 1);
    assert.equal(session.state.activeStep, null);
    await rejectsWithCode(agent.enqueue('more', 'next-turn'), 'LOG_IO_FAILED');
  } finally {
    await session.close();
  }
});

/* ------------------------------------------------------------------ */
/* A15 - CLI                                                          */
/* ------------------------------------------------------------------ */

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

function runCli(
  args: readonly string[],
  options: { readonly stdin?: string; readonly cwd?: string } = {},
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [CLI, ...args], {
      cwd: options.cwd ?? ROOT,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    child.stdin.end(options.stdin ?? '');
  });
}

async function cliWorkspace(root: string): Promise<string> {
  await fs.mkdir(path.join(root, 'examples'), { recursive: true });
  await fs.writeFile(path.join(root, 'examples', 'hello.txt'), 'Hello LuLuClaw');
  return canonical(root);
}

test('A15a the documented run/replay commands have exact stdout and exit codes', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await cliWorkspace(root);
  const helloLog = path.join(root, 'hello.jsonl');
  const first = await runCli([
    'run',
    '--provider', 'fake',
    '--workspace', workspace,
    '--log', helloLog,
    '--permissions', path.join(ROOT, 'config', 'permissions.json'),
    '--max-parallel-tool-calls', '2',
    '--read-file-max-bytes', '65536',
    '--input', '你好',
  ]);
  assert.equal(first.code, 0);
  assert.equal(first.stdout, '总结：你好\n');
  assert.equal(first.stderr.includes('error:'), false);
  const created = JSON.parse((await fs.readFile(helloLog, 'utf8')).split('\n')[0]) as AgentEvent;
  assert.equal(created.type, 'session.created');
  assert.deepEqual((created.data as { limits: unknown }).limits, {
    maxSteps: 200,
    maxParallelToolCalls: 2,
    readFileMaxBytes: 65536,
  });

  const replayResult = await runCli(['replay', '--log', helloLog]);
  assert.equal(replayResult.code, 0);
  const replayLines = replayResult.stdout.trimEnd().split('\n');
  assert.equal(replayLines.length, 1);
  const state = JSON.parse(replayLines[0]) as {
    queues: { nextTurn: unknown[]; nextStep: unknown[] };
    active: { turn: number | null; step: number | null };
    diagnostics: { committedBytes: number; truncatedBytes: number };
  };
  assert.deepEqual(state.queues, { nextTurn: [], nextStep: [] });
  assert.deepEqual(state.active, { turn: null, step: null });
  assert.equal(state.diagnostics.truncatedBytes, 0);

  const readLog = path.join(root, 'read.jsonl');
  const third = await runCli([
    'run',
    '--provider', 'fake',
    '--workspace', workspace,
    '--log', readLog,
    '--permissions', path.join(ROOT, 'config', 'permissions-allow.json'),
    '--max-parallel-tool-calls', '2',
    '--read-file-max-bytes', '65536',
    '--input', 'read:examples/hello.txt',
  ]);
  assert.equal(third.code, 0);
  assert.equal(third.stdout, '总结：Hello LuLuClaw\n');
});

test('A15b omitting limits and permissions uses the built-in defaults', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await cliWorkspace(root);
  const logPath = path.join(root, 'defaults.jsonl');
  const result = await runCli([
    'run',
    '--provider', 'fake',
    '--workspace', workspace,
    '--log', logPath,
    '--input', '你好',
  ]);
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '总结：你好\n');
  const lines = (await fs.readFile(logPath, 'utf8')).split('\n');
  assert.equal(lines.pop(), '');
  const created = JSON.parse(lines[0]) as AgentEvent;
  const data = created.data as {
    limits: { maxSteps: number; maxParallelToolCalls: number; readFileMaxBytes: number };
    permissionRules: unknown[];
  };
  assert.equal(data.limits.maxSteps, 200);
  assert.equal(data.limits.maxParallelToolCalls, DEFAULT_MAX_PARALLEL_TOOL_CALLS);
  assert.equal(data.limits.readFileMaxBytes, DEFAULT_READ_FILE_MAX_BYTES);
  assert.deepEqual(data.permissionRules, []);
});

test('A15c stdin-jsonl emits only committed event JSON and accepts queued interjections', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await cliWorkspace(root);
  const logPath = path.join(root, 'stdin.jsonl');
  const input = [
    '{"op":"enqueue","target":"next-step","text":"请简短回答"}',
    '{"op":"enqueue","target":"next-turn","text":"你好"}',
    '{"op":"enqueue","target":"next-turn","text":"第二"}',
    '',
  ].join('\n');
  const result = await runCli([
    'run',
    '--provider', 'fake',
    '--workspace', workspace,
    '--log', logPath,
    '--permissions', path.join(ROOT, 'config', 'permissions-allow.json'),
    '--max-parallel-tool-calls', '2',
    '--read-file-max-bytes', '65536',
    '--stdin-jsonl',
  ], { stdin: input });
  assert.equal(result.code, 0);
  const lines = result.stdout.trimEnd().split('\n');
  assert.ok(lines.length > 0);
  for (const line of lines) {
    assert.equal(line.startsWith('{'), true, `non-JSON stdout line: ${line}`);
    const event = JSON.parse(line) as AgentEvent;
    assert.equal(event.version, 1);
    assert.equal(typeof event.type, 'string');
  }
  assert.equal(lines.some((line) => line.startsWith('总结：')), false, 'human final text must not appear as a stdout line');
  const read = await readLogEvents(logPath);
  const state = replay(read.events);
  assert.equal(state.nextTurn.length, 0);
  assert.equal(state.nextStep.length, 0);
  assert.equal(state.turns.length, 2);
  assert.equal(state.turns[0].status, 'completed');
  assert.equal(state.turns[1].status, 'completed');
  const supplement = state.turns[0].steps
    .flatMap((step) => step.inputIds)
    .length > 0;
  assert.equal(supplement, true, 'the next-step input was consumed by the first turn');
  assert.equal(
    state.turns[0].steps[state.turns[0].steps.length - 1].text?.includes('补充：请简短回答'),
    true,
  );
});

test('A15d an invalid stdin command exits 2 after shutting the turn down', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await cliWorkspace(root);
  const logPath = path.join(root, 'invalid.jsonl');
  const result = await runCli([
    'run',
    '--provider', 'fake',
    '--workspace', workspace,
    '--log', logPath,
    '--stdin-jsonl',
  ], { stdin: '{"op":"unknown"}\n' });
  assert.equal(result.code, 2);
  assert.match(result.stderr, /invalid input command|exactly|unknown/i);
});

test('A15e resume uses recorded config, can add input, and repairs an uncommitted tail', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await cliWorkspace(root);
  const logPath = path.join(root, 'resume.jsonl');
  const first = await runCli([
    'run',
    '--provider', 'fake',
    '--workspace', workspace,
    '--log', logPath,
    '--permissions', path.join(ROOT, 'config', 'permissions-allow.json'),
    '--max-parallel-tool-calls', '2',
    '--read-file-max-bytes', '65536',
    '--input', '你好',
  ]);
  assert.equal(first.code, 0);

  const idleResume = await runCli(['run', '--resume', '--log', logPath]);
  assert.equal(idleResume.code, 0);
  assert.equal(idleResume.stdout, '');
  assert.match(idleResume.stderr, /recovery:/);

  const withInput = await runCli(['run', '--resume', '--log', logPath, '--input', '你好']);
  assert.equal(withInput.code, 0);
  assert.equal(withInput.stdout, '总结：你好\n');
  const turnsAfterInput = replay((await readLogEvents(logPath)).events).turns;
  assert.equal(turnsAfterInput.length, 2);

  const fragment = Buffer.from('{"tail":"uncommitted"}', 'utf8');
  await fs.appendFile(logPath, fragment);
  const repaired = await runCli(['run', '--resume', '--log', logPath]);
  assert.equal(repaired.code, 0);
  assert.equal(repaired.stdout, '');
  assert.match(repaired.stderr, new RegExp(`truncatedBytes=${fragment.length}`));
  const raw = await fs.readFile(logPath);
  assert.equal(raw[raw.length - 1], 0x0a);
  assert.equal(raw.includes(Buffer.from('uncommitted')), false);
  assert.equal((await readLogEvents(logPath)).truncatedBytes, 0);
});

/* ------------------------------------------------------------------ */
/* A16 - invalid state and responses                                  */
/* ------------------------------------------------------------------ */

test('A16a reentrant run is rejected with AGENT_BUSY', async (t) => {
  const entered = deferred();
  const provider: Provider = {
    id: 'busy-provider',
    async generate(request: ModelRequest): Promise<ModelResponse> {
      entered.resolve();
      await abortableForever(request.signal);
      return { text: 'never', calls: [] };
    },
  };
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    provider,
  });
  await finish(t, env);
  const stepWait = waitForEvent(env.session, (event) => event.type === 'step.started', 'step');
  await env.agent.enqueue('x', 'next-turn');
  const first = env.agent.run();
  await stepWait;
  await entered.promise;
  await rejectsWithCode(env.agent.run(), 'AGENT_BUSY');
  await env.agent.cancelTurn({ kind: 'user', message: 'stop' });
  await first;
});

test('A16b unknown tools, duplicate callIds and malformed responses fail before execution', async (t) => {
  await t.test('unknown tool', async (t2) => {
    let executions = 0;
    const tool = countedTool(simpleTool('known', 'x'), {
      get executions() {
        return executions;
      },
      set executions(value: number) {
        executions = value;
      },
    });
    const provider = new TestProvider(() => ({
      text: '',
      calls: [{ id: 'u1', name: 'ghost', args: {} }],
    }));
    const env = await makeEnv({
      limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
      tools: [tool],
      provider,
    });
    await finish(t2, env);
    await env.agent.enqueue('x', 'next-turn');
    const results = await env.agent.run();
    assert.equal(results[0].status, 'failed');
    assert.equal(results[0].error?.code, 'UNKNOWN_TOOL');
    assert.equal(executions, 0);
    assert.equal(eventsOfType(env.events, 'model.responded').length, 0);
    assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
  });
  await t.test('duplicate callId', async (t2) => {
    let executions = 0;
    const tool = countedTool(simpleTool('known', 'x'), {
      get executions() {
        return executions;
      },
      set executions(value: number) {
        executions = value;
      },
    });
    const provider = new TestProvider(() => ({
      text: '',
      calls: [
        { id: 'same', name: 'known', args: {} },
        { id: 'same', name: 'known', args: {} },
      ],
    }));
    const env = await makeEnv({
      limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
      tools: [tool],
      provider,
    });
    await finish(t2, env);
    await env.agent.enqueue('x', 'next-turn');
    const results = await env.agent.run();
    assert.equal(results[0].status, 'failed');
    assert.equal(results[0].error?.code, 'DUPLICATE_CALL_ID');
    assert.equal(executions, 0);
    assert.equal(eventsOfType(env.events, 'permission.checked').length, 0);
  });
  await t.test('empty answer and bad response shape', async (t2) => {
    for (const response of [
      { text: '', calls: [] },
      { text: 'x', calls: 'not-an-array' },
      { text: 12, calls: [] },
    ]) {
      const provider: Provider = { id: 'bad-provider', async generate() { return response as ModelResponse; } };
      const env = await makeEnv({
        limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
        provider,
      });
      try {
        await env.agent.enqueue('x', 'next-turn');
        const results = await env.agent.run();
        assert.equal(results[0].status, 'failed');
        assert.equal(results[0].error?.code, 'INVALID_MODEL_RESPONSE');
        assert.equal(eventsOfType(env.events, 'tool.started').length, 0);
      } finally {
        await disposeEnv(env);
      }
    }
    void t2;
  });
});

test('A16c registry and configuration validation fail fast', async (t) => {
  const registry = new ToolRegistryImpl();
  const good = simpleTool('good_tool', 'x');
  registry.register(good);
  assert.throws(
    () => registry.register(good),
    (error: unknown) => error instanceof KernelError && error.code === 'DUPLICATE_TOOL',
  );
  assert.throws(
    () => registry.register({ ...simpleTool('BadName', 'x') }),
    (error: unknown) => error instanceof KernelError && error.code === 'INVALID_TOOL',
  );
  assert.throws(
    () => registry.register({ ...simpleTool('missing_dangerous', 'x'), dangerous: undefined } as unknown as Tool),
    (error: unknown) => error instanceof KernelError && error.code === 'INVALID_TOOL',
  );
  assert.throws(
    () => registry.register({ ...simpleTool('missing_schema', 'x'), inputSchema: undefined } as unknown as Tool),
    (error: unknown) => error instanceof KernelError && error.code === 'INVALID_TOOL',
  );
  assert.equal(registry.unregister('good_tool'), true);
  registry.register(good);
  assert.equal(registry.version, 3);

  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const empty = path.join(root, 'empty.txt');
  await fs.writeFile(empty, '   \n');
  await rejectsWithCode(
    loadToolDescription(new URL(`file://${path.join(root, 'missing.txt')}`)),
    'TOOL_PROMPT_MISSING',
  );
  await rejectsWithCode(
    loadToolDescription(new URL(`file://${empty}`)),
    'TOOL_PROMPT_MISSING',
  );

  await rejectsWithCode(
    loadPermissionConfig(path.join(root, 'no-such-permissions.json')),
    'INVALID_PERMISSION_CONFIG',
  );
  for (const config of [
    { version: 2, rules: [] },
    { version: 1, rules: [{ tool: 'echo', action: 'maybe' }] },
    { version: 1, rules: [{ tool: 'echo', action: 'allow', extra: true }] },
    { version: 1, rules: 'nope' },
    { version: 1, rules: [], extra: true },
  ]) {
    assert.throws(
      () => parsePermissionConfig(config),
      (error: unknown) => error instanceof KernelError && error.code === 'INVALID_PERMISSION_CONFIG',
    );
  }
});

test('A16d resume rejects configuration that disagrees with the log', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await canonical(root);
  const logPath = path.join(root, 'mismatch.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, {
    workspace,
    providerId: 'fake',
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    permissionRules: [],
  });
  await session.close();
  const reopen = new JsonlEventLog(logPath);
  await rejectsWithCode(
    Session.resume(reopen, {
      workspace: path.join(root, 'other'),
      providerId: 'fake',
    }),
    'SESSION_CONFIG_MISMATCH',
  );
});

/* ------------------------------------------------------------------ */
/* A17 - completion boundary race                                     */
/* ------------------------------------------------------------------ */

test('A17a an interjection before completion keeps the current turn alive', async (t) => {
  const entered = deferred();
  const gate = deferred();
  const provider = new TestProvider(async (request, index) => {
    if (index === 0) {
      entered.resolve();
      await waitGate(gate.promise, request.signal);
      return { text: 'first', calls: [] };
    }
    return { text: 'second', calls: [] };
  });
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
    provider,
  });
  await finish(t, env);
  const stepWait = waitForEvent(env.session, (event) => event.type === 'step.started', 'first step');
  await env.agent.enqueue('A', 'next-turn');
  const runPromise = env.agent.run();
  await stepWait;
  await entered.promise;
  const supplementId = await env.agent.enqueue('stay', 'next-step');
  gate.resolve();
  const results = await runPromise;
  assert.equal(results[0].status, 'completed');
  assert.equal(results[0].finalText, 'second');
  assert.equal(env.session.state.turns[0].steps.length, 2);
  assert.deepEqual(env.session.state.turns[0].steps[1].inputIds, [supplementId]);
  assert.equal(env.session.state.turns[0].steps[0].inputIds.length, 0);
  assert.deepEqual(env.session.state.nextStep, []);

  const read = await readLogEvents(env.logPath);
  const live = plain(env.session.state);
  assert.deepEqual(plain(replay(read.events)), live);
  assert.deepEqual(plain(replay(read.events)), plain(replay(read.events)));
});

test('A17b an interjection after completion waits for a new turn', async (t) => {
  const env = await makeEnv({
    limits: { maxParallelToolCalls: 2, readFileMaxBytes: 65536 },
  });
  await finish(t, env);
  await env.agent.enqueue('A', 'next-turn');
  const first = await env.agent.run();
  assert.equal(first[0].status, 'completed');
  const lateId = await env.agent.enqueue('late', 'next-step');
  assert.deepEqual(env.session.state.nextStep.map((input) => input.id), [lateId]);
  assert.equal(env.session.state.turns[0].steps.length, 2);

  await env.agent.enqueue('B', 'next-turn');
  const second = await env.agent.run();
  assert.equal(second[0].status, 'completed');
  assert.equal(second[0].turn, 2);
  assert.deepEqual(env.session.state.turns[1].steps[0].inputIds, [lateId]);
  assert.equal(env.session.state.turns[0].steps.length, 2, 'the old turn is untouched');

  const read = await readLogEvents(env.logPath);
  const live = plain(env.session.state);
  assert.deepEqual(plain(replay(read.events)), live);
  assert.deepEqual(plain(replay(read.events)), plain(replay(read.events)));
});

/* ------------------------------------------------------------------ */
/* Decided Q1-Q3 defaults                                             */
/* ------------------------------------------------------------------ */

test('Q2 the default read limit is enforced at 51200 bytes without truncation', async (t) => {
  const env = await makeEnv({ countBuiltins: true });
  await finish(t, env);
  const big = path.join(env.workspace, 'big-default.txt');
  const fits = path.join(env.workspace, 'fits-default.txt');
  await fs.writeFile(big, 'x'.repeat(51201));
  await fs.writeFile(fits, 'y'.repeat(51200));

  await env.agent.enqueue('read:big-default.txt', 'next-turn');
  const tooLarge = await env.agent.run();
  assert.equal(tooLarge[0].status, 'completed');
  assert.equal(tooLarge[0].finalText, '总结：工具未成功（FILE_TOO_LARGE）');

  await env.agent.enqueue('read:fits-default.txt', 'next-turn');
  const fit = await env.agent.run();
  assert.equal(fit[0].status, 'completed');
  assert.equal(fit[0].finalText?.startsWith('总结：yyy'), true);
  assert.equal(fit[0].finalText?.length, '总结：'.length + 51200);
});

test('Q1-Q3 defaults are recorded in session.created when inputs are omitted', async (t) => {
  const root = await tempDir();
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });
  const workspace = await canonical(root);
  const logPath = path.join(root, 'defaults-session.jsonl');
  const log = new JsonlEventLog(logPath);
  const session = await Session.startNew(log, { workspace, providerId: 'fake' });
  try {
    assert.equal(session.state.limits.maxSteps, 200);
    assert.equal(session.state.limits.maxParallelToolCalls, DEFAULT_MAX_PARALLEL_TOOL_CALLS);
    assert.equal(session.state.limits.maxParallelToolCalls, Number.MAX_SAFE_INTEGER);
    assert.equal(session.state.limits.readFileMaxBytes, DEFAULT_READ_FILE_MAX_BYTES);
    assert.equal(session.state.limits.readFileMaxBytes, 51200);
    assert.deepEqual(session.state.permissionRules, []);
  } finally {
    await session.close();
  }
  const read = await readLogEvents(logPath);
  const created = read.events[0];
  assert.equal(created.type, 'session.created');
  assert.deepEqual((created.data as { limits: unknown }).limits, {
    maxSteps: 200,
    maxParallelToolCalls: Number.MAX_SAFE_INTEGER,
    readFileMaxBytes: 51200,
  });
  assert.deepEqual((created.data as { permissionRules: unknown }).permissionRules, []);

  const partial = resolveLimits({ maxParallelToolCalls: 2 });
  assert.equal(partial.maxParallelToolCalls, 2);
  assert.equal(partial.readFileMaxBytes, 51200);
  assert.equal(partial.maxSteps, 200);
});
/* ------------------------------------------------------------------ */
/* Streaming display channel                                           */
/* ------------------------------------------------------------------ */

test('A18 model text deltas are display-only and the log keeps model.responded', async (t) => {
  const deltas: Array<{ turn: number; step: number; text: string }> = [];
  const provider = new TestProvider((request) => {
    request.onTextDelta?.('你');
    request.onTextDelta?.('好');
    return { text: '你好', calls: [] };
  });
  const env = await makeEnv({
    provider,
    onModelDelta: (info) => deltas.push(info),
  });
  await finish(t, env);

  await env.agent.enqueue('hi');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.deepEqual(deltas, [
    { turn: 1, step: 1, text: '你' },
    { turn: 1, step: 1, text: '好' },
  ]);

  const responded = eventsOfType(env.events, 'model.responded');
  assert.equal(responded.length, 1, 'model.responded remains the single committed fact');
  assert.equal((responded[0].data as { text: string }).text, '你好');
  assert.equal(
    env.events.some((event) => /delta/i.test(event.type)),
    false,
    'no delta event is committed to the live stream',
  );
  const logged = await readLogEvents(env.logPath);
  assert.equal(
    logged.events.some((event) => /delta/i.test(event.type)),
    false,
    'no delta event reaches the JSONL log',
  );
  assert.deepEqual(
    logged.events
      .filter((event) => event.type !== 'session.created')
      .map((event) => event.type),
    env.events.map((event) => event.type),
    'log and live event streams stay identical',
  );
});

test('A18b cancellation stops model deltas and commits no partial response', async (t) => {
  const deltas: Array<{ turn: number; step: number; text: string }> = [];
  const entered = deferred();
  let captured: ModelRequest | null = null;
  const provider: Provider = {
    id: 'stream-cancel-provider',
    async generate(request: ModelRequest): Promise<ModelResponse> {
      captured = request;
      entered.resolve();
      await abortableForever(request.signal);
      return { text: 'never', calls: [] };
    },
  };
  const env = await makeEnv({
    provider,
    onModelDelta: (info) => deltas.push(info),
  });
  await finish(t, env);

  const stepWait = waitForEvent(env.session, (event) => event.type === 'step.started', 'step');
  await env.agent.enqueue('long answer');
  const runPromise = env.agent.run();
  await stepWait;
  await entered.promise;

  const active = captured as ModelRequest | null;
  assert.ok(active !== null);
  active.onTextDelta?.('before cancel');
  assert.deepEqual(deltas, [{ turn: 1, step: 1, text: 'before cancel' }]);

  assert.equal(await env.agent.cancelTurn({ kind: 'user', message: 'stop' }), true);
  const results = await runPromise;
  assert.equal(results[0].status, 'canceled');

  active.onTextDelta?.('after cancel');
  assert.deepEqual(deltas, [{ turn: 1, step: 1, text: 'before cancel' }],
    'deltas after the abort are dropped');

  assert.equal(eventsOfType(env.events, 'model.responded').length, 0,
    'a canceled model call commits no response');
  const logged = await readLogEvents(env.logPath);
  assert.equal(logged.events.some((event) => event.type === 'model.responded'), false);
  assert.equal(logged.events.some((event) => /delta/i.test(event.type)), false);
});

/* ------------------------------------------------------------------ */
/* Identity system prompt                                              */
/* ------------------------------------------------------------------ */

test('A19 identity prompt is the first message of the request and stays out of the log', async (t) => {
  const provider = new TestProvider(() => ({ text: '好的', calls: [] }));
  const env = await makeEnv({ provider, systemPrompt: DEFAULT_SYSTEM_PROMPT });
  await finish(t, env);

  await env.agent.enqueue('你好');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');

  assert.equal(provider.requests.length, 1);
  const first = provider.requests[0].messages[0];
  assert.equal(first.role, 'system');
  assert.equal(first.role === 'system' ? first.text : '', DEFAULT_SYSTEM_PROMPT);
  assert.match(first.role === 'system' ? first.text : '', /LuLuClaw/);
  assert.match(first.role === 'system' ? first.text : '', /lzh/);
  assert.equal(
    provider.requests[0].messages.filter((message) => message.role === 'system').length,
    1,
    'the identity appears exactly once in a normal request',
  );

  const logged = await readLogEvents(env.logPath);
  const serialized = JSON.stringify(logged.events);
  assert.equal(serialized.includes('LuLuClaw（橘色大水豚'), false,
    'the identity prompt is never written to the event log');
  assert.equal(serialized.includes('由 lzh 开发'), false);
});

test('A19b truncation retry orders identity, hint, then history without duplicates', async (t) => {
  const provider = new TestProvider((_request, index) => index === 0
    ? { text: '', calls: [], truncated: true, stopReason: 'length' }
    : { text: 'recovered answer', calls: [] });
  const env = await makeEnv({
    provider,
    systemPrompt: DEFAULT_SYSTEM_PROMPT,
    execution: {
      config: {
        observe: true,
        deadlines: true,
        completion: false,
        progress: false,
        maxTruncationRecoveries: 1,
        truncationRetryMaxOutputTokens: 4096,
      },
    },
  });
  await finish(t, env);

  await env.agent.enqueue('请生成较长内容');
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.equal(provider.requests.length, 2);

  const [initial, retry] = provider.requests;
  assert.deepEqual(
    initial.messages.filter((message) => message.role === 'system').map((message) => message.text),
    [DEFAULT_SYSTEM_PROMPT],
    'the first request carries only the identity prompt',
  );
  const systemMessages = retry.messages.filter((message) => message.role === 'system');
  assert.equal(systemMessages.length, 2, 'identity + truncation hint only');
  assert.equal(systemMessages[0].text, DEFAULT_SYSTEM_PROMPT);
  assert.match(systemMessages[1].text, /截断/);
  assert.equal(retry.messages[0], systemMessages[0]);
  assert.equal(retry.messages[1], systemMessages[1]);
  for (const request of provider.requests) {
    assert.equal(
      request.messages.filter((message) =>
        message.role === 'system' && message.text === DEFAULT_SYSTEM_PROMPT).length,
      1,
      'the identity is never duplicated',
    );
  }

  const logged = await readLogEvents(env.logPath);
  assert.equal(JSON.stringify(logged.events).includes('LuLuClaw（橘色大水豚'), false);
});


test('mount_directory adds a replayable mount and files stay accessible after resume', async (t) => {
  const mountRoot = await canonical(await tempDir('bjm-agent-mount-root-'));
  const project = path.join(mountRoot, 'project');
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(project, 'README.md'), 'mounted after resume\n');
  const realProject = await fs.realpath(project);
  const provider = new TestProvider((_request, index) => {
    if (index === 0) {
      return {
        text: '',
        calls: [{ id: 'mount-1', name: 'mount_directory', args: { path: project } }],
      };
    }
    if (index === 1) {
      return {
        text: '',
        calls: [{ id: 'read-1', name: 'read_file', args: { path: path.join(realProject, 'README.md') } }],
      };
    }
    return { text: 'mounted', calls: [] };
  });
  const mountTool = await createMountDirectoryTool([mountRoot]);
  const env = await makeEnv({
    provider,
    tools: [mountTool],
    permissionRules: [{ tool: 'mount_directory', action: 'allow' }],
  });
  t.after(async () => {
    env.unsubscribe();
    await env.session.close().catch(() => undefined);
    await fs.rm(env.root, { recursive: true, force: true });
    await fs.rm(mountRoot, { recursive: true, force: true });
  });

  await env.agent.enqueue(`mount ${project} and list it`);
  const results = await env.agent.run();
  assert.equal(results[0].status, 'completed');
  assert.deepEqual(env.session.state.mounts, [realProject]);
  const added = env.events.filter((event) => event.type === 'mount.added');
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].data, { path: realProject });
  const readEvent = env.events.find((event) => event.type === 'tool.finished' && event.data.callId === 'read-1');
  assert.equal(readEvent?.type, 'tool.finished');
  assert.equal((readEvent?.data as { output?: string }).output, 'mounted after resume\n');

  await env.session.close();
  const resumedLog = new JsonlEventLog(env.logPath);
  const resumed = await Session.resume(resumedLog);
  try {
    assert.deepEqual(resumed.state.mounts, [realProject]);
    const read = await createReadFileTool();
    const text = await read.execute(
      { path: path.join(realProject, 'README.md') },
      {
        workspace: env.workspace,
        mounts: resumed.state.mounts,
        turn: 1,
        step: 1,
        callId: 'read-after-resume',
        signal: new AbortController().signal,
        readFileMaxBytes: 51200,
      },
    );
    assert.equal(text, 'mounted after resume\n');
  } finally {
    await resumed.close();
  }
});
