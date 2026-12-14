import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { Tool, ToolContext, JsonValue } from '../src/types.ts';
import { KernelError } from '../src/types.ts';
import { evaluatePermission } from '../src/permissions.ts';
import { createRegistry } from '../src/tools/registry.ts';
import { createBuiltinTools } from '../src/tools/builtins.ts';
import { createLsTool } from '../src/tools/ls.ts';
import { createGlobTool } from '../src/tools/glob.ts';
import { createGrepTool } from '../src/tools/grep.ts';
import { createWriteTool } from '../src/tools/write.ts';
import { createEditTool } from '../src/tools/edit.ts';
import { createMultieditTool } from '../src/tools/multiedit.ts';
import { createApplyPatchTool } from '../src/tools/apply_patch.ts';
import { createMountDirectoryTool } from '../src/tools/mount_directory.ts';
import { createListMountCandidatesTool } from '../src/tools/list_mount_candidates.ts';
import { createReadFileTool } from '../src/tools/read_file.ts';
import { createBashTool } from '../src/tools/bash.ts';
import { createWebfetchTool, htmlToText } from '../src/tools/webfetch.ts';
import {
  McpClient,
  validateConnectorUrl,
  type McpToolDefinition,
} from '../src/mcp/client.ts';
import {
  createMcpTools,
  isSafeMcpTool,
  sanitizeMcpToolName,
  truncateMcpOutput,
} from '../src/mcp/tools.ts';

async function makeWorkspace(prefix = 'bjm-tools-'): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return fs.realpath(root);
}

function context(workspace: string, overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    workspace,
    turn: 1,
    step: 1,
    callId: 'call-1',
    signal: new AbortController().signal,
    readFileMaxBytes: 65536,
    ...overrides,
  };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof KernelError, `expected KernelError, got ${String(error)}`);
    return error.code;
  }
  assert.fail('expected rejection');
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

async function runTool(
  tool: Tool,
  workspace: string,
  args: JsonValue,
  overrides: Partial<ToolContext> = {},
): Promise<string> {
  tool.validate(args);
  return tool.execute(args, context(workspace, overrides));
}

test('built-in tool metadata, danger flags and default permissions', async () => {
  const tools = await createBuiltinTools();
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ['echo', 'read_file', 'ls', 'glob', 'grep', 'write', 'edit', 'multiedit', 'apply_patch', 'mount_directory', 'list_mount_candidates', 'bash', 'webfetch', 'history_query'],
  );
  const safe = new Set(['echo', 'read_file', 'ls', 'glob', 'grep', 'list_mount_candidates', 'history_query']);
  for (const tool of tools) {
    assert.equal(typeof tool.description, 'string');
    assert.ok(tool.description.trim().length > 0);
    assert.equal(typeof tool.validate, 'function');
    assert.equal(typeof tool.execute, 'function');
    assert.equal(tool.dangerous, !safe.has(tool.name), tool.name);
    assert.equal(evaluatePermission([], tool.name, tool.dangerous).decision, safe.has(tool.name) ? 'allow' : 'ask');
  }
  const registry = createRegistry(tools);
  assert.equal(registry.snapshot().size, 14);
});

