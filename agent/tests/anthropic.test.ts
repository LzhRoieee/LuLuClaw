import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type {
  JsonValue,
  ModelMessage,
  ModelRequest,
  Provider,
  ToolCall,
  ToolDescriptor,
} from '../src/types.ts';
import { KernelError } from '../src/types.ts';
import {
  AnthropicProvider,
  DEFAULT_MAX_TOKENS,
  NONSTREAMING_TIMEOUT_MS,
  convertMessages,
  convertTools,
  createAnthropicProvider,
  createAnthropicSdkClient,
  type AnthropicClientLike,
  type AnthropicMessageCreateParams,
} from '../src/providers/anthropic.ts';
import {
  loadProviderEnv,
  parseProviderEnv,
  PROVIDER_API_KEY_VAR,
  PROVIDER_BASE_URL_VAR,
  PROVIDER_PROTOCOL_VAR,
  redactSecrets,
} from '../src/providers/provider-env.ts';

interface MockCall {
  readonly params: AnthropicMessageCreateParams;
  readonly options: { readonly signal?: AbortSignal; readonly timeout?: number } | undefined;
}

interface MockClient {
  readonly client: AnthropicClientLike;
  readonly calls: MockCall[];
}

function mockClient(
  handler: (params: AnthropicMessageCreateParams, options?: { signal?: AbortSignal }) => unknown,
): MockClient {
  const calls: MockCall[] = [];
  return {
    calls,
    client: {
      messages: {
        async create(params, options) {
          calls.push({ params, options });
          return handler(params, options);
        },
      },
    },
  };
}

const READ_FILE: ToolDescriptor = Object.freeze({
  name: 'read_file',
  description: 'read a file',
  inputSchema: {
    type: 'object',
    properties: { path: { type: 'string' } },
    required: ['path'],
    additionalProperties: false,
  },
  dangerous: false,
});

function makeRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    sessionId: 'session-1',
    turn: 1,
    step: 1,
    turnInput: { id: 'input-1', text: 'hello' },
    messages: [{ role: 'user', text: 'hello' }],
    tools: [READ_FILE],
    signal: new AbortController().signal,
    ...overrides,
  };
}

function providerWith(client: AnthropicClientLike, redact: readonly string[] = []): AnthropicProvider {
  return new AnthropicProvider({
    client,
    model: 'deepseek-v4.1-flash-1017',
    maxTokens: 512,
    redact,
  });
}

async function rejection(promise: Promise<unknown>): Promise<KernelError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof KernelError, `expected KernelError, got ${String(error)}`);
    return error;
  }
  assert.fail('expected rejection');
}

test('anthropic adapter converts messages, system text and tool schemas', async () => {
  const mock = mockClient(() => ({
    content: [
      { type: 'thinking', thinking: '', signature: '' },
      { type: 'text', text: 'done' },
    ],
    usage: {
      input_tokens: 35,
      output_tokens: 3,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      prompt_tokens_details: { cached_tokens: 0 },
    },
  }));
  const provider = providerWith(mock.client);
  const tools: ToolDescriptor[] = [
    READ_FILE,
    {
      name: 'echo',
      description: 'echo text',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      dangerous: false,
    },
  ];
  const messages: ModelMessage[] = [
    { role: 'system', text: 'system prompt' },
    { role: 'user', text: 'hello' },
    {
      role: 'assistant',
      text: 'working',
      calls: [{ id: 'toolu_1', name: 'read_file', args: { path: 'a.txt' } }],
    },
    { role: 'tool', callId: 'toolu_1', status: 'ok', text: 'file body' },
    { role: 'user', text: 'supplement' },
  ];
  const result = await provider.generate(makeRequest({ messages, tools }));

  assert.equal(mock.calls.length, 1, 'exactly one generation per step');
  const { params, options } = mock.calls[0];
  assert.equal(params.model, 'deepseek-v4.1-flash-1017');
  assert.equal(params.max_tokens, 512);
  assert.equal(params.system, 'system prompt');
  assert.equal(result.text, 'done');
  assert.deepEqual(result.calls, []);
  assert.deepEqual(convertTools(tools), [
    {
      name: 'read_file',
      description: 'read a file',
      input_schema: READ_FILE.inputSchema,
    },
    {
      name: 'echo',
      description: 'echo text',
      input_schema: { type: 'object', properties: { text: { type: 'string' } } },
    },
  ]);
  assert.equal((params.tools as readonly unknown[]).length, 2);
  assert.equal(options?.signal instanceof AbortSignal, true);

  const converted = params.messages;
  assert.equal(converted.length, 3);
  assert.equal(converted[0].role, 'user');
  assert.equal(converted[0].content, 'hello');
  assert.equal(converted[1].role, 'assistant');
  const assistantBlocks = converted[1].content as readonly Record<string, unknown>[];
  assert.deepEqual(assistantBlocks[0], { type: 'text', text: 'working' });
  assert.deepEqual(assistantBlocks[1], {
    type: 'tool_use',
    id: 'toolu_1',
    name: 'read_file',
    input: { path: 'a.txt' },
  });
  assert.equal(converted[2].role, 'user');
  const userBlocks = converted[2].content as readonly Record<string, unknown>[];
  assert.deepEqual(userBlocks[0], {
    type: 'tool_result',
    tool_use_id: 'toolu_1',
    content: 'file body',
  });
  assert.deepEqual(userBlocks[1], { type: 'text', text: 'supplement' });
});

