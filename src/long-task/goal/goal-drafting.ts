/**
 * 起草与改版的编排。
 *
 * 本文件只编排，不起草：条款从注入的 drafter 来。真实起草要接模型，本机没有模型可调，
 * 所以本轮验的是「重试几次、什么时候放弃、失败怎么分流」这些机械逻辑，不是起草质量。
 *
 * 为什么注入而不是直连模型：一旦把模型写死在编排里，重试次数与分流规则这些最该被
 * 测试的东西就只能靠人工看日志。注入之后，测试用假起草者就能把每条分支都跑到。
 *
 * 改版编排依赖 P-06 的规则（已按 A 的建议先做，等总负责人追认）；规则的判定本体
 * 在 clause-invalidation.ts，本文件只负责把编号、版本、条款、指纹、墓碑串起来。
 */

import type { Clause, GoalCard } from "./goal-card.js";
import { validateGoalCard } from "./goal-card.js";
import { bindCheckIds, withEmptyChecks } from "./check-bindings.js";
import type { CheckBindings, DraftClause } from "./check-bindings.js";
import { checkCoverage, internalFaults, uncoveredQuotes } from "./goal-draft.js";
import type { CoverageResult } from "./goal-draft.js";
import { computeGoalHash, sha256Hex } from "./goal-hash.js";
import { canonicalizeStableJson } from "../../domain/canonical-json.js";
import { projectGoal } from "./goal-projection.js";
import type { GoalProjection } from "./goal-projection.js";
import { assertVersionBumped, diffClauses, findReusedIds } from "./clause-invalidation.js";
import type { Tombstone } from "./clause-invalidation.js";
import { delivered, internalFault, needsUserInput, withAsk } from "./goal-delivery.js";
import type { DraftResult, UncoveredQuote } from "./goal-delivery.js";
import type { RetiredLedger } from "./retired-ledger.js";
import type { ApprovalStore } from "./approval-store.js";
import { approvalKey } from "./approval-store.js";

export const MAX_DRAFT_ATTEMPTS = 2;

export type GoalHead = {
  repoPath: string;
  goalBranch: string;
  autoIntegrateInGoalBranch: boolean;
  budgetMicros: number;
  deadlineUtc: string;
};

export type DraftAttempt = {
  clauses: DraftClause[];
  nonGoals?: string[];
  openQuestions?: string[];
  /** 给漏句配的问话，按原句逐字匹配；对不上的丢弃。 */
  asks?: { quote: string; askUser: string }[];
  /** 改版时被删条款的退役理由。 */
  retired?: { clauseId: string; reason: string }[];
};

/** 补过配方字段的条款：起草者不产出配方，A 在装配期补空或绑定。 */
type BoundAttempt = Omit<DraftAttempt, "clauses"> & { clauses: Clause[] };

export type Drafter = (userPrompt: string) => DraftAttempt;

export type DraftOptions = {
  head: GoalHead;
  maxAttempts?: number;
  checkBindings?: CheckBindings;
};

export type ReviseOptions = DraftOptions & { priorRetiredIds?: readonly string[] };

export type ReviseResult =
  | {
      ok: true;
      card: GoalCard;
      goalHash: string;
      projection: GoalProjection;
      invalidated: { clauseId: string; fields: string[] }[];
      unchanged: string[];
      tombstones: Tombstone[];
      retiredIds: string[];
    }
  | {
      ok: false;
      fault: "用户需要补话";
      uncoveredQuotes: UncoveredQuote[];
      attempts: number;
      projection: GoalProjection;
    }
  | { ok: false; fault: "A 内部错误"; detail: string; projection: GoalProjection };

/** 首版编号：从原话算出，稳定可复现。改版不重算，见 nextGoalId。 */
export function makeGoalId(userPrompt: string): string {
  return `goal-${sha256Hex(userPrompt).slice(0, 8)}`;
}

/** 改版沿用上一版的编号；编号是目标的稳定名字，不随内容变。 */
export function nextGoalId(previous: GoalCard): string {
  return previous.goalId;
}

