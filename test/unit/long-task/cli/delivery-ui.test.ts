import assert from "node:assert/strict";
import { test } from "node:test";
import { CSV_DEMO_V1 as csv, type ClauseCheckResult } from "../../../../src/long-task/contracts/index.js";
import { projectDelivery, renderDelivery } from "../../../../src/long-task/cli/index.js";

const goal = { goalId: csv.goalId, goalVersion: 1 };
const tree = "a".repeat(40);
const results: ClauseCheckResult[] = Object.entries(csv.recipes).flatMap(([clauseId, ids]) =>
  ids.map(recipeId => ({ clauseId, recipeId, status: "pass" as const, summary: "private log" })));
const checkReceipt = { checkRunId: "ck_1", attemptId: "merge-1", phase: "pre-merge-main",
  checkedHeadOrCandidate: tree, allPassed: true, results };
const snapshot = { ...goal, checkRunId: "ck_1", preMergedTreeId: tree,
  trialArtifacts: [{ clauseId: "C4", exportedPath: "sample.csv", byteLength: 10 }] };
const evidence = { ...goal, snapshot, checkReceipt };
const sample = { byteLength: 10, sha256: "b".repeat(64) };
const trial = { ...goal, checkRunId: snapshot.checkRunId, preMergedTreeId: tree, sampleSha256: sample.sha256,
  manualResults: [{ clauseId: "C4", outcome: "pass" }] };

test("same tree and all recipes, separate file-bound trial, no merge implication", () => {
  const view = renderDelivery(projectDelivery(evidence, { sample, trial }));
  assert.match(view, /预合并检查通过/);
  assert.match(view, /C4.*通过/);
  assert.match(view, /sample.csv/);
  assert.doesNotMatch(view, /private log|keep-hidden|已合入|可收货/);
  assert.match(renderDelivery(projectDelivery(evidence, { sample })), /C4.*待验/);
  assert.match(renderDelivery(projectDelivery(evidence, { sample, trial: { ...trial,
    manualResults: [{ clauseId: "C4", outcome: "fail" }] } })), /C4.*不对/);
});

