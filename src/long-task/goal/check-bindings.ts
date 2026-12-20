/**
 * 把配方记录绑进条款的 checkIds。
 *
 * 配方本体在宿主/D 侧，A 只持有记录（recipeId、verifierVersion、visibleToWorker）。
 * 绑定发生在起草完成之后、结构校验与算指纹之前；运行期由宿主/D 按 ID 找配方执行，
 * A 不读取、不执行配方。
 *
 * 规则：
 *   - 起草者不产出配方字段，条款先由 withEmptyChecks 补成空绑定；
 *   - manual 条款不得绑定自动检查配方（契约原文：「manual 条款为 null」，v1.1 写作空数组）；
 *   - checkIds 按绑定表给出的顺序写入；卡片不写可选投影 checkId（总负责人裁定 7），
 *     可见性只留在绑定记录里，由宿主按 visibleToWorker 过滤展示与派工；
 *   - 绑定表里多出来的条款号忽略——改版可能让条款退役，绑定表不必同步裁剪；
 *   - recipeId 与 verifierVersion 必须是非空字符串。
 */

import type { Clause } from "./goal-card.js";

/** 起草者产出的条款：不含配方字段，配方由 A 在装配期补。 */
export type DraftClause = Omit<Clause, "checkIds" | "checkId">;

export type RecipeBinding = {
  recipeId: string;
  verifierVersion: string;
  visibleToWorker: boolean;
};

export type CheckBindings = Readonly<Record<string, readonly RecipeBinding[]>>;

/** v1.1 的 RecipeBindingRef（远端 contracts/index.ts:15-20），供宿主与 D 交接。 */
export type RecipeBindingRef = RecipeBinding & { clauseId: string };

export function withEmptyChecks(clauses: readonly DraftClause[]): Clause[] {
  return clauses.map((clause) => ({ ...clause, checkIds: [] }));
}

export function bindCheckIds(clauses: readonly Clause[], bindings: CheckBindings): Clause[] {
  return clauses.map((clause) => {
    const list = bindings[clause.clauseId];
    if (list === undefined) return clause;
    if (clause.kind === "manual") {
      const ids = list.map((b) => b.recipeId).join("、");
      throw new Error(`manual 条款不得绑定自动检查配方：${clause.clauseId} → ${ids}`);
    }
    for (const binding of list) {
      if (binding.recipeId.trim() === "") {
        throw new Error(`检查配方 ID 不得为空：${clause.clauseId}`);
      }
      if (binding.verifierVersion.trim() === "") {
        throw new Error(`配方版本不得为空：${clause.clauseId} → ${binding.recipeId}`);
      }
    }
    return { ...clause, checkIds: list.map((binding) => binding.recipeId) };
  });
}

/** 把绑定表摊平成 v1.1 的 RecipeBindingRef 列表，顺序跟绑定表一致。 */
export function toRecipeBindingRefs(bindings: CheckBindings): RecipeBindingRef[] {
  const refs: RecipeBindingRef[] = [];
  for (const clauseId of Object.keys(bindings)) {
    const list = bindings[clauseId];
    if (list === undefined) continue;
    for (const binding of list) {
      refs.push({
        clauseId,
        recipeId: binding.recipeId,
        verifierVersion: binding.verifierVersion,
        visibleToWorker: binding.visibleToWorker,
      });
    }
  }
  return refs;
}