test('ls lists sorted entries, respects ignored dirs, depth, limit and boundaries', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  await fs.mkdir(path.join(workspace, 'src', 'sub'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'root.txt'), 'r');
  await fs.writeFile(path.join(workspace, 'src', 'a.txt'), 'a');
  await fs.writeFile(path.join(workspace, 'src', 'sub', 'b.txt'), 'b');
  for (const ignored of ['node_modules', '.git', '.local']) {
    await fs.mkdir(path.join(workspace, ignored), { recursive: true });
    await fs.writeFile(path.join(workspace, ignored, 'hidden.txt'), 'x');
  }
  await fs.symlink(path.join(workspace, 'root.txt'), path.join(workspace, 'link.txt'));
  const ls = await createLsTool();

  const output = await runTool(ls, workspace, { depth: 3, limit: 50 });
  assert.match(output, /^dir src/m);
  assert.match(output, /^file root\.txt/m);
  assert.match(output, /^file src\/a\.txt/m);
  assert.match(output, /^dir src\/sub/m);
  assert.match(output, /^file src\/sub\/b\.txt/m);
  assert.match(output, /^link link\.txt/m);
  assert.equal(output.includes('node_modules'), false);
  assert.equal(output.includes('.git'), false);
  assert.equal(output.includes('.local'), false);

  const shallow = await runTool(ls, workspace, {});
  assert.equal(shallow.includes('src/sub/b.txt'), false);
  const limited = await runTool(ls, workspace, { limit: 1 });
  assert.match(limited, /\[truncated/);
  assert.equal(await codeOf(runTool(ls, workspace, { path: '../' })), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await codeOf(runTool(ls, workspace, { path: 'root.txt' })), 'NOT_DIRECTORY');
});

test('glob supports *, ** and ?, ignores hidden/ignored directories and rejects escapes', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  await fs.mkdir(path.join(workspace, 'src', 'deep'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'a.txt'), '');
  await fs.writeFile(path.join(workspace, 'src', 'b.txt'), '');
  await fs.writeFile(path.join(workspace, 'src', 'deep', 'c.ts'), '');
  await fs.mkdir(path.join(workspace, 'node_modules'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'node_modules', 'ignored.txt'), '');
  await fs.symlink(path.join(workspace, 'a.txt'), path.join(workspace, 'link.txt'));
  const glob = await createGlobTool();

  assert.equal(await runTool(glob, workspace, { pattern: '**/*.txt' }), 'a.txt\nsrc/b.txt');
  assert.equal(await runTool(glob, workspace, { pattern: '*.txt' }), 'a.txt\nsrc/b.txt');
  assert.equal(await runTool(glob, workspace, { pattern: 'src/*.txt' }), 'src/b.txt');
  assert.equal(await runTool(glob, workspace, { pattern: '?.ts' }), 'src/deep/c.ts');
  assert.match(await runTool(glob, workspace, { pattern: '**/*', limit: 1 }), /\[truncated/);
  assert.equal(await runTool(glob, workspace, { pattern: '**/*.nomatch' }), 'No files found');
  assert.equal(await codeOf(runTool(glob, workspace, { pattern: '../*' })), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await codeOf(runTool(glob, workspace, { pattern: '/etc/*' })), 'INVALID_TOOL_ARGS');
});

test('grep returns path:line:text, applies include/limit and skips binary/large files', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  await fs.mkdir(path.join(workspace, 'src'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'a.txt'), 'foo\nbar foo\n');
  await fs.writeFile(path.join(workspace, 'src', 'b.ts'), 'const foo = 1;\n');
  await fs.writeFile(path.join(workspace, 'src', 'binary.bin'), Buffer.from([0x66, 0x6f, 0x6f, 0x00]));
  await fs.writeFile(path.join(workspace, 'src', 'invalid.txt'), Buffer.from([0xff, 0xfe]));
  await fs.mkdir(path.join(workspace, 'node_modules'), { recursive: true });
  await fs.writeFile(path.join(workspace, 'node_modules', 'ignored.txt'), 'foo\n');
  await fs.writeFile(path.join(workspace, 'big.txt'), `foo\n${'x'.repeat(1024 * 1024)}`);
  const grep = await createGrepTool();

  const all = await runTool(grep, workspace, { pattern: 'foo', limit: 10 });
  assert.equal(all, 'a.txt:1:foo\na.txt:2:bar foo\nsrc/b.ts:1:const foo = 1;');
  const include = await runTool(grep, workspace, { pattern: 'foo', include: '*.ts' });
  assert.equal(include, 'src/b.ts:1:const foo = 1;');
  assert.match(await runTool(grep, workspace, { pattern: 'foo', limit: 1 }), /\[truncated/);
  assert.equal(await runTool(grep, workspace, { pattern: 'nomatch-xyz' }), 'No matches found');
  assert.equal(await codeOf(runTool(grep, workspace, { pattern: '[' })), 'INVALID_TOOL_ARGS');
});

