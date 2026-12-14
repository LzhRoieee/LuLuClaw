/**
 * Thin CLI over the kernel. No HTTP server, no framework, no SDK.
 *
 * Commands: run, run --resume, run ... --stdin-jsonl, replay.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';
import type {
  AgentEvent,
  CancelCause,
  PermissionConfig,
  PermissionRule,
  Provider,
  QueueTarget,
  TurnResult,
} from './types.ts';
import type { ContextConfig } from './context/config.ts';
import { loadContextConfigFile } from './context/config.ts';
import type { ExecutionConfig } from './execution/config.ts';
import { loadExecutionConfigFile } from './execution/config.ts';
import {
  failureOf,
  isPlainObject,
} from './types.ts';
import {
  JsonlEventLog,
} from './event-log.ts';
import {
  DEFAULT_PERMISSION_RULES,
  Session,
  replay,
  resolveLimits,
  type SessionConfigInput,
} from './session.ts';
import {
  loadPermissionConfig,
} from './permissions.ts';
import {
  createAgent,
  type AgentImpl,
} from './agent.ts';
import { FakeProvider } from './providers/fake.ts';
import {
  createAnthropicProvider,
} from './providers/anthropic.ts';
import {
  loadProviderEnv,
} from './providers/provider-env.ts';
import { createBuiltinTools } from './tools/builtins.ts';
import { createRegistry, type ToolRegistryImpl } from './tools/registry.ts';
import { loadSystemPrompt } from './context/system-prompt.ts';
import { loadMountRoots } from './mounts.ts';

class CliError extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

interface ParsedFlags {
  readonly values: Map<string, string>;
  readonly booleans: Set<string>;
}

const VALUE_FLAGS = new Set([
  '--provider',
  '--workspace',
  '--log',
  '--permissions',
  '--max-parallel-tool-calls',
  '--read-file-max-bytes',
  '--input',
  '--model',
  '--max-tokens',
  '--execution-config',
]);
const BOOLEAN_FLAGS = new Set(['--resume', '--stdin-jsonl', '--execution-off']);

function parseFlags(args: readonly string[]): ParsedFlags {
  const values = new Map<string, string>();
  const booleans = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (BOOLEAN_FLAGS.has(arg)) {
      if (booleans.has(arg)) throw new CliError(`duplicate flag: ${arg}`);
      booleans.add(arg);
      continue;
    }
    if (VALUE_FLAGS.has(arg)) {
      if (values.has(arg)) throw new CliError(`duplicate flag: ${arg}`);
      const next = args[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new CliError(`missing value for ${arg}`);
      }
      values.set(arg, next);
      index += 1;
      continue;
    }
    throw new CliError(`unknown argument: ${arg}`);
  }
  return { values, booleans };
}

function requireFlag(flags: ParsedFlags, name: string): string {
  const value = flags.values.get(name);
  if (value === undefined) throw new CliError(`missing required flag: ${name}`);
  return value;
}

function parsePositiveInt(raw: string, name: string): number {
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new CliError(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new CliError(`${name} must be a positive safe integer`);
  }
  return value;
}

function resolvePath(raw: string): string {
  return path.resolve(process.cwd(), raw);
}

async function canonicalWorkspace(raw: string): Promise<string> {
  const resolved = resolvePath(raw);
  try {
    const real = await fs.realpath(resolved);
    const stat = await fs.stat(real);
    if (!stat.isDirectory()) throw new CliError(`workspace is not a directory: ${raw}`);
    return real;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError(`workspace does not exist or is not accessible: ${raw}`);
  }
}

async function buildRegistry(): Promise<ToolRegistryImpl> {
  return createRegistry(await createBuiltinTools({ mountRoots: await loadMountRoots() }));
}

/**
 * Context thresholds live in config/context.json. A missing file falls back
 * to the compiled defaults so an older checkout still runs.
 */
