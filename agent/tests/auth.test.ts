import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AuthManager,
  formatPasswordHash,
} from '../ui/auth.ts';
import { createUiServer } from '../ui/server.ts';

async function tempRoot(prefix = 'bjm-auth-'): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('auth creates admin/123 and user/123 with scrypt when users.json is missing', async (t) => {
  const root = await tempRoot();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const usersPath = path.join(root, 'nested', 'users.json');
  const warnings: string[] = [];
  const original = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    warnings.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  let manager: AuthManager;
  try {
    manager = await AuthManager.create({
      usersPath,
      secret: 'auth-default-users-secret-0123456789',
      allowDefaultAccounts: true,
    });
  } finally {
    process.stderr.write = original;
  }
  const stat = await fs.stat(usersPath);
  assert.equal(stat.mode & 0o777, 0o600);
  const parsed = JSON.parse(await fs.readFile(usersPath, 'utf8')) as {
    users: Array<{ username: string; passwordHash: string; role: string; password?: string }>;
  };
  assert.deepEqual(parsed.users.map((user) => [user.username, user.role]), [
    ['admin', 'admin'],
    ['user', 'user'],
  ]);
  for (const user of parsed.users) {
    assert.match(user.passwordHash, /^scrypt\$/);
    assert.equal('password' in user, false);
  }
  assert.ok(warnings.some((line) => line.includes('admin/123') && line.includes('公开部署前')));
  assert.equal(await manager!.authenticate('admin', '123'), true);
  assert.equal(await manager!.authenticate('user', '123'), true);
  assert.equal(manager!.getUser('admin')?.role, 'admin');
  assert.equal(manager!.getUser('user')?.role, 'user');
});

test('auth never overwrites an existing users.json', async (t) => {
  const root = await tempRoot();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const usersPath = path.join(root, 'users.json');
  const original = JSON.stringify({
    users: [{
      username: 'owner',
      passwordHash: await formatPasswordHash('a-strong-password'),
      role: 'admin',
    }],
  }, null, 2) + '\n';
  await fs.writeFile(usersPath, original, { mode: 0o600 });
  await fs.chmod(usersPath, 0o600);
  const manager = await AuthManager.create({
    usersPath,
    secret: 'auth-existing-users-secret-0123456789',
  });
  assert.equal(await fs.readFile(usersPath, 'utf8'), original);
  assert.equal(await manager.authenticate('owner', 'a-strong-password'), true);
  assert.equal(await manager.authenticate('user', '123'), false);
  assert.equal(manager.getUser('user'), null);
});

test('auth rejects a corrupt users.json instead of replacing it', async (t) => {
  const root = await tempRoot();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const usersPath = path.join(root, 'users.json');
  await fs.writeFile(usersPath, '{not json\n', { mode: 0o600 });
  await assert.rejects(
    AuthManager.create({ usersPath, secret: 'auth-corrupt-users-secret-0123456789' }),
    (error: unknown) => error instanceof Error &&
      'code' in error && (error as { code: string }).code === 'AUTH_USERS_INVALID',
  );
  assert.equal(await fs.readFile(usersPath, 'utf8'), '{not json\n');
});

test('auth only auto-creates defaults when explicitly allowed for loopback', async (t) => {
  const root = await tempRoot();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const usersPath = path.join(root, 'users.json');
  await assert.rejects(
    AuthManager.create({ usersPath, secret: 'auth-disabled-defaults-secret-0123456789' }),
    (error: unknown) => error instanceof Error &&
      'code' in error && (error as { code: string }).code === 'AUTH_DEFAULT_ACCOUNTS_DISABLED',
  );
  await assert.rejects(fs.access(usersPath));
});

test('UI refuses default accounts on a non-loopback bind but accepts an existing users file', async (t) => {
  const root = await tempRoot();
  t.after(async () => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'workspace');
  const logDir = path.join(root, 'logs');
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(logDir, { recursive: true });
  const usersPath = path.join(root, 'users.json');
  await assert.rejects(
    createUiServer({
      host: '0.0.0.0',
      port: 0,
      workspace,
      logDir,
      usersPath,
      authSecret: 'auth-nonloopback-ui-secret-0123456789',
    }),
    (error: unknown) => error instanceof Error &&
      'code' in error && (error as { code: string }).code === 'AUTH_DEFAULT_ACCOUNTS_DISABLED',
  );
  await assert.rejects(fs.access(usersPath));

  await fs.writeFile(usersPath, JSON.stringify({
    users: [{
      username: 'admin',
      passwordHash: await formatPasswordHash('a-strong-password'),
      role: 'admin',
    }],
  }), { mode: 0o600 });
  const ui = await createUiServer({
    host: '0.0.0.0',
    port: 0,
    workspace,
    logDir,
    usersPath,
    authSecret: 'auth-nonloopback-ui-secret-0123456789',
  });
  await ui.close().catch(() => undefined);
});
