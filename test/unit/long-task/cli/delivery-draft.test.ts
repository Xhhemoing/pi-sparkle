import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { canonicalizeStableJson } from "../../../../src/domain/canonical-json.js";
import { CSV_DEMO_V1 as csv, type GoalCard } from "../../../../src/long-task/contracts/index.js";
import { projectDelivery, renderDelivery } from "../../../../src/long-task/cli/index.js";
import { draftTrial } from "../../../../src/long-task/cli/delivery-draft.js";

const card: GoalCard = { goalId: csv.goalId, version: 1, goalBranch: csv.goalBranch, repoPath: "private-repo",
  userPrompt: "导出\n双语表头", nonGoals: ["不改金额格式"], autoIntegrateInGoalBranch: false,
  budgetMicros: 5_000_001, deadlineUtc: "2026-12-20T12:00:00Z",
  clauses: csv.clauseIds.map(clauseId => ({ clauseId, description: `标准${clauseId}`, sourceQuote: `原话${clauseId}`,
    ownerItemId: "delivery", kind: clauseId === "C4" ? "manual" : "new", checkIds: csv.recipes[clauseId] })) };
const ids = { goalId: card.goalId, goalVersion: card.version };
const sample = { byteLength: 20, sha256: "a".repeat(64) };
const snapshot = { ...ids, observedMainHead: "main1", observedGoalHead: "work1", preMergedTreeId: "tree1", checkRunId: "ck1",
  trialArtifacts: [{ clauseId: "C4", exportedPath: "sample.csv", byteLength: sample.byteLength }] };
const results = card.clauses.flatMap(c => c.checkIds.map(recipeId => ({ clauseId: c.clauseId, recipeId, status: "pass" })));
const checkReceipt = { checkRunId: "ck1", attemptId: "try", phase: "pre-merge-main", checkedHeadOrCandidate: "tree1", results, allPassed: true };
const view = (change = {}, bytes = sample) => projectDelivery({ ...ids, goal: card, snapshot, checkReceipt, ...change }, { sample: bytes });
const answer = { clauseId: "C4", outcome: "pass", note: "中文正常" };
const opened = view();

test("delivery checks supplied card hashes and holds the full card across all three draft decisions", () => {
  const goalHash = createHash("sha256").update(canonicalizeStableJson(card)).digest("hex");
  const consistent = view({ goalHash, snapshot: { ...snapshot, goalHash } });
  assert.ok(draftTrial(consistent, consistent, "accept-merge", [answer]));
  const other = { ...card, clauses: card.clauses.map(c => ({ ...c, checkId: c.checkIds[0] ?? null })) };
  for (const change of [{ goalHash, goal: other }, { goalHash, snapshot: { ...snapshot, goalHash: "wrong" } },
    { goalHash, goal: undefined }, { goalHash: null }, { goalHash, goal: { ...card, budgetMicros: 0 } }]) {
    const mixed = view(change);
    const text = renderDelivery(mixed);
    assert.match(text, /任务单指纹.*结果未知，待核对/);
    assert.doesNotMatch(text, /预合并检查通过|C[123].*通过|sample\.csv/);
    for (const choice of ["accept-merge", "request-rework", "abandon"]) {
      assert.equal(draftTrial(mixed, mixed, choice, [answer]), undefined);
    }
  }
  for (const choice of ["accept-merge", "request-rework", "abandon"]) {
    assert.equal(draftTrial(consistent, opened, choice, [answer]), undefined);
    assert.equal(draftTrial(consistent, view({ goalHash }), choice, [answer]), undefined);
    assert.equal(draftTrial(opened, view({ goal: other }), choice, [answer]), undefined);
  }
});

test("read-only delivery explains blockers and never drafts against unresolved write evidence", () => {
  assert.match(renderDelivery(opened), /收货已禁用.*C4.*待验/);
  const unavailable = results.map(row => row.clauseId === "C2" ? { ...row, status: "unavailable" } : row);
  const failed = view({ checkReceipt: { ...checkReceipt, allPassed: false, results: unavailable } });
  assert.match(renderDelivery(failed), /收货已禁用.*C2.*不可用/);
  assert.match(renderDelivery(view({ snapshot: { ...snapshot, observedMainHead: undefined } })), /收货已禁用.*分支基线/);
  for (const change of [{ applyReceipt: { status: "unknown" } }, { idempotencyKey: "unresolved" },
    { items: [], runResult: { status: "integrated", item: { ...ids, itemId: "W2", status: "integrated" } } }]) {
    const current = view(change);
    assert.match(renderDelivery(current), /收货已禁用.*结果未知，待核对/);
    for (const decision of ["accept-merge", "request-rework", "abandon"]) {
      assert.equal(draftTrial(current, current, decision, [answer]), undefined);
      assert.equal(draftTrial(opened, current, decision, [answer]), undefined);
    }
  }
});