async function loadAgentContextOptions(): Promise<{ readonly config?: Partial<ContextConfig> }> {
  const configPath = path.resolve(import.meta.dirname, '..', 'config', 'context.json');
  try {
    return { config: await loadContextConfigFile(configPath) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'CONTEXT_CONFIG_MISSING') {
      return {};
    }
    throw error;
  }
}

/**
 * Execution controls live in config/execution.json. `--execution-off` is the
 * baseline for the paired comparison experiment; `--execution-config` points
 * at another partial file. A missing default file falls back to defaults.
 */
async function loadAgentExecutionOptions(flags: ParsedFlags): Promise<{
  readonly config?: Partial<ExecutionConfig>;
}> {
  if (flags.booleans.has('--execution-off')) {
    return { config: { enabled: false } };
  }
  const explicit = flags.values.get('--execution-config');
  const configPath = explicit === undefined
    ? path.resolve(import.meta.dirname, '..', 'config', 'execution.json')
    : resolvePath(explicit);
  try {
    return { config: await loadExecutionConfigFile(configPath) };
  } catch (error) {
    if (explicit === undefined &&
      error instanceof Error && 'code' in error && error.code === 'EXECUTION_CONFIG_MISSING') {
      return {};
    }
    throw error;
  }
}

function requestedModel(flags: ParsedFlags): string | undefined {
  return flags.values.get('--model') ?? process.env.LULUCLAW_PROVIDER_MODEL;
}

function requestedMaxTokens(flags: ParsedFlags): number | undefined {
  if (!flags.values.has('--max-tokens')) return undefined;
  return parsePositiveInt(requireFlag(flags, '--max-tokens'), '--max-tokens');
}

async function buildProvider(providerId: string, flags: ParsedFlags): Promise<Provider> {
  const maxTokens = requestedMaxTokens(flags);
  if (providerId === 'fake') return new FakeProvider();
  if (providerId === 'anthropic') {
    const model = requestedModel(flags);
    if (model === undefined || model.length === 0) {
      throw new CliError(
        'anthropic provider requires --model <id> or LULUCLAW_PROVIDER_MODEL',
        2,
      );
    }
    const env = await loadProviderEnv();
    return createAnthropicProvider({
      apiKey: env.apiKey,
      baseURL: env.baseURL,
      model,
      ...(maxTokens === undefined ? {} : { maxTokens }),
    });
  }
  throw new CliError(`unsupported provider: ${providerId}`, 2);
}

async function loadRules(flags: ParsedFlags): Promise<readonly PermissionRule[]> {
  const file = flags.values.get('--permissions');
  if (file === undefined) return DEFAULT_PERMISSION_RULES;
  const config: PermissionConfig = await loadPermissionConfig(resolvePath(file));
  return config.rules;
}

function printFinalTexts(results: readonly TurnResult[]): void {
  for (const result of results) {
    // A partial/blocked receipt is printed too: it names saved artifacts and
    // explicitly lists what remains unverified instead of claiming success.
    if (result.finalText !== undefined) {
      process.stdout.write(`${result.finalText}\n`);
    }
  }
}

function resultExitCode(results: readonly TurnResult[], sigint: boolean): number {
  if (sigint) return 130;
  let code = 0;
  for (const result of results) {
    if (result.status === 'failed' || result.status === 'interrupted') code = 1;
    else if (result.status === 'canceled') code = 130;
  }
  return code;
}

function printTurnDiagnostics(results: readonly TurnResult[]): void {
  for (const result of results) {
    if (result.status === 'failed') {
      process.stderr.write(
        `turn ${result.turn} failed: ${result.error?.code ?? 'UNKNOWN'}: ${result.error?.message ?? ''}\n`,
      );
    } else if (result.status === 'canceled') {
      process.stderr.write(
        `turn ${result.turn} canceled (${result.cause?.kind ?? 'unknown'}): ${result.cause?.message ?? ''}\n`,
      );
    }
  }
}

