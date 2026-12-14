/**
 * Append-only JSONL event log.
 *
 * All append/read/truncate/close operations are serialized on one chain so
 * bytes cannot interleave. A record is only considered committed after the
 * full line (including LF) has been written and fsync has succeeded.
 */

import { promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import type {
  AgentEvent,
  LogReadResult,
} from './types.ts';
import {
  KernelError,
  isKnownEventType,
  isPlainObject,
} from './types.ts';

export interface EventLogFaults {
  /** Called immediately before a line is written; throw to simulate I/O failure. */
  beforeWrite?: (event: AgentEvent, appendIndex: number) => void;
  /** Called after the line bytes were written but before fsync; throw to simulate sync failure. */
  beforeSync?: (event: AgentEvent, appendIndex: number) => void;
}

export interface EventLogOptions {
  readonly faults?: EventLogFaults;
}

type OpenMode = 'new' | 'existing' | 'readonly';

function logIoError(message: string, cause: unknown): KernelError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new KernelError('LOG_IO_FAILED', `${message}: ${detail}`);
}

export class JsonlEventLog {
  readonly path: string;
  #handle: FileHandle | null = null;
  #size = 0;
  #mode: OpenMode | null = null;
  #broken = false;
  #appendIndex = 0;
  #chain: Promise<unknown> = Promise.resolve();
  readonly #faults: EventLogFaults | undefined;

  constructor(path: string, options: EventLogOptions = {}) {
    this.path = path;
    this.#faults = options.faults;
  }

  get isOpen(): boolean {
    return this.#handle !== null;
  }

  get isBroken(): boolean {
    return this.#broken;
  }