test('anthropic adapter merges consecutive tool results before user text', () => {
  const converted = convertMessages([
    { role: 'user', text: 'hello' },
    {
      role: 'assistant',
      text: '',
      calls: [
        { id: 'c1', name: 'read_file', args: { path: 'a' } },
        { id: 'c2', name: 'read_file', args: { path: 'b' } },
      ],
    },
    { role: 'tool', callId: 'c1', status: 'ok', text: 'A' },
    { role: 'tool', callId: 'c2', status: 'denied', text: 'PERMISSION_DENIED: no' },
    { role: 'user', text: 'then summarise' },
  ]);
  assert.equal(converted.messages.length, 3);
  const blocks = converted.messages[2].content as readonly Record<string, unknown>[];
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0].type, 'tool_result');
  assert.equal(blocks[1].type, 'tool_result');
  assert.equal(blocks[1].is_error, true);
  assert.deepEqual(blocks[2], { type: 'text', text: 'then summarise' });
});

test('anthropic adapter ignores thinking and unknown blocks but keeps text and tool_use', async () => {
  const mock = mockClient(() => ({
    content: [
      { type: 'thinking', thinking: 'hidden reasoning', signature: '' },
      { type: 'redacted_thinking', data: 'opaque' },
      { type: 'text', text: 'visible ' },
      { type: 'future_block', payload: { x: 1 } },
      { type: 'text', text: 'text' },
      {
        type: 'tool_use',
        id: 'toolu_9',
        name: 'echo',
        input: { text: 'x' },
      },
    ],
  }));
  const result = await providerWith(mock.client).generate(makeRequest());
  assert.equal(result.text, 'visible text');
  assert.equal(result.calls.length, 1);
  assert.deepEqual(result.calls[0], {
    id: 'toolu_9',
    name: 'echo',
    args: { text: 'x' },
  });
});

test('anthropic adapter normalizes missing and duplicate call ids deterministically', async () => {
  const mock = mockClient(() => ({
    content: [
      { type: 'tool_use', name: 'echo', input: {} },
      { type: 'tool_use', id: 'dup', name: 'echo', input: {} },
      { type: 'tool_use', id: 'dup', name: 'echo', input: {} },
    ],
  }));
  const result = await providerWith(mock.client).generate(makeRequest());
  assert.equal(result.text, '');
  assert.deepEqual(result.calls.map((call: ToolCall) => call.id), ['anth-1-1-0', 'dup', 'dup-1']);
});

test('anthropic adapter forwards AbortSignal and maps cancellation', async () => {
  const controller = new AbortController();
  const mock = mockClient(() => ({ content: [{ type: 'text', text: 'ok' }] }));
  const result = await providerWith(mock.client).generate(makeRequest({ signal: controller.signal }));
  assert.equal(result.text, 'ok');
  assert.equal(mock.calls[0].options?.signal, controller.signal);

  const aborted = new AbortController();
  aborted.abort();
  const notCalled = mockClient(() => ({ content: [{ type: 'text', text: 'never' }] }));
  const preAborted = await rejection(
    providerWith(notCalled.client).generate(makeRequest({ signal: aborted.signal })),
  );
  assert.equal(preAborted.code, 'PROVIDER_CANCELED');
  assert.equal(notCalled.calls.length, 0);

  const throwing = mockClient(() => {
    const error = new Error('aborted');
    error.name = 'AbortError';
    throw error;
  });
  const midAbort = await rejection(
    providerWith(throwing.client).generate(makeRequest({ signal: controller.signal })),
  );
  assert.equal(midAbort.code, 'PROVIDER_CANCELED');
});

