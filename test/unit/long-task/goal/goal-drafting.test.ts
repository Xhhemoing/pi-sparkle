/**
 * 起草与改版的编排。
 *
 * 假起草者按调用次数返回不同结果，把「重试几次、什么时候放弃、失败怎么分流」
 * 每条分支都跑到。真实起草要接模型，不在本轮，所以这里验的是编排，不是起草质量。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { decideApproval } from "../../../../src/long-task/goal/goal-approval.js";
import type { ApprovalRecord } from "../../../../src/long-task/goal/goal-approval.js";
import {
  createGoalService,
  draftGoal,
  makeGoalId,
  nextGoalId,
  reviseGoal,
} from "../../../../src/long-task/goal/goal-drafting.js";
import type { DraftAttempt, Drafter, GoalHead } from "../../../../src/long-task/goal/goal-drafting.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const load = (name: string): Envelope =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", `${name}.json`), "utf8")) as Envelope;

const normal = load("goal-normal");
const missing = load("goal-missing-sentence");
const revised = load("goal-revised");

const prompt = normal.card.userPrompt;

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

const missingAttempt = (): DraftAttempt => ({
  clauses: structuredClone(missing.card.clauses),
  nonGoals: [...missing.card.nonGoals],
});

/** 五句全覆盖，另外塞一条引用原话里不存在的条款——只有孤儿引用，没有漏句。 */
const orphanAttempt = (): DraftAttempt => ({
  clauses: [
    ...structuredClone(normal.card.clauses),
    {
      clauseId: "C6",
      sourceQuote: "增加导出 PDF 的功能",
      kind: "new",
      description: "导出时可选 PDF 格式。",
      ownerItemId: "W1",
    },
  ],
  nonGoals: [...normal.card.nonGoals],
});

const reviseAttempt = (): DraftAttempt => ({
  clauses: structuredClone(revised.card.clauses),
  nonGoals: [...revised.card.nonGoals],
  retired: [{ clauseId: "C5", reason: "用户改口：导出前不再需要确认框" }],
});

// ---------- T8 编号 ----------

test("同一份原话生成两次，编号相同", () => {
  assert.equal(makeGoalId(prompt), makeGoalId(prompt));
});

test("原话改动一个字，编号不同", () => {
  assert.notEqual(makeGoalId(prompt), makeGoalId(prompt + "吧"));
});

test("编号格式为 goal-加八位十六进制", () => {
  assert.match(makeGoalId(prompt), /^goal-[0-9a-f]{8}$/);
});

test("改版沿用上一版编号，而不是按新原话重算", () => {
  assert.equal(nextGoalId(normal.card), normal.card.goalId);
  // 新原话若按首版规则重算会得到另一个号，证明「沿用」是有意的选择。
  assert.notEqual(makeGoalId(revised.card.userPrompt), normal.card.goalId);
});

// ---------- T10 起草编排 ----------

test("一次就合格：起草者只被调用一次，返回成功那一支", () => {
  let calls = 0;
  const drafter: Drafter = () => {
    calls += 1;
    return goodAttempt();
  };
  const r = draftGoal(prompt, drafter, { head });
  assert.equal(r.ok, true);
  assert.equal(calls, 1);
  if (r.ok) {
    assert.equal(r.card.version, 1);
    assert.equal(r.projection.status, "草案");
  }
});

test("前两次漏句、第三次合格：返回成功那一支", () => {
  let calls = 0;
  const drafter: Drafter = () => {
    calls += 1;
    return calls <= 2 ? missingAttempt() : goodAttempt();
  };
  const r = draftGoal(prompt, drafter, { head, maxAttempts: 3 });
  assert.equal(r.ok, true);
  assert.equal(calls, 3);
});

test("每次都漏同一句：返回用户需要补话，清单正是那一句", () => {
  let calls = 0;
  const r = draftGoal(
    prompt,
    () => {
      calls += 1;
      return missingAttempt();
    },
    { head },
  );
  assert.equal(r.ok, false);
  assert.equal(calls, 2);
  assert.ok(!r.ok && r.fault === "用户需要补话");
  if (!r.ok && r.fault === "用户需要补话") {
    assert.equal(r.uncoveredQuotes.length, 1);
    assert.equal(r.uncoveredQuotes[0]!.quote, "空数据的时候只输出表头。");
    assert.equal(r.attempts, 2);
    assert.equal(r.projection.status, "被拒");
    assert.deepEqual(r.projection.rejectReasons, ["漏了哪一句"]);
  }
});

test("每次都编孤儿引用：返回内部错误，且不把内部错误当成用户提示", () => {
  const r = draftGoal(prompt, () => orphanAttempt(), { head });
  assert.equal(r.ok, false);
  assert.ok(!r.ok && r.fault === "A 内部错误");
  if (!r.ok && r.fault === "A 内部错误") {
    assert.match(r.detail, /孤儿引用/);
    assert.deepEqual(r.projection.rejectReasons, ["A 内部错误"]);
    assert.equal(r.projection.status, "被拒");
    assert.deepEqual(r.projection.clauseIds, []);
  }
  assert.equal("uncoveredQuotes" in r, false);
});

