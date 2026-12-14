/**
 * Explicit tool registry. Definitions are captured once, metadata is cloned
 * and frozen, and every step gets an isolated read-only snapshot.
 */

import { promises as fs } from 'node:fs';
import type {
  Tool,
  ToolDescriptor,
  ToolRegistry,
  ToolSnapshot,
} from '../types.ts';
import {
  KernelError,
  deepClone,
  deepFreeze,
  isPlainObject,
  isValidToolName,
} from '../types.ts';

/**
 * Read a tool prompt from a file next to its implementation. Missing or blank
 * prompts abort startup; prompts are never re-read while the agent runs.
 */
export async function loadToolDescription(url: URL): Promise<string> {
  let text: string;
  try {
    text = await fs.readFile(url, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('TOOL_PROMPT_MISSING', `cannot read tool prompt ${url.pathname}: ${detail}`);
  }
  if (text.trim().length === 0) {
    throw new KernelError('TOOL_PROMPT_MISSING', `tool prompt is empty: ${url.pathname}`);
  }
  return text;
}

class ReadonlyToolSnapshot implements ReadonlyMap<string, Readonly<Tool>> {
  readonly #map: Map<string, Readonly<Tool>>;

  constructor(map: Map<string, Readonly<Tool>>) {
    this.#map = map;
    Object.freeze(this);
  }

  get size(): number {
    return this.#map.size;
  }

  get(key: string): Readonly<Tool> | undefined {
    return this.#map.get(key);
  }

  has(key: string): boolean {
    return this.#map.has(key);
  }

  forEach(
    callbackfn: (value: Readonly<Tool>, key: string, map: ReadonlyMap<string, Readonly<Tool>>) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.#map) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  entries(): IterableIterator<[string, Readonly<Tool>]> {
    return this.#map.entries();
  }

  keys(): IterableIterator<string> {
    return this.#map.keys();
  }

  values(): IterableIterator<Readonly<Tool>> {
    return this.#map.values();
  }

  [Symbol.iterator](): IterableIterator<[string, Readonly<Tool>]> {
    return this.#map.entries();
  }

  set(): never {
    throw new KernelError('READONLY_SNAPSHOT', 'tool snapshots are read-only');
  }

  delete(): never {
    throw new KernelError('READONLY_SNAPSHOT', 'tool snapshots are read-only');
  }

  clear(): never {
    throw new KernelError('READONLY_SNAPSHOT', 'tool snapshots are read-only');
  }
}

export interface RegistryCapture {
  readonly version: number;
  readonly tools: ToolSnapshot;
}

export class ToolRegistryImpl implements ToolRegistry {
  #tools = new Map<string, Readonly<Tool>>();
  #version = 0;

  get version(): number {
    return this.#version;
  }

  register(tool: Tool): void {
    if (!isPlainObject(tool)) {
      throw new KernelError('INVALID_TOOL', 'tool must be an object');
    }
    const name = tool.name;
    const description = tool.description;
    const dangerous = tool.dangerous;
    const inputSchema = tool.inputSchema;
    const validate = tool.validate;
    const execute = tool.execute;
    if (typeof name !== 'string' || !isValidToolName(name)) {
      throw new KernelError('INVALID_TOOL', `invalid tool name: ${String(name)}`);
    }
    if (this.#tools.has(name)) {
      throw new KernelError('DUPLICATE_TOOL', `tool already registered: ${name}`);
    }
    if (typeof description !== 'string' || description.trim().length === 0) {
      throw new KernelError('INVALID_TOOL', `tool ${name} has no description`);
    }
    if (typeof dangerous !== 'boolean') {
      throw new KernelError('INVALID_TOOL', `tool ${name} must declare dangerous`);
    }
    if (!isPlainObject(inputSchema)) {
      throw new KernelError('INVALID_TOOL', `tool ${name} has no input schema`);
    }
    if (typeof validate !== 'function' || typeof execute !== 'function') {
      throw new KernelError('INVALID_TOOL', `tool ${name} must provide validate and execute`);
    }
    const frozen: Readonly<Tool> = Object.freeze({
      name,
      description,
      inputSchema: deepFreeze(deepClone(inputSchema)),
      dangerous,
      validate: validate.bind(tool),
      execute: execute.bind(tool),
    });
    this.#tools.set(name, frozen);
    this.#version += 1;
  }

  unregister(name: string): boolean {
    const removed = this.#tools.delete(name);
    if (removed) this.#version += 1;
    return removed;
  }

  capture(): RegistryCapture {
    const clone = new Map<string, Readonly<Tool>>();
    for (const [name, tool] of this.#tools) clone.set(name, tool);
    return Object.freeze({
      version: this.#version,
      tools: new ReadonlyToolSnapshot(clone),
    });
  }

  snapshot(): ToolSnapshot {
    return this.capture().tools;
  }
}

export function toolDescriptors(tools: ToolSnapshot): readonly ToolDescriptor[] {
  const result: ToolDescriptor[] = [];
  for (const tool of tools.values()) {
    result.push(Object.freeze({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      dangerous: tool.dangerous,
    }));
  }
  return Object.freeze(result) as readonly ToolDescriptor[];
}

export function createRegistry(tools: readonly Tool[]): ToolRegistryImpl {
  const registry = new ToolRegistryImpl();
  for (const tool of tools) registry.register(tool);
  return registry;
}