function buildCard(
  goalId: string,
  version: number,
  userPrompt: string,
  attempt: DraftAttempt,
  head: GoalHead,
): GoalCard {
  return {
    goalId,
    version,
    repoPath: head.repoPath,
    goalBranch: head.goalBranch,
    userPrompt,
    nonGoals: attempt.nonGoals ?? [],
    autoIntegrateInGoalBranch: head.autoIntegrateInGoalBranch,
    budgetMicros: head.budgetMicros,
    deadlineUtc: head.deadlineUtc,
    clauses: attempt.clauses as Clause[],
  };
}

type AttemptOutcome =
  | { kind: "ok"; card: GoalCard; attempt: BoundAttempt }
  | {
      kind: "fail";
      attempts: number;
      coverage: CoverageResult;
      issues: string[];
      attempt: BoundAttempt;
    };

function runAttempts(
  goalId: string,
  version: number,
  userPrompt: string,
  drafter: Drafter,
  head: GoalHead,
  maxAttempts: number,
  checkBindings: CheckBindings | undefined,
): AttemptOutcome {
  const limit = Math.max(1, Math.trunc(maxAttempts));
  let last: AttemptOutcome | null = null;
  for (let i = 1; i <= limit; i++) {
    const raw = drafter(userPrompt);
    const withChecks: BoundAttempt = { ...raw, clauses: withEmptyChecks(raw.clauses) };
    const bound: BoundAttempt =
      checkBindings === undefined
        ? withChecks
        : { ...withChecks, clauses: bindCheckIds(withChecks.clauses, checkBindings) };
    const card = buildCard(goalId, version, userPrompt, bound, head);
    const issues = validateGoalCard(card).map((x) => `${x.path}: ${x.message}`);
    const coverage = checkCoverage(userPrompt, {
      clauses: bound.clauses,
      ...(bound.nonGoals === undefined ? {} : { nonGoals: bound.nonGoals }),
      ...(bound.openQuestions === undefined ? {} : { openQuestions: bound.openQuestions }),
    });
    if (issues.length === 0 && coverage.covered) {
      return { kind: "ok", card, attempt: bound };
    }
    last = { kind: "fail", attempts: i, coverage, issues, attempt: bound };
  }
  return last as AttemptOutcome;
}

function clauseIdsOf(attempt: BoundAttempt): string[] {
  if (!Array.isArray(attempt.clauses)) return [];
  return attempt.clauses
    .map((c) => (typeof c === "object" && c !== null ? c.clauseId : undefined))
    .filter((id): id is string => typeof id === "string");
}

function draftProjection(card: GoalCard, openQuestions: string[]): GoalProjection {
  return projectGoal({
    goalId: card.goalId,
    version: card.version,
    clauseIds: card.clauses.map((c) => c.clauseId),
    status: openQuestions.length > 0 ? "待回答问题" : "草案",
    openQuestions,
  });
}

function attachAsks(quotes: UncoveredQuote[], attempt: BoundAttempt): UncoveredQuote[] {
  const asks = new Map((attempt.asks ?? []).map((a) => [a.quote, a.askUser] as const));
  return quotes.map((q) => withAsk(q.quote, q.offset, asks.get(q.quote)));
}

/**
 * 失败分流：有用户能行动的问题就退给用户，否则算 A 自己的错。
 *
 * 「用户能行动」的唯一判据是有漏句——补齐或改写某句话就能往下走。孤儿引用与结构
 * 非法用户都修不动，硬退回去只会让用户反复改原话。两者同时出现时按漏句处理，
 * 因为用户仍有可行动的一步。
 */
type DraftFailure = Extract<DraftResult, { ok: false }>;

function classifyFailure(out: Extract<AttemptOutcome, { kind: "fail" }>, goalId: string, version: number): DraftFailure {
  const quotes = uncoveredQuotes(out.coverage);
  if (quotes.length > 0) {
    const projection = projectGoal({
      goalId,
      version,
      clauseIds: clauseIdsOf(out.attempt),
      status: "被拒",
      rejectReasons: ["漏了哪一句"],
    });
    return needsUserInput(attachAsks(quotes, out.attempt), out.attempts, projection);
  }

  const detail = [
    ...internalFaults(out.coverage).map((f) => `孤儿引用：${f.clauseId} 引用的句子不在原话里`),
    ...out.issues,
  ].join("；");
  const projection = projectGoal({
    goalId,
    version,
    clauseIds: [],
    status: "被拒",
    rejectReasons: ["A 内部错误"],
  });
  return internalFault(detail === "" ? "起草失败，但没有可归因的具体问题" : detail, projection);
}

