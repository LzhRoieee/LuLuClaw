#!/usr/bin/env node
import { randomBytes, scryptSync } from 'node:crypto';

const password = process.argv[2];
if (typeof password !== 'string' || password.length === 0) {
  process.stderr.write("usage: node scripts/hash-password.mjs 'your-password'\n");
  process.exitCode = 2;
} else {
  const n = 16384;
  const r = 8;
  const p = 1;
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 64, { N: n, r, p, maxmem: 64 * 1024 * 1024 });
  process.stdout.write(`scrypt$${n}$${r}$${p}$${salt.toString('base64url')}$${hash.toString('base64url')}\n`);
}