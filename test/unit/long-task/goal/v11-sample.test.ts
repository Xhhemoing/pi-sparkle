/**
 * v1.1 样例卡：过 A 的四道检查，并与 CSV_DEMO_V1 逐项对齐。
 *
 * CSV_DEMO_V1 直接从仓库契约导入（src/long-task/contracts/index.ts），不抄写；
 * 配方版本与可见性不在契约里，按 src/long-task/worker/csv-fake-worker.ts 第 34–76 行写字面量。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  assertGoalCard,
  validateClauseIdConvention,
  validateGoalCard,
  validateSchedulableCard,
} from "../../../../src/long-task/goal/goal-card.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { checkCoverage } from "../../../../src/long-task/goal/goal-draft.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { toRecipeBindingRefs } from "../../../../src/long-task/goal/check-bindings.js";
import type { CheckBindings } from "../../../../src/long-task/goal/check-bindings.js";
import { CSV_DEMO_V1, type GoalCard as ContractGoalCard } from "../../../../src/long-task/contracts/index.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const load = (name: string): unknown =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", `${name}.json`), "utf8"));

const card = (load("goal-shared-c1c4-v11") as Envelope).card;
const bindings = load("check-bindings-csv-v11") as CheckBindings;

test("v1.1 样例卡通过结构校验与编号约定", () => {
  assert.deepEqual(validateGoalCard(card), []);
  assert.deepEqual(validateClauseIdConvention(card), []);
  assert.equal(assertGoalCard(card), card);
});

test("v1.1 样例卡通过覆盖检查：原话每一句都有条款引用", () => {
  const r = checkCoverage(card.userPrompt, { clauses: card.clauses, nonGoals: card.nonGoals });
  assert.equal(r.covered, true);
  assert.deepEqual(r.issues, []);
});

test("v1.1 样例卡配方齐备，可交付给调度器", () => {
  assert.deepEqual(validateSchedulableCard(card), []);
});

test("v1.1 样例卡与远端 CSV_DEMO_V1 逐项一致", () => {
  assert.equal(card.goalId, CSV_DEMO_V1.goalId);
  assert.equal(card.version, CSV_DEMO_V1.goalVersion);
  assert.equal(card.goalBranch, CSV_DEMO_V1.goalBranch);
  assert.equal(card.budgetMicros, CSV_DEMO_V1.defaultBudgetMicros);
  assert.deepEqual(
    card.clauses.map((c) => c.clauseId),
    [...CSV_DEMO_V1.clauseIds],
  );
  for (const clause of card.clauses) {
    const expected = CSV_DEMO_V1.recipes[clause.clauseId as keyof typeof CSV_DEMO_V1.recipes];
    assert.deepEqual([...clause.checkIds], [...expected], `${clause.clauseId} 的配方表不一致`);
  }
});

test("v1.1 样例卡满足仓库契约类型：编译期赋值断言", () => {
  const contractCard: ContractGoalCard = card;
  assert.equal(contractCard.goalId, CSV_DEMO_V1.goalId);
  assert.deepEqual(
    contractCard.clauses.map((c) => c.clauseId),
    [...CSV_DEMO_V1.clauseIds],
  );
});

test("v1.1 样例卡不写可选投影 checkId，隐藏配方只留在 checkIds", () => {
  assert.ok(card.clauses.every((c) => !("checkId" in c)));
  const c3 = card.clauses.find((c) => c.clauseId === "C3")!;
  assert.ok(c3.checkIds.includes("check-c3-keep-hidden"));
});

test("v1.1 样例卡指纹稳定：同内容算两次相同", () => {
  assert.equal(computeGoalHash(card), computeGoalHash(structuredClone(card)));
});

test("绑定表摊平后与 C 的配方表一致（版本与可见性）", () => {
  const refs = toRecipeBindingRefs(bindings);
  assert.deepEqual(
    refs.map((r) => `${r.clauseId}:${r.recipeId}:${r.verifierVersion}:${r.visibleToWorker}`),
    [
      "C1:check-c1-header:1.0.0:true",
      "C2:check-c2-empty:1.0.0:true",
      "C3:check-c3-keep-columns:1.0.0:true",
      "C3:check-c3-keep-hidden:1.0.0:false",
    ],
  );
});