test('write creates parents, rejects unsafe targets and enforces 512KB', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  const write = await createWriteTool();
  const output = await runTool(write, workspace, { path: 'nested/dir/file.txt', content: 'hello' });
  assert.match(output, /Wrote 5 bytes/);
  assert.equal(await fs.readFile(path.join(workspace, 'nested', 'dir', 'file.txt'), 'utf8'), 'hello');
  await runTool(write, workspace, { path: 'nested/dir/file.txt', content: 'replaced' });
  assert.equal(await fs.readFile(path.join(workspace, 'nested', 'dir', 'file.txt'), 'utf8'), 'replaced');

  const outside = path.join(workspace, '..', 'escape.txt');
  assert.equal(await codeOf(runTool(write, workspace, { path: outside, content: 'x' })), 'PATH_OUTSIDE_WORKSPACE');
  await fs.writeFile(path.join(workspace, 'target.txt'), 'target');
  await fs.symlink(path.join(workspace, 'target.txt'), path.join(workspace, 'link.txt'));
  assert.equal(await codeOf(runTool(write, workspace, { path: 'link.txt', content: 'x' })), 'SYMLINK_NOT_ALLOWED');
  await fs.mkdir(path.join(workspace, 'dir-target'));
  assert.equal(await codeOf(runTool(write, workspace, { path: 'dir-target', content: 'x' })), 'NOT_REGULAR_FILE');
  assert.equal(
    await codeOf(runTool(write, workspace, { path: 'big.txt', content: 'x'.repeat(512 * 1024 + 1) })),
    'FILE_TOO_LARGE',
  );
});

test('edit requires a unique oldString and replaces atomically', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  const file = path.join(workspace, 'edit.txt');
  await fs.writeFile(file, 'alpha beta gamma\n');
  const edit = await createEditTool();

  await runTool(edit, workspace, { path: 'edit.txt', oldString: 'beta', newString: 'BETA' });
  assert.equal(await fs.readFile(file, 'utf8'), 'alpha BETA gamma\n');
  const missing = await rejection(runTool(edit, workspace, { path: 'edit.txt', oldString: 'nope', newString: 'x' }));
  assert.equal(missing.code, 'EDIT_STRING_NOT_FOUND');
  assert.match(missing.message, /0 occurrences/);
  await fs.writeFile(file, 'dup dup\n');
  const ambiguous = await rejection(runTool(edit, workspace, { path: 'edit.txt', oldString: 'dup', newString: 'x' }));
  assert.equal(ambiguous.code, 'EDIT_STRING_NOT_UNIQUE');
  assert.match(ambiguous.message, /2 occurrences/);
  assert.equal(await fs.readFile(file, 'utf8'), 'dup dup\n');
  const leftovers = (await fs.readdir(workspace)).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
  assert.equal(await codeOf(runTool(edit, workspace, { path: 'nope.txt', oldString: 'a', newString: 'b' })), 'FILE_NOT_FOUND');
});

test('multiedit applies in order and leaves the file untouched on any failure', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  const file = path.join(workspace, 'multi.txt');
  await fs.writeFile(file, 'one two three\n');
  const multiedit = await createMultieditTool();
  await runTool(multiedit, workspace, {
    path: 'multi.txt',
    edits: [
      { oldString: 'one', newString: '1' },
      { oldString: 'two', newString: '2' },
    ],
  });
  assert.equal(await fs.readFile(file, 'utf8'), '1 2 three\n');

  const before = await fs.readFile(file, 'utf8');
  const failed = await rejection(runTool(multiedit, workspace, {
    path: 'multi.txt',
    edits: [
      { oldString: 'three', newString: '3' },
      { oldString: 'missing', newString: 'x' },
    ],
  }));
  assert.equal(failed.code, 'EDIT_STRING_NOT_FOUND');
  assert.match(failed.message, /edit #2/);
  assert.equal(await fs.readFile(file, 'utf8'), before);
});

