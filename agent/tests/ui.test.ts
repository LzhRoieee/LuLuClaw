import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type {
  ModelRequest,
  ModelResponse,
  Provider,
} from '../src/types.ts';
import { KernelError } from '../src/types.ts';
import { JsonlEventLog } from '../src/event-log.ts';
import { Session, replay } from '../src/session.ts';
import { FakeProvider } from '../src/providers/fake.ts';
import {
  UI_DEFAULT_MODEL,
  createUiServer,
  type LocalUiServer,
  type UiServerOptions,
} from '../ui/server.ts';
import {
  SESSION_COOKIE,
  formatPasswordHash,
} from '../ui/auth.ts';

interface TestServer {
  readonly ui: LocalUiServer;
  readonly root: string;
  readonly workspace: string;
  readonly logDir: string;
}

async function startServer(options: Partial<UiServerOptions> = {}): Promise<TestServer> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ui-'));
  const workspaceDir = path.join(root, 'agent');
  await fs.mkdir(workspaceDir, { recursive: true });
  const workspace = await fs.realpath(workspaceDir);
  const tempBase = await fs.realpath(os.tmpdir());
  if (workspace !== tempBase && !workspace.startsWith(tempBase + path.sep)) {
    throw new Error(`UI test workspace must live under os.tmpdir(): ${workspace}`);
  }
  await fs.mkdir(path.join(workspace, 'examples'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'examples', 'hello.txt'), 'Hello LuLuClaw');
  const logDir = path.resolve(workspace, '..', '运行结果与日志中心');
  const ui = await createUiServer({
    workspace,
    mountsRoot: path.join(root, 'mounts'),
    port: 0,
    allowedHosts: [],
    auth: false,
    ...options,
  });
  await ui.listen();
  return { ui, root, workspace, logDir };
}

async function dispose(server: TestServer, sse: SseStream | null): Promise<void> {
  if (sse !== null) sse.close();
  await server.ui.close().catch(() => undefined);
  await fs.rm(server.root, { recursive: true, force: true }).catch(() => undefined);
}

interface JsonResponse {
  readonly status: number;
  readonly body: unknown;
  readonly text: string;
  readonly headers: Headers;
}

async function getJson(
  base: string,
  pathname: string,
  headers: Record<string, string> = {},
): Promise<JsonResponse> {
  const response = await fetch(base + pathname, { headers });
  const text = await response.text();
  let body: unknown = null;
  if (text.length > 0) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, body, text, headers: response.headers };
}

async function postJson(
  base: string,
  pathname: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<JsonResponse> {
  const response = await fetch(base + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? null : JSON.parse(text),
    text,
    headers: response.headers,
  };
}

async function deleteJson(base: string, pathname: string): Promise<JsonResponse> {
  const response = await fetch(base + pathname, { method: 'DELETE' });
  const text = await response.text();
  return {
    status: response.status,
    body: text.length === 0 ? null : JSON.parse(text),
    text,
    headers: response.headers,
  };
}

interface RawResponse {
  readonly status: number;
  readonly body: string;
}

function rawRequest(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  } = {},
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: options.method ?? 'GET',
      headers: options.headers,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        body += chunk;
      });
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.on('error', reject);
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

interface SseEvent {
  readonly event: string;
  readonly data: any;
}

interface SseStream {
  readonly events: SseEvent[];
  waitFor(predicate: (event: SseEvent) => boolean, label?: string, timeoutMs?: number): Promise<SseEvent>;
  close(): void;
}

function openSse(base: string, headers: Record<string, string> = {}): Promise<SseStream> {
  return new Promise((resolve, reject) => {
    const request = http.get(`${base}/api/events`, { headers: { accept: 'text/event-stream', ...headers } }, (response) => {
      if ((response.statusCode ?? 0) !== 200) {
        response.resume();
        reject(new Error(`SSE status ${response.statusCode}`));
        return;
      }
      const events: SseEvent[] = [];
      const waiters: Array<{
        readonly predicate: (event: SseEvent) => boolean;
        readonly resolve: (event: SseEvent) => void;
        readonly reject: (error: unknown) => void;
        readonly timer: ReturnType<typeof setTimeout>;
        readonly label: string;
      }> = [];
      let buffer = '';
      response.setEncoding('utf8');

      const dispatch = (event: SseEvent): void => {
        events.push(event);
        for (let index = waiters.length - 1; index >= 0; index -= 1) {
          const waiter = waiters[index];
          if (!waiter.predicate(event)) continue;
          clearTimeout(waiter.timer);
          waiters.splice(index, 1);
          waiter.resolve(event);
        }
      };

      response.on('data', (chunk: string) => {
        buffer += chunk;
        while (true) {
          const boundary = buffer.indexOf('\n\n');
          if (boundary < 0) break;
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          let eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice('event:'.length).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trim());
            // comments and retry lines are ignored
          }
          if (dataLines.length === 0) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(dataLines.join('\n'));
          } catch {
            continue;
          }
          dispatch({ event: eventName, data: parsed });
        }
      });

      const stream: SseStream = {
        events,
        waitFor(predicate, label = 'SSE event', timeoutMs = 15_000) {
          const existing = events.find(predicate);
          if (existing !== undefined) return Promise.resolve(existing);
          return new Promise<SseEvent>((waitResolve, waitReject) => {
            const timer = setTimeout(() => {
              const index = waiters.findIndex((item) => item.timer === timer);
              if (index >= 0) waiters.splice(index, 1);
              waitReject(new Error(`timed out waiting for ${label}`));
            }, timeoutMs);
            waiters.push({
              predicate,
              resolve: waitResolve,
              reject: waitReject,
              timer,
              label,
            });
          });
        },
        close() {
          for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.reject(new Error(`SSE closed while waiting for ${waiter.label}`));
          }
          waiters.length = 0;
          request.destroy();
          response.destroy();
        },
      };
      resolve(stream);
    });
    request.on('error', reject);
  });
}

function sseSessionId(event: SseEvent): string | null {
  if (!event.data || !event.data.session) return null;
  return typeof event.data.session.sessionId === 'string' ? event.data.session.sessionId : null;
}

function kernelEvent(event: SseEvent, type: string): boolean {
  return event.event === 'kernel' && event.data && event.data.type === type;
}

interface MockConnectorServer {
  readonly url: string;
  readonly calls: Array<{ readonly name: string; readonly args: unknown }>;
  close(): Promise<void>;
}

async function startMockConnector(options: {
  readonly authFail?: boolean;
} = {}): Promise<MockConnectorServer> {
  const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: any = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    if (options.authFail === true) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        error: {
          code: -32000,
          message: `denied http://${req.headers.host}${req.url} topsecret`,
        },
      }));
      return;
    }
    if (body.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'ui-mcp-session');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'ui-mock-localmcp', version: '1.0.0' },
        },
      }));
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          tools: [
            {
              name: 'read_file',
              description: 'Read a file',
              inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
            },
            {
              name: 'shell',
              description: 'Run a shell command',
              inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
            },
          ],
        },
      }));
      return;
    }
    if (body.method === 'tools/call') {
      calls.push({ name: String(body.params?.name ?? ''), args: body.params?.arguments });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          content: [{ type: 'text', text: `mock:${String(body.params?.name)}` }],
          isError: false,
        },
      }));
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'not found' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

class ScriptedMcpProvider implements Provider {
  readonly id = 'mcp-test-provider';
  calls = 0;

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      return {
        text: '',
        calls: [{
          id: 'mcp-call-1',
          name: 'mcp_read_file',
          args: { path: 'virtual.txt' },
        }],
      };
    }
    return { text: 'MCP done', calls: [] };
  }
}

class AbortableProvider implements Provider {
  readonly id = 'ui-test-provider';
  calls = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (this.calls === 1) {
      await new Promise<never>((_resolve, reject) => {
        if (request.signal.aborted) {
          reject(new KernelError('PROVIDER_CANCELED', 'aborted'));
          return;
        }
        request.signal.addEventListener(
          'abort',
          () => reject(new KernelError('PROVIDER_CANCELED', 'aborted')),
          { once: true },
        );
      });
    }
    return { text: 'after-step-cancel', calls: [] };
  }
}