export function draftGoal(userPrompt: string, drafter: Drafter, options: DraftOptions): DraftResult {
  const maxAttempts = options.maxAttempts ?? MAX_DRAFT_ATTEMPTS;
  const goalId = makeGoalId(userPrompt);
  const out = runAttempts(
    goalId,
    1,
    userPrompt,
    drafter,
    options.head,
    maxAttempts,
    options.checkBindings,
  );
  if (out.kind === "ok") {
    return delivered(out.card, draftProjection(out.card, out.attempt.openQuestions ?? []));
  }
  return classifyFailure(out, goalId, 1);
}

export function reviseGoal(
  previousCard: GoalCard,
  newUserPrompt: string,
  drafter: Drafter,
  options: ReviseOptions,
): ReviseResult {
  const maxAttempts = options.maxAttempts ?? MAX_DRAFT_ATTEMPTS;
  const version = previousCard.version + 1;
  const goalId = nextGoalId(previousCard);
  const out = runAttempts(
    goalId,
    version,
    newUserPrompt,
    drafter,
    options.head,
    maxAttempts,
    options.checkBindings,
  );
  if (out.kind !== "ok") return classifyFailure(out, goalId, version);

  assertVersionBumped(previousCard, out.card);

  const prior = options.priorRetiredIds ?? [];
  const reused = findReusedIds(prior, out.card);
  if (reused.length > 0) {
    throw new Error(`退役编号被复用：${reused.join(", ")}（编号永不复用）`);
  }

  const diff = diffClauses(previousCard, out.card);
  const reasons = new Map((out.attempt.retired ?? []).map((r) => [r.clauseId, r.reason] as const));
  const tombstones: Tombstone[] = diff.removed.map((clauseId) => ({
    clauseId,
    retiredInVersion: out.card.version,
    reason: reasons.get(clauseId) ?? "改版删除，未说明原因",
  }));

  return {
    ok: true,
    card: out.card,
    goalHash: computeGoalHash(out.card),
    projection: draftProjection(out.card, out.attempt.openQuestions ?? []),
    invalidated: diff.invalidated,
    unchanged: diff.unchanged,
    tombstones,
    retiredIds: [...prior, ...tombstones.map((t) => t.clauseId)],
  };
}

/**
 * E 看到的门面：只收它该收的参数。
 *
 * 起草者、仓库路径这些由 A 在装配时带进来，E 传不了也不该传。
 * 退役编号的累积同样留在 A 这边——若让 E 每轮带上，漏传一次就可能复用编号；
 * 这里按任务编号存一份，改版成功才更新，失败不动。
 */
export type GoalService = {
  draft(userPrompt: string): DraftResult;
  revise(previousCard: GoalCard, newUserPrompt: string): ReviseResult;
};

export function createGoalService(deps: {
  drafter: Drafter;
  head: GoalHead;
  maxAttempts?: number;
  checkBindings?: CheckBindings;
}): GoalService {
  const retiredByGoal = new Map<string, string[]>();
  const options = (): DraftOptions => ({
    head: deps.head,
    ...(deps.maxAttempts === undefined ? {} : { maxAttempts: deps.maxAttempts }),
    ...(deps.checkBindings === undefined ? {} : { checkBindings: deps.checkBindings }),
  });

  return {
    draft(userPrompt) {
      return draftGoal(userPrompt, deps.drafter, options());
    },
    revise(previousCard, newUserPrompt) {
      const prior = retiredByGoal.get(previousCard.goalId) ?? [];
      const result = reviseGoal(previousCard, newUserPrompt, deps.drafter, {
        ...options(),
        priorRetiredIds: prior,
      });
      if (result.ok) retiredByGoal.set(previousCard.goalId, result.retiredIds);
      return result;
    },
  };
}