test('anthropic adapter maps API errors with status/request id and redacts secrets', async () => {
  const secret = 'unit-test-secret-token-value';
  const mock = mockClient(() => {
    const error = new Error(
      `403 AccessDenied: Access to model denied (key=${secret}, x-api-key: ${secret})`,
    ) as Error & { status?: number; requestID?: string };
    error.status = 403;
    error.requestID = 'req_abc123';
    throw error;
  });
  const error = await rejection(
    providerWith(mock.client, [secret]).generate(makeRequest()),
  );
  assert.equal(error.code, 'PROVIDER_ERROR');
  assert.match(error.message, /status=403/);
  assert.match(error.message, /request_id=req_abc123/);
  assert.match(error.message, /AccessDenied/);
  assert.equal(error.message.includes(secret), false);
  assert.equal(mock.calls.length, 1, 'the adapter itself never retries');
});

test('anthropic adapter reads request id from response headers when needed', async () => {
  const mock = mockClient(() => {
    const error = new Error('bad request') as Error & {
      status?: number;
      headers?: { get(name: string): string | null };
    };
    error.status = 400;
    error.headers = {
      get(name: string): string | null {
        return name === 'request-id' ? 'req_header_1' : null;
      },
    };
    throw error;
  });
  const error = await rejection(providerWith(mock.client).generate(makeRequest()));
  assert.equal(error.code, 'PROVIDER_ERROR');
  assert.match(error.message, /status=400/);
  assert.match(error.message, /request_id=req_header_1/);
});

test('anthropic adapter defaults max_tokens to 32768 and allows an override', async () => {
  const defaultMock = mockClient(() => ({ content: [{ type: 'text', text: 'ok' }] }));
  await new AnthropicProvider({
    client: defaultMock.client,
    model: 'deepseek-v4.1-flash-1017',
  }).generate(makeRequest());
  assert.equal(DEFAULT_MAX_TOKENS, 32768);
  assert.equal(defaultMock.calls[0].params.max_tokens, 32768);
  assert.equal(defaultMock.calls[0].options?.timeout, NONSTREAMING_TIMEOUT_MS);

  const overrideMock = mockClient(() => ({ content: [{ type: 'text', text: 'ok' }] }));
  await new AnthropicProvider({
    client: overrideMock.client,
    model: 'deepseek-v4.1-flash-1017',
    maxTokens: 2048,
  }).generate(makeRequest());
  assert.equal(overrideMock.calls[0].params.max_tokens, 2048);

  const largeMock = mockClient(() => ({ content: [{ type: 'text', text: 'ok' }] }));
  await new AnthropicProvider({
    client: largeMock.client,
    model: 'deepseek-v4.1-flash-1017',
    maxTokens: 65536,
  }).generate(makeRequest());
  assert.equal(largeMock.calls[0].params.max_tokens, 65536);
});

test('anthropic adapter explains thinking-only max_tokens truncation', async () => {
  const mock = mockClient(() => ({
    content: [{ type: 'thinking', thinking: 'reasoning consumed the whole budget', signature: '' }],
    stop_reason: 'max_tokens',
    usage: { input_tokens: 100, output_tokens: 32768 },
  }));
  const provider = new AnthropicProvider({
    client: mock.client,
    model: 'deepseek-v4.1-flash-1017',
  });
  const error = await rejection(provider.generate(makeRequest()));
  assert.equal(error.code, 'INVALID_MODEL_RESPONSE');
  assert.match(error.message, /输出被 max_tokens 截断/);
  assert.match(error.message, /max_tokens=32768/);
  assert.match(error.message, /stop_reason=max_tokens/);
  assert.match(error.message, /output_tokens=32768/);
  assert.match(error.message, /提高 max_tokens/);
});