test('apply_patch applies unified hunks, adds files, and rejects conflicts/paths', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  await fs.writeFile(path.join(workspace, 'file.txt'), 'a\nb\nc\n');
  const patch = await createApplyPatchTool();

  const update = [
    '--- a/file.txt',
    '+++ b/file.txt',
    '@@ -1,3 +1,3 @@',
    ' a',
    '-b',
    '+B',
    ' c',
    '',
  ].join('\n');
  const output = await runTool(patch, workspace, { patch: update });
  assert.match(output, /Applied patch to 1 file/);
  assert.equal(await fs.readFile(path.join(workspace, 'file.txt'), 'utf8'), 'a\nB\nc\n');

  const insertion = [
    '--- a/file.txt',
    '+++ b/file.txt',
    '@@ -1,0 +2,1 @@',
    '+inserted',
    '',
  ].join('\n');
  await runTool(patch, workspace, { patch: insertion });
  assert.equal(await fs.readFile(path.join(workspace, 'file.txt'), 'utf8'), 'a\ninserted\nB\nc\n');

  const add = [
    '--- /dev/null',
    '+++ b/new.txt',
    '@@ -0,0 +1,2 @@',
    '+x',
    '+y',
    '',
  ].join('\n');
  await runTool(patch, workspace, { patch: add });
  assert.equal(await fs.readFile(path.join(workspace, 'new.txt'), 'utf8'), 'x\ny\n');

  const conflict = update.replace('-b', '-missing');
  const conflictError = await rejection(runTool(patch, workspace, { patch: conflict }));
  assert.equal(conflictError.code, 'PATCH_CONFLICT');
  assert.equal(await fs.readFile(path.join(workspace, 'file.txt'), 'utf8'), 'a\ninserted\nB\nc\n');

  const outside = [
    '--- a/../escape.txt',
    '+++ b/../escape.txt',
    '@@ -1 +1 @@',
    '-x',
    '+y',
    '',
  ].join('\n');
  assert.equal(await codeOf(runTool(patch, workspace, { patch: outside })), 'PATH_OUTSIDE_WORKSPACE');
  assert.equal(await codeOf(runTool(patch, workspace, { patch: 'not a patch' })), 'PATCH_PARSE_ERROR');
});

