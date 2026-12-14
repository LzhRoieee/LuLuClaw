/**
 * Anthropic-compatible provider adapter.
 *
 * Exactly one `messages.create` call per kernel step. The SDK is responsible
 * for HTTP/auth, but never for tool execution: we translate tool descriptors
 * and content blocks only. SDK-internal multi-step loops and automatic retries
 * are disabled (`maxRetries: 0`), and the kernel AbortSignal is forwarded.
 */

import Anthropic from '@anthropic-ai/sdk';
import type {
  JsonValue,
  ModelMessage,
  ModelRequest,
  ModelResponse,
  Provider,
  ToolCall,
  ToolDescriptor,
} from '../types.ts';
import {
  KernelError,
  deepClone,
  deepFreeze,
  isPlainObject,
} from '../types.ts';
import { redactSecrets } from './provider-env.ts';

export type {
  ModelMessage,
  ModelRequest,
  ModelResponse,
  Provider,
} from '../types.ts';

export interface AnthropicClientLike {
  readonly messages: {
    create(
      params: AnthropicMessageCreateParams,
      options?: { readonly signal?: AbortSignal; readonly timeout?: number },
    ): Promise<unknown>;
  };
}

export interface AnthropicRequestOptions {
  readonly signal?: AbortSignal;
}

export interface AnthropicTextBlockParam {
  readonly type: 'text';
  readonly text: string;
}

export interface AnthropicToolUseBlockParam {
  readonly type: 'tool_use';
  readonly id: string;
  readonly name: string;
  readonly input: JsonValue;
}

export interface AnthropicToolResultBlockParam {
  readonly type: 'tool_result';
  readonly tool_use_id: string;
  readonly content: string;
  readonly is_error?: boolean;
}

export type AnthropicContentBlockParam =
  | AnthropicTextBlockParam
  | AnthropicToolUseBlockParam
  | AnthropicToolResultBlockParam;

export interface AnthropicMessageParam {
  readonly role: 'user' | 'assistant';
  readonly content: string | readonly AnthropicContentBlockParam[];
}

export interface AnthropicToolParam {
  readonly name: string;
  readonly description: string;
  readonly input_schema: { readonly [key: string]: JsonValue };
}

export interface AnthropicMessageCreateParams {
  readonly model: string;
  readonly max_tokens: number;
  readonly system?: string;
  readonly messages: readonly AnthropicMessageParam[];
  readonly tools?: readonly AnthropicToolParam[];
  /** Enables SSE streaming when true; absent for the non-streaming path. */
  readonly stream?: boolean;
}

export interface AnthropicProviderOptions {
  readonly client: AnthropicClientLike;
  readonly model: string;
  readonly maxTokens?: number;
  readonly redact?: readonly string[];
  /** Stream text deltas to `ModelRequest.onTextDelta`. Defaults to false. */
  readonly stream?: boolean;
}

export const DEFAULT_MAX_TOKENS = 32768;
/**
 * The SDK refuses non-streaming requests whose `max_tokens` implies more than
 * 10 minutes unless an explicit request timeout is supplied. 32768 implies
 * ~15.4 minutes, so pin a 20-minute ceiling and let the kernel/CLI own the
 * actual run deadline.
 */
export const NONSTREAMING_TIMEOUT_MS = 20 * 60 * 1000;

function assertJsonValue(value: unknown, label: string, seen = new Set<unknown>()): asserts value is JsonValue {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new KernelError('INVALID_MODEL_RESPONSE', `${label} contains a non-finite number`);
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new KernelError('INVALID_MODEL_RESPONSE', `${label} is not a JSON value`);
  }
  if (seen.has(value)) {
    throw new KernelError('INVALID_MODEL_RESPONSE', `${label} contains a cycle`);
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) assertJsonValue(item, label, seen);
  } else if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      assertJsonValue((value as Record<string, unknown>)[key], label, seen);
    }
  } else {
    throw new KernelError('INVALID_MODEL_RESPONSE', `${label} is not a JSON object`);
  }
  seen.delete(value);
}

function asTextContent(value: string): AnthropicTextBlockParam {
  return { type: 'text', text: value };
}

