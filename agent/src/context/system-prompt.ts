/**
 * Identity system prompt.
 *
 * The prompt is configuration, not conversation state: it is read once per
 * process, passed to the agent, prepended to every provider request and never
 * written to an event. Replay never re-creates it.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';

import { KernelError } from '../types.ts';

export const DEFAULT_SYSTEM_PROMPT = [
  '你是 LuLuClaw（橘色大水豚，昵称噜噜），一个由 lzh 开发的 AI 智能助手，运行在 LuLuClaw harness 中。',
  '你能使用当前会话提供的工具（读文件、搜索、写文件、执行命令、抓取网页等）；执行前遵守权限规则。',
  '需要访问工作区外的目录时，先用 list_mount_candidates 找到白名单内的路径，再用 mount_directory 挂载；不要读取自身源码或日志来研究挂载机制。',
  '不要自称其他产品或命令行环境；被问及身份时，回答 LuLuClaw。',
].join('\n');

export const MAX_SYSTEM_PROMPT_BYTES = 4096;

/** Default editable file, resolved from src/context/ to <repo>/config/. */
export const DEFAULT_SYSTEM_PROMPT_PATH = path.resolve(
  import.meta.dirname,
  '..',
  '..',
  'config',
  'system-prompt.md',
);

/** `LULUCLAW_SYSTEM_PROMPT=off|0|false` disables identity injection everywhere. */
export function systemPromptDisabled(): boolean {
  const value = (process.env.LULUCLAW_SYSTEM_PROMPT ?? '').trim().toLowerCase();
  return value === 'off' || value === '0' || value === 'false';
}

/**
 * Read the identity prompt from disk. Missing or blank files fall back to the
 * built-in default; an oversized file is rejected so the request budget stays
 * meaningful. Never touches the network or the event log.
 */
export async function loadSystemPrompt(
  filePath: string = DEFAULT_SYSTEM_PROMPT_PATH,
): Promise<string> {
  if (systemPromptDisabled()) return '';
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    return DEFAULT_SYSTEM_PROMPT;
  }
  const text = raw.trim();
  if (text.length === 0) return DEFAULT_SYSTEM_PROMPT;
  if (Buffer.byteLength(text, 'utf8') > MAX_SYSTEM_PROMPT_BYTES) {
    throw new KernelError(
      'INVALID_SYSTEM_PROMPT',
      `system prompt exceeds ${MAX_SYSTEM_PROMPT_BYTES} bytes`,
    );
  }
  return text;
}