function warnResidual(state: { readonly nextStep: readonly unknown[]; readonly nextTurn: readonly unknown[] }): void {
  if (state.nextStep.length > 0) {
    process.stderr.write(`warning: ${state.nextStep.length} next-step input(s) remain queued\n`);
  }
  if (state.nextTurn.length > 0) {
    process.stderr.write(`warning: ${state.nextTurn.length} next-turn input(s) remain queued\n`);
  }
}

async function runCommand(flags: ParsedFlags): Promise<number> {
  const resume = flags.booleans.has('--resume');
  const stdinMode = flags.booleans.has('--stdin-jsonl');
  const input = flags.values.get('--input');
  if (stdinMode && input !== undefined) {
    throw new CliError('--input and --stdin-jsonl are mutually exclusive');
  }
  if (resume) return runResume(flags, stdinMode, input);
  return runFresh(flags, stdinMode, input);
}

async function runFresh(
  flags: ParsedFlags,
  stdinMode: boolean,
  input: string | undefined,
): Promise<number> {
  if (input === undefined && !stdinMode) {
    throw new CliError('run requires --input or --stdin-jsonl');
  }
  const providerId = requireFlag(flags, '--provider');
  if (providerId !== 'fake' && providerId !== 'anthropic') {
    throw new CliError(`unsupported provider: ${providerId}`, 2);
  }
  const provider = await buildProvider(providerId, flags);
  const workspace = await canonicalWorkspace(requireFlag(flags, '--workspace'));
  const logPath = resolvePath(requireFlag(flags, '--log'));
  const limits = resolveLimits({
    ...(flags.values.has('--max-parallel-tool-calls')
      ? { maxParallelToolCalls: parsePositiveInt(requireFlag(flags, '--max-parallel-tool-calls'), '--max-parallel-tool-calls') }
      : {}),
    ...(flags.values.has('--read-file-max-bytes')
      ? { readFileMaxBytes: parsePositiveInt(requireFlag(flags, '--read-file-max-bytes'), '--read-file-max-bytes') }
      : {}),
  });
  const permissionRules = await loadRules(flags);
  const registry = await buildRegistry();

  await fs.mkdir(path.dirname(logPath), { recursive: true });
  const log = new JsonlEventLog(logPath);
  let session: Session;
  try {
    const config: SessionConfigInput = { workspace, providerId, limits, permissionRules };
    session = await Session.startNew(log, config);
  } catch (error) {
    throw mapStartupError(error);
  }
  const agent = createAgent({
    session,
    provider,
    registry,
    context: await loadAgentContextOptions(),
    execution: await loadAgentExecutionOptions(flags),
    systemPrompt: await loadSystemPrompt(),
  });

  if (stdinMode) {
    return runStdin(agent, session);
  }
  await agent.enqueue(input as string, 'next-turn');
  const results = await runWithSigint(agent);
  printFinalTexts(results);
  printTurnDiagnostics(results);
  warnResidual(session.state);
  await session.close();
  return resultExitCode(results, false);
}