function mergeUserContent(
  messages: AnthropicMessageParam[],
  block: AnthropicContentBlockParam | AnthropicTextBlockParam,
): void {
  const last = messages[messages.length - 1];
  if (last === undefined || last.role !== 'user') {
    messages.push({ role: 'user', content: [block] });
    return;
  }
  const contents: AnthropicContentBlockParam[] = [];
  if (typeof last.content === 'string') {
    contents.push(asTextContent(last.content));
  } else {
    contents.push(...last.content);
  }
  contents.push(block);
  messages[messages.length - 1] = { role: 'user', content: contents };
}

/**
 * Convert kernel messages to Anthropic messages. Consecutive user/tool-result
 * messages are merged into one user turn so tool_result blocks stay adjacent
 * to the assistant tool_use turn they answer.
 */
export function convertMessages(messages: readonly ModelMessage[]): {
  readonly system?: string;
  readonly messages: readonly AnthropicMessageParam[];
} {
  const systemParts: string[] = [];
  const converted: AnthropicMessageParam[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      systemParts.push(message.text);
      continue;
    }
    if (message.role === 'user') {
      const images = message.images ?? [];
      if (message.text.length === 0 && images.length === 0) continue;
      if (images.length === 0) {
        const last = converted[converted.length - 1];
        if (last !== undefined && last.role === 'user') {
          mergeUserContent(converted, asTextContent(message.text));
        } else {
          converted.push({ role: 'user', content: message.text });
        }
        continue;
      }
      const blocks: AnthropicContentBlockParam[] = [];
      if (message.text.length > 0) blocks.push(asTextContent(message.text));
      for (const image of images) {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: image.mediaType,
            data: image.dataBase64,
          },
        } as AnthropicContentBlockParam);
      }
      const last = converted[converted.length - 1];
      if (last !== undefined && last.role === 'user') {
        for (const block of blocks) mergeUserContent(converted, block);
      } else {
        converted.push({ role: 'user', content: blocks });
      }
      continue;
    }
    if (message.role === 'assistant') {
      const blocks: AnthropicContentBlockParam[] = [];
      if (message.text.length > 0) blocks.push(asTextContent(message.text));
      for (const call of message.calls) {
        blocks.push({
          type: 'tool_use',
          id: call.id,
          name: call.name,
          input: call.args,
        });
      }
      if (blocks.length === 0) continue;
      const last = converted[converted.length - 1];
      if (last !== undefined && last.role === 'assistant') {
        const existing = typeof last.content === 'string'
          ? [asTextContent(last.content)]
          : [...last.content];
        converted[converted.length - 1] = {
          role: 'assistant',
          content: [...existing, ...blocks],
        };
      } else {
        converted.push({ role: 'assistant', content: blocks });
      }
      continue;
    }
    // Tool result. Anthropic expects it in a user turn.
    mergeUserContent(converted, {
      type: 'tool_result',
      tool_use_id: message.callId,
      content: message.text,
      ...(message.status === 'ok' ? {} : { is_error: true }),
    });
  }
  return {
    ...(systemParts.length === 0 ? {} : { system: systemParts.join('\n\n') }),
    messages: converted,
  };
}

export function convertTools(tools: readonly ToolDescriptor[]): readonly AnthropicToolParam[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
}

function normalizeCallId(
  raw: unknown,
  request: ModelRequest,
  index: number,
  used: Set<string>,
): string {
  const fallback = `anth-${request.turn}-${request.step}-${index}`;
  const base = typeof raw === 'string' && raw.length > 0 ? raw : fallback;
  let candidate = base;
  let suffix = 1;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  used.add(candidate);
  return candidate;
}

function collectRequestId(error: Record<string, unknown>): string | null {
  const direct = error.requestID ?? error.request_id;
  if (typeof direct === 'string' && direct.length > 0) return direct;
  const headers = error.headers;
  if (headers !== null && typeof headers === 'object') {
    const getter = (headers as { get?: unknown }).get;
    if (typeof getter === 'function') {
      for (const name of ['request-id', 'x-request-id']) {
        try {
          const value = (getter as (key: string) => unknown).call(headers, name);
          if (typeof value === 'string' && value.length > 0) return value;
        } catch {
          // Ignore header access failures.
        }
      }
    } else {
      for (const name of ['request-id', 'x-request-id']) {
        const value = (headers as Record<string, unknown>)[name];
        if (typeof value === 'string' && value.length > 0) return value;
      }
    }
  }
  return null;
}