test('bash returns output, errors on non-zero, truncates and respects timeout/cancel', async (t) => {
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  const bash = await createBashTool();

  const success = await runTool(bash, workspace, { command: 'printf hello; printf err >&2; pwd' });
  assert.match(success, /exit_code: 0/);
  assert.match(success, /stdout(?: \(truncated\))?:/);
  assert.match(success, /hello/);
  assert.match(success, /stderr/);
  assert.match(success, /err/);
  assert.match(success, new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const nonzero = await rejection(runTool(bash, workspace, { command: 'exit 7' }));
  assert.equal(nonzero.code, 'BASH_EXIT_NONZERO');
  assert.match(nonzero.message, /code 7/);

  const truncated = await runTool(bash, workspace, {
    command: `awk 'BEGIN{for(i=0;i<20000;i++) printf "x"}'`,
  });
  assert.match(truncated, /stdout \(truncated\)/);

  const started = Date.now();
  const timed = await rejection(runTool(bash, workspace, { command: 'sleep 5', timeoutMs: 100 }));
  assert.equal(timed.code, 'BASH_TIMEOUT');
  assert.ok(Date.now() - started < 3000, 'timeout should kill promptly');

  const controller = new AbortController();
  const canceledPromise = rejection(
    runTool(bash, workspace, { command: 'sleep 5' }, { signal: controller.signal }),
  );
  setTimeout(() => controller.abort(), 100);
  const canceled = await canceledPromise;
  assert.equal(canceled.code, 'TOOL_CANCELED');
});

test('webfetch blocks loopback/private/metadata SSRF targets and converts HTML text', async (t) => {
  const server = http.createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<html><body><h1>Hello</h1><script>bad()</script><p>A &amp; B</p></body></html>');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  let requests = 0;
  server.on('request', () => {
    requests += 1;
  });
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const webfetch = await createWebfetchTool();
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));

  for (const url of [
    `http://127.0.0.1:${port}/`,
    `http://localhost:${port}/`,
    `http://169.254.169.254/latest/meta-data`,
    'http://10.1.2.3/',
    'http://[::1]/',
  ]) {
    assert.equal(await codeOf(runTool(webfetch, workspace, { url })), 'WEBFETCH_BLOCKED', url);
  }
  assert.equal(requests, 0, 'SSRF targets must be rejected before connecting');
  assert.equal(await codeOf(runTool(webfetch, workspace, { url: 'ftp://example.com/' })), 'INVALID_TOOL_ARGS');
  assert.equal(await codeOf(runTool(webfetch, workspace, { url: 'not a url' })), 'INVALID_TOOL_ARGS');

  const text = htmlToText('<style>x{}</style><h1>Title</h1><script>bad()</script><p>A &amp; B</p>');
  assert.equal(text, 'Title\nA & B');
  assert.equal(htmlToText('<div>one</div><div>two</div>'), 'one\ntwo');
});
interface MockMcpRequest {
  readonly method: string;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: any;
}

interface MockMcpServer {
  readonly url: string;
  readonly requests: MockMcpRequest[];
  close(): Promise<void>;
}

async function startMockMcpServer(options: {
  readonly authFail?: boolean;
  readonly delayMs?: number;
} = {}): Promise<MockMcpServer> {
  const requests: MockMcpRequest[] = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body: any = {};
    try { body = JSON.parse(raw); } catch { body = {}; }
    requests.push({ method: String(body.method ?? ''), headers: req.headers, body });
    if (options.delayMs !== undefined) {
      await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    }
    if (options.authFail === true) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        error: {
          code: -32000,
          message: `denied http://${req.headers.host}${req.url} secret-value`,
        },
      }));
      return;
    }
    if (body.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'session-test');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: body.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'mock-localmcp', version: '1.0.0' },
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
      const result = {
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
          {
            name: 'Read File',
            description: 'Weird name',
            inputSchema: { type: 'object' },
          },
        ],
      };
      if (req.url?.includes('/sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progress: 1 } })}\n\n`);
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`);
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      }
      return;
    }
    if (body.method === 'tools/call') {
      const result = {
        content: [
          { type: 'text', text: `called ${String(body.params?.name)}` },
          { type: 'image', mimeType: 'image/png', data: 'abc' },
        ],
        isError: false,
      };
      if (req.url?.includes('/sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\n\n`);
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
      }
      return;
    }
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('LocalMCP URL validation rejects credentials, http and private targets', () => {
  const reject = (raw: string, allowLocal = false): string => {
    try {
      validateConnectorUrl(raw, { allowLocal });
    } catch (error) {
      assert.ok(error instanceof KernelError);
      return error.code;
    }
    assert.fail(`expected rejection: ${raw}`);
  };
  assert.equal(reject('http://example.com/mcp'), 'INVALID_CONNECTOR_URL');
  assert.equal(reject('https://user:pass@example.com/mcp'), 'INVALID_CONNECTOR_URL');
  assert.equal(reject('https://127.0.0.1/mcp'), 'INVALID_CONNECTOR_URL');
  assert.equal(reject('https://[::1]/mcp'), 'INVALID_CONNECTOR_URL');
  assert.equal(reject('https://10.1.2.3/mcp'), 'INVALID_CONNECTOR_URL');
  assert.equal(reject('https://169.254.169.254/latest/meta-data'), 'INVALID_CONNECTOR_URL');
  assert.equal(reject('http://127.0.0.1:1234/mcp'), 'INVALID_CONNECTOR_URL');
  assert.equal(validateConnectorUrl('http://127.0.0.1:1234/mcp', { allowLocal: true }).host, '127.0.0.1:1234');
  assert.equal(validateConnectorUrl('https://example.com/mcp?secret-key=abc').host, 'example.com');
});

