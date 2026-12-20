/**
 * 配方绑定：只认装配时传入的绑定表，不调用 D、不读配方本体。
 * 绑定记录按 v1.1 的 RecipeBindingRef 形状带 verifierVersion 与 visibleToWorker。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { bindCheckIds, toRecipeBindingRefs, withEmptyChecks } from "../../../../src/long-task/goal/check-bindings.js";
import type { CheckBindings, DraftClause } from "../../../../src/long-task/goal/check-bindings.js";
import { createGoalService, draftGoal } from "../../../../src/long-task/goal/goal-drafting.js";
import type { DraftAttempt, GoalHead } from "../../../../src/long-task/goal/goal-drafting.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const normal = JSON.parse(
  readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", "goal-normal.json"), "utf8"),
) as Envelope;

const head: GoalHead = {
  repoPath: normal.card.repoPath,
  goalBranch: normal.card.goalBranch,
  autoIntegrateInGoalBranch: normal.card.autoIntegrateInGoalBranch,
  budgetMicros: normal.card.budgetMicros,
  deadlineUtc: normal.card.deadlineUtc,
};

const goodAttempt = (): DraftAttempt => ({
  clauses: structuredClone(normal.card.clauses),
  nonGoals: [...normal.card.nonGoals],
});

/** 对照 C 的 CSV_DEMO_CHECK_RECIPES（src/long-task/worker/csv-fake-worker.ts:34-76）。 */
const v11 = JSON.parse(
  readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", "check-bindings-csv-v11.json"), "utf8"),
) as CheckBindings;

const bound = (bindings: CheckBindings = v11) =>
  bindCheckIds(withEmptyChecks(normal.card.clauses), bindings);

test("v1.1 绑定表：三条条款四个配方，隐藏配方在表里且不对工可见", () => {
  assert.deepEqual(Object.keys(v11).sort(), ["C1", "C2", "C3"]);
  assert.equal(v11["C3"]!.length, 2);
  const hidden = v11["C3"]!.find((b) => b.recipeId === "check-c3-keep-hidden");
  assert.ok(hidden);
  assert.equal(hidden.visibleToWorker, false);
});

test("绑定：C1 至 C3 写入 checkIds，C3 两个 ID，C4 manual 保持空数组", () => {
  const byId = new Map(bound().map((c) => [c.clauseId, c] as const));
  assert.deepEqual(byId.get("C1")!.checkIds, ["check-c1-header"]);
  assert.deepEqual(byId.get("C2")!.checkIds, ["check-c2-empty"]);
  assert.deepEqual(byId.get("C3")!.checkIds, ["check-c3-keep-columns", "check-c3-keep-hidden"]);
  assert.deepEqual(byId.get("C4")!.checkIds, []);
});

test("绑定：卡片不写可选投影 checkId", () => {
  assert.ok(bound().every((c) => !("checkId" in c)));
});

test("绑定：全部配方都不对工可见时 checkIds 照常写入，可见性只留在绑定记录里", () => {
  const hiddenOnly: CheckBindings = {
    C1: [{ recipeId: "check-c1-hidden", verifierVersion: "1.0.0", visibleToWorker: false }],
  };
  const c1 = bound(hiddenOnly).find((c) => c.clauseId === "C1")!;
  assert.deepEqual(c1.checkIds, ["check-c1-hidden"]);
  assert.equal("checkId" in c1, false);
});

test("绑定：manual 条款被绑定即报错", () => {
  assert.throws(
    () => bound({ C4: [{ recipeId: "check-c4-auto", verifierVersion: "1.0.0", visibleToWorker: true }] }),
    /manual/,
  );
});

test("绑定：空配方 ID 报错", () => {
  assert.throws(
    () => bound({ C1: [{ recipeId: "   ", verifierVersion: "1.0.0", visibleToWorker: true }] }),
    /不得为空/,
  );
});

test("绑定：空配方版本报错", () => {
  assert.throws(
    () => bound({ C1: [{ recipeId: "check-c1-header", verifierVersion: " ", visibleToWorker: true }] }),
    /版本不得为空/,
  );
});

test("绑定：表里多出的条款号被忽略", () => {
  const clauses = withEmptyChecks(normal.card.clauses);
  const extra: CheckBindings = {
    C99: [{ recipeId: "check-c99", verifierVersion: "1.0.0", visibleToWorker: true }],
  };
  assert.deepEqual(bindCheckIds(clauses, extra), clauses);
});

test("withEmptyChecks：起草者产出的条款补成空绑定", () => {
  const draft: DraftClause[] = [
    {
      clauseId: "C1",
      sourceQuote: "给订单 CSV 导出加上中英文表头",
      kind: "new",
      description: "有数据时首行输出指定表头。",
      ownerItemId: "W1",
    },
  ];
  const clauses = withEmptyChecks(draft);
  assert.deepEqual(clauses[0]!.checkIds, []);
  assert.equal("checkId" in clauses[0]!, false);
});

test("起草：装配时带绑定表，卡片带 checkIds，指纹随之变化", () => {
  const plain = draftGoal(normal.card.userPrompt, () => goodAttempt(), { head });
  const withBindings = draftGoal(normal.card.userPrompt, () => goodAttempt(), {
    head,
    checkBindings: v11,
  });
  assert.ok(plain.ok);
  assert.ok(withBindings.ok);
  if (!plain.ok || !withBindings.ok) return;

  const c3 = withBindings.card.clauses.find((c) => c.clauseId === "C3")!;
  assert.deepEqual(c3.checkIds, ["check-c3-keep-columns", "check-c3-keep-hidden"]);
  assert.equal("checkId" in c3, false);
  assert.notEqual(withBindings.goalHash, plain.goalHash);
  assert.equal(withBindings.goalHash, computeGoalHash(withBindings.card));
});

test("门面：绑定表由装配带入，E 只传原话", () => {
  const svc = createGoalService({ drafter: () => goodAttempt(), head, checkBindings: v11 });
  const r = svc.draft(normal.card.userPrompt);
  assert.ok(r.ok);
  if (!r.ok) return;
  const c1 = r.card.clauses.find((c) => c.clauseId === "C1");
  assert.ok(c1);
  assert.deepEqual(c1.checkIds, ["check-c1-header"]);
});

test("toRecipeBindingRefs：摊平成 v1.1 的 RecipeBindingRef，四条且带 clauseId", () => {
  const refs = toRecipeBindingRefs(v11);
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