function safeErrorDetail(error: unknown): string {
  const record = isPlainObject(error) ? error : null;
  if (error instanceof Error && error.message.length > 0) return error.message;
  if (record !== null) {
    const nested = record.error;
    if (isPlainObject(nested)) {
      const parts: string[] = [];
      if (typeof nested.code === 'string') parts.push(nested.code);
      if (typeof nested.message === 'string') parts.push(nested.message);
      if (parts.length > 0) return parts.join(': ');
    }
    if (typeof record.message === 'string') return record.message;
  }
  return 'unknown anthropic request failure';
}

function mapSdkError(error: unknown, secrets: readonly string[]): KernelError {
  const record = isPlainObject(error) ? error : {};
  const status = typeof record.status === 'number' ? record.status : null;
  const requestID = collectRequestId(record);
  const detail = redactSecrets(safeErrorDetail(error), secrets);
  const statusPart = status === null ? 'status=unknown' : `status=${status}`;
  const requestPart = requestID === null ? '' : ` request_id=${requestID}`;
  return new KernelError(
    'PROVIDER_ERROR',
    `anthropic request failed: ${statusPart}${requestPart}: ${detail}`,
  );
}

function isAbortLike(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return (
    error.name === 'AbortError' ||
    error.name === 'APIUserAbortError' ||
    code === 'ABORT_ERR' ||
    code === 'ERR_CANCELED'
  );
}

export class AnthropicProvider implements Provider {
  readonly id = 'anthropic';
  /** The compatible endpoint has no separate reasoning-budget parameter. */
  readonly capabilities = Object.freeze({ reasoningBudget: false });
  readonly #client: AnthropicClientLike;
  readonly #model: string;
  readonly #maxTokens: number;
  readonly #secrets: readonly string[];
  readonly #stream: boolean;