test('anthropic adapter rejects empty/malformed responses but allows empty text with calls', async () => {
  const empty = mockClient(() => ({ content: [] }));
  assert.equal(
    (await rejection(providerWith(empty.client).generate(makeRequest()))).code,
    'INVALID_MODEL_RESPONSE',
  );
  const onlyThinking = mockClient(() => ({ content: [{ type: 'thinking', thinking: '' }] }));
  assert.equal(
    (await rejection(providerWith(onlyThinking.client).generate(makeRequest()))).code,
    'INVALID_MODEL_RESPONSE',
  );
  const badText = mockClient(() => ({ content: [{ type: 'text', text: 12 }] }));
  assert.equal(
    (await rejection(providerWith(badText.client).generate(makeRequest()))).code,
    'INVALID_MODEL_RESPONSE',
  );
  const missingInput = mockClient(() => ({ content: [{ type: 'tool_use', id: 't', name: 'echo' }] }));
  assert.equal(
    (await rejection(providerWith(missingInput.client).generate(makeRequest()))).code,
    'INVALID_MODEL_RESPONSE',
  );
  const invalidInput = mockClient(() => ({
    content: [{ type: 'tool_use', id: 't', name: 'echo', input: undefined }],
  }));
  assert.equal(
    (await rejection(providerWith(invalidInput.client).generate(makeRequest()))).code,
    'INVALID_MODEL_RESPONSE',
  );

  const callsOnly = mockClient(() => ({
    content: [{ type: 'tool_use', id: 't', name: 'echo', input: { text: 'x' } }],
  }));
  const result = await providerWith(callsOnly.client).generate(makeRequest());
  assert.equal(result.text, '');
  assert.equal(result.calls.length, 1);

  const stringBody = mockClient(() => ({ content: 'plain text' }));
  assert.equal((await providerWith(stringBody.client).generate(makeRequest())).text, 'plain text');
  const emptyStringBody = mockClient(() => ({ content: '' }));
  assert.equal(
    (await rejection(providerWith(emptyStringBody.client).generate(makeRequest()))).code,
    'INVALID_MODEL_RESPONSE',
  );
});

test('tool results are marked is_error for every non-ok status', () => {
  for (const status of ['error', 'denied', 'canceled', 'unknown', 'not_started']) {
    const converted = convertMessages([
      { role: 'user', text: 'go' },
      { role: 'assistant', text: '', calls: [{ id: 'c', name: 'echo', args: {} }] },
      { role: 'tool', callId: 'c', status, text: `${status}: detail` },
    ]);
    const content = converted.messages[2].content as readonly Record<string, unknown>[];
    assert.equal(content[0].is_error, true, status);
    assert.equal(content[0].tool_use_id, 'c');
  }
  const ok = convertMessages([
    { role: 'user', text: 'go' },
    { role: 'assistant', text: '', calls: [{ id: 'c', name: 'echo', args: {} }] },
    { role: 'tool', callId: 'c', status: 'ok', text: 'output' },
  ]);
  const content = ok.messages[2].content as readonly Record<string, unknown>[];
  assert.equal('is_error' in content[0], false);
});

test('SDK client factory pins baseURL and disables automatic retries', () => {
  const client = createAnthropicSdkClient({
    apiKey: 'unit-test-placeholder-key',
    baseURL: 'https://example.invalid/apps/anthropic',
  }) as unknown as { baseURL: string; maxRetries: number; messages: { create: unknown } };
  assert.equal(client.baseURL, 'https://example.invalid/apps/anthropic');
  assert.equal(client.maxRetries, 0);
  assert.equal(typeof client.messages.create, 'function');
  const provider: Provider = createAnthropicProvider({
    apiKey: 'unit-test-placeholder-key',
    baseURL: 'https://example.invalid/apps/anthropic',
    model: 'deepseek-v4.1-flash-1017',
  });
  assert.equal(provider.id, 'anthropic');
});

