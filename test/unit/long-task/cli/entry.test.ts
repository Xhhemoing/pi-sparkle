import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryCommand, projectDelivery, renderDelivery, renderProgress } from "../../../../src/long-task/cli/index.js";
import { goalApplyIdempotencyKey } from "../../../../src/long-task/scheduler/index.js";

test("the owner can call the E reader without registering a command or exiting the host", async () => {
  const stdout: string[] = [], stderr: string[] = [];
  const io = { stdout: (text: string) => stdout.push(text), stderr: (text: string) => stderr.push(text) };
  const previous = process.exitCode;
  assert.equal(await deliveryCommand(["--help"], io), 0);
  assert.match(stdout[0]!, /src\/long-task\/cli\/standalone\.ts/);
  assert.equal(await deliveryCommand(["--accept-merge"], io), 2);
  assert.equal(await deliveryCommand(["--evidence", "missing-export.json"], io), 1);
  assert.equal(stdout.length, 1);
  assert.equal(stderr.length, 2);
  assert.match(stderr[1]!, /结果未知，待核对/);
  assert.equal(process.exitCode, previous);
  const view = projectDelivery({ goalId: "example", goalVersion: 1, runResult: { status: "budget-exhausted" } });
  assert.equal(renderProgress(view), "example v1 · 可用预算不足");
  assert.match(renderDelivery(view), /收货已禁用/);
});

test("a legacy call cannot bypass v1.1 key, action or work-item checks", () => {
  const ids = { goalId: "csv-export", goalVersion: 1, itemId: "W2", attemptId: "lin-w2:1" };
  const idempotencyKey = goalApplyIdempotencyKey(ids.goalId, 1, ids.itemId, ids.attemptId);
  const receipt = { actionId: "apply-1", idempotencyKey, checkRunId: "ck2", candidateWriteActionId: "candidate-1",
    targetKind: "goal-branch", targetRef: "refs/heads/goal/csv-export", status: "applied", previousHead: "old", newHead: "new" };
  const applyCall = { actionId: "apply-1", attemptId: ids.attemptId, candidateBaseHead: "old", candidatePath: "x", checkRunId: "ck2" };
  const input = { ...ids, applyCall, before: "old", after: "new", applyReceipt: receipt,
    checkReceipt: { phase: "pre-apply", checkRunId: "ck2", attemptId: ids.attemptId, checkedHeadOrCandidate: "x",
      allPassed: true, results: [{ clauseId: "C2", recipeId: "check-c2-empty", status: "pass" }] } };
  assert.match(renderProgress(projectDelivery(input)), /已写入工地分支/);
  const request = { ...ids, idempotencyKey, actionId: receipt.actionId, targetRef: receipt.targetRef,
    candidateWriteActionId: receipt.candidateWriteActionId, candidateBaseHead: "old", candidatePath: "x", checkReceipt: input.checkReceipt };
  assert.match(renderProgress(projectDelivery({ ...input, applyCall: request })), /已写入工地分支/);
  for (const change of [{ applyReceipt: { ...receipt, idempotencyKey: "wrong" } },
    { applyCall: { ...request, checkReceipt: { ...input.checkReceipt, allPassed: false } } },
    { applyReceipt: { ...receipt, idempotencyKey: undefined } },
    { previousHead: "different" }, { actionId: "other" },
    { applyReceipt: { ...receipt, checkRunId: undefined } }, { applyCall: { ...applyCall, idempotencyKey: "wrong" } },
    { applyCall: { ...applyCall, candidateWriteActionId: "other" } }, { applyCall: { ...applyCall, targetRef: "refs/heads/main" } },
    { runResult: { status: "refused", item: { ...ids, status: "blocked", lastFailureClass: "apply-refused" } } },
    { items: [{ ...ids, status: "integrated", integratedCommit: "another" }] }]) {
    const view = projectDelivery({ ...input, ...change });
    assert.match(renderProgress(view), /结果未知，待核对/);
    assert.doesNotMatch(renderDelivery(view), /已写入工地分支|已集成到工地|已合入/);
  }
});