test('MCP client initializes, lists and calls tools over JSON and SSE', async (t) => {
  const mock = await startMockMcpServer();
  t.after(async () => mock.close());
  for (const mode of ['json', 'sse']) {
    const client = new McpClient(`${mock.url}/${mode}`, {
      allowLocal: true,
      initializeTimeoutMs: 1000,
      listTimeoutMs: 1000,
      callTimeoutMs: 1000,
    });
    t.after(async () => client.close());
    const initialized = await client.initialize();
    assert.equal(initialized.protocolVersion, '2025-06-18');
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['read_file', 'shell', 'Read File']);
    const result = await client.callTool('read_file', { path: 'hello.txt' });
    assert.equal(result.isError, false);
    assert.equal(result.content[0]?.type, 'text');
  }
  const withSession = mock.requests.filter((request) => request.method === 'tools/list');
  assert.ok(withSession.length >= 2);
  for (const request of withSession) {
    assert.equal(request.headers['mcp-session-id'], 'session-test');
    assert.equal(request.headers['mcp-protocol-version'], '2025-06-18');
    assert.equal(request.headers.accept, 'application/json, text/event-stream');
  }
  assert.ok(mock.requests.some((request) => request.method === 'notifications/initialized'));
});

test('MCP client errors are redacted and deadlines/aborts terminate requests', async (t) => {
  const authFail = await startMockMcpServer({ authFail: true });
  t.after(async () => authFail.close());
  const failing = new McpClient(`${authFail.url}/secret-value/mcp`, {
    allowLocal: true,
    initializeTimeoutMs: 500,
  });
  t.after(async () => failing.close());
  const failure = await rejection(failing.initialize());
  assert.equal(failure.code, 'MCP_ERROR');
  assert.ok(!failure.message.includes('secret-value'), failure.message);
  assert.ok(!failure.message.includes('/secret-value/mcp'), failure.message);

  const slow = await startMockMcpServer({ delayMs: 250 });
  t.after(async () => slow.close());
  const timed = new McpClient(`${slow.url}/slow`, { allowLocal: true, initializeTimeoutMs: 40 });
  t.after(async () => timed.close());
  const timeout = await rejection(timed.initialize());
  assert.equal(timeout.code, 'MCP_ERROR');
  assert.match(timeout.message, /timed out/);
  assert.ok(!timeout.message.includes('127.0.0.1'));

  const controller = new AbortController();
  const aborted = new McpClient(`${slow.url}/abort`, {
    allowLocal: true,
    initializeTimeoutMs: 1000,
  });
  t.after(async () => aborted.close());
  const pending = rejection(aborted.initialize(controller.signal));
  setTimeout(() => controller.abort(), 20);
  const canceled = await pending;
  assert.equal(canceled.code, 'MCP_ERROR');
  assert.match(canceled.message, /aborted/);
});