async function runResume(
  flags: ParsedFlags,
  stdinMode: boolean,
  input: string | undefined,
): Promise<number> {
  const logPath = resolvePath(requireFlag(flags, '--log'));
  const log = new JsonlEventLog(logPath);
  let session: Session;
  try {
    session = await Session.resume(log);
  } catch (error) {
    throw mapStartupError(error);
  }
  try {
    const state = session.state;
    if (state.providerId !== 'fake' && state.providerId !== 'anthropic') {
      throw new CliError(`unsupported recorded provider: ${state.providerId}`, 2);
    }
    await assertResumeOverrides(flags, session);
    try {
      await fs.realpath(state.workspace);
    } catch {
      throw new CliError(`recorded workspace no longer exists: ${state.workspace}`, 2);
    }
    const registry = await buildRegistry();
    const provider = await buildProvider(state.providerId, flags);
    const agent = createAgent({
      session,
      provider,
      registry,
      context: await loadAgentContextOptions(),
      execution: await loadAgentExecutionOptions(flags),
      systemPrompt: await loadSystemPrompt(),
    });
    const recovery = session.lastRecovery;
    if (recovery === null) {
      process.stderr.write('recovery: no unfinished activity or tail to repair\n');
    } else {
      process.stderr.write(
        `recovery: interruptedTurn=${recovery.interruptedTurn === null ? 'null' : recovery.interruptedTurn} ` +
          `lastValidSeq=${recovery.lastValidSeqBeforeRecovery} truncatedBytes=${recovery.truncatedBytes}\n`,
      );
    }

    if (stdinMode) {
      return await runStdin(agent, session);
    }
    if (input !== undefined) {
      await agent.enqueue(input, 'next-turn');
    }
    let results: readonly TurnResult[] = [];
    if (session.state.nextTurn.length > 0) {
      results = await runWithSigint(agent);
      printFinalTexts(results);
      printTurnDiagnostics(results);
    }
    warnResidual(session.state);
    await session.close();
    return resultExitCode(results, false);
  } catch (error) {
    await session.close().catch(() => undefined);
    if (error instanceof CliError) throw error;
    throw mapStartupError(error);
  }
}

async function assertResumeOverrides(flags: ParsedFlags, session: Session): Promise<void> {
  const state = session.state;
  const provider = flags.values.get('--provider');
  if (provider !== undefined && provider !== state.providerId) {
    throw new CliError('SESSION_CONFIG_MISMATCH: provider differs from the log', 2);
  }
  const workspaceFlag = flags.values.get('--workspace');
  if (workspaceFlag !== undefined) {
    const workspace = await canonicalWorkspace(workspaceFlag);
    if (workspace !== state.workspace) {
      throw new CliError('SESSION_CONFIG_MISMATCH: workspace differs from the log', 2);
    }
  }
  if (flags.values.has('--max-parallel-tool-calls')) {
    const value = parsePositiveInt(
      requireFlag(flags, '--max-parallel-tool-calls'),
      '--max-parallel-tool-calls',
    );
    if (value !== state.limits.maxParallelToolCalls) {
      throw new CliError('SESSION_CONFIG_MISMATCH: maxParallelToolCalls differs from the log', 2);
    }
  }
  if (flags.values.has('--read-file-max-bytes')) {
    const value = parsePositiveInt(
      requireFlag(flags, '--read-file-max-bytes'),
      '--read-file-max-bytes',
    );
    if (value !== state.limits.readFileMaxBytes) {
      throw new CliError('SESSION_CONFIG_MISMATCH: readFileMaxBytes differs from the log', 2);
    }
  }
  if (flags.values.has('--permissions')) {
    const rules = await loadRules(flags);
    if (JSON.stringify(rules) !== JSON.stringify(state.permissionRules)) {
      throw new CliError('SESSION_CONFIG_MISMATCH: permission rules differ from the log', 2);
    }
  }
}

function runWithSigint(agent: AgentImpl): Promise<readonly TurnResult[]> {
  let interrupted = false;
  const onSigint = (): void => {
    if (interrupted) return;
    interrupted = true;
    void agent.cancelTurn({ kind: 'shutdown', message: 'SIGINT' }).catch(() => undefined);
  };
  process.on('SIGINT', onSigint);
  return agent.run().finally(() => {
    process.removeListener('SIGINT', onSigint);
  });
}

