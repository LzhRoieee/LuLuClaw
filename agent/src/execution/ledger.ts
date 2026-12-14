/**
 * Lightweight task ledger for verifiable work.
 *
 * A ledger exists only when the instruction names a concrete output path or a
 * "do not modify" constraint. Pure Q&A and open-ended writing never get one,
 * so they keep the normal final-text path without forced planning.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type {
  RequirementSpec,
  VerificationOptions,
  VerificationOutcome,
} from './verification.ts';
import {
  fingerprintFile,
  snapshotWorkspace,
  verifyRequirement,
} from './verification.ts';

export interface RequirementInput {
  readonly id: string;
  readonly kind: RequirementSpec['kind'];
  readonly path?: string;
  readonly mustInclude?: readonly string[];
  readonly files?: RequirementSpec['files'];
  readonly originalVersion?: string;
  readonly description: string;
  readonly required?: boolean;
  readonly source?: RequirementSpec['source'];
}

export interface VerificationRecord extends VerificationOutcome {
  readonly taskVersion: number;
  readonly evidenceSeq: number | null;
}

interface LedgerEntry {
  readonly spec: RequirementSpec;
  evidence: VerificationOutcome | null;
  evidenceSeq: number | null;
}

const OUTPUT_PATH_PATTERN =
  /(?:^|[^\w./-])((?:run_outputs|outputs)\/[^\s"'`，。；、)）\]】]+)/g;
const ABSOLUTE_OUTPUT_PATTERN = /(?:^|[^\w.-])\/((?:outputs)\/[^\s"'`，。；、)）\]】]+)/g;
const VERB_OUTPUT_PATTERN =
  /(?:保存(?:为|到|于)?|输出(?:到|为)?|生成(?:为|到)?|写入(?:到|为)?)\s*[`"'“]?([^\s`"'“”，。；、)）\]】]+\.[A-Za-z0-9]{1,8})/g;
const DO_NOT_MODIFY_PATTERN =
  /不要修改|不能修改|别修改|不要改动|不得修改|保持原文件|原文件(?:不|别|勿)?(?:修改|改|动)|do not (?:modify|change)|without (?:modifying|changing)/i;
const MUTATION_PATTERN =
  /改造|修改|更新|原地|修复|编辑|重构|in-place|modify|update|rewrite/i;
const ALLOWED_EXTENSIONS = new Set([
  'pdf', 'docx', 'xlsx', 'xls', 'pptx', 'ppt', 'csv', 'tsv', 'md', 'markdown',
  'txt', 'json', 'jsonl', 'html', 'htm', 'png', 'jpg', 'jpeg', 'zip', 'py',
  'ts', 'js', 'tsx', 'jsx', 'yaml', 'yml', 'xml', 'log', 'svg',
]);
const REPAIR_PREFIX = '[execution-repair]';

function artifactRequirementId(outputPath: string): string {
  const raw = `artifact:${outputPath}`;
  if (raw.length <= 180) return raw;
  const digest = createHash('sha256').update(outputPath).digest('hex').slice(0, 24);
  return `artifact:sha256:${digest}`;
}

function trimPath(raw: string): string {
  return raw.replace(/[.,;:!?，。；：！？)\]】]+$/u, '');
}

function normalizeOutputPath(raw: string): string | null {
  let value = trimPath(raw).replace(/^\.\//, '');
  if (value.startsWith('/outputs/')) value = value.slice(1);
  if (value.startsWith('outputs/')) value = `run_outputs/${value.slice('outputs/'.length)}`;
  const extension = path.extname(value).slice(1).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) return null;
  if (value.includes('..')) return null;
  return value;
}

export function extractOutputPaths(text: string, limit: number): readonly string[] {
  const found: string[] = [];
  const add = (raw: string): void => {
    const normalized = normalizeOutputPath(raw);
    if (normalized === null || found.includes(normalized)) return;
    if (found.length >= limit) return;
    found.push(normalized);
  };
  for (const match of text.matchAll(OUTPUT_PATH_PATTERN)) add(match[1]);
  for (const match of text.matchAll(ABSOLUTE_OUTPUT_PATTERN)) add(`/${match[1]}`);
  for (const match of text.matchAll(VERB_OUTPUT_PATTERN)) add(match[1]);
  return Object.freeze(found);
}

export interface LedgerCreateInput {
  readonly instruction: string;
  readonly workspace: string;
  readonly maxRequirements: number;
  readonly artifactMaxBytes: number;
  readonly extra?: readonly RequirementInput[];
}

export class TaskLedger {
  #taskVersion: number;
  readonly #entries: LedgerEntry[];
  readonly #maxRequirements: number;

  private constructor(
    taskVersion: number,
    entries: readonly LedgerEntry[],
    maxRequirements: number,
  ) {
    this.#taskVersion = taskVersion;
    this.#entries = [...entries];
    this.#maxRequirements = maxRequirements;
  }

  get taskVersion(): number {
    return this.#taskVersion;
  }

  get requirements(): readonly RequirementSpec[] {
    return this.#entries.map((entry) => entry.spec);
  }

  static async create(input: LedgerCreateInput): Promise<TaskLedger | null> {
    const entries: LedgerEntry[] = [];
    const outputPaths = extractOutputPaths(input.instruction, input.maxRequirements);
    const mutation = MUTATION_PATTERN.test(input.instruction);
    for (const outputPath of outputPaths) {
      let kind: RequirementSpec['kind'] = 'file_parses';
      let originalVersion: string | undefined;
      if (mutation) {
        // "Modify in place" cannot be satisfied by a stale file that merely
        // existed before the turn started.
        const absolute = path.resolve(input.workspace, outputPath);
        const relative = path.relative(input.workspace, absolute);
        if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
          const version = await fingerprintFile(absolute, input.artifactMaxBytes);
          if (version !== null) {
            kind = 'changed';
            originalVersion = version;
          }
        }
      }
      entries.push({
        spec: {
          id: artifactRequirementId(outputPath),
          kind,
          path: outputPath,
          ...(originalVersion === undefined ? {} : { originalVersion }),
          description: kind === 'changed'
            ? `原文件已按用户要求修改且可解析：${outputPath}`
            : `产物存在且可解析：${outputPath}`,
          required: true,
          source: 'user',
        },
        evidence: null,
        evidenceSeq: null,
      });
    }
    if (DO_NOT_MODIFY_PATTERN.test(input.instruction) && entries.length < input.maxRequirements) {
      const snapshot = await snapshotWorkspace(
        input.workspace,
        { artifactMaxBytes: input.artifactMaxBytes, maxFiles: input.maxRequirements * 4 },
        outputPaths,
      );
      if (snapshot.length > 0) {
        entries.push({
          spec: {
            id: 'unchanged:source-files',
            kind: 'unchanged',
            files: snapshot,
            description: '用户提供的原文件未被修改',
            required: true,
            source: 'user',
          },
          evidence: null,
          evidenceSeq: null,
        });
      }
    }
    for (const extra of input.extra ?? []) {
      if (entries.length >= input.maxRequirements) break;
      if (entries.some((entry) => entry.spec.id === extra.id)) continue;
      entries.push({
        spec: {
          id: extra.id,
          kind: extra.kind,
          ...(extra.path === undefined ? {} : { path: extra.path }),
          ...(extra.mustInclude === undefined ? {} : { mustInclude: extra.mustInclude }),
          ...(extra.files === undefined ? {} : { files: extra.files }),
          ...(extra.originalVersion === undefined ? {} : { originalVersion: extra.originalVersion }),
          description: extra.description,
          required: extra.required ?? true,
          source: extra.source ?? 'user',
        },
        evidence: null,
        evidenceSeq: null,
      });
    }
    if (entries.length === 0) return null;
    return new TaskLedger(1, entries, input.maxRequirements);
  }

  /**
   * User corrections take effect in queue order: the task version advances and
   * new output paths join the ledger. Existing evidence stays valid only for
   * requirements whose targets did not change.
   */
  applyCorrection(text: string): number {
    this.#taskVersion += 1;
    if (typeof text !== 'string' || text.trim().length === 0) return this.#taskVersion;
    for (const outputPath of extractOutputPaths(text, this.#maxRequirements)) {
      if (this.#entries.length >= this.#maxRequirements) break;
      if (this.#entries.some((entry) => entry.spec.id === artifactRequirementId(outputPath))) continue;
      this.#entries.push({
        spec: {
          id: artifactRequirementId(outputPath),
          kind: 'file_parses',
          path: outputPath,
          description: `产物存在且可解析：${outputPath}`,
          required: true,
          source: 'user',
        },
        evidence: null,
        evidenceSeq: null,
      });
    }
    return this.#taskVersion;
  }

  /**
   * Re-check every requirement, emitting a `stale` record before replacing
   * evidence whose artifact version changed. Unchanged passes are not
   * re-emitted, which keeps the log small.
   */
  async verifyAll(
    workspace: string,
    seq: number,
    options: VerificationOptions,
  ): Promise<readonly VerificationRecord[]> {
    const records: VerificationRecord[] = [];
    for (const entry of this.#entries) {
      const outcome = await verifyRequirement(entry.spec, workspace, options);
      const previous = entry.evidence;
      const versionChanged = previous !== null &&
        (previous.artifactVersion !== outcome.artifactVersion);
      if (previous !== null && versionChanged) {
        records.push({
          requirementId: entry.spec.id,
          result: 'stale',
          artifactVersion: outcome.artifactVersion,
          evidenceSeq: entry.evidenceSeq,
          taskVersion: this.#taskVersion,
        });
      }
      const changed = previous === null ||
        previous.result !== outcome.result ||
        versionChanged;
      entry.evidence = outcome;
      entry.evidenceSeq = seq;
      if (changed || outcome.result === 'fail') {
        records.push({
          ...outcome,
          taskVersion: this.#taskVersion,
          evidenceSeq: seq,
        });
      }
    }
    return Object.freeze(records) as readonly VerificationRecord[];
  }

  isComplete(): boolean {
    return this.#entries.every((entry) =>
      !entry.spec.required || entry.evidence?.result === 'pass');
  }

  passedIds(): readonly string[] {
    return this.#entries
      .filter((entry) => entry.evidence?.result === 'pass')
      .map((entry) => entry.spec.id);
  }

  failedIds(): readonly string[] {
    return this.#entries
      .filter((entry) => entry.spec.required && entry.evidence?.result !== 'pass')
      .map((entry) => entry.spec.id);
  }

  failureDetails(): readonly { readonly id: string; readonly detail: string }[] {
    return this.#entries
      .filter((entry) => entry.spec.required && entry.evidence?.result !== 'pass')
      .map((entry) => ({
        id: entry.spec.id,
        detail: entry.evidence?.detail ??
          (entry.evidence === null ? 'not verified yet' : entry.evidence.result),
      }));
  }

  /** Model-facing repair instructions that list only the failed items. */
  repairGuidance(): string {
    const failures = this.failureDetails();
    const lines = failures.map((failure) => `- ${failure.id}: ${failure.detail}`);
    return [
      `${REPAIR_PREFIX} 验证未通过，只修复下列失败项，不要重写已通过的产物：`,
      ...lines,
      '修复后停止调用工具并用一句话说明。',
    ].join('\n');
  }

  receipt(): string {
    const passed = this.passedIds();
    const failed = this.failedIds();
    return [
      '已验证交付：',
      ...passed.map((id) => `- ${id}（通过）`),
      ...(failed.length === 0 ? [] : [`未通过：${failed.join(', ')}`]),
    ].join('\n');
  }
}

/** Synthetic repair prompts are not user corrections. */
export function isRepairGuidance(text: string): boolean {
  return text.trimStart().startsWith(REPAIR_PREFIX);
}