test('MCP tools sanitize names, map danger, call, format content and truncate', async (t) => {
  const calls: Array<{ readonly name: string; readonly args: unknown }> = [];
  const fakeClient = {
    callTool: async (name: string, args: unknown) => {
      calls.push({ name, args });
      return { content: [{ type: 'text', text: `result:${name}` }], isError: false };
    },
  } as unknown as McpClient;
  const definitions: McpToolDefinition[] = [
    { name: 'read_file', description: 'Read', inputSchema: { type: 'object' } },
    { name: 'shell', description: 'Shell', inputSchema: { type: 'object' } },
    { name: 'a-b', description: 'A', inputSchema: { type: 'object' } },
    { name: 'a b', description: 'B', inputSchema: { type: 'object' } },
  ];
  const tools = createMcpTools(fakeClient, definitions);
  assert.deepEqual(tools.map((tool) => tool.name), ['mcp_read_file', 'mcp_shell', 'mcp_a_b', 'mcp_a_b_2']);
  assert.equal(tools[0].dangerous, false);
  assert.equal(tools[1].dangerous, true);
  assert.match(tools[0].description, /^\[LocalMCP\] /);
  assert.equal(isSafeMcpTool('read_file'), true);
  assert.equal(isSafeMcpTool('unknown_tool'), false);
  assert.equal(sanitizeMcpToolName('A/B'), 'mcp____');
  const workspace = await makeWorkspace();
  t.after(async () => fs.rm(workspace, { recursive: true, force: true }));
  const contextValue = context(workspace);
  tools[0].validate({ path: 'x' });
  assert.equal(await tools[0].execute({ path: 'x' }, contextValue), 'result:read_file');
  assert.equal(calls[0]?.name, 'read_file');
  assert.throws(
    () => tools[0].validate('not an object' as unknown as JsonValue),
    (error: unknown) => error instanceof KernelError && error.code === 'INVALID_TOOL_ARGS',
  );

  const errorClient = {
    callTool: async () => ({ content: [{ type: 'text', text: 'denied' }], isError: true }),
  } as unknown as McpClient;
  const errorTool = createMcpTools(errorClient, [definitions[0]])[0];
  await assert.rejects(
    errorTool.execute({ path: 'x' }, contextValue),
    (error: unknown) => error instanceof KernelError && error.code === 'MCP_TOOL_ERROR',
  );

  const imageClient = {
    callTool: async () => ({
      content: [
        { type: 'text', text: 'one' },
        { type: 'image' },
        { type: 'resource' },
        { type: 'audio' },
      ],
      isError: false,
    }),
  } as unknown as McpClient;
  const imageTool = createMcpTools(imageClient, [definitions[0]])[0];
  assert.equal(await imageTool.execute({}, contextValue), 'one\n[image]\n[resource]\n[audio]');

  const large = truncateMcpOutput('x'.repeat(70 * 1024));
  assert.match(large, /\[truncated: output exceeded 64KB\]/);
  assert.ok(Buffer.byteLength(large, 'utf8') < 70 * 1024);
});


