import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ProviderConfigError,
  ProviderConfigManager,
  normalizeProviderBaseUrl,
} from '../ui/provider-config.ts';

async function tempDir(prefix = 'bjm-provider-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

test('provider base URL normalization blocks local and non-http targets', () => {
  assert.equal(
    normalizeProviderBaseUrl('https://api.deepseek.com/v1/'),
    'https://api.deepseek.com/v1',
  );
  assert.equal(
    normalizeProviderBaseUrl('https://api.deepseek.com/'),
    'https://api.deepseek.com',
  );
  for (const bad of [
    'file:///tmp/provider',
    'http://localhost:8080/v1',
    'http://127.0.0.1:8080/v1',
    'http://169.254.169.254/latest/meta-data',
    'http://192.168.1.1/v1',
    'http://[::1]/v1',
    'https://user:pass@api.example.com/v1',
  ]) {
    assert.throws(
      () => normalizeProviderBaseUrl(bad),
      (error: unknown) => error instanceof ProviderConfigError,
      bad,
    );
  }
});

test('provider probe lists models, retries /v1 once and never echoes the key', async (t) => {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    return jsonResponse({ data: [{ id: 'model-a' }, { id: 'model-b' }, { id: 'model-a' }] });
  };
  const manager = new ProviderConfigManager({ fetchImpl });
  const result = await manager.probe('https://api.example.com/v1/', 'sk-secret-test-key');
  assert.deepEqual(result.models.map((model) => model.id), ['model-a', 'model-b']);
  assert.equal(result.baseUrl, 'https://api.example.com/v1');
  assert.equal(calls[0].url, 'https://api.example.com/v1/models');
  assert.equal(calls[0].auth, 'Bearer sk-secret-test-key');
  assert.equal(JSON.stringify(result).includes('sk-secret-test-key'), false);
});

test('provider probe falls back to /v1 and classifies 401, 404 and timeout', async (t) => {
  const retryCalls: string[] = [];
  const retry = new ProviderConfigManager({
    fetchImpl: async (input) => {
      const url = String(input);
      retryCalls.push(url);
      if (url === 'https://api.example.com/models') return jsonResponse({}, 404);
      return jsonResponse({ data: [{ id: 'retry-model' }] });
    },
  });
  assert.deepEqual(
    (await retry.probe('https://api.example.com', 'sk-key-123456')).models.map((model) => model.id),
    ['retry-model'],
  );
  assert.deepEqual(retryCalls, [
    'https://api.example.com/models',
    'https://api.example.com/v1/models',
  ]);

  const unauthorized = new ProviderConfigManager({
    fetchImpl: async () => jsonResponse({ error: 'bad key' }, 401),
  });
  await assert.rejects(
    unauthorized.probe('https://api.example.com', 'sk-secret-unauthorized'),
    (error: unknown) => error instanceof ProviderConfigError &&
      error.code === 'PROVIDER_KEY_INVALID' &&
      !error.message.includes('sk-secret-unauthorized'),
  );

  const missing = new ProviderConfigManager({
    fetchImpl: async () => jsonResponse({}, 404),
  });
  await assert.rejects(
    missing.probe('https://api.example.com', 'sk-key-404-123456'),
    (error: unknown) => error instanceof ProviderConfigError &&
      error.code === 'PROVIDER_MODELS_NOT_FOUND' &&
      error.message === '该服务不提供模型列表，请手动填写模型名',
  );

  const timeout = new ProviderConfigManager({
    fetchImpl: async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      });
    }),
    timeoutMs: 20,
  });
  await assert.rejects(
    timeout.probe('https://api.example.com', 'sk-key-timeout-123456'),
    (error: unknown) => error instanceof ProviderConfigError &&
      error.code === 'PROVIDER_TIMEOUT',
  );
});

