/**
 * DraftResult 三支的构造与校验，以及问话的机械约束。
 *
 * 重点不是「能不能构造出来」，而是「构造不出自相矛盾的东西」：
 * 成功却带空卡片、用户需要补话却带着草案状态、内部错误却写着「漏了哪一句」——这些都应当抛错。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { projectGoal } from "../../../../src/long-task/goal/goal-projection.js";
import {
  assertDraftResult,
  delivered,
  internalFault,
  needsUserInput,
  sanitizeAskUser,
  withAsk,
} from "../../../../src/long-task/goal/goal-delivery.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const load = (name: string): Envelope =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", `${name}.json`), "utf8")) as Envelope;

const normal = load("goal-normal");

const draftProjection = (status: "草案" | "待回答问题" = "草案") =>
  projectGoal({
    goalId: normal.card.goalId,
    version: normal.card.version,
    clauseIds: normal.card.clauses.map((c) => c.clauseId),
    status,
  });

const rejectedProjection = (reasons: ("漏了哪一句" | "预算冲突" | "A 内部错误")[]) =>
  projectGoal({
    goalId: normal.card.goalId,
    version: normal.card.version,
    clauseIds: normal.card.clauses.map((c) => c.clauseId),
    status: "被拒",
    rejectReasons: reasons,
  });

/** 内部错误专用的空投影：条款清单一律为空。 */
const internalProjection = () =>
  projectGoal({
    goalId: normal.card.goalId,
    version: normal.card.version,
    clauseIds: [],
    status: "被拒",
    rejectReasons: ["A 内部错误"],
  });

const oneQuote = { quote: "空数据的时候只输出表头。", offset: 12 };

// ---------- T9 DraftResult ----------

test("成功那一支：goalHash 等于按卡片重算的值", () => {
  const r = delivered(normal.card, draftProjection());
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.goalHash, computeGoalHash(normal.card));
});

test("fault 取表外值即抛错", () => {
  assert.throws(() => assertDraftResult({ ok: false, fault: "随便写的", detail: "x" }), /未知 fault/);
});

test("用户需要补话：投影状态不是被拒、或原因里没有「漏了哪一句」，都抛错", () => {
  assert.throws(
    () => needsUserInput([oneQuote], 1, draftProjection()),
    /投影状态必须为「被拒」/,
  );
  assert.throws(
    () => needsUserInput([oneQuote], 1, rejectedProjection(["预算冲突"])),
    /必须含「漏了哪一句」/,
  );
});

test("内部错误那一支：带投影，状态被拒、原因是「A 内部错误」，不含「漏了哪一句」", () => {
  const r = internalFault("起草者连续两次编造引用", internalProjection());
  assert.equal(r.ok, false);
  assert.equal(r.projection.status, "被拒");
  assert.deepEqual(r.projection.rejectReasons, ["A 内部错误"]);
  assert.deepEqual(r.projection.clauseIds, []);
});

test("内部错误却把原因写成「漏了哪一句」，抛错", () => {
  assert.throws(
    () => internalFault("起草失败", rejectedProjection(["漏了哪一句", "A 内部错误"])),
    /不得含「漏了哪一句」/,
  );
});

test("内部错误却带草案状态的投影，抛错", () => {
  assert.throws(() => internalFault("起草失败", draftProjection()), /投影状态必须为「被拒」/);
});

test("成功那一支：uncoveredQuotes 与 attempts 都不存在", () => {
  const r = delivered(normal.card, draftProjection());
  assert.equal("uncoveredQuotes" in r, false);
  assert.equal("attempts" in r, false);
});

test("投影里的待问问题必须是带编号的对象，纯字符串会被拒", () => {
  const good = draftProjection();
  const bad = { ...good, openQuestions: ["导出要不要带筛选条件？"] } as unknown;
  assert.throws(
    () => assertDraftResult({ ok: true, card: normal.card, goalHash: computeGoalHash(normal.card), projection: bad }),
    /openQuestions\[0\] 须为对象/,
  );
});

// ---------- T11 问话约束 ----------

test("以问号结尾的问话被保留", () => {
  assert.equal(sanitizeAskUser("这句话要在哪里生效？"), "这句话要在哪里生效？");
  assert.equal(sanitizeAskUser("Which page?  "), "Which page?");
});

test("不以问号结尾的陈述句被丢弃", () => {
  assert.equal(sanitizeAskUser("这句话指的是导出页面的绿色标记。"), undefined);
});

test("空字符串与全空白被丢弃", () => {
  assert.equal(sanitizeAskUser(""), undefined);
  assert.equal(sanitizeAskUser("   \n\t "), undefined);
  assert.equal(sanitizeAskUser(undefined), undefined);
});

test("超过 80 字被丢弃", () => {
  assert.equal(sanitizeAskUser("啊".repeat(80) + "？"), undefined);
  assert.equal(sanitizeAskUser("啊".repeat(79) + "？"), "啊".repeat(79) + "？");
});

test("问话被丢弃时，原句与位置仍在", () => {
  const q = withAsk("空数据的时候只输出表头。", 12, "这是一句陈述，不是问句。");
  assert.equal(q.quote, "空数据的时候只输出表头。");
  assert.equal(q.offset, 12);
  assert.equal("askUser" in q, false);
});