  constructor(options: AnthropicProviderOptions) {
    if (typeof options.model !== 'string' || options.model.length === 0) {
      throw new KernelError('INVALID_PROVIDER_CONFIG', 'anthropic model id must be non-empty');
    }
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0) {
      throw new KernelError(
        'INVALID_PROVIDER_CONFIG',
        'anthropic maxTokens must be a positive safe integer',
      );
    }
    this.#client = options.client;
    this.#model = options.model;
    this.#maxTokens = maxTokens;
    this.#secrets = Object.freeze([...(options.redact ?? [])]);
    this.#stream = options.stream === true;
  }

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.signal.aborted) {
      throw new KernelError('PROVIDER_CANCELED', 'anthropic request canceled before start');
    }
    const converted = convertMessages(request.messages);
    const tools = convertTools(request.tools);
    const maxTokens = request.maxOutputTokens ?? this.#maxTokens;
    const params: AnthropicMessageCreateParams = {
      model: this.#model,
      max_tokens: maxTokens,
      ...(converted.system === undefined ? {} : { system: converted.system }),
      messages: converted.messages,
      ...(tools.length === 0 ? {} : { tools }),
      ...(this.#stream ? { stream: true } : {}),
    };

    if (this.#stream) {
      return this.#generateStreaming(params, request, maxTokens);
    }

    let raw: unknown;
    try {
      raw = await this.#client.messages.create(params, {
        signal: request.signal,
        timeout: NONSTREAMING_TIMEOUT_MS,
      });
    } catch (error) {
      if (request.signal.aborted || isAbortLike(error)) {
        throw new KernelError('PROVIDER_CANCELED', 'anthropic request canceled');
      }
      throw mapSdkError(error, this.#secrets);
    }
    if (request.signal.aborted) {
      throw new KernelError('PROVIDER_CANCELED', 'anthropic response arrived after cancellation');
    }
    return parseAnthropicResponse(raw, request, this.#maxTokens);
  }

  /**
   * Consume one Anthropic SSE stream. Text deltas go to the display callback,
   * thinking deltas are dropped, and tool_use JSON fragments are assembled per
   * content block before they become calls. The returned response is built
   * from the same data the non-streaming parser sees.
   */
  async #generateStreaming(
    params: AnthropicMessageCreateParams,
    request: ModelRequest,
    maxTokens: number,
  ): Promise<ModelResponse> {
    let events: AsyncIterable<unknown>;
    try {
      const raw = await this.#client.messages.create(params, {
        signal: request.signal,
        timeout: NONSTREAMING_TIMEOUT_MS,
      });
      if (raw === null || typeof raw !== 'object' ||
        typeof (raw as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] !== 'function') {
        throw new KernelError(
          'INVALID_MODEL_RESPONSE',
          'anthropic streaming response must be an async iterable',
        );
      }
      events = raw as AsyncIterable<unknown>;
    } catch (error) {
      if (error instanceof KernelError) throw error;
      if (request.signal.aborted || isAbortLike(error)) {
        throw new KernelError('PROVIDER_CANCELED', 'anthropic stream canceled before start');
      }
      throw mapSdkError(error, this.#secrets);
    }

    let text = '';
    let rawStopReason = 'unknown';
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    const toolBlocks = new Map<number, StreamToolUse>();
    const finalized = new Set<number>();
    const calls: ToolCall[] = [];
    const usedIds = new Set<string>();

    const finalizeTool = (index: number): void => {
      if (finalized.has(index)) return;
      const block = toolBlocks.get(index);
      if (block === undefined) return;
      finalized.add(index);
      if (block.name.length === 0) {
        throw new KernelError(
          'INVALID_MODEL_RESPONSE',
          `anthropic streamed content[${index}].name is required`,
        );
      }
      let input: unknown = block.base ?? {};
      if (block.json.length > 0) {
        try {
          input = JSON.parse(block.json);
        } catch {
          throw new KernelError(
            'INVALID_MODEL_RESPONSE',
            `anthropic streamed content[${index}].input is not valid JSON`,
          );
        }
      }
      assertJsonValue(input, `anthropic streamed content[${index}].input`);
      calls.push(deepFreeze({
        id: normalizeCallId(block.id, request, index, usedIds),
        name: block.name,
        args: deepClone(input) as JsonValue,
      }));
    };

    try {
      for await (const event of events) {
        if (request.signal.aborted) {
          throw new KernelError('PROVIDER_CANCELED', 'anthropic stream canceled');
        }
        if (!isPlainObject(event)) continue;
        const type = event.type;
        if (type === 'message_start') {
          const message = isPlainObject(event.message) ? event.message : null;
          if (message !== null) readUsage(message.usage);
          continue;
        }
        if (type === 'content_block_start') {
          const index = streamIndex(event.index);
          const block = isPlainObject(event.content_block) ? event.content_block : null;
          if (index === null || block === null) continue;
          if (block.type === 'tool_use') {
            toolBlocks.set(index, {
              id: typeof block.id === 'string' ? block.id : '',
              name: typeof block.name === 'string' ? block.name : '',
              json: '',
              base: isPlainObject(block.input) ? block.input : undefined,
            });
          } else if (block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
            text += block.text;
            if (!request.signal.aborted) request.onTextDelta?.(block.text);
          }
          continue;
        }
        if (type === 'content_block_delta') {
          const index = streamIndex(event.index);
          const delta = isPlainObject(event.delta) ? event.delta : null;
          if (index === null || delta === null) continue;
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            if (delta.text.length === 0) continue;
            text += delta.text;
            if (!request.signal.aborted) request.onTextDelta?.(delta.text);
          } else if (delta.type === 'input_json_delta' &&
            typeof delta.partial_json === 'string') {
            const block = toolBlocks.get(index);
            if (block !== undefined) block.json += delta.partial_json;
          }
          // thinking_delta / signature_delta / citations_delta are not kernel text.
          continue;
        }
        if (type === 'content_block_stop') {
          const index = streamIndex(event.index);
          if (index !== null) finalizeTool(index);
          continue;
        }
        if (type === 'message_delta') {
          const delta = isPlainObject(event.delta) ? event.delta : null;
          if (delta !== null &&
            typeof delta.stop_reason === 'string' && delta.stop_reason.length > 0) {
            rawStopReason = delta.stop_reason;
          }
          readUsage(event.usage);
          continue;
        }
        if (type === 'error') {
          const nested = isPlainObject(event.error) ? event.error : null;
          const parts: string[] = [];
          if (nested !== null && typeof nested.type === 'string') parts.push(nested.type);
          if (nested !== null && typeof nested.message === 'string') parts.push(nested.message);
          const detail = redactSecrets(
            parts.length === 0 ? 'unknown stream error' : parts.join(': '),
            this.#secrets,
          );
          throw new KernelError('PROVIDER_ERROR', `anthropic stream error: ${detail}`);
        }
        // message_stop, ping and future event types carry no kernel data.
      }
    } catch (error) {
      if (error instanceof KernelError) throw error;
      if (request.signal.aborted || isAbortLike(error)) {
        throw new KernelError('PROVIDER_CANCELED', 'anthropic stream canceled');
      }
      throw mapSdkError(error, this.#secrets);
    }

    if (request.signal.aborted) {
      throw new KernelError('PROVIDER_CANCELED', 'anthropic stream finished after cancellation');
    }
    for (const index of toolBlocks.keys()) finalizeTool(index);

    function readUsage(source: unknown): void {
      if (!isPlainObject(source)) return;
      if (typeof source.input_tokens === 'number' &&
        Number.isSafeInteger(source.input_tokens) && source.input_tokens >= 0) {
        inputTokens = source.input_tokens;
      }
      if (typeof source.output_tokens === 'number' &&
        Number.isSafeInteger(source.output_tokens) && source.output_tokens >= 0) {
        outputTokens = source.output_tokens;
      }
    }

    const usage = inputTokens === undefined && outputTokens === undefined
      ? undefined
      : Object.freeze({
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
      });
    const stop = stopMetadataOf({ stop_reason: rawStopReason });
    if (calls.length === 0 && text.length === 0) {
      throw emptyResponseError({
        stop_reason: rawStopReason,
        ...(usage === undefined
          ? {}
          : { usage: { input_tokens: inputTokens, output_tokens: outputTokens } }),
      }, maxTokens);
    }
    return deepFreeze({
      text,
      calls: Object.freeze(calls) as readonly ToolCall[],
      ...(usage === undefined ? {} : { usage }),
      rawStopReason: stop.rawStopReason,
      stopReason: stop.stopReason,
      ...(stop.truncated ? { truncated: true } : {}),
    }) as ModelResponse;
  }
}