test('provider config persists per user with 0600 and exposes only a mask', async (t) => {
  const dir = await tempDir();
  t.after(async () => fs.rm(dir, { recursive: true, force: true }));
  const manager = new ProviderConfigManager({
    dir,
    globalEnvPath: path.join(dir, 'missing.env'),
    fetchImpl: async () => jsonResponse({ data: [{ id: 'm' }] }),
  });
  assert.deepEqual(await manager.get('alice'), { configured: false });
  await manager.save('alice', {
    baseUrl: 'https://api.deepseek.com/v1/',
    apiKey: 'sk-alice-secret-1234567890',
    model: 'deepseek-v4.1-flash-1017',
  });
  const file = manager.fileFor('alice');
  const stat = await fs.stat(file);
  assert.equal(stat.mode & 0o777, 0o600);
  const raw = await fs.readFile(file, 'utf8');
  assert.ok(raw.includes('sk-alice-secret-1234567890'));
  const status = await manager.get('alice');
  assert.equal(status.configured, true);
  assert.equal(status.source, 'user');
  assert.equal(status.baseUrl, 'https://api.deepseek.com/v1');
  assert.equal(status.model, 'deepseek-v4.1-flash-1017');
  assert.deepEqual(status.models?.map((model) => model.id), ['deepseek-v4.1-flash-1017', 'deepseek-v4-pro']);
  assert.equal(JSON.stringify(status).includes('sk-alice-secret-1234567890'), false);
  assert.match(status.apiKeyMask ?? '', /^sk-…/);
  assert.deepEqual(await manager.get('bob'), { configured: false });
  const resolved = await manager.resolve('alice');
  assert.equal(resolved?.apiKey, 'sk-alice-secret-1234567890');
  assert.equal(await manager.remove('alice'), true);
  assert.equal(await manager.remove('alice'), false);
});

test('provider config falls back to the global provider.env without exposing the key', async (t) => {
  const dir = await tempDir();
  t.after(async () => fs.rm(dir, { recursive: true, force: true }));
  const globalEnv = path.join(dir, 'provider.env');
  await fs.writeFile(
    globalEnv,
    [
      'LULUCLAW_PROVIDER_PROTOCOL=anthropic',
      'LULUCLAW_PROVIDER_BASE_URL=https://api.deepseek.com/v1',
      'LULUCLAW_PROVIDER_API_KEY=sk-global-secret-123456',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  await fs.chmod(globalEnv, 0o600);
  const manager = new ProviderConfigManager({
    dir: path.join(dir, 'users'),
    globalEnvPath: globalEnv,
    defaultModel: 'deepseek-chat',
    fallbackModels: [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', hint: '' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', hint: '' },
    ],
  });
  const userStatus = await manager.get('alice', 'user');
  assert.deepEqual(userStatus, { configured: false });
  assert.equal(await manager.resolve('alice', 'user'), null);
  const status = await manager.get('alice', 'admin');
  assert.equal(status.configured, true);
  assert.equal(status.source, 'global');
  assert.equal(status.model, 'deepseek-v4.1-flash-1017');
  assert.equal(JSON.stringify(status).includes('sk-global-secret-123456'), false);
  const resolved = await manager.resolve('alice', 'admin');
  assert.equal(resolved?.source, 'global');
  assert.equal(resolved?.apiKey, 'sk-global-secret-123456');

  await manager.save('alice', {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-alice-own-secret-123456',
    model: 'deepseek-v4-pro',
  });
  const personal = await manager.get('alice', 'user');
  assert.equal(personal.configured, true);
  assert.equal(personal.source, 'user');
  assert.equal(personal.model, 'deepseek-v4-pro');
  assert.equal(JSON.stringify(personal).includes('sk-alice-own-secret-123456'), false);
});

test('provider models are restricted to the two supported ids and legacy values normalize', async (t) => {
  const dir = await tempDir();
  t.after(async () => fs.rm(dir, { recursive: true, force: true }));
  const manager = new ProviderConfigManager({
    dir,
    globalEnvPath: path.join(dir, 'missing.env'),
    fallbackModels: [
      { id: 'deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', hint: '' },
      { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', hint: '' },
    ],
  });
  await assert.rejects(
    manager.save('alice', {
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-invalid-model-123456',
      model: 'deepseek-v4.1-flash',
    }),
    (error: unknown) => error instanceof ProviderConfigError &&
      error.code === 'PROVIDER_MODEL_INVALID' &&
      !error.message.includes('sk-invalid-model-123456'),
  );
  await fs.writeFile(manager.fileFor('alice'), JSON.stringify({
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-legacy-model-123456',
    model: 'deepseek-v4.1-flash',
  }), { mode: 0o600 });
  const legacy = await manager.get('alice', 'user');
  assert.equal(legacy.model, 'deepseek-v4.1-flash-1017');
  assert.deepEqual(legacy.models?.map((model) => model.id), ['deepseek-v4.1-flash-1017', 'deepseek-v4-pro']);
  assert.equal(JSON.stringify(legacy).includes('sk-legacy-model-123456'), false);
});
