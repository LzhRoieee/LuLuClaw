#!/usr/bin/env node
/**
 * Add or replace one LuLuClaw UI account without putting the password on the
 * command line. Intended for intentional custom deployments:
 *
 *   read -s -p "Password (12+ chars): " PASSWORD; echo
 *   LULUCLAW_NEW_USER_PASSWORD="$PASSWORD" node scripts/init-user.mjs alice admin
 *   unset PASSWORD
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { formatPasswordHash } from '../ui/auth.ts';

function usage(message) {
  if (message) process.stderr.write(`${message}\n`);
  process.stderr.write(
    'usage: LULUCLAW_NEW_USER_PASSWORD=... node scripts/init-user.mjs <username> [admin|user]\n',
  );
  process.exitCode = 2;
}

async function readStdin() {
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text.replace(/\r?\n$/, '');
}

const username = process.argv[2];
const role = process.argv[3] ?? 'user';
if (typeof username !== 'string' || username.length === 0 || username.length > 64 ||
  /[\u0000-\u001f\u007f]/.test(username)) {
  usage('invalid username');
} else if (role !== 'admin' && role !== 'user') {
  usage('role must be admin or user');
} else {
  let password = process.env.LULUCLAW_NEW_USER_PASSWORD ?? '';
  if (password.length === 0 && !process.stdin.isTTY) password = await readStdin();
  if (password.length < 12) {
    usage('password must be at least 12 characters');
  } else {
    const usersPath = path.resolve(
      process.env.LULUCLAW_USERS_FILE ?? path.join(process.cwd(), 'config', 'users.json'),
    );
    let document = { version: undefined, users: [] };
    try {
      const text = await fs.readFile(usersPath, 'utf8');
      const parsed = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ||
        !Array.isArray(parsed.users)) {
        throw new Error('users.json must contain a users array');
      }
      document = parsed;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        process.stderr.write(`cannot read users file: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 2;
      }
    }
    if (process.exitCode !== 2) {
      const users = document.users.filter((entry) => entry?.username !== username);
      users.push({
        username,
        passwordHash: await formatPasswordHash(password),
        role,
      });
      await fs.mkdir(path.dirname(usersPath), { recursive: true, mode: 0o700 });
      const temp = `${usersPath}.tmp-${process.pid}-${Date.now()}`;
      try {
        await fs.writeFile(temp, JSON.stringify({ users }, null, 2) + '\n', { mode: 0o600 });
        await fs.chmod(temp, 0o600);
        await fs.rename(temp, usersPath);
        await fs.chmod(usersPath, 0o600);
      } catch (error) {
        await fs.unlink(temp).catch(() => undefined);
        process.stderr.write(`cannot write users file: ${error instanceof Error ? error.message : String(error)}\n`);
        process.exitCode = 2;
      }
      if (process.exitCode !== 2) {
        process.stdout.write(`account ${username} (${role}) written to ${usersPath}\n`);
      }
    }
  }
}