test("起草者的调用次数不超过上限", () => {
  let calls = 0;
  draftGoal(
    prompt,
    () => {
      calls += 1;
      return missingAttempt();
    },
    { head, maxAttempts: 3 },
  );
  assert.equal(calls, 3);
});

test("失败的两支都不含卡片与指纹", () => {
  const failUser = draftGoal(prompt, () => missingAttempt(), { head });
  const failInternal = draftGoal(prompt, () => orphanAttempt(), { head });
  for (const r of [failUser, failInternal]) {
    assert.equal(r.ok, false);
    assert.equal("card" in r, false);
    assert.equal("goalHash" in r, false);
  }
});

test("失败不占版本号：先失败再成功，仍是第一版", () => {
  const fail = draftGoal(prompt, () => missingAttempt(), { head });
  const ok = draftGoal(prompt, () => goodAttempt(), { head });
  assert.equal(fail.ok, false);
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.card.version, 1);
    assert.equal(ok.card.goalId, makeGoalId(prompt));
  }
});

// ---------- T12 改版编排 ----------

const doRevise = () =>
  reviseGoal(normal.card, revised.card.userPrompt, reviseAttempt, { head });

test("改版：版本号从 1 变 2，编号不变", () => {
  const r = doRevise();
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.card.version, 2);
    assert.equal(r.card.goalId, normal.card.goalId);
  }
});

test("改版：只作废 C2，C1、C3、C4 继续有效", () => {
  const r = doRevise();
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.invalidated.map((i) => i.clauseId), ["C2"]);
    assert.deepEqual(r.invalidated[0]!.fields.sort(), ["description", "sourceQuote"]);
    assert.deepEqual(r.unchanged, ["C1", "C3", "C4"]);
  }
});

test("改版：C5 退役留墓碑，新版不再出现 C5", () => {
  const r = doRevise();
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.deepEqual(r.tombstones.map((t) => t.clauseId), ["C5"]);
    assert.equal(r.tombstones[0]!.retiredInVersion, 2);
    assert.equal(r.tombstones[0]!.reason, "用户改口：导出前不再需要确认框");
    assert.ok(!r.card.clauses.some((c) => c.clauseId === "C5"));
    assert.deepEqual(r.retiredIds, ["C5"]);
  }
});

test("改版：拿第一版的批准去批第二版，指纹不匹配被拒", () => {
  const r = doRevise();
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const record: ApprovalRecord = {
    goalId: normal.card.goalId,
    version: normal.card.version,
    goalHash: computeGoalHash(normal.card),
    entryPointId: "cli",
    approvedAtUtc: "2026-11-30T10:00:00Z",
    approverId: "u-1042",
  };
  const d = decideApproval({
    source: "trusted-host-ui",
    record,
    expected: { goalId: r.card.goalId, version: r.card.version, goalHash: r.goalHash },
  });
  assert.equal(d.accepted, false);
  if (!d.accepted) assert.equal(d.reason, "指纹不匹配");
});

test("改版漏句：返回用户需要补话，不产生第二版", () => {
  const broken = reviseAttempt();
  broken.clauses = broken.clauses.filter((c) => c.clauseId !== "C3");
  const r = reviseGoal(normal.card, revised.card.userPrompt, () => broken, { head });
  assert.equal(r.ok, false);
  if (!r.ok && r.fault === "用户需要补话") {
    assert.equal(r.uncoveredQuotes.length, 1);
    assert.equal(r.uncoveredQuotes[0]!.quote, "原来的 6 列顺序不要动。");
  }
  assert.equal("card" in r, false);
});

// ---------- 门面：E 只传它该传的 ----------

test("门面：起草只收原话一个字符串，其余由 A 装配时带入", () => {
  const svc = createGoalService({ drafter: () => goodAttempt(), head });
  const r = svc.draft(prompt);
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.card.goalId, makeGoalId(prompt));
    assert.equal(r.goalHash, computeGoalHash(r.card));
  }
});

test("门面：连续改版时退役编号不回落", () => {
  const svc = createGoalService({ drafter: reviseAttempt, head });
  const r1 = svc.revise(normal.card, revised.card.userPrompt);
  assert.ok(r1.ok);
  if (!r1.ok) return;
  assert.deepEqual(r1.retiredIds, ["C5"]);

  const r2 = svc.revise(r1.card, revised.card.userPrompt);
  assert.ok(r2.ok);
  if (!r2.ok) return;
  assert.equal(r2.card.version, 3);
  assert.deepEqual(r2.retiredIds, ["C5"]);
});