test('UI serves a static shell and runs a fake task with SSE, state and resume', async (t) => {
  const server = await startServer();
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));

  const page = await getJson(server.ui.url as string, '/');
  assert.equal(page.status, 200);
  assert.match(String(page.headers.get('content-type')), /text\/html/);
  assert.match(page.text, /LuLuClaw/);
  assert.match(page.text, /<option value="anthropic" selected>/);
  assert.match(page.text, /id="model" value="deepseek-v4\.1-flash-1017"/);
  assert.match(page.text, /id="provider-notice"/);
  assert.match(page.text, /id="sidebar"/);
  assert.match(page.text, /id="admin-open"/);
  assert.match(page.text, /id="messages"/);
  assert.match(page.text, /id="composer"/);
  assert.match(page.text, /id="task"/);
  assert.match(page.text, /id="admin-panel"/);
  assert.match(page.text, /后台管理/);
  assert.match(page.text, /LuLuClaw/);
  assert.equal(page.text.includes('ChatGPT'), false);
  assert.match(page.text, /新建任务/);
  assert.match(page.text, /想要噜噜帮你做点什么/);
  assert.match(page.text, /本地用户/);
  assert.match(page.text, /本地版/);
  assert.match(page.text, /\/assets\/logo-luluclaw\.png/);
  assert.match(page.text, /\/assets\/logo-user\.png/);
  assert.equal(page.text.includes('id="library-open"'), false);
  assert.equal(page.text.includes('id="connector-open"'), false);
  assert.match(page.text, /id="workspace-group"/);
  assert.match(page.text, /id="workspace-toggle"/);
  assert.match(page.text, /id="workspace-tree" class="workspace-tree hidden"/);
  assert.equal(page.text.includes('id="workspace-open"'), false);
  assert.equal(page.text.includes('id="workspace-panel"'), false);
  assert.equal(page.text.includes('id="workspace-modal"'), false);
  assert.equal(page.text.includes('workspace-backdrop'), false);
  assert.match(page.text, /id="workspace-mounts-tree"/);
  assert.match(page.text, /id="workspace-search-toggle"/);
  assert.match(page.text, /id="workspace-filter"/);
  assert.match(page.text, /id="workspace-new-toggle"/);
  assert.match(page.text, /id="workspace-new-name"/);
  assert.match(page.text, /id="workspace-new-create"/);
  assert.match(page.text, /id="file-preview-view"/);
  assert.match(page.text, /id="file-preview-path"/);
  assert.match(page.text, /id="file-preview-back"/);
  assert.match(page.text, /id="file-preview-text"/);
  assert.match(page.text, /id="library-modal"/);
  assert.match(page.text, /id="user-card"/);
  assert.match(page.text, /id="user-menu"/);
  assert.match(page.text, /id="credit-balance"/);
  assert.match(page.text, /id="theme-toggle"/);
  assert.match(page.text, /id="logout-btn"/);
  assert.match(page.text, /function relativeTime/);
  assert.match(page.text, /id="session-search-input"/);
  assert.match(page.text, /id="model-menu-btn"/);
  assert.match(page.text, /id="model-menu"/);
  assert.match(page.text, /id="model-options"/);
  assert.match(page.text, /function loadModels/);
  assert.match(page.text, /询问 LuLuClaw/);
  assert.match(page.text, /id="mic-btn"[^>]*disabled/);
  assert.match(page.text, /title="未启用"/);
  assert.equal(page.text.includes('id="suggestions"'), false);
  assert.equal(page.text.includes('suggestion'), false);
  assert.equal(page.text.includes('lulu-mascot'), false);
  assert.equal(page.text.includes('data-prompt'), false);
  assert.match(page.text, /min\(760px, calc\(100% - 48px\)\)/);
  assert.match(page.text, /min-height: 120px/);
  assert.match(page.text, /\.typing \{ width: min\(1000px, 72vw, 100%\); margin: 10px auto 0; padding-left: 40px;/);
  assert.match(page.text, /\.typing \{ width: 100%; \}/);
  assert.match(page.text, /\.chat-stream \{ width: min\(1000px, 72vw, 100%\);/);
  assert.match(page.text, /\.empty-state \{ text-align: center; padding-top: 14vh; \}/);
  assert.match(page.text, /font-size: 28px; font-weight: 400/);
  assert.match(page.text, /\.composer \{ flex: 0 0 auto; padding: 4px 0 18px; \}/);
  assert.match(page.text, /\.messages \{[^}]*padding: 16px 0 4px;/s);
  assert.match(page.text, /--send-bg: #111111/);
  assert.match(page.text, /width: 48px; height: 48px/);
  assert.match(page.text, /id="plus-new"/);
  assert.match(page.text, /id="plus-connector"/);
  assert.match(page.text, /id="plus-images"/);
  assert.match(page.text, /id="attachment-input"/);
  assert.match(page.text, /id="attachment-strip"/);
  assert.match(page.text, /id="image-lightbox"/);
  assert.match(page.text, /function applyRoleVisibility/);
  assert.match(page.text, /currentRole !== 'admin'/);
  assert.match(page.text, /\/api\/detach/);
  assert.match(page.text, /function resetDraft/);
  assert.match(page.text, /let blankStart = false/);
  assert.equal(page.text.includes('let blankStart = true'), false);
  assert.match(page.text, /stage-blank/);
  assert.match(page.text, /body\.stage-blank \.main-top/);
  assert.match(page.text, /id="sidebar-expand"/);
  assert.match(page.text, /id="admin-shortcut"/);
  assert.match(page.text, /id="session-title"/);
  assert.equal(page.text.includes('<option value="fake"'), false);
  assert.match(page.text, /providerId !== 'fake'/);
  assert.match(page.text, /firstCharacters/);
  assert.match(page.text, /回合详情/);
  assert.match(page.text, /id="admin-turns"/);
  assert.match(page.text, /id="turns-list"/);
  assert.match(page.text, /<option value="__tools__">工具调用<\/option>/);
  assert.match(page.text, /<option value="__model__">模型<\/option>/);
  assert.match(page.text, /function collectTurnData/);
  assert.match(page.text, /function renderTurnsTab/);
  assert.match(page.text, /本轮提示词/);
  assert.match(page.text, /无终态/);
  assert.match(page.text, /调用顺序/);
  assert.match(page.text, /声明于 model\.responded/);
  assert.match(page.text, /实际开始顺序可能与声明不同/);
  assert.match(page.text, /call-order-line/);
  assert.match(page.text, /tool-order-id/);
  assert.match(page.text, /<th>顺序<\/th>/);
  assert.match(page.text, /公共提示词 · 工具定义（每次请求发送给模型）/);
  assert.match(page.text, /身份提示词作为第一条 system 消息发送/);
  assert.match(page.text, /admin-system-prompt/);
  assert.match(page.text, /function renderSystemPromptBlock/);
  assert.match(page.text, /\/api\/system-prompt/);
  assert.match(page.text, /系统提示词/);
  assert.match(page.text, /只读 · 每次请求置顶/);
  assert.match(page.text, /会话首条输入/);
  assert.match(page.text, /id="turns-common"/);
  assert.match(page.text, /tool-def-toggle-all/);
  assert.match(page.text, /定义见上方公共提示词/);
  assert.match(page.text, /function renderToolDefinitions/);
  assert.match(page.text, /tool-schema/);
  assert.equal(page.text.includes('公共提示词（本次会话）'), false);
  assert.match(page.text, /id="perm-mode-btn"/);
  assert.match(page.text, /id="provider-modal"/);
  assert.match(page.text, /turn-final-/);
  assert.match(page.text, /data\.finalText/);
  assert.match(page.text, /assistantTexts\.set\(fallbackId, finalText\)/);
  assert.match(page.text, /addAssistantMessage\(finalText, fallbackId\)/);
  assert.match(page.text, /id="provider-base-url"/);
  assert.match(page.text, /id="provider-api-key"/);
  assert.match(page.text, /id="provider-model-select"/);
  assert.match(page.text, /\.provider-status:empty \{ display: none; \}/);
  assert.match(page.text, /id="provider-config-open"/);
  assert.match(page.text, /PROVIDER_MODEL_OPTIONS/);
  assert.match(page.text, /model-option-check/);
  assert.match(page.text, /active \? '✓' : ''/);
  assert.match(page.text, /DeepSeek V4 Pro/);
  assert.match(page.text, /deepseek-v4\.1-flash-1017/);
  assert.match(page.text, /deepseek-v4-pro/);
  assert.equal(page.text.includes('provider-manual-toggle'), false);
  assert.equal(page.text.includes('连接并获取模型'), false);
  assert.match(page.text, /OpenAI \/ Anthropic 兼容的模型服务地址/);
  assert.match(page.text, /function ensureProviderConfigured/);
  assert.match(page.text, /providerStatus\.configured === false/);
  assert.match(page.text, /await openProviderConfig\(false\)/);
  assert.match(page.text, /id="perm-mode-menu"/);
  assert.equal(page.text.includes('perm-mode-warning'), false);
  assert.match(page.text, /id="admin-permission-mode"/);
  assert.match(page.text, /data-perm-mode="ask"/);
  assert.match(page.text, /data-perm-mode="full"/);
  assert.match(page.text, /luluclaw\.permissionMode/);
  assert.equal(page.text.includes('完全访问已开启'), false);
  assert.match(page.text, /在执行尚未获准的编辑或命令前询问/);
  assert.match(page.text, /从不询问，可以编辑任何文件并使用网络/);
  assert.equal(page.text.includes('perm-mode-alert'), false);
  assert.equal(page.text.indexOf('perm-mode-wrap') < page.text.indexOf('id="task"'), true);
  assert.match(page.text, /\.perm-mode-btn\.full \{ border: 0; background: transparent; color: #b45309;/);
  assert.match(page.text, /\.perm-mode-menu \{\n    position: absolute; left: 0; bottom: calc\(100% \+ 9px\);/);
  assert.match(page.text, /function renderMarkdown/);
  assert.match(page.text, /function appendInlineMarkdown/);
  assert.match(page.text, /md-table-wrap/);
  assert.match(page.text, /md-code-head/);
  assert.match(page.text, /md-copy/);
  assert.match(page.text, /md-inline-code/);
  assert.match(page.text, /\.session-item \{[^}]*flex: 0 0 auto;[^}]*min-height: 36px;/s);
  assert.match(page.text, /\.session-title \{[^}]*display: none;/s);
  assert.match(page.text, /function ensureToolGroup/);
  assert.match(page.text, /tool-group-summary/);
  assert.match(page.text, /工具调用 × /);
  assert.match(page.text, /本会话暂无输入/);
  assert.match(page.text, /id="turns-common"/);
  assert.match(page.text, /id="turns-toggle-all"/);
  assert.match(page.text, /全部收起/);
  assert.match(page.text, /全部展开/);
  assert.match(page.text, /tool-call-body/);
  assert.match(page.text, /tool-time/);
  assert.equal((page.text.match(/本轮提示词/g) ?? []).length, 1);
  for (const tab of ['events', 'turns', 'state', 'tools', 'raw']) {
    assert.match(page.text, new RegExp(`data-admin-tab="${tab}"`));
  }
  assert.equal(page.text.includes('<script src='), false);
  assert.equal(page.text.includes('innerHTML'), false);
  assert.match(String(page.headers.get('content-security-policy')), /default-src 'none'/);

  const initial = await sse.waitFor((event) => event.event === 'session', 'initial session');
  assert.equal((initial.data as { session: unknown }).session, null);

  const createdResponse = await postJson(server.ui.url as string, '/api/session', {
    mode: 'new',
    name: 'demo',
    provider: 'fake',
  });
  assert.equal(createdResponse.status, 200);
  const info = (createdResponse.body as { session: any }).session;
  assert.equal(info.providerId, 'fake');
  assert.equal(info.logName, 'demo');
  assert.equal(info.running, false);
  assert.equal(JSON.stringify(info).includes('apiKey'), false);
  const logPath = path.join(server.logDir, 'demo.jsonl');
  assert.ok((await fs.stat(logPath)).size > 0);

  const sessionEvent = await sse.waitFor(
    (event) => event.event === 'session' && sseSessionId(event) === info.sessionId,
    'session event',
  );
  assert.equal((sessionEvent.data as { reset: boolean }).reset, true);
  await sse.waitFor((event) => kernelEvent(event, 'session.created'), 'session.created');

  const stepResponse = await postJson(server.ui.url as string, '/api/input', {
    target: 'next-step',
    text: '补充',
  });
  assert.equal(stepResponse.status, 200);
  const stepId = (stepResponse.body as { id: string }).id;
  assert.equal((stepResponse.body as { session: any }).session.queues.nextStep, 1);

  const runResponse = await postJson(server.ui.url as string, '/api/input', {
    target: 'next-turn',
    text: '你好',
  });
  assert.equal(runResponse.status, 200);
  assert.equal((runResponse.body as { started: boolean }).started, true);

  const turnEnd = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
    'turn.ended',
  );
  assert.equal(turnEnd.data.data.status, 'completed');
  const finalResponse = await sse.waitFor(
    (event) =>
      kernelEvent(event, 'model.responded') &&
      Array.isArray(event.data.data.calls) &&
      event.data.data.calls.length === 0,
    'final model.responded',
  );
  assert.equal(finalResponse.data.data.text, '总结：你好\n补充：补充');
  const consumed = await sse.waitFor(
    (event) =>
      kernelEvent(event, 'step.started') &&
      Array.isArray(event.data.data.inputIds) &&
      event.data.data.inputIds.includes(stepId),
    'supplement consumption',
  );
  assert.equal((consumed.data.data.inputIds as string[]).length, 1);
  assert.equal(
    sse.events.some((event) => kernelEvent(event, 'tool.started')),
    true,
  );
  assert.equal(
    sse.events.some((event) => kernelEvent(event, 'permission.checked')),
    true,
  );

  const stateResponse = await getJson(server.ui.url as string, '/api/state');
  assert.equal(stateResponse.status, 200);
  const stateBody = stateResponse.body as {
    session: any;
    state: {
      lastSeq: number;
      messages: number;
      active: { turn: number | null; step: number | null };
      queues: { nextTurn: unknown[]; nextStep: unknown[] };
      turns: Array<{ turn: number; status: string; finalText?: string }>;
      diagnostics: { committedBytes: number; truncatedBytes: number };
    };
  };
  assert.equal(stateBody.state.lastSeq > 0, true);
  assert.equal(stateBody.state.messages >= 4, true);
  assert.deepEqual(stateBody.state.active, { turn: null, step: null });
  assert.deepEqual(stateBody.state.queues, { nextTurn: [], nextStep: [] });
  assert.equal(stateBody.state.turns[0].status, 'completed');
  assert.equal(stateBody.state.turns[0].finalText, '总结：你好\n补充：补充');
  assert.equal(stateBody.state.diagnostics.truncatedBytes, 0);

  const log = new JsonlEventLog(logPath);
  await log.openExisting({ readOnly: true });
  const read = await log.read();
  await log.close();
  const replayState = replay(read.events);
  assert.equal(stateBody.state.lastSeq, replayState.lastSeq);
  assert.equal(stateBody.state.messages, replayState.messages.length);
  assert.equal(stateBody.state.turns.length, replayState.turns.length);
  assert.deepEqual(
    stateBody.state.turns.map((turn) => turn.status),
    replayState.turns.map((turn) => turn.status),
  );

  const resumed = await postJson(server.ui.url as string, '/api/session', {
    mode: 'resume',
    name: 'demo',
  });
  assert.equal(resumed.status, 200);
  assert.equal((resumed.body as { session: any }).session.sessionId, info.sessionId);
  const resumedState = await getJson(server.ui.url as string, '/api/state');
  assert.equal((resumedState.body as { state: any }).state.turns.length, 1);

  const duplicate = await postJson(server.ui.url as string, '/api/session', {
    mode: 'new',
    name: 'demo',
    provider: 'fake',
  });
  assert.equal(duplicate.status, 409);
  assert.equal((duplicate.body as { error: { code: string } }).error.code, 'SESSION_EXISTS');

  const list = await getJson(server.ui.url as string, '/api/sessions');
  assert.equal(list.status, 200);
  const demoSessions = (list.body as {
    sessions: Array<{ name: string; title: string; providerId: string; size: number; modifiedAt: string }>;
  }).sessions;
  const demoSession = demoSessions.find((item) => item.name === 'demo');
  assert.ok(demoSession);
  assert.equal(demoSession.title, '你好');
  assert.equal(demoSession.providerId, 'fake');
  assert.equal(typeof demoSession.size, 'number');
  assert.match(demoSession.modifiedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('UI session list derives titles and provider ids from log heads', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  await fs.mkdir(server.logDir, { recursive: true });

  const writeSession = async (name: string, providerId: string, firstInput?: string): Promise<void> => {
    const events: unknown[] = [
      { seq: 1, type: 'session.created', data: { workspace: server.workspace, providerId } },
    ];
    if (firstInput !== undefined) {
      events.push({
        seq: 2,
        type: 'queue.enqueued',
        data: { target: 'next-turn', input: { id: 'input-1', text: firstInput } },
      });
    }
    await fs.writeFile(
      path.join(server.logDir, `${name}.jsonl`),
      `${events.map((event) => JSON.stringify(event)).join('\n')}\n`,
    );
  };

  await writeSession('title-cn', 'anthropic', '一二三四五六七八九');
  await writeSession('title-emoji', 'anthropic', '😀😀😀😀😀😀😀😀');
  await writeSession('title-short', 'anthropic', '短句');
  await writeSession('title-nofirst', 'anthropic');
  await writeSession('title-fake', 'fake', '假的输入');
  // A malformed line must not hide the rest of the file or the other logs.
  await fs.writeFile(
    path.join(server.logDir, 'title-broken.jsonl'),
    'not json\n{"seq":1,"type":"session.created","data":{"providerId":"anthropic"}}\n',
  );

  const response = await getJson(server.ui.url as string, '/api/sessions');
  assert.equal(response.status, 200);
  const sessions = (response.body as {
    sessions: Array<{ name: string; title: string; providerId: string; size: number; modifiedAt: string }>;
  }).sessions;
  const byName = new Map(sessions.map((item) => [item.name, item]));
  assert.equal(byName.get('title-cn')?.title, '一二三四五六七');
  assert.equal(byName.get('title-cn')?.providerId, 'anthropic');
  assert.equal(byName.get('title-emoji')?.title, '😀😀😀😀😀😀😀');
  assert.equal(byName.get('title-emoji')?.providerId, 'anthropic');
  assert.equal(byName.get('title-short')?.title, '短句');
  assert.equal(byName.has('title-nofirst'), false, 'sessions without user input are hidden');
  assert.equal(byName.get('title-fake')?.title, '假的输入');
  assert.equal(byName.get('title-fake')?.providerId, 'fake');
  assert.equal(byName.has('title-broken'), false, 'empty malformed sessions are hidden');
  for (const item of sessions) {
    assert.equal(typeof item.title, 'string');
    assert.equal(typeof item.providerId, 'string');
    assert.equal(typeof item.size, 'number');
    assert.equal(typeof item.modifiedAt, 'string');
  }
});

test('UI test fixtures stay outside the repository worktree', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const tempBase = await fs.realpath(os.tmpdir());
  const repoRoot = path.resolve(import.meta.dirname, '..', '..');
  const inside = (candidate: string, parent: string): boolean =>
    candidate === parent || candidate.startsWith(parent + path.sep);

  assert.equal(inside(server.workspace, tempBase), true);
  assert.equal(inside(server.logDir, tempBase), true);
  assert.equal(inside(server.workspace, repoRoot), false);
  assert.equal(inside(server.logDir, repoRoot), false);

  const created = await postJson(server.ui.url as string, '/api/session', {
    mode: 'new', name: 'temp-guard', provider: 'fake',
  });
  assert.equal(created.status, 200);
  const logPath = path.join(server.logDir, 'temp-guard.jsonl');
  assert.equal(inside(logPath, repoRoot), false);
  assert.equal((await fs.stat(logPath)).isFile(), true);
});

test('UI writes session logs under the resolved results folder', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  assert.equal(server.logDir, path.resolve(server.workspace, '..', '运行结果与日志中心'));
  assert.equal((await fs.stat(server.logDir)).isDirectory(), true);
  const created = await postJson(server.ui.url as string, '/api/session', {
    mode: 'new', name: 'run-output', provider: 'fake',
  });
  assert.equal(created.status, 200);
  const logPath = path.join(server.logDir, 'run-output.jsonl');
  assert.equal((await fs.stat(logPath)).isFile(), true);
  const emptyList = await getJson(server.ui.url as string, '/api/sessions');
  assert.equal(
    (emptyList.body as { sessions: Array<{ name: string }> }).sessions.some((item) => item.name === 'run-output'),
    false,
    'sessions without input are hidden',
  );
  await postJson(server.ui.url as string, '/api/input', { target: 'next-turn', text: '你好' });
  const list = await getJson(server.ui.url as string, '/api/sessions');
  assert.equal(
    (list.body as { sessions: Array<{ name: string }> }).sessions.some((item) => item.name === 'run-output'),
    true,
  );
});

test('UI migrates legacy logs and artifacts without overwriting', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ui-migrate-'));
  const workspaceDir = path.join(root, 'agent');
  await fs.mkdir(workspaceDir, { recursive: true });
  const workspace = await fs.realpath(workspaceDir);
  const localDir = path.join(workspace, '.local', 'ui');
  const legacySessions = path.join(workspace, 'run_outputs', 'sessions');
  const newDir = path.resolve(workspace, '..', '运行结果与日志中心');
  await fs.mkdir(localDir, { recursive: true });
  await fs.mkdir(legacySessions, { recursive: true });
  await fs.mkdir(newDir, { recursive: true });
  const event = `${JSON.stringify({
    seq: 1, type: 'session.created', data: { workspace, providerId: 'anthropic' },
  })}\n`;
  const inputEvent = `${JSON.stringify({
    seq: 2,
    type: 'queue.enqueued',
    data: { target: 'next-turn', input: { id: 'input-1', text: '旧会话' } },
  })}\n`;
  await fs.writeFile(path.join(localDir, 'legacy-one.jsonl'), event);
  await fs.writeFile(path.join(localDir, 'legacy-two.jsonl'), `${event}${inputEvent}`);
  await fs.writeFile(path.join(legacySessions, 'legacy-three.jsonl'), `${event}${inputEvent}`);
  await fs.writeFile(path.join(newDir, 'legacy-one.jsonl'), 'existing\n');
  await fs.mkdir(path.join(workspace, 'run_outputs', 'docs'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'run_outputs', 'docs', 'note.md'), 'artifact-note');
  await fs.writeFile(path.join(workspace, 'run_outputs', 'other.txt'), 'artifact-other');

  const ui = await createUiServer({ workspace, port: 0, auth: false });
  await ui.listen();
  t.after(async () => {
    await ui.close().catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  });

  // Existing destination wins; missing logs from either legacy location are copied.
  assert.equal(await fs.readFile(path.join(newDir, 'legacy-one.jsonl'), 'utf8'), 'existing\n');
  assert.equal(await fs.readFile(path.join(newDir, 'legacy-two.jsonl'), 'utf8'), `${event}${inputEvent}`);
  assert.equal(await fs.readFile(path.join(newDir, 'legacy-three.jsonl'), 'utf8'), `${event}${inputEvent}`);
  assert.equal(await fs.readFile(path.join(localDir, 'legacy-one.jsonl'), 'utf8'), event);
  assert.equal(await fs.readFile(path.join(legacySessions, 'legacy-three.jsonl'), 'utf8'), `${event}${inputEvent}`);

  // Non-session run outputs are preserved under artifacts/ with structure.
  assert.equal(await fs.readFile(path.join(newDir, 'artifacts', 'docs', 'note.md'), 'utf8'), 'artifact-note');
  assert.equal(await fs.readFile(path.join(newDir, 'artifacts', 'other.txt'), 'utf8'), 'artifact-other');
  assert.equal(await fs.stat(path.join(newDir, 'artifacts', 'sessions')).then(() => true, () => false), false);

  const list = await getJson(ui.url as string, '/api/sessions');
  const names = (list.body as { sessions: Array<{ name: string }> }).sessions.map((item) => item.name);
  assert.equal(names.includes('legacy-one'), false);
  assert.equal(names.includes('legacy-two'), true);
  assert.equal(names.includes('legacy-three'), true);
});

test('root and agent .gitignore ignore their results folders', async () => {
  const rootText = await fs.readFile(path.resolve(import.meta.dirname, '..', '..', '.gitignore'), 'utf8');
  assert.match(rootText, /^运行结果与日志中心\/$/m);
  const agentText = await fs.readFile(path.join(import.meta.dirname, '..', '.gitignore'), 'utf8');
  assert.match(agentText, /^run_outputs\/$/m);
});

test('UI next-step and run endpoints reject invalid input and path traversal', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;

  const noSession = await postJson(base, '/api/input', { target: 'next-turn', text: '你好' });
  assert.equal(noSession.status, 409);
  assert.equal((noSession.body as { error: { code: string } }).error.code, 'NO_SESSION');

  const traversal = await postJson(base, '/api/session', {
    mode: 'new',
    name: '../escape',
    provider: 'fake',
  });
  assert.equal(traversal.status, 400);
  assert.equal((traversal.body as { error: { code: string } }).error.code, 'INVALID_LOG_NAME');
  assert.equal(await fs.stat(path.join(server.root, 'escape.jsonl')).then(() => true, () => false), false);

  const created = await postJson(base, '/api/session', { mode: 'new', name: 'valid', provider: 'fake' });
  assert.equal(created.status, 200);
  const empty = await postJson(base, '/api/input', { target: 'next-turn', text: '   ' });
  assert.equal(empty.status, 400);
  assert.equal((empty.body as { error: { code: string } }).error.code, 'INVALID_INPUT');
  const badTarget = await postJson(base, '/api/input', { target: 'nowhere', text: 'x' });
  assert.equal(badTarget.status, 400);
  const badScope = await postJson(base, '/api/cancel', { scope: 'nowhere' });
  assert.equal(badScope.status, 400);
  const noPending = await postJson(base, '/api/run', {});
  assert.equal(noPending.status, 200);
  assert.equal((noPending.body as { started: boolean }).started, false);
});