test('mount_directory validates the allowlist, records once and rejects outside paths', async (t) => {
  const host = await makeWorkspace('bjm-mount-roots-');
  const workspace = await makeWorkspace('bjm-mount-workspace-');
  t.after(async () => {
    await fs.rm(host, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const project = path.join(host, 'project');
  await fs.mkdir(project);
  const file = path.join(host, 'file.txt');
  await fs.writeFile(file, 'not a directory');
  const outside = await makeWorkspace('bjm-mount-outside-');
  t.after(async () => fs.rm(outside, { recursive: true, force: true }));
  const escapeLink = path.join(host, 'escape-link');
  await fs.symlink(outside, escapeLink);
  const realProject = await fs.realpath(project);
  const tool = await createMountDirectoryTool([host]);
  const added: string[] = [];
  const addMount = async (mountPath: string): Promise<boolean> => {
    if (added.includes(mountPath)) return false;
    added.push(mountPath);
    return true;
  };

  assert.equal(
    await runTool(tool, workspace, { path: project }, { addMount }),
    `Mounted ${realProject}`,
  );
  assert.deepEqual(added, [realProject]);
  assert.equal(
    await runTool(tool, workspace, { path: project }, { addMount, mounts: [realProject] }),
    `Already mounted: ${realProject}`,
  );
  assert.deepEqual(added, [realProject]);
  assert.equal(
    await runTool(tool, workspace, { path: project }, { addMount, mounts: [realProject] }),
    `Already mounted: ${realProject}`,
  );
  assert.equal(await codeOf(runTool(tool, workspace, { path: '/etc' }, { addMount })), 'MOUNT_ROOT_DENIED');
  assert.equal(await codeOf(runTool(tool, workspace, { path: '~' }, { addMount })), 'MOUNT_ROOT_DENIED');
  assert.equal(await codeOf(runTool(tool, workspace, { path: path.join(host, '..') }, { addMount })), 'MOUNT_ROOT_DENIED');
  assert.equal(await codeOf(runTool(tool, workspace, { path: file }, { addMount })), 'NOT_DIRECTORY');
  assert.equal(await codeOf(runTool(tool, workspace, { path: escapeLink }, { addMount })), 'MOUNT_ROOT_DENIED');
  assert.equal(await codeOf(runTool(tool, workspace, { path: project }, {})), 'MOUNT_UNAVAILABLE');
});

test('list_mount_candidates lists roots and first-level directories', async (t) => {
  const host = await makeWorkspace('bjm-mount-list-');
  t.after(async () => fs.rm(host, { recursive: true, force: true }));
  await fs.mkdir(path.join(host, 'alpha'));
  await fs.mkdir(path.join(host, 'beta'));
  await fs.writeFile(path.join(host, 'file.txt'), 'x');
  const tool = await createListMountCandidatesTool([host]);
  const output = await runTool(tool, host, {});
  assert.match(output, new RegExp(`root .* — ${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(output, /dir alpha — .*\/alpha/);
  assert.match(output, /dir beta — .*\/beta/);
  assert.equal(output.includes('file.txt'), false);
  assert.deepEqual(await runTool(tool, host, {}), output);
});

test('file tools read, list, search and write inside mounted roots', async (t) => {
  const host = await makeWorkspace('bjm-mount-tools-');
  const workspace = await makeWorkspace('bjm-mount-ws-');
  t.after(async () => {
    await fs.rm(host, { recursive: true, force: true });
    await fs.rm(workspace, { recursive: true, force: true });
  });
  const project = path.join(host, 'project');
  await fs.mkdir(path.join(project, 'src'), { recursive: true });
  await fs.writeFile(path.join(project, 'README.md'), 'mounted readme\n');
  await fs.writeFile(path.join(project, 'src', 'app.ts'), 'const mounted = true;\n');
  const mount = await fs.realpath(project);
  const scoped = { mounts: [mount] };

  const read = await createReadFileTool();
  assert.equal(await runTool(read, workspace, { path: path.join(mount, 'README.md') }, scoped), 'mounted readme\n');
  assert.equal(
    await codeOf(runTool(read, workspace, { path: path.join(mount, '..', 'outside.txt') }, scoped)),
    'PATH_OUTSIDE_WORKSPACE',
  );

  const ls = await createLsTool();
  const listed = await runTool(ls, workspace, { path: mount, depth: 2 }, scoped);
  assert.match(listed, new RegExp(`^dir ${mount.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/src$`, 'm'));
  assert.match(listed, new RegExp(`^file ${mount.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/README\\.md$`, 'm'));

  const glob = await createGlobTool();
  assert.match(await runTool(glob, workspace, { pattern: '**/*.ts' }, scoped), /app\.ts$/m);

  const grep = await createGrepTool();
  assert.match(await runTool(grep, workspace, { pattern: 'mounted', include: '*.ts' }, scoped), /app\.ts:1:const mounted/);

  const write = await createWriteTool();
  const target = path.join(mount, 'src', 'new.txt');
  assert.match(await runTool(write, workspace, { path: target, content: 'written\n' }, scoped), /Wrote 8 bytes to .*new\.txt/);
  assert.equal(await fs.readFile(target, 'utf8'), 'written\n');

  const edit = await createEditTool();
  await runTool(edit, workspace, { path: target, oldString: 'written', newString: 'edited' }, scoped);
  assert.equal(await fs.readFile(target, 'utf8'), 'edited\n');
});
