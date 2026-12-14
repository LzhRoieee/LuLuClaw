/**
 * Three-state permission rules. First matching rule wins, in array order.
 * No regex, globbing, path matching or implicit "always allow" cache.
 */

import { promises as fs } from 'node:fs';
import type {
  PermissionConfig,
  PermissionDecision,
  PermissionRule,
} from './types.ts';
import {
  KernelError,
  deepFreeze,
  isPlainObject,
  isValidToolName,
} from './types.ts';
import { validatePermissionRules } from './session.ts';

export interface PermissionEvaluation {
  readonly decision: PermissionDecision;
  readonly ruleIndex: number | null;
  readonly source: 'rule' | 'default';
}

export async function loadPermissionConfig(filePath: string): Promise<PermissionConfig> {
  let text: string;
  try {
    text = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new KernelError('INVALID_PERMISSION_CONFIG', `cannot read permission file ${filePath}: ${detail}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KernelError('INVALID_PERMISSION_CONFIG', `permission file is not valid JSON: ${filePath}`);
  }
  return parsePermissionConfig(parsed);
}

export function parsePermissionConfig(value: unknown): PermissionConfig {
  if (!isPlainObject(value)) {
    throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission config must be an object');
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !keys.includes('version') || !keys.includes('rules')) {
    throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission config has unknown or missing fields');
  }
  if (value.version !== 1) {
    throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission config version must be 1');
  }
  if (!Array.isArray(value.rules)) {
    throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission config rules must be an array');
  }
  const rules: PermissionRule[] = [];
  for (const item of value.rules) {
    if (!isPlainObject(item)) {
      throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission rule must be an object');
    }
    const ruleKeys = Object.keys(item);
    if (ruleKeys.length !== 2 || !ruleKeys.includes('tool') || !ruleKeys.includes('action')) {
      throw new KernelError('INVALID_PERMISSION_CONFIG', 'permission rule has unknown or missing fields');
    }
    if (typeof item.tool !== 'string' || (item.tool !== '*' && !isValidToolName(item.tool))) {
      throw new KernelError('INVALID_PERMISSION_CONFIG', `invalid permission tool pattern: ${String(item.tool)}`);
    }
    if (item.action !== 'allow' && item.action !== 'deny' && item.action !== 'ask') {
      throw new KernelError('INVALID_PERMISSION_CONFIG', `invalid permission action: ${String(item.action)}`);
    }
    rules.push(Object.freeze({ tool: item.tool, action: item.action }));
  }
  validatePermissionRules(rules);
  return deepFreeze({ version: 1, rules });
}

export function evaluatePermission(
  rules: readonly PermissionRule[],
  toolName: string,
  dangerous: boolean,
): PermissionEvaluation {
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (rule.tool === toolName || rule.tool === '*') {
      return Object.freeze({ decision: rule.action, ruleIndex: index, source: 'rule' });
    }
  }
  return Object.freeze({
    decision: dangerous ? 'ask' : 'allow',
    ruleIndex: null,
    source: 'default',
  });
}