test('provider env parser and loader stay strict and secret-safe', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-provider-env-'));
  try {
    const file = path.join(root, 'provider.env');
    const key = 'unit-test-placeholder-key-123';
    await fs.writeFile(
      file,
      [
        '# host-only provider config',
        'export LULUCLAW_PROVIDER_PROTOCOL="anthropic"',
        "LULUCLAW_PROVIDER_BASE_URL='https://example.invalid/apps/anthropic'",
        `LULUCLAW_PROVIDER_API_KEY=${key}`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    const parsed = parseProviderEnv(await fs.readFile(file, 'utf8'));
    assert.equal(parsed.protocol, 'anthropic');
    assert.equal(parsed.baseURL, 'https://example.invalid/apps/anthropic');
    assert.equal(parsed.apiKey, key);
    const loaded = await loadProviderEnv(file);
    assert.equal(loaded.apiKey, key);

    const envKey = 'env-priority-placeholder-key-456';
    const savedEnv = {
      protocol: process.env[PROVIDER_PROTOCOL_VAR],
      baseURL: process.env[PROVIDER_BASE_URL_VAR],
      apiKey: process.env[PROVIDER_API_KEY_VAR],
    };
    const restoreEnv = (): void => {
      for (const [name, value] of [
        [PROVIDER_PROTOCOL_VAR, savedEnv.protocol],
        [PROVIDER_BASE_URL_VAR, savedEnv.baseURL],
        [PROVIDER_API_KEY_VAR, savedEnv.apiKey],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    try {
      process.env[PROVIDER_PROTOCOL_VAR] = 'anthropic';
      process.env[PROVIDER_BASE_URL_VAR] = 'https://env.example.invalid';
      process.env[PROVIDER_API_KEY_VAR] = envKey;
      const fromEnv = await loadProviderEnv(file);
      assert.equal(fromEnv.apiKey, envKey);
      assert.equal(fromEnv.baseURL, 'https://env.example.invalid');

      process.env[PROVIDER_API_KEY_VAR] = '';
      const emptyFallback = await loadProviderEnv(file);
      assert.equal(emptyFallback.apiKey, key);

      delete process.env[PROVIDER_API_KEY_VAR];
      const missingFallback = await loadProviderEnv(file);
      assert.equal(missingFallback.apiKey, key);

      process.env[PROVIDER_API_KEY_VAR] = envKey;
      process.env[PROVIDER_BASE_URL_VAR] = 'not-an-absolute-url';
      const badEnv = await rejection(loadProviderEnv(file));
      assert.equal(badEnv.code, 'INVALID_PROVIDER_CONFIG');
      assert.equal(badEnv.message.includes(envKey), false);
    } finally {
      restoreEnv();
    }

    await fs.chmod(file, 0o644);
    const permissive = await rejection(loadProviderEnv(file));
    assert.equal(permissive.code, 'INVALID_PROVIDER_CONFIG');
    assert.equal(permissive.message.includes(key), false);

    const missing = await rejection(
      loadProviderEnv(path.join(root, 'does-not-exist.env')),
    );
    assert.equal(missing.code, 'INVALID_PROVIDER_CONFIG');

    const missingVar = await rejection(
      (async () =>
        parseProviderEnv(
          [
            'LULUCLAW_PROVIDER_PROTOCOL=anthropic',
            'LULUCLAW_PROVIDER_BASE_URL=https://example.invalid',
          ].join('\n'),
        ))(),
    );
    assert.equal(missingVar.code, 'INVALID_PROVIDER_CONFIG');
    assert.match(missingVar.message, /LULUCLAW_PROVIDER_API_KEY/);
    assert.equal(missingVar.message.includes(key), false);

    const duplicate = await rejection(
      (async () =>
        parseProviderEnv(
          [
            'LULUCLAW_PROVIDER_PROTOCOL=anthropic',
            'LULUCLAW_PROVIDER_BASE_URL=https://example.invalid',
            `LULUCLAW_PROVIDER_API_KEY=${key}`,
            `LULUCLAW_PROVIDER_API_KEY=${key}`,
          ].join('\n'),
        ))(),
    );
    assert.equal(duplicate.code, 'INVALID_PROVIDER_CONFIG');
    assert.equal(duplicate.message.includes(key), false);

    assert.equal(redactSecrets(`key=${key}`, [key]), 'key=[REDACTED]');
    assert.equal(
      redactSecrets('Authorization: Bearer abcdefghijklmnop x-api-key: abcdefghijklmnop', []),
      'Authorization: Bearer [REDACTED] x-api-key=[REDACTED]',
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('adapter does not mutate the request and supports json tool arguments', async () => {
  const args: JsonValue = { nested: [1, true, null, { text: 'x' }] };
  const mock = mockClient(() => ({
    content: [{ type: 'tool_use', id: 't', name: 'echo', input: args }],
  }));
  const request = makeRequest({
    messages: [
      { role: 'user', text: 'go' },
      { role: 'assistant', text: '', calls: [{ id: 'c', name: 'echo', args }] },
    ],
  });
  const before = JSON.stringify(request);
  const result = await providerWith(mock.client).generate(request);
  assert.equal(JSON.stringify(request), before);
  assert.deepEqual(result.calls[0].args, args);
});
/* ------------------------------------------------------------------ */
/* Streaming                                                           */
/* ------------------------------------------------------------------ */

function asyncEvents(events: readonly unknown[]): AsyncIterable<unknown> {
  return (async function* generate() {
    for (const event of events) yield event;
  })();
}

function streamingProvider(
  handler: (params: AnthropicMessageCreateParams, options?: { signal?: AbortSignal }) => unknown,
  redact: readonly string[] = [],
): { readonly mock: MockClient; readonly provider: AnthropicProvider } {
  const mock = mockClient(handler);
  return {
    mock,
    provider: new AnthropicProvider({
      client: mock.client,
      model: 'deepseek-v4.1-flash-1017',
      maxTokens: 512,
      redact,
      stream: true,
    }),
  };
}

test('anthropic streaming emits text deltas, ignores thinking and builds the response', async () => {
  const deltas: string[] = [];
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 12, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hidden thought' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hel' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'lo' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
    { type: 'message_stop' },
  ];
  const { mock, provider } = streamingProvider(() => asyncEvents(events));
  const result = await provider.generate(makeRequest({
    onTextDelta: (text) => deltas.push(text),
  }));

  assert.equal(mock.calls.length, 1);
  assert.equal(mock.calls[0].params.stream, true);
  assert.deepEqual(deltas, ['Hel', 'lo'], 'only text_delta reaches the display callback');
  assert.equal(result.text, 'Hello');
  assert.deepEqual(result.calls, []);
  assert.equal(result.rawStopReason, 'end_turn');
  assert.equal(result.stopReason, 'stop');
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 3 });
  assert.equal(result.truncated, undefined);
});

test('anthropic streaming assembles tool_use JSON deltas without streaming them', async () => {
  const deltas: string[] = [];
  const events = [
    { type: 'message_start', message: { usage: { input_tokens: 4, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '读取中' } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'toolu_stream_1', name: 'read_file', input: {} },
    },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"pa' } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'th":"a.txt"}' } },
    { type: 'content_block_stop', index: 1 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 9 } },
    { type: 'message_stop' },
  ];
  const { provider } = streamingProvider(() => asyncEvents(events));
  const result = await provider.generate(makeRequest({
    onTextDelta: (text) => deltas.push(text),
  }));

  assert.deepEqual(deltas, ['读取中'], 'tool JSON fragments are never displayed');
  assert.equal(result.text, '读取中');
  assert.deepEqual(result.calls, [
    { id: 'toolu_stream_1', name: 'read_file', args: { path: 'a.txt' } },
  ]);
  assert.equal(result.rawStopReason, 'tool_use');
  assert.equal(result.stopReason, 'tool_use');
});

test('anthropic streaming aborts with PROVIDER_CANCELED after partial text', async () => {
  const controller = new AbortController();
  const deltas: string[] = [];
  const { mock, provider } = streamingProvider((_params, options) => {
    assert.equal(options?.signal, controller.signal);
    return (async function* generate() {
      yield { type: 'message_start', message: { usage: { input_tokens: 1, output_tokens: 1 } } };
      yield { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } };
      yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'part' } };
      controller.abort();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    })();
  });

  const error = await rejection(provider.generate(makeRequest({
    signal: controller.signal,
    onTextDelta: (text) => deltas.push(text),
  })));
  assert.equal(error.code, 'PROVIDER_CANCELED');
  assert.deepEqual(deltas, ['part'], 'only the text received before the abort is displayed');
  assert.equal(mock.calls.length, 1);
});

