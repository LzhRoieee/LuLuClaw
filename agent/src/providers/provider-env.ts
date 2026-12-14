/**
 * Host provider configuration.
 *
 * Credentials are read only from the out-of-repository file
 * ~/.config/luluclaw-agent/provider.env. Values are never logged, echoed or
 * included in error messages; diagnostics refer to variable names only.
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KernelError } from '../types.ts';

export const PROVIDER_ENV_PATH = path.join(
  os.homedir(),
  '.config',
  'luluclaw-agent',
  'provider.env',
);

export const PROVIDER_PROTOCOL_VAR = 'LULUCLAW_PROVIDER_PROTOCOL';
export const PROVIDER_BASE_URL_VAR = 'LULUCLAW_PROVIDER_BASE_URL';
export const PROVIDER_API_KEY_VAR = 'LULUCLAW_PROVIDER_API_KEY';

const KNOWN_VARS = new Set([
  PROVIDER_PROTOCOL_VAR,
  PROVIDER_BASE_URL_VAR,
  PROVIDER_API_KEY_VAR,
]);

export interface ProviderEnv {
  readonly protocol: 'anthropic';
  readonly baseURL: string;
  readonly apiKey: string;
}

function providerEnvFromValues(
  protocol: string | undefined,
  baseURL: string | undefined,
  apiKey: string | undefined,
  source: 'file' | 'environment',
): ProviderEnv {
  const fromFile = source === 'file';
  if (protocol === undefined) {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      fromFile
        ? `provider.env is missing ${PROVIDER_PROTOCOL_VAR}`
        : `environment variable is missing ${PROVIDER_PROTOCOL_VAR}`,
    );
  }
  if (protocol.toLowerCase() !== 'anthropic') {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `${PROVIDER_PROTOCOL_VAR} must be "anthropic"`,
    );
  }
  if (baseURL === undefined) {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      fromFile
        ? `provider.env is missing ${PROVIDER_BASE_URL_VAR}`
        : `environment variable is missing ${PROVIDER_BASE_URL_VAR}`,
    );
  }
  let parsedURL: URL;
  try {
    parsedURL = new URL(baseURL);
  } catch {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `${PROVIDER_BASE_URL_VAR} must be an absolute URL`,
    );
  }
  if (parsedURL.protocol !== 'https:' && parsedURL.protocol !== 'http:') {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `${PROVIDER_BASE_URL_VAR} must use http or https`,
    );
  }
  if (apiKey === undefined) {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      fromFile
        ? `provider.env is missing ${PROVIDER_API_KEY_VAR}`
        : `environment variable is missing ${PROVIDER_API_KEY_VAR}`,
    );
  }
  if (parsedURL.username !== '' || parsedURL.password !== '') {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `${PROVIDER_BASE_URL_VAR} must not embed credentials`,
    );
  }
  return Object.freeze({
    protocol: 'anthropic',
    baseURL,
    apiKey,
  });
}

/**
 * Parse a simple KEY=VALUE env file. Inline comments are deliberately not
 * stripped: an API key may legally contain '#'. Duplicate known variables are
 * rejected instead of silently picking one.
 */
export function parseProviderEnv(text: string): ProviderEnv {
  const values = new Map<string, string>();
  const normalized = text.replace(/^﻿/, '');
  for (const rawLine of normalized.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice('export '.length).trim() : line;
    const equals = withoutExport.indexOf('=');
    if (equals <= 0) continue;
    const key = withoutExport.slice(0, equals).trim();
    if (!KNOWN_VARS.has(key)) continue;
    if (values.has(key)) {
      throw new KernelError(
        'INVALID_PROVIDER_CONFIG',
        `provider.env contains a duplicate variable: ${key}`,
      );
    }
    let value = withoutExport.slice(equals + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (value.length === 0) {
      throw new KernelError(
        'INVALID_PROVIDER_CONFIG',
        `provider.env variable is empty: ${key}`,
      );
    }
    values.set(key, value);
  }

  const protocol = values.get(PROVIDER_PROTOCOL_VAR);
  const baseURL = values.get(PROVIDER_BASE_URL_VAR);
  const apiKey = values.get(PROVIDER_API_KEY_VAR);
  return providerEnvFromValues(protocol, baseURL, apiKey, 'file');
}

/**
 * Load provider configuration. Complete non-empty environment variables win
 * over the host credential file; otherwise the file is used.
 *
 * Values are never logged, echoed or included in error messages.
 */
export async function loadProviderEnv(filePath = PROVIDER_ENV_PATH): Promise<ProviderEnv> {
  const envProtocol = process.env[PROVIDER_PROTOCOL_VAR];
  const envBaseURL = process.env[PROVIDER_BASE_URL_VAR];
  const envApiKey = process.env[PROVIDER_API_KEY_VAR];
  const envComplete = [envProtocol, envBaseURL, envApiKey].every(
    (value) => typeof value === 'string' && value.trim().length > 0,
  );
  if (envComplete) {
    return providerEnvFromValues(
      envProtocol?.trim(),
      envBaseURL?.trim(),
      envApiKey?.trim(),
      'environment',
    );
  }
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `provider env file not found: ${filePath}`,
    );
  }
  if (!stat.isFile()) {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `provider env path is not a regular file: ${filePath}`,
    );
  }
  if ((stat.mode & 0o077) !== 0) {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      'provider env file must not be readable or writable by group/others (chmod 600)',
    );
  }
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch {
    throw new KernelError(
      'INVALID_PROVIDER_CONFIG',
      `provider env file cannot be read: ${filePath}`,
    );
  }
  return parseProviderEnv(text);
}

/**
 * Remove known secrets and common credential-looking tokens from diagnostic
 * text before it can reach stderr, an error event or a test snapshot.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length === 0) continue;
    result = result.split(secret).join('[REDACTED]');
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) result = result.split(encoded).join('[REDACTED]');
  }
  result = result.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
  result = result.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, 'Bearer [REDACTED]');
  result = result.replace(/\bx-api-key\s*[:=]\s*\S+/gi, 'x-api-key=[REDACTED]');
  return result;
}