test('UI cancels an active turn and a single step through the public Agent API', async (t) => {
  const servers: TestServer[] = [];
  t.after(async () => {
    for (const server of servers) await dispose(server, null);
  });

  await t.test('cancel turn', async () => {
    const server = await startServer({ providerFactory: () => new AbortableProvider() });
    servers.push(server);
    const base = server.ui.url as string;
    const sse = await openSse(base);
    try {
      await postJson(base, '/api/session', { mode: 'new', name: 'cancel-turn', provider: 'fake' });
      await postJson(base, '/api/input', { target: 'next-turn', text: '阻塞' });
      await sse.waitFor((event) => kernelEvent(event, 'step.started'), 'step.started');
      const canceled = await postJson(base, '/api/cancel', { scope: 'turn' });
      assert.equal(canceled.status, 200);
      assert.equal((canceled.body as { canceled: boolean }).canceled, true);
      const turnEnd = await sse.waitFor(
        (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
        'canceled turn.ended',
      );
      assert.equal(turnEnd.data.data.status, 'canceled');
      assert.equal(turnEnd.data.data.cause.kind, 'user');
      assert.equal(sse.events.some((event) => kernelEvent(event, 'cancel.requested')), true);
      assert.equal(sse.events.some((event) => kernelEvent(event, 'tool.started')), false);
    } finally {
      sse.close();
    }
  });

  await t.test('cancel step then complete', async () => {
    const server = await startServer({ providerFactory: () => new AbortableProvider() });
    servers.push(server);
    const base = server.ui.url as string;
    const sse = await openSse(base);
    try {
      await postJson(base, '/api/session', { mode: 'new', name: 'cancel-step', provider: 'fake' });
      await postJson(base, '/api/input', { target: 'next-turn', text: '阻塞' });
      await sse.waitFor((event) => kernelEvent(event, 'step.started'), 'step.started');
      const canceled = await postJson(base, '/api/cancel', { scope: 'step' });
      assert.equal(canceled.status, 200);
      assert.equal((canceled.body as { canceled: boolean }).canceled, true);
      const stepEnd = await sse.waitFor(
        (event) => kernelEvent(event, 'step.ended') && event.data.data.step === 1,
        'canceled step.ended',
      );
      assert.equal(stepEnd.data.data.status, 'canceled');
      const turnEnd = await sse.waitFor(
        (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
        'turn.ended after step cancel',
      );
      assert.equal(turnEnd.data.data.status, 'completed');
      const final = await sse.waitFor(
        (event) =>
          kernelEvent(event, 'model.responded') &&
          Array.isArray(event.data.data.calls) &&
          event.data.data.calls.length === 0,
        'final response',
      );
      assert.equal(final.data.data.text, 'after-step-cancel');
    } finally {
      sse.close();
    }
  });
});

test('UI enforces allowed hosts/origins and accepts container bind addresses', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;
  const url = new URL(base);

  const crossOrigin = await rawRequest(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: 'http://evil.example',
    },
    body: JSON.stringify({ mode: 'new', name: 'evil', provider: 'fake' }),
  });
  assert.equal(crossOrigin.status, 403);
  assert.match(crossOrigin.body, /ORIGIN_NOT_ALLOWED/);
  assert.equal(await fs.stat(path.join(server.logDir, 'evil.jsonl')).then(() => true, () => false), false);

  const badHost = await rawRequest(`${base}/api/session`, {
    headers: { host: 'evil.example' },
  });
  assert.equal(badHost.status, 403);
  assert.match(badHost.body, /HOST_NOT_ALLOWED/);

  const localOrigin = await rawRequest(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin: base,
      host: url.host,
    },
    body: JSON.stringify({ mode: 'new', name: 'local-origin', provider: 'fake' }),
  });
  assert.equal(localOrigin.status, 200);

  const anyHost = await createUiServer({ workspace: server.workspace, port: 0, host: '0.0.0.0', auth: false });
  assert.equal(anyHost.host, '0.0.0.0');
  await anyHost.close();
  const namedHost = await createUiServer({ workspace: server.workspace, port: 0, host: 'localhost', auth: false });
  assert.equal(namedHost.host, 'localhost');
  await namedHost.close();
  await assert.rejects(
    createUiServer({ workspace: server.workspace, port: 0, host: '', auth: false }),
    (error: unknown) => error instanceof KernelError && error.code === 'UI_HOST_NOT_ALLOWED',
  );
});

