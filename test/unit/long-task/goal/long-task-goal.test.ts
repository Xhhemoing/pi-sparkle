/**
 * 交付报告承诺的六条测试，写成可执行用例。
 *
 * 这些用例都是「仅 fixture 验证」：本地纯函数跑通，不等于宿主链路已接通。
 * 第 2 条只验证判定本体，approveGoal 的宿主接入与落盘仍卡 P-03。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { validateGoalCard } from "../../../../src/long-task/goal/goal-card.js";
import type { Clause, GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { checkCoverage } from "../../../../src/long-task/goal/goal-draft.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { decideApproval } from "../../../../src/long-task/goal/goal-approval.js";
import type { ApprovalRecord, UntrustedSource } from "../../../../src/long-task/goal/goal-approval.js";
import { assertVersionBumped, diffClauses, findReusedIds } from "../../../../src/long-task/goal/clause-invalidation.js";

type Envelope = { card: GoalCard };
type ForgedEnvelope = { card: GoalCard; approval: { source: UntrustedSource; record: ApprovalRecord } };

const here = dirname(fileURLToPath(import.meta.url));
const load = <T>(name: string): T =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", `${name}.json`), "utf8")) as T;

const normal = load<Envelope>("goal-normal");
const missing = load<Envelope>("goal-missing-sentence");
const revised = load<Envelope>("goal-revised");
const forged = load<ForgedEnvelope>("goal-forged-approval");

test("承诺 1：漏一句拒绝生成，且指出漏了哪一句", () => {
  const r = checkCoverage(missing.card.userPrompt, {
    clauses: missing.card.clauses,
    nonGoals: missing.card.nonGoals,
  });
  assert.equal(r.covered, false);
  const holes = r.issues.filter((i) => i.type === "hole");
  assert.equal(holes.length, 1);
  if (holes[0]!.type === "hole") assert.equal(holes[0]!.sentence, "空数据的时候只输出表头。");
});

test("承诺 2：非真人来源拒绝批准，五种来源全拒、可信入口放行", () => {
  const hash = computeGoalHash(forged.card);
  const record: ApprovalRecord = { ...forged.approval.record, goalHash: hash };
  const expected = { goalId: forged.card.goalId, version: forged.card.version, goalHash: hash };

  const untrusted: UntrustedSource[] = [
    "chat-text",
    "web-or-external-file",
    "pipe",
    "model-output",
    "forged-ui-event",
  ];
  for (const source of untrusted) {
    const d = decideApproval({ source, record, expected });
    assert.equal(d.accepted, false, `来源 ${source} 应被拒`);
    if (!d.accepted) assert.equal(d.reason, "来源不可信");
  }

  const ok = decideApproval({ source: "trusted-host-ui", record, expected });
  assert.equal(ok.accepted, true);
});

test("承诺 3：改版递增版本号，只作废受影响条款，退役编号不复用", () => {
  assertVersionBumped(normal.card, revised.card);

  const diff = diffClauses(normal.card, revised.card);
  assert.deepEqual(diff.invalidated.map((i) => i.clauseId), ["C2"]);
  assert.deepEqual(diff.invalidated[0]!.fields.sort(), ["description", "sourceQuote"]);
  assert.deepEqual(diff.removed, ["C5"]);
  assert.deepEqual(diff.unchanged, ["C1", "C3", "C4"]);

  assert.deepEqual(findReusedIds(["C5"], revised.card), []);
});

test("零费用拦截①：删掉一条条款被覆盖检查拦下", () => {
  const withoutC3 = normal.card.clauses.filter((c) => c.clauseId !== "C3");
  const r = checkCoverage(normal.card.userPrompt, { clauses: withoutC3 });
  assert.equal(r.covered, false);
  assert.ok(r.issues.some((i) => i.type === "hole" && i.sentence.includes("6 列顺序")));
});

test("零费用拦截②：留一条没人负责的条款被结构校验拦下", () => {
  const broken = structuredClone(normal.card) as unknown as Record<string, unknown>;
  const clauses = broken["clauses"] as Record<string, unknown>[];
  clauses[1]!["ownerItemId"] = "";
  const issues = validateGoalCard(broken);
  assert.ok(issues.some((i) => i.path === "clauses[1].ownerItemId"));
});

test("零费用拦截③：加一个用户没要求的功能被覆盖检查拦下", () => {
  const extra: Clause = {
    clauseId: "C6",
    sourceQuote: "增加导出 PDF 的功能",
    kind: "new",
    description: "导出时可选 PDF 格式。",
    ownerItemId: "W1",
    checkIds: [],
  };
  const r = checkCoverage(normal.card.userPrompt, {
    clauses: [...normal.card.clauses, extra],
    nonGoals: normal.card.nonGoals,
  });
  assert.equal(r.covered, false);
  const orphan = r.issues.find((i) => i.type === "orphan-quote");
  assert.ok(orphan);
  if (orphan && orphan.type === "orphan-quote") assert.equal(orphan.clauseId, "C6");
});

test("承诺 3 补：只改配方绑定也判该条款失效", () => {
  const rebound = structuredClone(normal.card);
  rebound.clauses[0]!.checkIds = ["check-c1-header"];
  const diff = diffClauses(normal.card, rebound);
  assert.deepEqual(diff.invalidated.map((i) => i.clauseId), ["C1"]);
  assert.deepEqual(diff.invalidated[0]!.fields, ["checkIds"]);
});