async function runStdin(agent: AgentImpl, session: Session): Promise<number> {
  const writeEvent = (event: AgentEvent): void => {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  };
  const unsubscribe = session.subscribe(writeEvent);
  try {
    const existing = await session.log.read();
    for (const event of existing.events) writeEvent(event);
  } catch (error) {
    unsubscribe();
    await session.close().catch(() => undefined);
    throw mapStartupError(error);
  }

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let stopping = false;
  let fatal: string | null = null;
  let sigint = false;
  let driverActive = false;
  let driverPromise: Promise<void> | null = null;
  let driverError: unknown = null;
  const results: TurnResult[] = [];

  const startDrive = (): void => {
    if (driverActive || stopping) return;
    driverActive = true;
    driverPromise = agent.run()
      .then((turnResults) => {
        results.push(...turnResults);
      })
      .catch((error: unknown) => {
        driverError = error;
      })
      .finally(() => {
        driverActive = false;
      });
  };

  const onSigint = (): void => {
    if (sigint) return;
    sigint = true;
    stopping = true;
    rl.close();
    void agent.cancelTurn({ kind: 'shutdown', message: 'SIGINT' }).catch(() => undefined);
  };
  process.on('SIGINT', onSigint);

  const failCommand = async (message: string): Promise<void> => {
    if (fatal !== null) return;
    fatal = message;
    stopping = true;
    process.stderr.write(`invalid input command: ${message}\n`);
    rl.close();
    try {
      await agent.cancelTurn({ kind: 'shutdown', message: 'invalid stdin command' });
    } catch {
      // Persistence failures are reported after the driver settles.
    }
  };

  try {
    for await (const line of rl) {
      if (stopping) break;
      try {
        await handleStdinLine(line, agent, startDrive);
      } catch (error) {
        await failCommand(error instanceof Error ? error.message : String(error));
        break;
      }
    }
    rl.close();
    if (driverPromise !== null) await driverPromise;
    if (driverError !== null) {
      process.stderr.write(`kernel error: ${failureOf(driverError, 'AGENT_ERROR').message}\n`);
    }
    printTurnDiagnostics(results);
    await session.close();
  } finally {
    process.removeListener('SIGINT', onSigint);
    unsubscribe();
  }

  if (sigint) return 130;
  if (fatal !== null) return 2;
  if (driverError !== null) return 1;
  warnResidual(session.state);
  return resultExitCode(results, false);
}

async function handleStdinLine(
  line: string,
  agent: AgentImpl,
  startDrive: () => void,
): Promise<void> {
  if (line.trim().length === 0) {
    throw new CliError('empty command line');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    throw new CliError('line is not valid JSON');
  }
  if (!isPlainObject(parsed)) throw new CliError('command must be a JSON object');
  const op = parsed.op;
  if (op === 'enqueue') {
    requireExactKeys(parsed, ['op', 'target', 'text']);
    if (parsed.target !== 'next-turn' && parsed.target !== 'next-step') {
      throw new CliError('enqueue target must be next-turn or next-step');
    }
    if (typeof parsed.text !== 'string' || parsed.text.trim().length === 0) {
      throw new CliError('enqueue text must be a non-empty string');
    }
    await agent.enqueue(parsed.text, parsed.target as QueueTarget);
    startDrive();
    return;
  }
  if (op === 'cancel') {
    requireExactKeys(parsed, ['op', 'scope', 'cause']);
    if (parsed.scope !== 'step' && parsed.scope !== 'turn') {
      throw new CliError('cancel scope must be step or turn');
    }
    const cause = parseCause(parsed.cause);
    if (parsed.scope === 'step' && cause.kind === 'shutdown') {
      throw new CliError('shutdown cause is only valid for a turn cancel');
    }
    if (parsed.scope === 'step') await agent.cancelStep(cause);
    else await agent.cancelTurn(cause);
    return;
  }
  if (op === 'run') {
    requireExactKeys(parsed, ['op']);
    if (agent.running) {
      process.stderr.write('AGENT_BUSY: a run is already active\n');
      return;
    }
    startDrive();
    return;
  }
  throw new CliError(`unknown op: ${String(op)}`);
}

function requireExactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) {
    throw new CliError(`command must contain exactly: ${keys.join(', ')}`);
  }
  for (const key of keys) {
    if (!actual.includes(key)) throw new CliError(`command is missing field: ${key}`);
  }
}

