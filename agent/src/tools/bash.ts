/**
 * Execute a shell command in the workspace (dangerous).
 *
 * WARNING: there is no sandbox. The command can read/write outside the
 * workspace and access the host. It is dangerous=true and default-asks.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { JsonValue, Tool, ToolContext } from '../types.ts';
import { KernelError } from '../types.ts';
import { loadToolDescription } from './registry.ts';
import { asObject, ensureFields, integerField, stringField } from './args.ts';
import { MAX_BASH_OUTPUT_BYTES } from './paths.ts';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const KILL_GRACE_MS = 1_500;

const SCHEMA = {
  type: 'object',
  properties: {
    command: { type: 'string' },
    timeoutMs: { type: 'integer', minimum: 1, maximum: 120000 },
  },
  required: ['command'],
  additionalProperties: false,
} as const;

let cached: Tool | null = null;

function parse(args: JsonValue): { command: string; timeoutMs: number } {
  const object = asObject(args, 'bash');
  ensureFields(object, 'bash', ['command', 'timeoutMs'], ['command']);
  return {
    command: stringField(object, 'bash', 'command', { nonBlank: true }),
    timeoutMs: integerField(object, 'bash', 'timeoutMs', {
      fallback: DEFAULT_TIMEOUT_MS,
      min: 1,
      max: MAX_TIMEOUT_MS,
    }),
  };
}

interface Capture {
  chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

function appendCapture(capture: Capture, chunk: Buffer): void {
  if (capture.bytes >= MAX_BASH_OUTPUT_BYTES) {
    capture.truncated = true;
    return;
  }
  const remaining = MAX_BASH_OUTPUT_BYTES - capture.bytes;
  if (chunk.length > remaining) {
    capture.chunks.push(chunk.subarray(0, remaining));
    capture.bytes += remaining;
    capture.truncated = true;
    return;
  }
  capture.chunks.push(chunk);
  capture.bytes += chunk.length;
}

function renderStream(name: string, capture: Capture): string {
  const text = Buffer.concat(capture.chunks).toString('utf8');
  return `${name}${capture.truncated ? ' (truncated)' : ''}:\n${text}${text.length > 0 && !text.endsWith('\n') ? '\n' : ''}`;
}

function formatResult(exitCode: number | null, signal: NodeJS.Signals | null, stdout: Capture, stderr: Capture): string {
  const code = exitCode === null ? `signal ${signal ?? 'unknown'}` : String(exitCode);
  return `exit_code: ${code}\n${renderStream('stdout', stdout)}${renderStream('stderr', stderr)}`;
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // ignore
    }
  }
}

export async function createBashTool(): Promise<Tool> {
  if (cached !== null) return cached;
  const description = await loadToolDescription(new URL('./bash.txt', import.meta.url));
  cached = Object.freeze({
    name: 'bash',
    description,
    inputSchema: SCHEMA,
    dangerous: true,
    validate(args: JsonValue): void {
      parse(args);
    },
    async execute(args: JsonValue, context: ToolContext): Promise<string> {
      const params = parse(args);
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', 'bash canceled before start');
      const stdout: Capture = { chunks: [], bytes: 0, truncated: false };
      const stderr: Capture = { chunks: [], bytes: 0, truncated: false };
      let child: ChildProcess;
      try {
        child = spawn('/bin/sh', ['-c', params.command], {
          cwd: context.workspace,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: process.env,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new KernelError('BASH_SPAWN_FAILED', `cannot start command: ${detail}`);
      }
      child.stdout?.on('data', (chunk: Buffer) => appendCapture(stdout, chunk));
      child.stderr?.on('data', (chunk: Buffer) => appendCapture(stderr, chunk));

      let timedOut = false;
      let canceled = false;
      let terminating = false;
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      let timeoutTimer: ReturnType<typeof setTimeout> | null = null;

      const terminate = (reason: 'timeout' | 'canceled'): void => {
        if (reason === 'timeout') timedOut = true;
        else canceled = true;
        if (terminating) return;
        terminating = true;
        signalGroup(child, 'SIGTERM');
        killTimer = setTimeout(() => {
          signalGroup(child, 'SIGKILL');
        }, KILL_GRACE_MS);
      };
      const onAbort = (): void => terminate('canceled');
      context.signal.addEventListener('abort', onAbort, { once: true });
      if (context.signal.aborted) terminate('canceled');
      timeoutTimer = setTimeout(() => terminate('timeout'), params.timeoutMs);

      const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        child.once('error', (error) => {
          reject(new KernelError('BASH_SPAWN_FAILED', `cannot run command: ${error.message}`));
        });
        child.once('close', (code, signal) => resolve({ code, signal }));
      }).finally(() => {
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (killTimer !== null) clearTimeout(killTimer);
        context.signal.removeEventListener('abort', onAbort);
      });

      const output = formatResult(result.code, result.signal, stdout, stderr);
      if (canceled) throw new KernelError('TOOL_CANCELED', `command canceled\n${output}`);
      if (timedOut) {
        throw new KernelError('BASH_TIMEOUT', `command timed out after ${params.timeoutMs} ms\n${output}`);
      }
      if (result.code !== 0) {
        throw new KernelError(
          'BASH_EXIT_NONZERO',
          `command exited with ${result.code === null ? `signal ${result.signal ?? 'unknown'}` : `code ${result.code}`}\n${output}`,
        );
      }
      if (context.signal.aborted) throw new KernelError('TOOL_CANCELED', `command canceled\n${output}`);
      return output;
    },
  });
  return cached;
}