test('UI accepts configured allowed hosts and https same-origin requests', async (t) => {
  const server = await startServer({ allowedHosts: ['bjm1.example.com'] });
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;
  const url = new URL(base);
  const allowedHost = 'bjm1.example.com';

  const allowedGet = await rawRequest(`${base}/`, { headers: { host: allowedHost } });
  assert.equal(allowedGet.status, 200);
  const loopbackGet = await rawRequest(`${base}/`, { headers: { host: url.host } });
  assert.equal(loopbackGet.status, 200);
  const deniedGet = await rawRequest(`${base}/`, { headers: { host: 'evil.example' } });
  assert.equal(deniedGet.status, 403);
  assert.match(deniedGet.body, /HOST_NOT_ALLOWED/);

  const originAllowed = await rawRequest(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: allowedHost,
      origin: `https://${allowedHost}`,
    },
    body: JSON.stringify({ mode: 'new', name: 'allowed-origin', provider: 'fake' }),
  });
  assert.equal(originAllowed.status, 200);

  const originDenied = await rawRequest(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: allowedHost,
      origin: 'https://evil.example',
    },
    body: JSON.stringify({ mode: 'new', name: 'bad-origin', provider: 'fake' }),
  });
  assert.equal(originDenied.status, 403);
  assert.match(originDenied.body, /ORIGIN_NOT_ALLOWED/);

  const originMismatch = await rawRequest(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: url.host,
      origin: `https://${allowedHost}`,
    },
    body: JSON.stringify({ mode: 'new', name: 'mismatch-origin', provider: 'fake' }),
  });
  assert.equal(originMismatch.status, 403);
  assert.match(originMismatch.body, /ORIGIN_NOT_ALLOWED/);

  const noOrigin = await rawRequest(`${base}/api/session`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      host: allowedHost,
    },
    body: JSON.stringify({ mode: 'new', name: 'no-origin', provider: 'fake' }),
  });
  assert.equal(noOrigin.status, 200);
});

test('UI reads LULUCLAW_ALLOWED_HOSTS from the environment', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ui-envhosts-'));
  const workspaceDir = path.join(root, 'agent');
  await fs.mkdir(workspaceDir, { recursive: true });
  const workspace = await fs.realpath(workspaceDir);
  await fs.mkdir(path.join(workspace, 'examples'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'examples', 'hello.txt'), 'Hello LuLuClaw');
  const previous = process.env.LULUCLAW_ALLOWED_HOSTS;
  process.env.LULUCLAW_ALLOWED_HOSTS = 'env-host.example.com';
  let ui: LocalUiServer | null = null;
  try {
    ui = await createUiServer({ workspace, port: 0, auth: false });
    await ui.listen();
    const base = ui.url as string;
    const allowed = await rawRequest(`${base}/`, { headers: { host: 'env-host.example.com' } });
    assert.equal(allowed.status, 200);
    const denied = await rawRequest(`${base}/`, { headers: { host: 'other.example.com' } });
    assert.equal(denied.status, 403);
    assert.match(denied.body, /HOST_NOT_ALLOWED/);
  } finally {
    if (ui !== null) await ui.close().catch(() => undefined);
    if (previous === undefined) delete process.env.LULUCLAW_ALLOWED_HOSTS;
    else process.env.LULUCLAW_ALLOWED_HOSTS = previous;
    await fs.rm(root, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('UI redacts configured secrets from HTML, JSON, SSE and errors', async (t) => {
  const secret = 'UI_TEST_SECRET_VALUE_123456';
  const server = await startServer({ redactSecrets: [secret] });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const page = await getJson(base, '/');
  assert.equal(page.text.includes(secret), false);
  const created = await postJson(base, '/api/session', { mode: 'new', name: 'redact', provider: 'fake' });
  assert.equal(created.text.includes(secret), false);

  await postJson(base, '/api/input', { target: 'next-turn', text: `你好 ${secret}` });
  const turnEnd = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
    'redacted turn.ended',
  );
  assert.equal(turnEnd.data.data.status, 'completed');
  assert.equal(JSON.stringify(sse.events).includes(secret), false);

  const state = await getJson(base, '/api/state');
  assert.equal(state.text.includes(secret), false);
  assert.equal(state.text.includes('[REDACTED]'), true);

  const err = await postJson(base, '/api/session', { mode: 'new', name: `bad ${secret}`, provider: 'fake' });
  assert.equal(err.status, 400);
  assert.equal(err.text.includes(secret), false);
});

test('UI provider switch records anthropic and uses the documented default model', async (t) => {
  const seen: Array<{ kind: string; model: string }> = [];
  const server = await startServer({
    providerFactory: (kind, model) => {
      seen.push({ kind, model });
      return new FakeProvider();
    },
  });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const created = await postJson(base, '/api/session', {
    mode: 'new',
    name: 'switch',
    provider: 'anthropic',
  });
  assert.equal(created.status, 200);
  const info = (created.body as { session: any }).session;
  assert.equal(info.providerId, 'anthropic');
  assert.equal(info.model, UI_DEFAULT_MODEL);
  assert.deepEqual(seen, [{ kind: 'anthropic', model: UI_DEFAULT_MODEL }]);

  await postJson(base, '/api/input', { target: 'next-turn', text: '你好' });
  const turnEnd = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
    'turn.ended',
  );
  assert.equal(turnEnd.data.data.status, 'completed');

  const invalid = await postJson(base, '/api/session', {
    mode: 'new',
    name: 'bad-provider',
    provider: 'other',
  });
  assert.equal(invalid.status, 400);
  assert.equal((invalid.body as { error: { code: string } }).error.code, 'INVALID_PROVIDER');
});

test('UI asks for dangerous tools, allows once and does not cache a second ask', async (t) => {
  class WriteApprovalProvider implements Provider {
    readonly id = 'ui-approval-provider';
    calls = 0;

    async generate(): Promise<ModelResponse> {
      this.calls += 1;
      if (this.calls === 1) {
        return {
          text: '',
          calls: [{ id: 'write-1', name: 'write', args: { path: 'allowed.txt', content: 'one' } }],
        };
      }
      if (this.calls === 2) {
        return {
          text: '',
          calls: [{ id: 'write-2', name: 'write', args: { path: 'denied.txt', content: 'two' } }],
        };
      }
      return { text: 'done', calls: [] };
    }
  }

  const server = await startServer({
    providerFactory: () => new WriteApprovalProvider(),
  });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  await postJson(base, '/api/session', { mode: 'new', name: 'approval', provider: 'fake' });
  await postJson(base, '/api/input', { target: 'next-turn', text: '写两个文件' });

  const firstAsk = await sse.waitFor(
    (event) => event.event === 'permission-request' && event.data.toolName === 'write',
    'first permission request',
  );
  assert.equal(firstAsk.data.dangerous, true);
  assert.match(String(firstAsk.data.argsSummary), /allowed\.txt/);
  assert.equal(await fs.stat(path.join(server.workspace, 'allowed.txt')).then(() => true, () => false), false);
  assert.equal(sse.events.some((event) => kernelEvent(event, 'tool.started')), false);

  const allow = await postJson(base, '/api/permission', { id: firstAsk.data.id, decision: 'allow' });
  assert.equal(allow.status, 200);
  assert.equal(await sse.waitFor((event) => kernelEvent(event, 'tool.finished') && event.data.data.callId === 'write-1', 'first write finish').then(() => fs.readFile(path.join(server.workspace, 'allowed.txt'), 'utf8')), 'one');

  const secondAsk = await sse.waitFor(
    (event) => event.event === 'permission-request' && event.data.toolName === 'write' && event.data.id !== firstAsk.data.id,
    'second permission request',
  );
  assert.match(String(secondAsk.data.argsSummary), /denied\.txt/);
  assert.equal(await fs.stat(path.join(server.workspace, 'denied.txt')).then(() => true, () => false), false);
  const deny = await postJson(base, '/api/permission', { id: secondAsk.data.id, decision: 'deny' });
  assert.equal(deny.status, 200);

  const turnEnd = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
    'approval turn end',
  );
  assert.equal(turnEnd.data.data.status, 'completed');
  assert.equal(await fs.readFile(path.join(server.workspace, 'allowed.txt'), 'utf8'), 'one');
  assert.equal(await fs.stat(path.join(server.workspace, 'denied.txt')).then(() => true, () => false), false);
  const resolutions = sse.events
    .filter((event) => kernelEvent(event, 'permission.resolved'))
    .map((event) => event.data.data.reason);
  assert.deepEqual(resolutions, ['hook_allow', 'hook_deny']);
  const started = sse.events.filter((event) => kernelEvent(event, 'tool.started'));
  assert.equal(started.length, 1);
  assert.equal(started[0].data.data.callId, 'write-1');
  const finished = sse.events
    .filter((event) => kernelEvent(event, 'tool.finished'))
    .map((event) => ({ callId: event.data.data.callId, status: event.data.data.status }));
  assert.deepEqual(finished, [
    { callId: 'write-1', status: 'ok' },
    { callId: 'write-2', status: 'denied' },
  ]);
});

test('UI permission mode API defaults to ask, validates and broadcasts changes', async (t) => {
  const server = await startServer();
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const initial = await getJson(base, '/api/permission-mode');
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, { mode: 'ask' });

  const invalid = await postJson(base, '/api/permission-mode', { mode: 'other' });
  assert.equal(invalid.status, 400);
  assert.equal((invalid.body as { error: { code: string } }).error.code, 'INVALID_PERMISSION_MODE');

  const full = await postJson(base, '/api/permission-mode', { mode: 'full' });
  assert.equal(full.status, 200);
  assert.deepEqual(full.body, { mode: 'full' });
  await sse.waitFor(
    (event) => event.event === 'permission-mode' && event.data.mode === 'full',
    'permission-mode full event',
  );

  const created = await postJson(base, '/api/session', { mode: 'new', name: 'mode-info', provider: 'fake' });
  assert.equal(created.status, 200);
  assert.equal((created.body as { session: any }).session.permissionMode, 'full');

  const ask = await postJson(base, '/api/permission-mode', { mode: 'ask' });
  assert.equal(ask.status, 200);
  assert.deepEqual(ask.body, { mode: 'ask' });
  await sse.waitFor(
    (event) => event.event === 'permission-mode' && event.data.mode === 'ask',
    'permission-mode ask event',
  );
  const after = await getJson(base, '/api/permission-mode');
  assert.deepEqual(after.body, { mode: 'ask' });
});