function parseCause(value: unknown): CancelCause {
  if (!isPlainObject(value)) throw new CliError('cause must be an object');
  requireExactKeys(value, ['kind', 'message']);
  if (value.kind !== 'user' && value.kind !== 'shutdown' && value.kind !== 'superseded') {
    throw new CliError('cause.kind must be user, shutdown or superseded');
  }
  if (typeof value.message !== 'string') throw new CliError('cause.message must be a string');
  return { kind: value.kind, message: value.message };
}

async function replayCommand(args: readonly string[]): Promise<number> {
  const flags = parseFlags(args);
  if (flags.booleans.size > 0 || flags.values.size !== 1 || !flags.values.has('--log')) {
    throw new CliError('replay requires exactly --log <path>');
  }
  const logPath = resolvePath(requireFlag(flags, '--log'));
  const log = new JsonlEventLog(logPath);
  try {
    await log.openExisting({ readOnly: true });
    const read = await log.read();
    const state = replay(read.events);
    const toolCalls = state.turns.flatMap((turn) =>
      turn.steps.flatMap((step) =>
        step.calls.map((call) => ({
          turn: turn.turn,
          step: step.step,
          callId: call.callId,
          name: call.name,
          status: call.status,
          ...(call.output === undefined ? {} : { output: call.output }),
          ...(call.error === undefined ? {} : { error: call.error }),
          ...(call.cause === undefined ? {} : { cause: call.cause }),
        })),
      ),
    );
    const output = {
      sessionId: state.sessionId,
      workspace: state.workspace,
      providerId: state.providerId,
      limits: state.limits,
      permissionRules: state.permissionRules,
      lastSeq: state.lastSeq,
      queues: { nextTurn: state.nextTurn, nextStep: state.nextStep },
      active: { turn: state.activeTurn, step: state.activeStep },
      unrecovered: state.activeTurn !== null || state.activeStep !== null,
      turns: state.turns,
      messages: state.messages,
      toolCalls,
      recoveries: state.recoveries,
      diagnostics: {
        committedBytes: read.committedBytes,
        truncatedBytes: read.truncatedBytes,
      },
    };
    process.stdout.write(`${JSON.stringify(output)}\n`);
    if (read.truncatedBytes > 0) {
      process.stderr.write(
        `warning: ${read.truncatedBytes} byte(s) of uncommitted tail were ignored; replay does not repair\n`,
      );
    }
    warnResidual(state);
    return 0;
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw mapStartupError(error, 1);
  } finally {
    await log.close().catch(() => undefined);
  }
}

function mapStartupError(error: unknown, defaultCode = 2): CliError {
  if (error instanceof CliError) return error;
  const failure = failureOf(error, 'CLI_ERROR');
  let code = defaultCode;
  if (
    failure.code === 'LOG_CORRUPT' ||
    failure.code === 'LOG_IO_FAILED' ||
    failure.code === 'LOG_VERSION_UNSUPPORTED'
  ) {
    code = 1;
  } else if (
    failure.code === 'AGENT_BUSY' ||
    failure.code === 'INVALID_AGENT_STATE' ||
    failure.code === 'INVALID_MODEL_RESPONSE' ||
    failure.code === 'PROVIDER_ERROR'
  ) {
    code = 1;
  }
  return new CliError(`${failure.code}: ${failure.message}`, code);
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  try {
    if (command === 'run') return await runCommand(parseFlags(rest));
    if (command === 'replay') return await replayCommand(rest);
    throw new CliError(`unknown command: ${String(command)} (expected run or replay)`);
  } catch (error) {
    const mapped = mapStartupError(error);
    process.stderr.write(`error: ${mapped.message}\n`);
    return mapped.exitCode;
  }
}

const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href) {
  const code = await main();
  process.exitCode = code;
}