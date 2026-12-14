/**
 * Failure classification and bounded method switching.
 *
 * A blocker is keyed by failure class plus the affected capability (usually a
 * tool name), never by a file name or subgoal id. Renaming a target, nesting a
 * subgoal or restarting a plan therefore cannot reset the counter. Only new
 * evidence or a newly passing check clears it.
 */

import type { AgentEvent } from '../types.ts';

export type FailureClass =
  | 'reasoning_truncation'
  | 'output_truncation'
  | 'tool_args_truncation'
  | 'missing_record'
  | 'tool_args_invalid'
  | 'network_transient'
  | 'write_unknown'
  | 'verification_failed'
  | 'tool_failed'
  | 'unknown';

export interface FailurePolicy {
  readonly preferredAction: string;
  readonly alternativeAction: string;
  /** Network transients may retry once without consuming a method change. */
  readonly countsAsMethodChange: boolean;
}

export interface FailureClassification {
  readonly class: FailureClass;
  readonly blockerKey: string;
  readonly policy: FailurePolicy;
}

export interface FailureInput {
  readonly errorCode?: string;
  readonly detail?: string;
  readonly truncated?: boolean;
  readonly truncationStage?: 'reasoning' | 'output' | 'tool_args' | 'unknown';
  readonly tool?: string;
  readonly targetKind?: string;
}

const POLICIES: Record<FailureClass, FailurePolicy> = {
  reasoning_truncation: {
    preferredAction: '缩小到单一最小动作，并按能力降低推理额度',
    alternativeAction: '改用现成工具或模板完成确定性部分',
    countsAsMethodChange: true,
  },
  output_truncation: {
    preferredAction: '按语义边界分段，先写骨架再合并',
    alternativeAction: '用小脚本按数据生成，校验后合并',
    countsAsMethodChange: true,
  },
  tool_args_truncation: {
    preferredAction: '只输出一个最小的完整工具调用，参数引用已保存片段',
    alternativeAction: '改用受支持的工具或格式',
    countsAsMethodChange: true,
  },
  missing_record: {
    preferredAction: '补齐单次最小动作并记录依据',
    alternativeAction: '换可验证的工具路径，不臆断原因',
    countsAsMethodChange: true,
  },
  tool_args_invalid: {
    preferredAction: '依据具体报错定向修正一次',
    alternativeAction: '换受支持的工具或格式，保持用户约束',
    countsAsMethodChange: true,
  },
  network_transient: {
    preferredAction: '时间允许时退避一次',
    alternativeAction: '切换可用路径或报告阻塞',
    countsAsMethodChange: false,
  },
  write_unknown: {
    preferredAction: '先查文件、操作 ID 或服务回执',
    alternativeAction: '无法确认就暂停，不重复写入',
    countsAsMethodChange: true,
  },
  verification_failed: {
    preferredAction: '定位缺项，仅修复该片段',
    alternativeAction: '保留最佳已验证版本，说明差距',
    countsAsMethodChange: true,
  },
  tool_failed: {
    preferredAction: '依据错误修正一次',
    alternativeAction: '换一种受支持的方法',
    countsAsMethodChange: true,
  },
  unknown: {
    preferredAction: '记录未知并做一个最小验证动作',
    alternativeAction: '收尾并报告缺失条件',
    countsAsMethodChange: true,
  },
};