test('anthropic stream error events fail the call without returning partial text', async () => {
  const deltas: string[] = [];
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'half' } },
    { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded secret-token' } },
  ];
  const { provider } = streamingProvider(() => asyncEvents(events), ['secret-token']);
  const error = await rejection(provider.generate(makeRequest({
    onTextDelta: (text) => deltas.push(text),
  })));
  assert.equal(error.code, 'PROVIDER_ERROR');
  assert.match(error.message, /overloaded_error/);
  assert.equal(error.message.includes('secret-token'), false);
  assert.deepEqual(deltas, ['half']);
});

test('anthropic streaming rejects malformed tool_use JSON instead of emitting a call', async () => {
  const events = [
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_bad', name: 'read_file', input: {} },
    },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  const { provider } = streamingProvider(() => asyncEvents(events));
  const error = await rejection(provider.generate(makeRequest()));
  assert.equal(error.code, 'INVALID_MODEL_RESPONSE');
  assert.match(error.message, /not valid JSON/);
});

test('anthropic adapter converts user images to base64 image blocks', () => {
  const converted = convertMessages([{
    role: 'user',
    text: '这是什么',
    images: [{ mediaType: 'image/png', dataBase64: 'aGVsbG8=' }],
  }]);
  assert.equal(converted.messages.length, 1);
  const content = converted.messages[0]?.content;
  assert.ok(Array.isArray(content));
  assert.deepEqual(content[0], { type: 'text', text: '这是什么' });
  assert.deepEqual(content[1], {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' },
  });
});