test("retains the archive provenance while keeping the original snapshot's untried state", () => {
  const text = renderDelivery(projectDelivery({ ...evidence, manualC4: "untried" }, {
    sample, trial: { ...trial, recordedAtSource: "archive.md#c4", sourceStatement: "C4 通过" }
  }));
  assert.match(text, /C4.*通过/);
  assert.match(text, /原始快照采集时尚未试用/);
  assert.match(text, /答复归档.*archive\.md#c4/);
});

test("never carry trial across a version, tree, file or duplicate result", () => {
  for (const change of [{ goalVersion: 2 }, { preMergedTreeId: "old" }, { sampleSha256: "old" },
    { manualResults: [...trial.manualResults, ...trial.manualResults] }, { decision: "accept-merge" }]) {
    const text = renderDelivery(projectDelivery(evidence, { sample, trial: { ...trial, ...change } }));
    assert.match(text, /C4.*待验/);
    assert.doesNotMatch(text, /C4.*通过/);
  }
  assert.doesNotMatch(renderDelivery(projectDelivery(evidence, { trial })), /C4.*通过|sample\.csv/);
});

test("missing or mismatched check and malformed outcomes stay unknown, distinct from untried", () => {
  for (const change of [{ checkRunId: undefined }, { checkRunId: "another" }, { goalId: "other" },
    { manualResults: [{ clauseId: "C4", outcome: "passed" }] }]) {
    const text = renderDelivery(projectDelivery(evidence, { sample, trial: { ...trial, ...change } }));
    assert.match(text, /C4.*结果未知，待核对/);
    assert.doesNotMatch(text, /C4.*通过/);
  }
  const untried = { ...trial, manualResults: [{ clauseId: "C4", outcome: "untried" }] };
  assert.match(renderDelivery(projectDelivery(evidence, { sample, trial: untried })), /C4.*没试/);
  assert.match(renderDelivery(projectDelivery(evidence, { trial })), /试用文件.*无法核对/);
});

test("a missing, conflicting, stale or candidate receipt cannot clear delivery", () => {
  for (const change of [{ results: results.slice(0, 3) }, { results: [...results, results[0]] },
    { results: results.map((r, i) => i === 3 ? { ...r, status: "fail" } : r) },
    { phase: "async-full" }, { phase: "pre-apply" }, { checkRunId: "other" },
    { checkedHeadOrCandidate: "other" }, { allPassed: false }]) {
    const text = renderDelivery(projectDelivery({ ...evidence, checkReceipt: { ...checkReceipt, ...change } }, { sample, trial }));
    assert.doesNotMatch(text, /预合并检查通过/);
  }
  for (const changed of [{ goalVersion: 2 }, { preMergedTreeId: "wrong" }]) {
    const text = renderDelivery(projectDelivery({ ...evidence, snapshot: { ...snapshot, ...changed } }, { sample, trial }));
    assert.doesNotMatch(text, /预合并检查通过|C4.*通过|sample\.csv/);
  }
});

test("C3 failures and C2 unavailable remain visible despite a green summary", () => {
  const bad = results.map((r, i) => i === 3 ? { ...r, status: "fail" } : i === 1 ? { ...r, status: "unavailable" } : r);
  const text = renderDelivery(projectDelivery({ ...evidence, checkReceipt: { ...checkReceipt, results: bad } }));
  assert.match(text, /C3.*未通过/);
  assert.match(text, /C2.*不可用/);
  assert.match(text, /汇总.*不一致/);
});

test("stale or contradictory evidence cannot display individual passes for this tree", () => {
  const item = { ...goal, itemId: "W2", status: "integrated", integratedCommit: "head" };
  const conflict = { items: [item], runResult: { status: "integrated", item: { ...item, integratedCommit: "different" } } };
  const incompatible = { items: [item], runResult: { status: "refused", item } };
  for (const change of [{ mainHead: "advanced" }, { goalHead: "changed" }, { checkReceipt: { ...checkReceipt, goalVersion: 2 } },
    conflict, incompatible,
    { checkReceipt: { ...checkReceipt, checkedHeadOrCandidate: "other" } }, { checkReceipt: { ...checkReceipt, allPassed: false } },
    { checkReceipt: { ...checkReceipt, phase: "unrecognized" } }, { snapshot: { ...snapshot, checkRunId: "other" } }]) {
    const text = renderDelivery(projectDelivery({ ...evidence, ...change }, { sample, trial }));
    assert.doesNotMatch(text, /C[123].*通过|预合并检查通过/);
    assert.match(text, /C1.*不适用/);
  }
});

test("pre-apply uses the selected work item only, without narrowing pre-merge coverage", () => {
  const item = { ...goal, itemId: "W1", status: "integrated", clauseIds: ["C1", "C3"] };
  const selected = { ...evidence, itemId: item.itemId, items: [item] };
  const subset = { ...checkReceipt, results: results.filter(row => row.clauseId !== "C2") };
  const text = renderDelivery(projectDelivery({ ...selected, checkReceipt: { ...subset, phase: "pre-apply" } }));
  assert.match(text, /C3.*通过/);
  assert.doesNotMatch(text, /汇总不一致|C2.*缺少/);
  const full = renderDelivery(projectDelivery({ ...selected, checkReceipt: subset }));
  assert.match(full, /C2.*缺少/);
  assert.doesNotMatch(full, /预合并检查通过/);
});

test("an explicit scheduler check refusal is distinct from a missing write", () => {
  const item = { ...goal, itemId: "W2", status: "blocked", lastFailureClass: "check-refused",
    blockedReason: "C3\n\u001b[31m暂停\u202e" };
  const text = renderDelivery(projectDelivery({ ...goal, items: [item], runResult: { status: "refused", item } }));
  assert.match(text, /W2.*阻塞/);
  assert.match(text, /未发起工地写入/);
  assert.doesNotMatch(text, /写入被拒绝|\u202e|C3\n/);
  assert.ok(!text.includes("\u001b"));
});