export function classifyFailure(input: FailureInput): FailureClassification {
  let failureClass: FailureClass = 'unknown';
  if (input.truncated === true) {
    if (input.truncationStage === 'reasoning') failureClass = 'reasoning_truncation';
    else if (input.truncationStage === 'tool_args') failureClass = 'tool_args_truncation';
    else if (input.truncationStage === 'output') failureClass = 'output_truncation';
    else failureClass = 'missing_record';
  } else if (input.errorCode === 'INVALID_TOOL_ARGS') {
    failureClass = 'tool_args_invalid';
  } else if (input.errorCode === 'TOOL_OUTCOME_UNKNOWN') {
    failureClass = 'write_unknown';
  } else if (input.errorCode === 'NETWORK_ERROR' || input.errorCode === 'PROVIDER_ERROR') {
    failureClass = 'network_transient';
  } else if (input.errorCode === 'EXECUTION_REQUIREMENTS_UNMET') {
    failureClass = 'verification_failed';
  } else if (input.errorCode !== undefined) {
    failureClass = 'tool_failed';
  }
  const capability = input.tool ?? input.targetKind ?? 'model';
  return {
    class: failureClass,
    // Deliberately excludes file paths and subgoal ids.
    blockerKey: `${failureClass}:${capability}`,
    policy: POLICIES[failureClass],
  };
}

export interface FailureEntry {
  readonly classification: FailureClassification;
  readonly methods: string[];
  readonly evidenceSeqs: number[];
  count: number;
  lastStrategy: string | null;
}

export interface FailureRecordResult {
  readonly count: number;
  readonly exhausted: boolean;
  readonly triedMethods: readonly string[];
  readonly policy: FailurePolicy;
}

export class FailureTracker {
  readonly #maxChanges: number;
  readonly #entries = new Map<string, FailureEntry>();

  constructor(maxChanges: number) {
    this.#maxChanges = maxChanges;
  }

  record(
    classification: FailureClassification,
    method: string,
    evidenceSeq: number,
    newEvidence: boolean,
  ): FailureRecordResult {
    const key = classification.blockerKey;
    if (newEvidence) {
      // New evidence releases the blocker; old methods stay only as history.
      this.#entries.delete(key);
    }
    const existing = this.#entries.get(key);
    if (existing === undefined) {
      const created: FailureEntry = {
        classification,
        methods: [method],
        evidenceSeqs: [evidenceSeq],
        count: classification.policy.countsAsMethodChange ? 1 : 0,
        lastStrategy: method,
      };
      this.#entries.set(key, created);
      return {
        count: created.count,
        exhausted: false,
        triedMethods: Object.freeze([...created.methods]),
        policy: classification.policy,
      };
    }
    if (!existing.methods.includes(method)) existing.methods.push(method);
    existing.evidenceSeqs.push(evidenceSeq);
    existing.lastStrategy = method;
    if (classification.policy.countsAsMethodChange) existing.count += 1;
    return {
      count: existing.count,
      exhausted: existing.count > this.#maxChanges,
      triedMethods: Object.freeze([...existing.methods]),
      policy: classification.policy,
    };
  }

  /** Rebuild failure counts from a resumed log; restart must not reset them. */
  restore(events: readonly AgentEvent[]): void {
    const calls = new Map<string, string>();
    for (const event of events) {
      if (event.type === 'model.responded') {
        for (const call of event.data.calls) calls.set(call.id, call.name);
        continue;
      }
      if (event.type !== 'tool.finished') continue;
      const tool = calls.get(event.data.callId) ?? 'unknown';
      const status = event.data.status;
      if (status === 'ok') {
        for (const key of [...this.#entries.keys()]) {
          if (key.endsWith(`:${tool}`)) this.#entries.delete(key);
        }
        continue;
      }
      if (status !== 'error' && status !== 'unknown') continue;
      const classification = classifyFailure({
        ...(event.data.error?.code === undefined
          ? {}
          : { errorCode: event.data.error.code }),
        ...(status === 'unknown' ? { errorCode: 'TOOL_OUTCOME_UNKNOWN' } : {}),
        tool,
      });
      this.record(classification, `${tool}:${status}`, event.seq, false);
    }
  }

  reset(blockerKey: string): void {
    this.#entries.delete(blockerKey);
  }

  resetAll(): void {
    this.#entries.clear();
  }

  get(blockerKey: string): FailureEntry | null {
    return this.#entries.get(blockerKey) ?? null;
  }

  entries(): readonly FailureEntry[] {
    return Object.freeze([...this.#entries.values()]);
  }
}