test('UI full permission mode auto-allows dangerous tools and ask mode restores pending', async (t) => {
  class ModeWriteProvider implements Provider {
    readonly id = 'mode-write-provider';
    calls = 0;
    readonly file: string;

    constructor(file: string) {
      this.file = file;
    }

    async generate(): Promise<ModelResponse> {
      this.calls += 1;
      if (this.calls === 1) {
        return {
          text: '',
          calls: [{ id: 'write-1', name: 'write', args: { path: this.file, content: 'hello' } }],
        };
      }
      return { text: 'done', calls: [] };
    }
  }

  let nextFile = 'full.txt';
  const server = await startServer({ providerFactory: () => new ModeWriteProvider(nextFile) });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const full = await postJson(base, '/api/permission-mode', { mode: 'full' });
  assert.equal(full.status, 200);
  await sse.waitFor(
    (event) => event.event === 'permission-mode' && event.data.mode === 'full',
    'full mode event',
  );
  const createdFull = await postJson(base, '/api/session', { mode: 'new', name: 'mode-full', provider: 'fake' });
  assert.equal(createdFull.status, 200);
  const fullSession = (createdFull.body as { session: any }).session;
  assert.equal(fullSession.permissionMode, 'full');
  await postJson(base, '/api/input', { target: 'next-turn', text: '写 full.txt' });
  const fullEnd = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.sessionId === fullSession.sessionId,
    'full turn end',
  );
  assert.equal(fullEnd.data.data.status, 'completed');
  assert.equal(sse.events.some((event) => event.event === 'permission-request'), false);
  const fullFinished = sse.events
    .filter((event) => kernelEvent(event, 'tool.finished') && event.data.sessionId === fullSession.sessionId)
    .map((event) => ({ callId: event.data.data.callId, status: event.data.data.status }));
  assert.deepEqual(fullFinished, [{ callId: 'write-1', status: 'ok' }]);
  assert.equal(await fs.readFile(path.join(server.workspace, 'full.txt'), 'utf8'), 'hello');

  const ask = await postJson(base, '/api/permission-mode', { mode: 'ask' });
  assert.equal(ask.status, 200);
  await sse.waitFor(
    (event) => event.event === 'permission-mode' && event.data.mode === 'ask',
    'ask mode event',
  );
  nextFile = 'ask.txt';
  const createdAsk = await postJson(base, '/api/session', { mode: 'new', name: 'mode-ask', provider: 'fake' });
  assert.equal(createdAsk.status, 200);
  const askSession = (createdAsk.body as { session: any }).session;
  assert.equal(askSession.permissionMode, 'ask');
  await postJson(base, '/api/input', { target: 'next-turn', text: '写 ask.txt' });
  const askRequest = await sse.waitFor(
    (event) => event.event === 'permission-request' && event.data.toolName === 'write',
    'ask permission request',
  );
  assert.equal(
    await fs.stat(path.join(server.workspace, 'ask.txt')).then(() => true, () => false),
    false,
  );
  await postJson(base, '/api/permission', { id: askRequest.data.id, decision: 'deny' });
  const askEnd = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.sessionId === askSession.sessionId,
    'ask turn end',
  );
  assert.equal(askEnd.data.data.status, 'completed');
  const askFinished = sse.events
    .filter((event) => kernelEvent(event, 'tool.finished') && event.data.sessionId === askSession.sessionId)
    .map((event) => ({ callId: event.data.data.callId, status: event.data.data.status }));
  assert.deepEqual(askFinished, [{ callId: 'write-1', status: 'denied' }]);
  assert.equal(
    await fs.stat(path.join(server.workspace, 'ask.txt')).then(() => true, () => false),
    false,
  );
});

test('UI default model id matches the documented DeepSeek value', () => {
  assert.equal(UI_DEFAULT_MODEL, 'deepseek-v4.1-flash-1017');
});
test('UI connector API validates URLs, hides secrets, broadcasts and disconnects', async (t) => {
  const previous = process.env.LULUCLAW_ALLOW_LOCAL_MCP;
  process.env.LULUCLAW_ALLOW_LOCAL_MCP = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.LULUCLAW_ALLOW_LOCAL_MCP;
    else process.env.LULUCLAW_ALLOW_LOCAL_MCP = previous;
  });
  const mock = await startMockConnector();
  t.after(async () => mock.close());
  const server = await startServer();
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const before = await getJson(base, '/api/connector');
  assert.equal(before.status, 200);
  assert.equal((before.body as any).connected, false);
  assert.equal((before.body as any).toolCount, 0);

  const connected = await postJson(base, '/api/connector', {
    url: `${mock.url}/mcp?secret-key=topsecret`,
  });
  assert.equal(connected.status, 200, connected.text);
  const info = connected.body as any;
  assert.equal(info.connected, true);
  assert.equal(info.host, mock.url.replace('http://', ''));
  assert.equal(info.toolCount, 2);
  assert.deepEqual(info.tools, [
    { name: 'mcp_read_file', dangerous: false },
    { name: 'mcp_shell', dangerous: true },
  ]);
  assert.ok(!connected.text.includes('topsecret'));
  assert.ok(!connected.text.includes('/mcp?'));
  await sse.waitFor(
    (event) => event.event === 'connector' && event.data.connected === true,
    'connected connector event',
  );

  const fetched = await getJson(base, '/api/connector');
  assert.equal((fetched.body as any).connected, true);
  assert.ok(!fetched.text.includes('topsecret'));
  assert.ok(!fetched.text.includes('/mcp?'));

  const httpPublic = await postJson(base, '/api/connector', { url: 'http://example.com/mcp' });
  assert.equal(httpPublic.status, 400);
  const privateIp = await postJson(base, '/api/connector', { url: 'https://10.1.2.3/mcp' });
  assert.equal(privateIp.status, 400);
  const credentials = await postJson(base, '/api/connector', { url: 'https://user:pass@example.com/mcp' });
  assert.equal(credentials.status, 400);

  const disconnected = await deleteJson(base, '/api/connector');
  assert.equal(disconnected.status, 200);
  assert.equal((disconnected.body as any).connected, false);
  const after = await getJson(base, '/api/connector');
  assert.equal((after.body as any).connected, false);
  await sse.waitFor(
    (event) => event.event === 'connector' && event.data.connected === false,
    'disconnected connector event',
  );
});

test('UI registers LocalMCP tools for a new session and executes them', async (t) => {
  const previous = process.env.LULUCLAW_ALLOW_LOCAL_MCP;
  process.env.LULUCLAW_ALLOW_LOCAL_MCP = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.LULUCLAW_ALLOW_LOCAL_MCP;
    else process.env.LULUCLAW_ALLOW_LOCAL_MCP = previous;
  });
  const mock = await startMockConnector();
  t.after(async () => mock.close());
  const provider = new ScriptedMcpProvider();
  const server = await startServer({ providerFactory: () => provider });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const connector = await postJson(base, '/api/connector', { url: `${mock.url}/mcp` });
  assert.equal(connector.status, 200, connector.text);

  const created = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
    model: 'test-model',
    name: 'mcp-session',
  });
  assert.equal(created.status, 200, created.text);
  const sessionId = (created.body as any).session.sessionId as string;

  const input = await postJson(base, '/api/input', { target: 'next-turn', text: '读取虚拟文件' });
  assert.equal(input.status, 200, input.text);
  await sse.waitFor(
    (event) => kernelEvent(event, 'tool.started') && event.data.sessionId === sessionId &&
      event.data.data.toolName === 'mcp_read_file',
    'MCP tool started',
  );
  const finished = await sse.waitFor(
    (event) => kernelEvent(event, 'tool.finished') && event.data.sessionId === sessionId &&
      event.data.data.callId === 'mcp-call-1',
    'MCP tool finished',
  );
  assert.equal(finished.data.data.status, 'ok');
  assert.equal(finished.data.data.output, 'mock:read_file');
  const ended = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.sessionId === sessionId,
    'MCP turn ended',
  );
  assert.equal(ended.data.data.status, 'completed');
  assert.deepEqual(mock.calls, [{ name: 'read_file', args: { path: 'virtual.txt' } }]);
  assert.equal(provider.calls, 2);
});

test('UI connector failures are sanitized and do not keep a URL in responses', async (t) => {
  const previous = process.env.LULUCLAW_ALLOW_LOCAL_MCP;
  process.env.LULUCLAW_ALLOW_LOCAL_MCP = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.LULUCLAW_ALLOW_LOCAL_MCP;
    else process.env.LULUCLAW_ALLOW_LOCAL_MCP = previous;
  });
  const mock = await startMockConnector({ authFail: true });
  t.after(async () => mock.close());
  const server = await startServer();
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const failed = await postJson(base, '/api/connector', {
    url: `${mock.url}/secret-path/mcp?secret-key=topsecret`,
  });
  assert.equal(failed.status, 502, failed.text);
  assert.ok(!failed.text.includes('topsecret'), failed.text);
  assert.ok(!failed.text.includes('/secret-path/mcp'), failed.text);
  const after = await getJson(base, '/api/connector');
  assert.equal((after.body as any).connected, false);
});

test('UI ships the LocalMCP connection controls', async () => {
  const html = await fs.readFile(path.join(import.meta.dirname, '..', 'ui', 'index.html'), 'utf8');
  for (const id of [
    'connector-modal',
    'connector-url',
    'connector-reveal',
    'connector-connect',
    'connector-disconnect',
    'connector-status',
    'plus-connector',
  ]) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /连接我的电脑/);
  assert.match(html, /id="connector-url" type="password"/);
});

test('UI connector can attach after a session and disconnect removes its tools', async (t) => {
  const previous = process.env.LULUCLAW_ALLOW_LOCAL_MCP;
  process.env.LULUCLAW_ALLOW_LOCAL_MCP = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.LULUCLAW_ALLOW_LOCAL_MCP;
    else process.env.LULUCLAW_ALLOW_LOCAL_MCP = previous;
  });
  const mock = await startMockConnector();
  t.after(async () => mock.close());
  const server = await startServer({ providerFactory: () => new ScriptedMcpProvider() });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const first = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
    model: 'test-model',
    name: 'mcp-before-connect',
  });
  assert.equal(first.status, 200, first.text);
  const firstId = (first.body as any).session.sessionId as string;
  const connected = await postJson(base, '/api/connector', { url: `${mock.url}/mcp` });
  assert.equal(connected.status, 200, connected.text);

  await postJson(base, '/api/input', { target: 'next-turn', text: '运行连接后的工具' });
  const finished = await sse.waitFor(
    (event) => kernelEvent(event, 'tool.finished') && event.data.sessionId === firstId,
    'tool finished after connect',
  );
  assert.equal(finished.data.data.status, 'ok');
  await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.sessionId === firstId,
    'first turn ended',
  );

  const disconnected = await deleteJson(base, '/api/connector');
  assert.equal(disconnected.status, 200);

  const second = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
    model: 'test-model',
    name: 'mcp-after-disconnect',
  });
  assert.equal(second.status, 200, second.text);
  const secondId = (second.body as any).session.sessionId as string;
  await postJson(base, '/api/input', { target: 'next-turn', text: '断开后再调用' });
  const failed = await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.sessionId === secondId,
    'turn after disconnect',
  );
  assert.equal(failed.data.data.status, 'failed');
  assert.equal(failed.data.data.error?.code, 'UNKNOWN_TOOL');
});

test('UI has no banner and uses a neutral composer status', async () => {
  const html = await fs.readFile(path.join(import.meta.dirname, '..', 'ui', 'index.html'), 'utf8');
  assert.ok(!html.includes('id="banner"'), 'banner element must be removed');
  assert.ok(!html.includes('showBanner'), 'showBanner must be removed');
  assert.ok(!html.includes('clearBanner'), 'clearBanner must be removed');
  assert.ok(!/\.banner\b/.test(html), 'banner CSS must be removed');
  assert.match(html, /id="composer-status"/);
  assert.match(html, /function showStatus\(/);
  assert.match(html, /isError \? 8000 : 4000/);
  assert.match(html, /console\.error/);
  assert.match(html, /console\.warn/);
  assert.match(html, /\.notice\b/);
  assert.equal(html.includes('perm-mode-warning'), false);
  assert.match(html, /id="perm-mode-btn"/);
  assert.ok(!html.includes("upsertEventRow('session:'"), 'session.created must not render a chat banner row');
  assert.ok(!html.includes("upsertEventRow('recover:'"), 'session.recovered must not render a chat banner row');
});

async function makeUsersFile(password = 'correct-password'): Promise<{ root: string; usersPath: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-auth-users-'));
  const usersPath = path.join(root, 'users.json');
  const hash = await formatPasswordHash(password);
  await fs.writeFile(usersPath, JSON.stringify({
    users: [
      { username: 'admin', passwordHash: hash, role: 'admin' },
      { username: 'user', passwordHash: hash, role: 'user' },
    ],
  }));
  return { root, usersPath };
}

function sessionCookieFrom(response: Response): string {
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie, 'login should set a cookie');
  return setCookie.split(';')[0];
}