  async openNew(): Promise<void> {
    await this.#serial(async () => {
      if (this.#handle !== null) {
        throw new KernelError('LOG_ALREADY_OPEN', 'event log is already open');
      }
      try {
        this.#handle = await fs.open(this.path, 'wx');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EEXIST') {
          throw new KernelError('SESSION_EXISTS', `log already exists: ${this.path}`);
        }
        throw logIoError(`cannot create log ${this.path}`, error);
      }
      this.#mode = 'new';
      this.#size = 0;
    });
  }

  async openExisting(options: { readonly readOnly?: boolean } = {}): Promise<void> {
    await this.#serial(async () => {
      if (this.#handle !== null) {
        throw new KernelError('LOG_ALREADY_OPEN', 'event log is already open');
      }
      try {
        this.#handle = await fs.open(this.path, options.readOnly === true ? 'r' : 'r+');
        const stat = await this.#handle.stat();
        this.#size = stat.size;
      } catch (error) {
        throw logIoError(`cannot open log ${this.path}`, error);
      }
      this.#mode = options.readOnly === true ? 'readonly' : 'existing';
    });
  }

  #serial<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(operation, operation);
    this.#chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #requireWritable(): FileHandle {
    if (this.#handle === null) {
      throw new KernelError('LOG_NOT_OPEN', 'event log is not open');
    }
    if (this.#broken) {
      throw new KernelError('LOG_IO_FAILED', 'event log is closed after an I/O failure');
    }
    if (this.#mode === 'readonly') {
      throw new KernelError('LOG_READ_ONLY', 'event log was opened read-only');
    }
    return this.#handle;
  }

  append(event: AgentEvent): Promise<void> {
    return this.#serial(async () => {
      const handle = this.#requireWritable();
      const bytes = Buffer.from(`${JSON.stringify(event)}\n`, 'utf8');
      const index = this.#appendIndex;
      try {
        this.#faults?.beforeWrite?.(event, index);
        let offset = 0;
        while (offset < bytes.length) {
          const result = await handle.write(bytes, offset, bytes.length - offset, this.#size + offset);
          if (result.bytesWritten <= 0) {
            throw new KernelError('LOG_IO_FAILED', 'short write made no progress');
          }
          offset += result.bytesWritten;
        }
        this.#faults?.beforeSync?.(event, index);
        await handle.sync();
        this.#size += bytes.length;
        this.#appendIndex += 1;
      } catch (error) {
        this.#broken = true;
        if (error instanceof KernelError) throw error;
        throw logIoError('append failed', error);
      }
    });
  }

  read(): Promise<LogReadResult> {
    return this.#serial(async () => {
      let raw: Buffer;
      try {
        raw = await fs.readFile(this.path);
      } catch (error) {
        throw logIoError(`cannot read log ${this.path}`, error);
      }
      const lastNewline = raw.lastIndexOf(0x0a);
      const committedEnd = lastNewline < 0 ? 0 : lastNewline + 1;
      const truncatedBytes = raw.length - committedEnd;
      const committed = raw.subarray(0, committedEnd);
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(committed);
      } catch {
        throw new KernelError('LOG_CORRUPT', 'complete log prefix is not valid UTF-8');
      }
      const events: AgentEvent[] = [];
      if (text.length > 0) {
        const lines = text.split('\n');
        // A committed prefix always ends in LF, so the final element is ''.
        lines.pop();
        for (let index = 0; index < lines.length; index += 1) {
          const line = lines[index];
          if (line.length === 0) {
            throw new KernelError('LOG_CORRUPT', `empty log line at line ${index + 1}`);
          }
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            throw new KernelError('LOG_CORRUPT', `invalid JSON at line ${index + 1}`);
          }
          events.push(validateEnvelope(parsed, index + 1));
        }
      }
      return Object.freeze({
        events: Object.freeze(events) as readonly AgentEvent[],
        committedBytes: committedEnd,
        truncatedBytes,
      });
    });
  }

  truncate(committedBytes: number): Promise<void> {
    return this.#serial(async () => {
      const handle = this.#requireWritable();
      if (!Number.isSafeInteger(committedBytes) || committedBytes < 0) {
        throw new KernelError('LOG_CORRUPT', 'invalid truncate offset');
      }
      const stat = await handle.stat();
      if (stat.size < committedBytes) {
        throw new KernelError('LOG_CORRUPT', 'truncate offset is beyond file size');
      }
      try {
        await handle.truncate(committedBytes);
        await handle.sync();
        this.#size = committedBytes;
      } catch (error) {
        this.#broken = true;
        throw logIoError('truncate failed', error);
      }
    });
  }

  close(): Promise<void> {
    return this.#serial(async () => {
      const handle = this.#handle;
      this.#handle = null;
      this.#mode = null;
      if (handle === null) return;
      try {
        await handle.close();
      } catch (error) {
        throw logIoError('close failed', error);
      }
    });
  }
}

function validateEnvelope(value: unknown, lineNumber: number): AgentEvent {
  if (!isPlainObject(value)) {
    throw new KernelError('LOG_CORRUPT', `log line ${lineNumber} is not a JSON object`);
  }
  if (value.version !== 1) {
    throw new KernelError(
      'LOG_VERSION_UNSUPPORTED',
      `unsupported event version at line ${lineNumber}: ${String(value.version)}`,
    );
  }
  if (typeof value.sessionId !== 'string' || value.sessionId.length === 0) {
    throw new KernelError('LOG_CORRUPT', `missing sessionId at line ${lineNumber}`);
  }
  if (!Number.isSafeInteger(value.seq) || (value.seq as number) < 1) {
    throw new KernelError('LOG_CORRUPT', `invalid seq at line ${lineNumber}`);
  }
  if (typeof value.at !== 'string') {
    throw new KernelError('LOG_CORRUPT', `missing at at line ${lineNumber}`);
  }
  if (typeof value.type !== 'string' || !isKnownEventType(value.type)) {
    throw new KernelError('LOG_CORRUPT', `unknown event type at line ${lineNumber}`);
  }
  if (!isPlainObject(value.data)) {
    throw new KernelError('LOG_CORRUPT', `missing data at line ${lineNumber}`);
  }
  return value as unknown as AgentEvent;
}