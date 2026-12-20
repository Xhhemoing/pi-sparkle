/**
 * 改版时「哪些条款的证据失效」的判定规则。
 *
 * 这是口径的可执行形态，不是 reviseGoal 的 API：本文件不生成版本、不落盘、不做结算，
 * reviseGoal 本体仍卡 P-06，等总负责人背书后再写。
 *
 * 规则（已对外交付给 B、D）：
 *   - 比较 sourceQuote / description / kind / checkIds 绑定，任一字段字节变化 → 该条款证据失效；
 *     措辞变了但语义看起来相同，也按「变了」处理——判定只看字节，不看解释；
 *   - 期望基线不在 GoalCard 里，它随绑定的配方一起变，所以由 checkIds 的比对间接覆盖；
 *     可选投影 checkId 不参与比较（总负责人裁定 7：卡片统一不写它）；
 *   - 被删掉的条款要写退役墓碑，旧回执才能被识别为过期，而不是被误配到新条款上；
 *   - 编号永不复用：退役的号不得出现在任何后续版本里。
 */

import type { GoalCard } from "./goal-card.js";
import { canonicalizeStableJson } from "../../domain/canonical-json.js";

const COMPARED_FIELDS = ["sourceQuote", "kind", "description", "checkIds"] as const;

export type Tombstone = { clauseId: string; retiredInVersion: number; reason: string };

export type InvalidationResult = {
  /** 字节有变的条款，附变化字段。 */
  invalidated: { clauseId: string; fields: string[] }[];
  /** 新版删掉的条款，需写墓碑。 */
  removed: string[];
  /** 新版新增的条款。 */
  added: string[];
  /** 字节完全一致的条款，证据继续有效。 */
  unchanged: string[];
};

export function diffClauses(oldCard: GoalCard, newCard: GoalCard): InvalidationResult {
  const result: InvalidationResult = { invalidated: [], removed: [], added: [], unchanged: [] };
  const oldById = new Map(oldCard.clauses.map((c) => [c.clauseId, c] as const));
  const newIds = new Set(newCard.clauses.map((c) => c.clauseId));

  for (const next of newCard.clauses) {
    const prev = oldById.get(next.clauseId);
    if (prev === undefined) {
      result.added.push(next.clauseId);
      continue;
    }
    const fields = COMPARED_FIELDS.filter(
      (f) => canonicalizeStableJson(prev[f]) !== canonicalizeStableJson(next[f]),
    );
    if (fields.length > 0) result.invalidated.push({ clauseId: next.clauseId, fields: [...fields] });
    else result.unchanged.push(next.clauseId);
  }

  for (const prev of oldCard.clauses) {
    if (!newIds.has(prev.clauseId)) result.removed.push(prev.clauseId);
  }
  return result;
}

/** 永不复用检查：退役过的编号不得出现在任何后续版本里。 */
export function findReusedIds(retiredIds: readonly string[], newCard: GoalCard): string[] {
  const retired = new Set(retiredIds);
  return newCard.clauses.map((c) => c.clauseId).filter((id) => retired.has(id));
}

/** 版本号只增不减：新版版本号必须严格大于旧版。 */
export function assertVersionBumped(oldCard: GoalCard, newCard: GoalCard): void {
  if (newCard.goalId !== oldCard.goalId) {
    throw new Error(`改版必须保持同一目标：${oldCard.goalId} → ${newCard.goalId}`);
  }
  if (newCard.version !== oldCard.version + 1) {
    throw new Error(`版本号须严格 +1：${oldCard.version} → ${newCard.version}`);
  }
}
