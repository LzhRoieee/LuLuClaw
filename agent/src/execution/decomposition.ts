/**
 * Bounded, internal task decomposition.
 *
 * There is no separate planning request: subgoals are metadata derived from
 * the verifiable ledger. A plan is created only for multiple independent
 * artifacts, a first truncation, output pressure, or a no-progress signal.
 * At most two levels and four children per level are kept.
 */

export interface Subgoal {
  readonly id: string;
  readonly parentId: string | null;
  readonly requirement: string;
  readonly evidenceSeqs: readonly number[];
  readonly nextAction: string;
  readonly completion: string;
  readonly artifactVersion: string | null;
  readonly depth: number;
  status: 'pending' | 'active' | 'done' | 'blocked';
}

export interface PlanTrigger {
  readonly firstTruncation?: boolean;
  readonly outputPressure?: boolean;
  readonly noProgress?: boolean;
}

export interface PlanInput {
  readonly enabled: boolean;
  readonly instruction: string;
  readonly requirementIds: readonly string[];
  readonly requirementDescriptions?: ReadonlyMap<string, string>;
  readonly maxDepth: number;
  readonly maxChildren: number;
  readonly trigger: PlanTrigger;
}

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 1)}…`;
}

export class TaskPlan {
  readonly root: Subgoal;
  readonly #children: Subgoal[];
  readonly #requirementIds: readonly string[];
  #currentId: string;

  private constructor(root: Subgoal, children: readonly Subgoal[], requirementIds: readonly string[]) {
    this.root = root;
    this.#children = [...children];
    this.#requirementIds = requirementIds;
    this.#currentId = this.#children[0]?.id ?? root.id;
  }

  static create(input: PlanInput): TaskPlan | null {
    if (!input.enabled) return null;
    const multi = input.requirementIds.length >= 2;
    const triggered = input.trigger.firstTruncation === true ||
      input.trigger.outputPressure === true ||
      input.trigger.noProgress === true;
    if (!multi && !triggered) return null;
    if (input.maxDepth < 1 || input.maxChildren < 1) return null;

    const root: Subgoal = {
      id: 'goal:root',
      parentId: null,
      requirement: clip(input.instruction, 180),
      evidenceSeqs: Object.freeze([]) as readonly number[],
      nextAction: '完成并验证用户要求',
      completion: multi
        ? `全部 ${input.requirementIds.length} 个产物通过验证`
        : '唯一产物通过验证',
      artifactVersion: null,
      depth: 0,
      status: 'active',
    };
    const children: Subgoal[] = [];
    for (const [index, requirementId] of input.requirementIds.entries()) {
      if (children.length >= input.maxChildren) break;
      const description = input.requirementDescriptions?.get(requirementId) ?? requirementId;
      const artifactChild: Subgoal = {
        id: `sub:${index + 1}:${requirementId}`.slice(0, 120),
        parentId: root.id,
        requirement: `用户要求：${description}`,
        evidenceSeqs: Object.freeze([]) as readonly number[],
        nextAction: `生成并验证 ${requirementId}`,
        completion: `${requirementId} 通过验证`,
        artifactVersion: null,
        depth: 1,
        status: 'pending',
      };
      children.push(artifactChild);
      // A single artifact that already truncated is split into preparation,
      // generation and merge/verify. This is the only second level.
      if (!multi && input.maxDepth >= 2) {
        const phases: Array<{ readonly key: string; readonly action: string }> = [
          { key: 'prepare', action: '先建立可重新打开的临时骨架，并验证能打开' },
          { key: 'minimal', action: '只生成一个最小完整片段，避免一次生成全文' },
          { key: 'merge', action: '按章节合并已保存片段，不重写已通过部分' },
          { key: 'verify', action: '重新打开产物，核对内容、格式和用户指定路径' },
        ];
        for (const [phaseIndex, phase] of phases.entries()) {
          if (children.length >= input.maxChildren) break;
          children.push({
            id: `sub:1.${phaseIndex + 1}:${phase.key}`,
            parentId: artifactChild.id,
            requirement: `子目标：${artifactChild.completion}`,
            evidenceSeqs: Object.freeze([]) as readonly number[],
            nextAction: phase.action,
            completion: phase.key === 'verify'
              ? artifactChild.completion
              : `${phase.key} 完成且有可复用片段`,
            artifactVersion: null,
            depth: 2,
            status: 'pending',
          });
        }
      }
    }
    if (children.length === 0) return null;
    const plan = new TaskPlan(root, children, input.requirementIds);
    plan.sync(new Set(), new Set());
    return plan;
  }

  get children(): readonly Subgoal[] {
    return Object.freeze([...this.#children]);
  }

  get current(): Subgoal {
    return this.#children.find((child) => child.id === this.#currentId) ?? this.root;
  }

  /** Sync completion/current state with the ledger. */
  sync(passedIds: ReadonlySet<string>, failedIds: ReadonlySet<string>): void {
    for (const child of this.#children) {
      const requirementId = this.#requirementIds.find((id) => child.id.endsWith(id));
      if (requirementId !== undefined) {
        if (passedIds.has(requirementId)) child.status = 'done';
        else if (failedIds.has(requirementId)) child.status = 'active';
      }
    }
    // A done artifact's phase children are also done.
    for (const child of this.#children) {
      if (child.parentId === null) continue;
      const parent = this.#children.find((candidate) => candidate.id === child.parentId);
      if (parent?.status === 'done') child.status = 'done';
    }
    const hasPhaseChildren = (id: string): boolean =>
      this.#children.some((candidate) => candidate.parentId === id);
    const next = this.#children.find((child) =>
      child.status !== 'done' && !(child.depth === 1 && hasPhaseChildren(child.id))) ??
      this.#children[0] ??
      this.root;
    this.#currentId = next.id;
    if (this.#children.every((child) => child.status === 'done')) {
      this.root.status = 'done';
    }
  }

  markComplete(id: string): void {
    const child = this.#children.find((candidate) => candidate.id === id);
    if (child !== undefined) child.status = 'done';
    this.sync(new Set(), new Set());
  }

  /** Model-facing short guidance; never a planning request by itself. */
  guidance(): string {
    const current = this.current;
    return `当前子目标：${current.nextAction}；完成条件：${current.completion}。`;
  }

  recordEvidence(id: string, seq: number, artifactVersion: string | null): void {
    const child = this.#children.find((candidate) => candidate.id === id);
    if (child === undefined) return;
    if (seq >= 1 && !child.evidenceSeqs.includes(seq)) {
      (child.evidenceSeqs as number[]).push(seq);
    }
    if (artifactVersion !== null) {
      (child as { artifactVersion: string | null }).artifactVersion = artifactVersion;
    }
  }
}