test('UI auth redirects unauthenticated users, logs in, checks me and logs out', async (t) => {
  const { root, usersPath } = await makeUsersFile();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const server = await startServer({
    auth: true,
    usersPath,
    authSecret: 'test-auth-secret-0123456789',
  });
  const sse = await openSse(server.ui.url as string).catch(() => null);
  t.after(async () => dispose(server, sse));
  const base = server.ui.url as string;

  const rootPage = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(rootPage.status, 302);
  assert.equal(rootPage.headers.get('location'), '/login');

  const loginPage = await fetch(base + '/login');
  assert.equal(loginPage.status, 200);
  const loginHtml = await loginPage.text();
  assert.match(loginHtml, /LuLuClaw 登录/);
  assert.match(loginHtml, /账密登录/);
  assert.match(loginHtml, /请输入账号/);
  assert.match(loginHtml, /请输入密码/);
  assert.match(loginHtml, /忘记密码/);
  assert.match(loginHtml, /服务协议/);
  assert.match(loginHtml, /隐私政策/);
  assert.match(loginHtml, /快捷登录/);
  assert.match(loginHtml, /id="login"/);
  assert.match(loginHtml, /type="password"/);
  assert.match(loginHtml, /\/assets\/logo-luluclaw\.png/);
  const publicAsset = await fetch(base + '/assets/logo-luluclaw.png');
  assert.equal(publicAsset.status, 200);
  assert.match(publicAsset.headers.get('content-type') ?? '', /image\/png/);
  const pngBytes = Buffer.from(await publicAsset.arrayBuffer());
  assert.ok(pngBytes.length > 100);
  assert.equal(pngBytes.subarray(1, 4).toString('ascii'), 'PNG');

  const unauthenticatedState = await getJson(base, '/api/state');
  assert.equal(unauthenticatedState.status, 401);
  assert.equal((unauthenticatedState.body as any).error.code, 'AUTH_REQUIRED');
  const unauthenticatedPrompt = await getJson(base, '/api/system-prompt');
  assert.equal(unauthenticatedPrompt.status, 401);
  const unauthenticatedSse = await fetch(base + '/api/events');
  assert.equal(unauthenticatedSse.status, 401);

  const wrong = await postJson(base, '/api/login', { username: 'admin', password: 'wrong-password' });
  assert.equal(wrong.status, 401);
  assert.equal((wrong.body as any).error.code, 'INVALID_CREDENTIALS');
  const missing = await postJson(base, '/api/login', { username: 'nobody', password: 'wrong-password' });
  assert.equal(missing.status, 401);
  assert.equal(
    (missing.body as any).error.message,
    (wrong.body as any).error.message,
    'unknown users and wrong passwords must look identical',
  );

  const good = await postJson(base, '/api/login', { username: 'admin', password: 'correct-password' });
  assert.equal(good.status, 200, good.text);
  assert.equal((good.body as any).username, 'admin');
  assert.equal((good.body as any).role, 'admin');
  const cookie = sessionCookieFrom(good);
  assert.match(good.headers.get('set-cookie') ?? '', /HttpOnly/i);
  assert.match(good.headers.get('set-cookie') ?? '', /SameSite=Lax/i);
  assert.match(good.headers.get('set-cookie') ?? '', /Path=\//i);

  const me = await getJson(base, '/api/me', { cookie });
  assert.equal(me.status, 200);
  assert.equal((me.body as any).username, 'admin');
  assert.equal((me.body as any).role, 'admin');
  const promptResponse = await getJson(base, '/api/system-prompt', { cookie });
  assert.equal(promptResponse.status, 200);
  assert.match((promptResponse.body as { text: string }).text, /LuLuClaw/);
  assert.match((promptResponse.body as { text: string }).text, /lzh/);
  const adminState = await getJson(base, '/api/state', { cookie });
  assert.equal(adminState.status, 200);
  const appPage = await fetch(base + '/', { headers: { cookie } });
  assert.equal(appPage.status, 200);
  assert.match(await appPage.text(), /id="composer-status"/);
  const library = await getJson(base, '/api/library', { cookie });
  assert.equal(library.status, 200);
  assert.ok(Array.isArray((library.body as any).sessions));
  assert.ok(Array.isArray((library.body as any).artifacts));
  const loginWhileLoggedIn = await fetch(base + '/login', { headers: { cookie }, redirect: 'manual' });
  assert.equal(loginWhileLoggedIn.status, 302);
  assert.equal(loginWhileLoggedIn.headers.get('location'), '/');

  const httpsLogin = await postJson(base, '/api/login', {
    username: 'admin',
    password: 'correct-password',
  }, { 'x-forwarded-proto': 'https' });
  assert.equal(httpsLogin.status, 200);
  assert.match(httpsLogin.headers.get('set-cookie') ?? '', /Secure/i);

  const userLogin = await postJson(base, '/api/login', {
    username: 'user',
    password: 'correct-password',
  });
  assert.equal(userLogin.status, 200);
  assert.equal((userLogin.body as any).role, 'user');
  const userCookie = sessionCookieFrom(userLogin);
  const userMe = await getJson(base, '/api/me', { cookie: userCookie });
  assert.equal(userMe.status, 200);
  assert.equal((userMe.body as any).role, 'user');
  const userState = await getJson(base, '/api/state', { cookie: userCookie });
  assert.equal(userState.status, 403);
  assert.equal((userState.body as any).error.code, 'FORBIDDEN');
  const userSessions = await getJson(base, '/api/sessions', { cookie: userCookie });
  assert.equal(userSessions.status, 200);
  const userMounts = await getJson(base, '/api/mounts', { cookie: userCookie });
  assert.equal(userMounts.status, 200);
  assert.ok(Array.isArray((userMounts.body as any).mounts));

  const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('a') ? 'b' : 'a'}`;
  const tamperedMe = await getJson(base, '/api/me', { cookie: tampered });
  assert.equal(tamperedMe.status, 401);

  const loggedOut = await postJson(base, '/api/logout', {}, { cookie });
  assert.equal(loggedOut.status, 200);
  assert.match(loggedOut.headers.get('set-cookie') ?? '', /Max-Age=0/i);
  const afterLogout = await getJson(base, '/api/state');
  assert.equal(afterLogout.status, 401);
});

test('UI auth rate-limits repeated failures by IP and username', async (t) => {
  const { root, usersPath } = await makeUsersFile();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const server = await startServer({
    auth: true,
    usersPath,
    authSecret: 'test-auth-secret-0123456789',
  });
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;

  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const response = await postJson(base, '/api/login', { username: 'limited', password: 'wrong' });
    assert.equal(response.status, 401, `attempt ${attempt}`);
  }
  const blocked = await postJson(base, '/api/login', { username: 'limited', password: 'wrong' });
  assert.equal(blocked.status, 429);
  assert.equal((blocked.body as any).error.code, 'RATE_LIMITED');
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);

  const otherUser = await postJson(base, '/api/login', { username: 'admin', password: 'correct-password' });
  assert.equal(otherUser.status, 200, otherUser.text);
});

test('UI detach clears the current session without creating a new log', async (t) => {
  const providerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ui-detach-'));
  const globalEnv = path.join(providerDir, 'provider.env');
  await fs.writeFile(
    globalEnv,
    [
      'LULUCLAW_PROVIDER_PROTOCOL=anthropic',
      'LULUCLAW_PROVIDER_BASE_URL=https://api.example.com/v1',
      'LULUCLAW_PROVIDER_API_KEY=sk-detach-placeholder-123456',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  const server = await startServer({ providerConfigDir: providerDir, providerEnvPath: globalEnv });
  t.after(async () => {
    await dispose(server, null);
    await fs.rm(providerDir, { recursive: true, force: true });
  });
  const base = server.ui.url as string;
  const created = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
    model: 'deepseek-v4.1-flash-1017',
    name: 'empty-draft',
  });
  assert.equal(created.status, 200, created.text);
  const before = await fs.readdir(server.logDir);
  const listBefore = await getJson(base, '/api/sessions');
  assert.equal((listBefore.body as any).sessions.some((item: any) => item.name === 'empty-draft'), false);

  const detached = await postJson(base, '/api/detach', {});
  assert.equal(detached.status, 200, detached.text);
  const current = await getJson(base, '/api/session');
  assert.equal((current.body as any).session, null);
  const after = await fs.readdir(server.logDir);
  assert.deepEqual(after.sort(), before.sort(), 'detach must not create another log');
});

/* ------------------------------------------------------------------ */
/* Streaming display channel                                           */
/* ------------------------------------------------------------------ */

class StreamingUiProvider implements Provider {
  readonly id = 'stream-ui-provider';
  calls = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    request.onTextDelta?.('流式');
    await new Promise((resolve) => setTimeout(resolve, 10));
    request.onTextDelta?.('输出');
    return { text: '流式输出', calls: [] };
  }
}

test('UI forwards model-delta over SSE and keeps it out of the event log', async (t) => {
  const provider = new StreamingUiProvider();
  const server = await startServer({ providerFactory: () => provider });
  const sse = await openSse(server.ui.url as string);
  t.after(async () => dispose(server, sse));

  const page = await getJson(server.ui.url as string, '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /source\.addEventListener\('model-delta'/);
  assert.match(page.text, /function handleModelDelta/);
  assert.match(page.text, /stream-caret/);

  const created = await postJson(server.ui.url as string, '/api/session', {
    mode: 'new',
    name: 'stream-delta',
    provider: 'fake',
  });
  assert.equal(created.status, 200);
  await sse.waitFor((event) => kernelEvent(event, 'session.created'), 'session.created');

  const input = await postJson(server.ui.url as string, '/api/input', {
    target: 'next-turn',
    text: '请输出一段文字',
  });
  assert.equal(input.status, 200);
  assert.equal((input.body as { started: boolean }).started, true);

  const firstDelta = await sse.waitFor((event) => event.event === 'model-delta', 'model-delta');
  assert.deepEqual(firstDelta.data, { turn: 1, step: 1, text: '流式' });

  const responded = await sse.waitFor(
    (event) => kernelEvent(event, 'model.responded'),
    'model.responded',
  );
  assert.equal(responded.data.data.text, '流式输出');
  await sse.waitFor(
    (event) => kernelEvent(event, 'turn.ended') && event.data.data.turn === 1,
    'turn.ended',
  );

  const deltas = sse.events.filter((event) => event.event === 'model-delta');
  assert.deepEqual(deltas.map((event) => event.data.text), ['流式', '输出']);
  assert.equal(
    deltas.every((event) => event.data.turn === 1 && event.data.step === 1),
    true,
    'every delta carries its turn/step',
  );
  assert.equal(
    sse.events.some((event) => event.event === 'kernel' && event.data.type === 'model-delta'),
    false,
    'model-delta is not a kernel event',
  );
  assert.equal(
    sse.events.filter((event) => kernelEvent(event, 'model.responded')).length,
    1,
    'the committed response is sent once',
  );

  const logPath = path.join(server.logDir, 'stream-delta.jsonl');
  const raw = await fs.readFile(logPath, 'utf8');
  assert.equal(raw.includes('model-delta'), false, 'deltas never enter the JSONL log');
  assert.equal(raw.includes('流式输出'), true, 'only the final committed text is logged');
});

/* ------------------------------------------------------------------ */
/* Identity system prompt                                              */
/* ------------------------------------------------------------------ */

test('UI serves the identity system prompt and renders the admin block', async (t) => {
  const prompt = '你是 LuLuClaw（橘色大水豚，昵称噜噜），一个由 lzh 开发的 AI 智能助手。';
  const server = await startServer({ systemPrompt: prompt });
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;

  const page = await getJson(base, '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /admin-system-prompt/);
  assert.match(page.text, /function renderSystemPromptBlock/);
  assert.match(page.text, /系统提示词/);
  assert.match(page.text, /\/api\/system-prompt/);
  assert.match(page.text, /身份提示词作为第一条 system 消息发送/);

  const promptResponse = await getJson(base, '/api/system-prompt');
  assert.equal(promptResponse.status, 200);
  assert.deepEqual(promptResponse.body, { text: prompt });

  const wrongMethod = await fetch(base + '/api/system-prompt', { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
});

test('UI workspace lists and previews files with safe path boundaries', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-workspace-outside-'));
  t.after(async () => fs.rm(outside, { recursive: true, force: true }));
  await fs.mkdir(path.join(server.workspace, 'src'), { recursive: true });
  await fs.mkdir(path.join(server.workspace, 'docs'), { recursive: true });
  await fs.mkdir(path.join(server.workspace, 'node_modules', 'hidden'), { recursive: true });
  await fs.mkdir(path.join(server.workspace, '.git'), { recursive: true });
  await fs.mkdir(path.join(server.workspace, '.local'), { recursive: true });
  await fs.mkdir(path.join(server.workspace, 'run_outputs'), { recursive: true });
  await fs.writeFile(path.join(server.workspace, 'README.md'), '# LuLuClaw\nworkspace preview');
  await fs.writeFile(path.join(server.workspace, 'src', 'index.ts'), 'export const ok = true;\n');
  await fs.writeFile(path.join(server.workspace, 'binary.txt'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(server.workspace, 'invalid-utf8.txt'), Buffer.from([0xff, 0xfe]));
  await fs.writeFile(path.join(server.workspace, 'large.txt'), 'a'.repeat(300 * 1024));
  await fs.symlink(outside, path.join(server.workspace, 'link-out'));
  const created = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'fake',
    name: 'workspace-test',
  });
  assert.equal(created.status, 200, created.text);

  const rootList = await getJson(base, '/api/workspace');
  assert.equal(rootList.status, 200);
  const rootBody = rootList.body as any;
  assert.equal(rootBody.path, '');
  assert.equal(rootBody.truncated, false);
  const names = rootBody.entries.map((entry: any) => entry.name);
  for (const ignored of ['node_modules', '.git', '.local', 'run_outputs']) {
    assert.equal(names.includes(ignored), false, ignored);
  }
  assert.equal(names.includes('src'), true);
  assert.equal(names.includes('docs'), true);
  assert.equal(rootBody.entries[0].type, 'dir');
  assert.ok(rootBody.entries.some((entry: any) => entry.name === 'README.md' && entry.type === 'file'));

  const srcList = await getJson(base, '/api/workspace?path=src');
  assert.equal(srcList.status, 200);
  assert.equal((srcList.body as any).path, 'src');
  assert.equal((srcList.body as any).entries[0].name, 'index.ts');

  const preview = await getJson(base, '/api/workspace/file?path=README.md');
  assert.equal(preview.status, 200);
  assert.equal((preview.body as any).text, '# LuLuClaw\nworkspace preview');
  assert.equal((preview.body as any).truncated, false);

  const large = await getJson(base, '/api/workspace/file?path=large.txt');
  assert.equal(large.status, 200);
  assert.equal((large.body as any).truncated, true);
  assert.ok(Buffer.byteLength((large.body as any).text) <= 256 * 1024);

  for (const bad of ['../', 'src/../README.md', 'src/../../', '/etc/passwd']) {
    const response = await getJson(base, `/api/workspace?path=${encodeURIComponent(bad)}`);
    assert.equal(response.status, 400, bad);
  }
  const escaped = await getJson(base, '/api/workspace?path=link-out');
  assert.equal(escaped.status, 400);
  const binary = await getJson(base, '/api/workspace/file?path=binary.txt');
  assert.equal(binary.status, 415);
  const invalid = await getJson(base, '/api/workspace/file?path=invalid-utf8.txt');
  assert.equal(invalid.status, 415);
  const directory = await getJson(base, '/api/workspace/file?path=src');
  assert.equal(directory.status, 400);
  const missing = await getJson(base, '/api/workspace?path=missing.txt');
  assert.equal(missing.status, 404);
  assert.ok(!missing.text.includes(server.workspace), 'errors must not expose absolute workspace paths');

  const page = await getJson(base, '/');
  assert.equal(page.text.includes('workspace-mount-avatar'), false);
  assert.equal(page.text.includes('workspace-mount-use'), false);
  assert.match(page.text, /session-mount/);
  assert.match(page.text, /case 'mount.added'/);
  assert.match(page.text, /applyWorkspaceMount\(mount\.path\)/);
  assert.match(page.text, /session\.mounts/);
});

test('UI mounts select first-level directories and scope session workspaces', async (t) => {
  const mountsRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-mounts-'));
  t.after(async () => fs.rm(mountsRoot, { recursive: true, force: true }));
  const server = await startServer({ mountsRoot });
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;

  const initial = await getJson(base, '/api/mounts');
  assert.equal(initial.status, 200);
  assert.deepEqual((initial.body as any).mounts, []);
  const created = await postJson(base, '/api/mounts', { name: 'docs' });
  assert.equal(created.status, 200, created.text);
  const mountPath = (created.body as any).mount.path as string;
  await fs.writeFile(path.join(mountPath, 'note.txt'), 'mounted note');
  const invalidName = await postJson(base, '/api/mounts', { name: '../escape' });
  assert.equal(invalidName.status, 400);

  const mounts = await getJson(base, '/api/mounts');
  assert.deepEqual((mounts.body as any).mounts, [{ name: 'docs', path: mountPath }]);

  const session = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'fake',
    name: 'mounted-workspace',
    workspace: mountPath,
  });
  assert.equal(session.status, 200, session.text);
  assert.equal((session.body as any).session.workspace, await fs.realpath(mountPath));
  const list = await getJson(base, '/api/workspace');
  assert.equal(list.status, 200);
  assert.deepEqual((list.body as any).entries.map((entry: any) => entry.name), ['note.txt']);

  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-mount-outside-'));
  t.after(async () => fs.rm(outside, { recursive: true, force: true }));
  await fs.symlink(outside, path.join(mountsRoot, 'link-out'));
  for (const workspace of [outside, '..', path.join(mountsRoot, 'nested', 'child'), path.join(mountsRoot, 'link-out')]) {
    const response = await postJson(base, '/api/session', {
      mode: 'new',
      provider: 'fake',
      name: 'invalid-workspace',
      workspace,
    });
    assert.equal(response.status, 400, workspace);
  }
});

test('UI uploads attachments, serves them, and stores metadata without base64', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const base = server.ui.url as string;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const uploaded = await fetch(base + '/api/attachments', {
    method: 'POST',
    headers: {
      'content-type': 'image/png',
      'x-file-name': encodeURIComponent('截图.png'),
    },
    body: png,
  });
  assert.equal(uploaded.status, 200);
  const meta = await uploaded.json() as any;
  assert.equal(meta.mediaType, 'image/png');
  assert.equal(meta.name, '截图.png');
  assert.equal(meta.size, png.length);
  assert.match(meta.id, /^[a-f0-9-]{36}\.png$/);

  const fetched = await fetch(`${base}/api/attachments/${meta.id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), png);

  const badType = await fetch(base + '/api/attachments', {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'no',
  });
  assert.equal(badType.status, 415);
  const tooLarge = await fetch(base + '/api/attachments', {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  assert.equal(tooLarge.status, 413);

  const created = await postJson(base, '/api/session', {
    mode: 'new', provider: 'fake', name: 'attachment-test',
  });
  assert.equal(created.status, 200, created.text);
  const input = await postJson(base, '/api/input', {
    target: 'next-turn',
    text: '这是什么',
    attachments: [{ id: meta.id }],
  });
  assert.equal(input.status, 200, input.text);
  const rawLog = await fs.readFile(path.join(server.logDir, 'attachment-test.jsonl'), 'utf8');
  const enqueued = rawLog.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    .find((event) => event.type === 'queue.enqueued') as any;
  assert.deepEqual(enqueued.data.input.attachments, [{
    id: meta.id,
    mediaType: 'image/png',
    name: '截图.png',
    size: png.length,
  }]);
  assert.ok(!rawLog.includes(png.toString('base64')), 'event log must not contain base64 image bytes');
});


test('UI models API returns configured model metadata', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const response = await getJson(server.ui.url as string, '/api/models');
  assert.equal(response.status, 200);
  const models = (response.body as any).models;
  assert.ok(Array.isArray(models) && models.length > 0);
  assert.equal(models[0].id, 'deepseek-v4.1-flash-1017');
  assert.equal(models[1].id, 'deepseek-v4-pro');
  assert.equal(models.length, 2);
  assert.equal(typeof models[0].name, 'string');
  assert.equal(typeof models[0].hint, 'string');
});