test("GoalCard shows source, cost, scope and expert mode without implying approval", () => {
  const text = renderDelivery(opened);
  for (const term of ["导出 双语表头", "不改金额格式", "5.000001 USD", card.deadlineUtc, card.goalBranch, "专家模式", "原话C4", "标准C4"]) {
    assert.ok(text.includes(term), term);
  }
  assert.doesNotMatch(text, /private-repo|已批准|已合入/);
  const omitted = { ...card, clauses: card.clauses.filter(c => c.clauseId !== "C4") };
  assert.doesNotMatch(renderDelivery(view({ goal: omitted })), /预合并检查通过/);
});

test("trial draft preserves only contractual fields and requires an explicit pass for every manual check", () => {
  const decision = "accept-merge";
  assert.deepEqual(draftTrial(opened, view(), decision, [answer]), { ...ids, preMergedTreeId: "tree1", manualResults: [answer], decision });
  for (const bad of [[], [{ ...answer, outcome: "fail" }], [{ ...answer, outcome: "untried" }]]) {
    assert.equal(draftTrial(opened, view(), decision, bad), undefined);
  }
  const failed = view({ checkReceipt: { ...checkReceipt, results: [], allPassed: false } });
  assert.equal(draftTrial(failed, failed, decision, [answer]), undefined);
  for (const choice of ["request-rework", "abandon"]) {
    assert.deepEqual(draftTrial(failed, failed, choice, []), { ...ids, preMergedTreeId: "tree1", decision: choice,
      manualResults: [{ clauseId: "C4", outcome: "untried" }] });
    for (const bad of [[answer, answer], [{ ...answer, clauseId: "C1" }], [{ ...answer, clauseId: "other" }],
      [{ ...answer, outcome: "green" }], [{ ...answer, note: 1 }], [null], null]) {
      assert.equal(draftTrial(opened, opened, choice, bad), undefined);
    }
  }
  assert.equal(draftTrial(opened, opened, "merge", [answer]), undefined);
});

test("a draft cannot follow a replacement context, even with the same tree or file size", () => {
  for (const changed of [view({ goal: { ...card, budgetMicros: 1 } }), view({ snapshot: { ...snapshot, observedMainHead: "main2" } }),
    view({ snapshot: { ...snapshot, observedGoalHead: "work2" } }), view({ mainHead: "main2" }),
    view({ snapshot: { ...snapshot, preMergedTreeId: "tree2" }, checkReceipt: { ...checkReceipt, checkedHeadOrCandidate: "tree2" } }),
    view({ snapshot: { ...snapshot, checkRunId: "ck2" }, checkReceipt: { ...checkReceipt, checkRunId: "ck2" } }),
    view({ goalVersion: 2, goal: { ...card, version: 2 }, snapshot: { ...snapshot, goalVersion: 2 } }),
    view({}, { ...sample, sha256: "b".repeat(64) }), view({ snapshot: undefined })]) {
    for (const decision of ["accept-merge", "abandon", "request-rework"]) {
      assert.equal(draftTrial(opened, changed, decision, [answer]), undefined);
    }
  }
});

test("long source text retains its final constraint, and another manual clause cannot inherit the C4 answer", () => {
  const extra = { ...card.clauses[3]!, clauseId: "C5", sourceQuote: `${"长说明".repeat(120)}\u001b[0m\n末尾要求`, description: "逐项核对" };
  const several = view({ goal: { ...card, clauses: [...card.clauses, extra] } });
  const text = renderDelivery(several);
  assert.ok(text.includes("末尾要求"));
  assert.ok(!text.includes("\u001b"));
  assert.equal(draftTrial(several, several, "accept-merge", [answer]), undefined);
  const second = { clauseId: "C5", outcome: "pass" };
  assert.deepEqual(draftTrial(several, several, "accept-merge", [second, answer])?.manualResults, [answer, second]);
  assert.equal(draftTrial(opened, view({ goal: { ...card, repoPath: "different" } }), "accept-merge", [answer]), undefined);
  assert.equal(draftTrial(opened, view({ checkReceipt: { ...checkReceipt, attemptId: "other" } }), "accept-merge", [answer]), undefined);
});