/**
 * 接了存储的装配。
 *
 * 落盘是异步的，改版前要先把账读出来、改版成功后要把账写回去，所以这个门面的两个方法都返回 Promise。
 * 同步门面 `createGoalService` 原样保留：它给纯函数测试和没接存储的装配用，行为与落盘无关。
 * 生产装配一旦接存储就得用这一个，E 侧调用要 await。
 *
 * 账写失败会让整次改版抛错：卡已经算出来了，但编号没记上，接着往下走就可能复用编号，
 * 所以宁可报错让人重试。
 *
 * 注入 `store` 后还落两样东西（总负责人裁定 3）：起草成功的草案、改版成功的改版历史。
 * 草案按 `goalId@version` 存，同一版重新起草会覆盖——草案不是不可改的东西，
 * 一次写入不可改的是批准记录；改版历史只追加，同一条不重复写。
 */
export type PersistentGoalService = {
  draft(userPrompt: string): Promise<DraftResult>;
  revise(previousCard: GoalCard, newUserPrompt: string): Promise<ReviseResult>;
};

export type StoredDraft = {
  userPrompt: string;
  clauses: Clause[];
  attempts: number;
  withCheckBindings: boolean;
};

export type StoredRevision = {
  version: number;
  invalidated: { clauseId: string; fields: string[] }[];
  unchanged: string[];
  tombstones: Tombstone[];
  retiredIds: string[];
};

export function createPersistentGoalService(deps: {
  drafter: Drafter;
  head: GoalHead;
  maxAttempts?: number;
  checkBindings?: CheckBindings;
  retiredLedger: RetiredLedger;
  store?: ApprovalStore;
}): PersistentGoalService {
  const options = (): DraftOptions => ({
    head: deps.head,
    ...(deps.maxAttempts === undefined ? {} : { maxAttempts: deps.maxAttempts }),
    ...(deps.checkBindings === undefined ? {} : { checkBindings: deps.checkBindings }),
  });

  return {
    async draft(userPrompt) {
      let attempts = 0;
      const counting: Drafter = (prompt) => {
        attempts += 1;
        return deps.drafter(prompt);
      };
      const result = draftGoal(userPrompt, counting, options());
      if (result.ok && deps.store !== undefined) {
        const entry: StoredDraft = {
          userPrompt: result.card.userPrompt,
          clauses: result.card.clauses,
          attempts,
          withCheckBindings: deps.checkBindings !== undefined,
        };
        const key = approvalKey(result.card.goalId, result.card.version);
        await deps.store.update((state) => {
          const existing = state.drafts[key];
          const same =
            existing !== undefined && canonicalizeStableJson(existing) === canonicalizeStableJson(entry);
          return same
            ? { state, result: null, changed: false }
            : { state: { ...state, drafts: { ...state.drafts, [key]: entry } }, result: null, changed: true };
        });
      }
      return result;
    },

    async revise(previousCard, newUserPrompt) {
      const prior = await deps.retiredLedger.read(previousCard.goalId);
      const result = reviseGoal(previousCard, newUserPrompt, deps.drafter, {
        ...options(),
        priorRetiredIds: prior,
      });
      if (!result.ok) return result;

      await deps.retiredLedger.append(previousCard.goalId, result.retiredIds);

      if (deps.store !== undefined) {
        const entry: StoredRevision = {
          version: result.card.version,
          invalidated: result.invalidated,
          unchanged: result.unchanged,
          tombstones: result.tombstones,
          retiredIds: result.retiredIds,
        };
        const key = approvalKey(result.card.goalId, result.card.version);
        await deps.store.update((state) => {
          const existing = Array.isArray(state.history[key]) ? (state.history[key] as unknown[]) : [];
          const already = existing.some(
            (item) => canonicalizeStableJson(item) === canonicalizeStableJson(entry),
          );
          return already
            ? { state, result: null, changed: false }
            : {
                state: { ...state, history: { ...state.history, [key]: [...existing, entry] } },
                result: null,
                changed: true,
              };
        });
      }
      return result;
    },
  };
}