test('UI exposes session mounts as workspace roots after resume', async (t) => {
  const server = await startServer();
  const base = server.ui.url as string;
  let sse: SseStream | null = null;
  t.after(async () => dispose(server, sse));
  const shared = path.join(server.root, 'shared');
  await fs.mkdir(shared, { recursive: true });
  await fs.writeFile(path.join(shared, 'mounted.txt'), 'mounted through session');
  const realShared = await fs.realpath(shared);
  const log = new JsonlEventLog(path.join(server.logDir, 'mount-resume.jsonl'));
  const session = await Session.startNew(log, {
    workspace: server.workspace,
    providerId: 'fake',
  });
  await session.commit({ type: 'mount.added', data: { path: realShared } });
  await session.close();

  const resumed = await postJson(base, '/api/session', {
    mode: 'resume',
    provider: 'fake',
    name: 'mount-resume',
  });
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual((resumed.body as any).session.mounts, [realShared]);

  const listed = await getJson(base, `/api/workspace?path=${encodeURIComponent(realShared)}`);
  assert.equal(listed.status, 200, listed.text);
  assert.equal((listed.body as any).path, '');
  assert.ok((listed.body as any).entries.some((entry: any) => entry.name === 'mounted.txt'));
  const preview = await getJson(
    base,
    `/api/workspace/file?path=${encodeURIComponent(path.join(realShared, 'mounted.txt'))}`,
  );
  assert.equal(preview.status, 200, preview.text);
  assert.equal((preview.body as any).text, 'mounted through session');
  const outside = await getJson(base, `/api/workspace?path=${encodeURIComponent('/etc')}`);
  assert.equal(outside.status, 400);
});