interface StreamToolUse {
  readonly id: string;
  readonly name: string;
  json: string;
  readonly base: { readonly [key: string]: unknown } | undefined;
}

function streamIndex(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function emptyResponseError(raw: Record<string, unknown>, maxTokens: number): KernelError {
  const stopReason = typeof raw.stop_reason === 'string' ? raw.stop_reason : 'unknown';
  const usage = isPlainObject(raw.usage) ? raw.usage : null;
  const outputTokens = usage !== null && typeof usage.output_tokens === 'number'
    ? usage.output_tokens
    : null;
  const details = `max_tokens=${maxTokens}, stop_reason=${stopReason}` +
    (outputTokens === null ? '' : `, output_tokens=${outputTokens}`);
  if (stopReason === 'max_tokens') {
    return new KernelError(
      'INVALID_MODEL_RESPONSE',
      `输出被 max_tokens 截断：模型只返回了 thinking 或空内容，没有 text/tool_use（${details}）。请提高 max_tokens。`,
    );
  }
  return new KernelError(
    'INVALID_MODEL_RESPONSE',
    `anthropic returned no text and no tool calls (${details})`,
  );
}

function stopMetadataOf(raw: Record<string, unknown>): {
  readonly rawStopReason?: string;
  readonly stopReason: string;
  readonly truncated: boolean;
} {
  const rawReason = typeof raw.stop_reason === 'string' ? raw.stop_reason : 'unknown';
  const truncated = rawReason === 'max_tokens';
  let normalized = 'unknown';
  if (rawReason === 'end_turn' || rawReason === 'stop_sequence') normalized = 'stop';
  else if (rawReason === 'tool_use') normalized = 'tool_use';
  else if (truncated) normalized = 'length';
  else if (rawReason === 'refusal') normalized = 'stop';
  return {
    rawStopReason: rawReason,
    stopReason: normalized,
    truncated,
  };
}

function usageOf(raw: Record<string, unknown>): ModelResponse['usage'] | undefined {
  const usage = raw.usage;
  if (!isPlainObject(usage)) return undefined;
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  const inputTokens = typeof input === 'number' && Number.isSafeInteger(input) && input >= 0
    ? input
    : undefined;
  const outputTokens = typeof output === 'number' && Number.isSafeInteger(output) && output >= 0
    ? output
    : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;
  return Object.freeze({
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
  });
}

function parseAnthropicResponse(
  raw: unknown,
  request: ModelRequest,
  maxTokens: number,
): ModelResponse {
  if (!isPlainObject(raw)) {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'anthropic response must be an object');
  }
  const usage = usageOf(raw);
  const stop = stopMetadataOf(raw);
  const content = raw.content;
  if (typeof content === 'string') {
    if (content.length === 0) {
      throw emptyResponseError(raw, maxTokens);
    }
    return deepFreeze({
      text: content,
      calls: [],
      ...(usage === undefined ? {} : { usage }),
      rawStopReason: stop.rawStopReason,
      stopReason: stop.stopReason,
      ...(stop.truncated ? { truncated: true } : {}),
    }) as ModelResponse;
  }
  if (!Array.isArray(content)) {
    throw new KernelError('INVALID_MODEL_RESPONSE', 'anthropic response content must be an array');
  }
  let text = '';
  const calls: ToolCall[] = [];
  const usedIds = new Set<string>();
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (!isPlainObject(block)) continue;
    const type = block.type;
    if (type === 'text') {
      if (typeof block.text !== 'string') {
        throw new KernelError('INVALID_MODEL_RESPONSE', `anthropic content[${index}].text is not a string`);
      }
      text += block.text;
      continue;
    }
    if (type === 'tool_use') {
      if (typeof block.name !== 'string' || block.name.length === 0) {
        throw new KernelError('INVALID_MODEL_RESPONSE', `anthropic content[${index}].name is required`);
      }
      if (!('input' in block)) {
        throw new KernelError('INVALID_MODEL_RESPONSE', `anthropic content[${index}].input is required`);
      }
      assertJsonValue(block.input, `anthropic content[${index}].input`);
      const id = normalizeCallId(block.id, request, index, usedIds);
      calls.push(deepFreeze({
        id,
        name: block.name,
        args: deepClone(block.input) as JsonValue,
      }));
      continue;
    }
    // thinking / redacted_thinking / future block types are not kernel text
    // and must not fail the response.
  }
  if (calls.length === 0 && text.length === 0) {
    throw emptyResponseError(raw, maxTokens);
  }
  return deepFreeze({
    text,
    calls: Object.freeze(calls) as readonly ToolCall[],
    ...(usage === undefined ? {} : { usage }),
    rawStopReason: stop.rawStopReason,
    stopReason: stop.stopReason,
    ...(stop.truncated ? { truncated: true } : {}),
  }) as ModelResponse;
}

/** Default SDK-backed client. Retries are disabled; credentials are explicit. */
export function createAnthropicSdkClient(options: {
  readonly apiKey: string;
  readonly baseURL: string;
}): AnthropicClientLike {
  const client = new Anthropic({
    apiKey: options.apiKey,
    baseURL: options.baseURL,
    maxRetries: 0,
    authToken: null,
    credentials: null,
  });
  return client as unknown as AnthropicClientLike;
}

export function createAnthropicProvider(options: {
  readonly apiKey: string;
  readonly baseURL: string;
  readonly model: string;
  readonly maxTokens?: number;
  readonly stream?: boolean;
}): AnthropicProvider {
  return new AnthropicProvider({
    client: createAnthropicSdkClient({ apiKey: options.apiKey, baseURL: options.baseURL }),
    model: options.model,
    ...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
    ...(options.stream === undefined ? {} : { stream: options.stream }),
    redact: [options.apiKey],
  });
}