test('UI provider endpoints probe, persist masked config and delete it', async (t) => {
  const providerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ui-provider-'));
  let mode: 'ok' | 'unauthorized' = 'ok';
  const probeFetch: typeof fetch = async () => {
    if (mode === 'unauthorized') {
      return new Response(JSON.stringify({ error: 'invalid key' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ data: [{ id: 'deepseek-chat' }, { id: 'deepseek-reasoner' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  const server = await startServer({
    providerConfigDir: providerDir,
    providerEnvPath: path.join(providerDir, 'missing.env'),
    providerProbeFetch: probeFetch,
  });
  t.after(async () => {
    await dispose(server, null);
    await fs.rm(providerDir, { recursive: true, force: true });
  });
  const base = server.ui.url as string;
  const initial = await getJson(base, '/api/provider');
  assert.equal(initial.status, 200);
  assert.equal((initial.body as any).configured, false);

  mode = 'unauthorized';
  const unauthorized = await postJson(base, '/api/provider/probe', {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-unauthorized-123456',
  });
  assert.equal(unauthorized.status, 401);
  assert.equal((unauthorized.body as any).error.code, 'PROVIDER_KEY_INVALID');
  assert.equal(unauthorized.text.includes('sk-test-unauthorized-123456'), false);

  mode = 'ok';
  const probed = await postJson(base, '/api/provider/probe', {
    baseUrl: 'https://api.example.com/v1/',
    apiKey: 'sk-test-success-123456',
    model: 'ignored',
  });
  assert.equal(probed.status, 200, probed.text);
  assert.deepEqual((probed.body as any).models.map((model: any) => model.id), ['deepseek-chat', 'deepseek-reasoner']);
  assert.equal(probed.text.includes('sk-test-success-123456'), false);

  const saved = await postJson(base, '/api/provider', {
    baseUrl: 'https://api.example.com/v1/',
    apiKey: 'sk-test-success-123456',
    model: 'deepseek-v4.1-flash-1017',
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((saved.body as any).configured, true);
  assert.equal((saved.body as any).baseUrl, 'https://api.example.com/v1');
  assert.equal((saved.body as any).model, 'deepseek-v4.1-flash-1017');
  assert.equal(saved.text.includes('sk-test-success-123456'), false);
  assert.match((saved.body as any).apiKeyMask, /^sk-…/);
  const rejectedModel = await postJson(base, '/api/provider', {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-success-123456',
    model: 'deepseek-v4.1-flash',
  });
  assert.equal(rejectedModel.status, 400);
  assert.equal((rejectedModel.body as any).error.code, 'PROVIDER_MODEL_INVALID');
  const stat = await fs.stat(path.join(providerDir, 'local.json'));
  assert.equal(stat.mode & 0o777, 0o600);

  const read = await getJson(base, '/api/provider');
  assert.equal(read.status, 200);
  assert.equal(read.text.includes('sk-test-success-123456'), false);
  assert.equal((read.body as any).configured, true);

  const removed = await deleteJson(base, '/api/provider');
  assert.equal(removed.status, 200);
  assert.equal((removed.body as any).removed, true);
  assert.equal((removed.body as any).configured, false);
});


test('UI provider fallback is admin-only and users resolve their own config', async (t) => {
  const { root: usersRoot, usersPath } = await makeUsersFile();
  const providerDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bjm-ui-provider-role-'));
  const globalEnv = path.join(providerDir, 'provider.env');
  await fs.writeFile(
    globalEnv,
    [
      'LULUCLAW_PROVIDER_PROTOCOL=anthropic',
      'LULUCLAW_PROVIDER_BASE_URL=https://api.example.com/v1',
      'LULUCLAW_PROVIDER_API_KEY=sk-global-admin-only-123456',
      '',
    ].join('\n'),
    { mode: 0o600 },
  );
  await fs.chmod(globalEnv, 0o600);
  const server = await startServer({
    auth: true,
    usersPath,
    authSecret: 'provider-role-test-secret-0123456789',
    providerConfigDir: providerDir,
    providerEnvPath: globalEnv,
  });
  t.after(async () => {
    await dispose(server, null);
    await fs.rm(usersRoot, { recursive: true, force: true });
    await fs.rm(providerDir, { recursive: true, force: true });
  });
  const base = server.ui.url as string;
  const login = async (username: string): Promise<string> => {
    const response = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'correct-password' }),
    });
    assert.equal(response.status, 200);
    return sessionCookieFrom(response);
  };
  const adminCookie = await login('admin');
  const userCookie = await login('user');

  const admin = await getJson(base, '/api/provider', { Cookie: adminCookie });
  assert.equal(admin.status, 200);
  assert.equal((admin.body as any).configured, true);
  assert.equal((admin.body as any).source, 'global');
  assert.equal(admin.text.includes('sk-global-admin-only-123456'), false);

  const user = await getJson(base, '/api/provider', { Cookie: userCookie });
  assert.equal(user.status, 200);
  assert.deepEqual(user.body, { configured: false });

  const blockedSession = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
  }, { Cookie: userCookie });
  assert.equal(blockedSession.status, 400);
  assert.equal((blockedSession.body as any).error.code, 'PROVIDER_NOT_CONFIGURED');

  const saved = await postJson(base, '/api/provider', {
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-user-personal-secret-123456',
    model: 'deepseek-v4-pro',
  }, { Cookie: userCookie });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((saved.body as any).source, 'user');
  assert.equal(saved.text.includes('sk-user-personal-secret-123456'), false);

  const userAgain = await getJson(base, '/api/provider', { Cookie: userCookie });
  assert.equal((userAgain.body as any).source, 'user');
  const badSession = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
    model: 'deepseek-v4.1-flash',
  }, { Cookie: userCookie });
  assert.equal(badSession.status, 400);
  assert.equal((badSession.body as any).error.code, 'PROVIDER_MODEL_INVALID');
  const created = await postJson(base, '/api/session', {
    mode: 'new',
    provider: 'anthropic',
    model: 'deepseek-v4-pro',
  }, { Cookie: userCookie });
  assert.equal(created.status, 200, created.text);
  assert.equal((created.body as any).session.model, 'deepseek-v4-pro');
});


test('UI isolates sessions by owner and rejects cross-user access', async (t) => {
  const { root: usersRoot, usersPath } = await makeUsersFile();
  const server = await startServer({
    auth: true,
    usersPath,
    authSecret: 'session-owner-test-secret-0123456789',
  });
  const sseStreams: SseStream[] = [];
  t.after(async () => {
    for (const sse of sseStreams) sse.close();
    await dispose(server, null);
    await fs.rm(usersRoot, { recursive: true, force: true });
  });
  const base = server.ui.url as string;
  const login = async (username: string): Promise<string> => {
    const response = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'correct-password' }),
    });
    assert.equal(response.status, 200);
    return sessionCookieFrom(response);
  };
  const adminCookie = await login('admin');
  const userCookie = await login('user');

  const noSessions = await getJson(base, '/api/sessions', { Cookie: userCookie });
  assert.deepEqual(noSessions.body, { sessions: [] });
  const noCurrent = await getJson(base, '/api/session', { Cookie: userCookie });
  assert.deepEqual(noCurrent.body, { session: null });

  const makeSessionLog = async (name: string, owner?: string, text = name): Promise<void> => {
    const log = new JsonlEventLog(path.join(server.logDir, `${name}.jsonl`));
    const session = await Session.startNew(log, {
      workspace: server.workspace,
      providerId: 'fake',
      ...(owner === undefined ? {} : { owner }),
    });
    await session.commit({
      type: 'queue.enqueued',
      data: {
        target: 'next-turn',
        input: { id: `input-${name}`, text },
      },
    });
    await session.close();
  };
  await makeSessionLog('legacy-log');
  await makeSessionLog('admin-log', 'admin', 'admin history');
  await makeSessionLog('user-log', 'user', 'user history');

  const adminList = await getJson(base, '/api/sessions', { Cookie: adminCookie });
  const adminNames = ((adminList.body as any).sessions as any[]).map((item) => item.name);
  assert.ok(adminNames.includes('legacy-log'));
  assert.ok(adminNames.includes('admin-log'));
  assert.equal(adminNames.includes('user-log'), false);

  const userList = await getJson(base, '/api/sessions', { Cookie: userCookie });
  assert.deepEqual(((userList.body as any).sessions as any[]).map((item) => item.name), ['user-log']);

  const userAdminResume = await postJson(base, '/api/session', {
    mode: 'resume', provider: 'fake', name: 'admin-log',
  }, { Cookie: userCookie });
  assert.equal(userAdminResume.status, 404);
  const adminUserResume = await postJson(base, '/api/session', {
    mode: 'resume', provider: 'fake', name: 'user-log',
  }, { Cookie: adminCookie });
  assert.equal(adminUserResume.status, 404);
  const userLegacyResume = await postJson(base, '/api/session', {
    mode: 'resume', provider: 'fake', name: 'legacy-log',
  }, { Cookie: userCookie });
  assert.equal(userLegacyResume.status, 404);

  const adminLegacy = await postJson(base, '/api/session', {
    mode: 'resume', provider: 'fake', name: 'legacy-log',
  }, { Cookie: adminCookie });
  assert.equal(adminLegacy.status, 200, adminLegacy.text);
  assert.equal((adminLegacy.body as any).session.owner, null);
  const userCurrent = await getJson(base, '/api/session', { Cookie: userCookie });
  assert.deepEqual(userCurrent.body, { session: null });
  const crossInput = await postJson(base, '/api/input', {
    target: 'next-turn', text: 'should not enter admin session',
  }, { Cookie: userCookie });
  assert.equal(crossInput.status, 403);
  const crossWorkspace = await getJson(base, '/api/workspace', { Cookie: userCookie });
  assert.equal(crossWorkspace.status, 403);
  const crossState = await getJson(base, '/api/state', { Cookie: userCookie });
  assert.equal(crossState.status, 403);

  const userSse = await openSse(base, { Cookie: userCookie });
  sseStreams.push(userSse);
  const initial = await userSse.waitFor((event) => event.event === 'session', 'user session handshake');
  assert.equal(initial.data.session, null);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(userSse.events.some((event) => event.event === 'kernel'), false);

  const userOwn = await postJson(base, '/api/session', {
    mode: 'resume', provider: 'fake', name: 'user-log',
  }, { Cookie: userCookie });
  assert.equal(userOwn.status, 200, userOwn.text);
  assert.equal((userOwn.body as any).session.owner, 'user');
  const adminCurrent = await getJson(base, '/api/session', { Cookie: adminCookie });
  assert.deepEqual(adminCurrent.body, { session: null });

  const fresh = await postJson(base, '/api/session', {
    mode: 'new', provider: 'fake', name: 'fresh-user',
  }, { Cookie: userCookie });
  assert.equal(fresh.status, 200, fresh.text);
  const freshLine = (await fs.readFile(path.join(server.logDir, 'fresh-user.jsonl'), 'utf8')).split('\n')[0];
  const freshEvent = JSON.parse(freshLine) as any;
  assert.equal(freshEvent.data.owner, 'user');
});


test('UI renders completed turn.ended finalText when no finalMessageId exists', async (t) => {
  const server = await startServer();
  t.after(async () => dispose(server, null));
  const page = await getJson(server.ui.url as string, '/');
  assert.equal(page.status, 200);
  assert.match(page.text, /case 'turn\.ended'/);
  assert.match(page.text, /const finalText = typeof data\.finalText === 'string'/);
  assert.match(page.text, /const fallbackId = finalId \|\| \('turn-final-' \+ String\(data\.turn\)\)/);
  assert.match(page.text, /assistantTexts\.set\(fallbackId, finalText\)/);
  assert.match(page.text, /addAssistantMessage\(finalText, fallbackId\)/);
});


test('UI detach no-ops for another owner and running sessions reject takeover', async (t) => {
  const { root: usersRoot, usersPath } = await makeUsersFile();
  let release: () => void = () => undefined;
  let startedResolve: () => void = () => undefined;
  const started = new Promise<void>((resolve) => { startedResolve = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const provider: Provider = {
    id: 'hanging-provider',
    async generate() {
      startedResolve();
      await gate;
      return { text: 'done', calls: [] };
    },
  };
  const server = await startServer({
    auth: true,
    usersPath,
    authSecret: 'session-in-use-test-secret-0123456789',
    providerFactory: () => provider,
  });
  t.after(async () => {
    release();
    await dispose(server, null);
    await fs.rm(usersRoot, { recursive: true, force: true });
  });
  const base = server.ui.url as string;
  const login = async (username: string): Promise<string> => {
    const response = await fetch(base + '/api/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'correct-password' }),
    });
    assert.equal(response.status, 200);
    return sessionCookieFrom(response);
  };
  const adminCookie = await login('admin');
  const userCookie = await login('user');

  const created = await postJson(base, '/api/session', {
    mode: 'new', provider: 'anthropic', model: 'deepseek-v4.1-flash-1017', name: 'user-running',
  }, { Cookie: userCookie });
  assert.equal(created.status, 200, created.text);
  assert.equal((created.body as any).session.owner, 'user');
  const input = await postJson(base, '/api/input', {
    target: 'next-turn', text: 'hold the slot',
  }, { Cookie: userCookie });
  assert.equal(input.status, 200, input.text);
  await started;

  const userStillThere = await getJson(base, '/api/session', { Cookie: userCookie });
  assert.equal(userStillThere.status, 200);
  assert.equal((userStillThere.body as any).session.running, true);
  const adminDoesNotSee = await getJson(base, '/api/session', { Cookie: adminCookie });
  assert.deepEqual(adminDoesNotSee.body, { session: null });

  const detached = await postJson(base, '/api/detach', {}, { Cookie: adminCookie });
  assert.equal(detached.status, 200, detached.text);
  assert.deepEqual(detached.body, { session: null });
  const userAfterDetach = await getJson(base, '/api/session', { Cookie: userCookie });
  assert.equal((userAfterDetach.body as any).session.running, true);

  const blocked = await postJson(base, '/api/session', {
    mode: 'new', provider: 'anthropic', model: 'deepseek-v4.1-flash-1017', name: 'admin-blocked',
  }, { Cookie: adminCookie });
  assert.equal(blocked.status, 409);
  assert.equal((blocked.body as any).error.code, 'SESSION_IN_USE');

  release();
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = await getJson(base, '/api/session', { Cookie: userCookie });
    if ((state.body as any).session?.running === false) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const settled = await getJson(base, '/api/session', { Cookie: userCookie });
  assert.equal((settled.body as any).session.running, false);

  const replaced = await postJson(base, '/api/session', {
    mode: 'new', provider: 'anthropic', model: 'deepseek-v4.1-flash-1017', name: 'admin-after-idle',
  }, { Cookie: adminCookie });
  assert.equal(replaced.status, 200, replaced.text);
  const adminNow = await getJson(base, '/api/session', { Cookie: adminCookie });
  assert.equal((adminNow.body as any).session.owner, 'admin');
  const userNow = await getJson(base, '/api/session', { Cookie: userCookie });
  assert.deepEqual(userNow.body, { session: null });
});
