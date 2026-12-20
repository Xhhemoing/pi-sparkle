import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ActionLedger } from "../../../src/development/action-ledger.js";
import { applyGoalCandidate, goalApplyIdempotencyKey, applyAudit, type ApplyBinding } from "../../../src/long-task/scheduler/apply-ledger.js";
import type { ApplyReceipt, CheckReceipt, GoalIntegratorPort } from "../../../src/long-task/contracts/index.js";
import { projectDelivery, renderDelivery, renderProgress } from "../../../src/long-task/cli/index.js";

for (const archive of [false, true]) test(`read real ActionLedger exports, archive=${archive}`, async t => {
  const root = await mkdtemp(join(tmpdir(), "sparkle-e-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledger = new ActionLedger(root, { completedCheckArchive: archive });
  const binding: ApplyBinding = { goalId: "csv-export", goalVersion: 1, itemId: "W1", attemptId: "a1", checkRunId: "ck1",
    targetKind: "goal-branch", targetRef: "refs/heads/goal/csv-export", previousHead: "old", sourceRepo: root,
    candidateSignature: "candidate", attemptOrdinal: 1, lineageId: "l1", retryAllowed: false };
  const key = goalApplyIdempotencyKey(binding.goalId, 1, "W1", "a1");
  const claim = await ledger.admit({ kind: "candidate-apply", idempotencyKey: key, input: binding }, () => true);
  const show = (actions: unknown) => renderDelivery(projectDelivery(binding, { ledger: { actions } }));
  assert.match(show(await ledger.list()), /进行中/);
  await ledger.complete(claim, { evidence: { summary: "Goal branch updated", references: ["ck1"] },
    result: { ...applyAudit(binding), newHead: "next" } });
  const actions = await ledger.list();
  assert.match(show(actions), /已写入工地分支/);
  assert.doesNotMatch(show(actions), /已合入|claim_v1/);
  const receipt = { actionId: claim.actionId, status: "applied", idempotencyKey: key, ...applyAudit(binding), newHead: "next" };
  const checked = { ...binding, applyReceipt: receipt, checkReceipt: { attemptId: "a1", checkRunId: "ck1", phase: "pre-apply",
    checkedHeadOrCandidate: "x", allPassed: true, results: [{ clauseId: "C1", status: "pass" }] } };
  const display = (change: object) => renderDelivery(projectDelivery({ ...checked, ...change }, { ledger: { actions } }));
  assert.match(display({}), /已写入工地分支/);
  assert.match(display({ ledger: { actions: [] } }), /结果未知，待核对/);
  assert.match(display({ ledger: { actions: structuredClone(actions) } }), /已写入工地分支/);
  const integrated = { ...binding, status: "integrated", integratedCommit: "next" };
  for (const change of [{ after: "other" }, { applyReceipt: { ...receipt, actionId: "different" } },
    { checkReceipt: { ...checked.checkReceipt, goalVersion: 2 } }, { checkReceipt: { ...checked.checkReceipt, itemId: "W2" } }]) {
    const input = { ...checked, runResult: { status: "integrated", item: integrated }, ...change };
    const mixed = projectDelivery(input, { ledger: { actions } });
    assert.match(renderProgress(mixed), /结果未知，待核对/);
    assert.doesNotMatch(renderDelivery(mixed), /已集成到工地|已写入工地分支/);
  }
  for (const conflict of [{ goalVersion: 2 }, { goalId: "foreign" }, { itemId: "W2" }, { attemptId: "old" }]) {
    assert.match(display({ applyReceipt: { ...receipt, ...conflict } }), /结果未知，待核对/);
  }
  assert.match(show([...actions, { ...actions[0], idempotencyKey: "other" }]), /结果未知，待核对/);
  for (const change of [{ before: "wrong" }, { targetKind: "main" }, { applyReceipt: { ...receipt, candidateWriteActionId: "foreign" } },
    { candidateSignature: "other" }, { runResult: { status: "integrated", item: { ...binding, integratedCommit: "wrong" } } }]) {
    assert.match(display(change), /结果未知，待核对/);
  }
  for (const altered of [[], [...actions, ...actions], [{ ...actions[0], state: "needs-reconciliation" }],
    [{ ...actions[0], resultCanonicalJson: "{}" }], [{ ...actions[0], idempotencyKey: "another" }]]) {
    assert.match(show(altered), /结果未知，待核对/);
  }
  assert.deepEqual(await ledger.list(), actions);
  const retry = { ...binding, attemptId: "a2", attemptOrdinal: 2 };
  const originalKey = goalApplyIdempotencyKey(binding.goalId, 1, "W1", "a2");
  const next = await ledger.admit({ kind: "candidate-apply", idempotencyKey: originalKey, input: retry }, () => true);
  const evidence = { summary: "test observation", references: ["ck1"] };
  const timedOut = await ledger.markUncertain(next, { evidence });
  const restarted = new ActionLedger(root, { completedCheckArchive: archive });
  const read = async () => renderDelivery(projectDelivery(retry, { ledger: { actions: await restarted.list() } }));
  assert.match(await read(), /结果未知，待核对/);
  await restarted.reconcile(next.actionId, { workerStopped: true, expectedVersion: timedOut.version, evidence, resolution: "safe-to-retry" });
  const reconciled = await restarted.list();
  assert.match(await read(), /对账确认未写入/);
  assert.deepEqual(await restarted.list(), reconciled);
  const record = reconciled.find(a => a.actionId === next.actionId)!;
  const last = record.history.at(-1)!;
  for (const history of [[last], [...record.history.slice(0, -1), { ...last, workerStopped: undefined }],
    [...record.history.slice(0, -1), { ...last, evidence: undefined }],
    [...record.history.slice(0, -1), { ...last, resolution: "completed" }]]) {
    const view = projectDelivery(retry, { ledger: { actions: [{ ...record, history }] } });
    assert.match(renderDelivery(view), /结果未知，待核对/);
  }
  const settled = actions[0]!;
  assert.match(show([{ ...settled, history: settled.history.slice(-1) }]), /结果未知，待核对/);
});

test("B check-refused stays distinct when the same export contains only a previous attempt", () => {
  const goal = { goalId: "csv-export", goalVersion: 1 };
  const item = { ...goal, itemId: "W2", status: "planned", lastFailureClass: "check-refused", lineageId: "lin-w2", attemptsUsed: 1 };
  const attemptId = "lin-w2:1";
  const input = { ...goal, itemId: "W2", attemptId, items: [item], runResult: { status: "refused", item },
    checkReceipt: { attemptId, checkRunId: "check", phase: "pre-apply", checkedHeadOrCandidate: "x", allPassed: false,
      results: [{ clauseId: "C3", status: "fail" }] } };
  const old = { idempotencyKey: goalApplyIdempotencyKey(goal.goalId, 1, "W1", "lin-w1:1") };
  const show = (actions: unknown[], update = {}) => renderDelivery(projectDelivery({ ...input, ...update }, { ledger: { actions } }));
  assert.match(show([old]), /未发起工地写入/);
  assert.match(renderProgress(projectDelivery(input)), /检查拦截，未发起工地写入/);
  const current = { idempotencyKey: goalApplyIdempotencyKey(goal.goalId, 1, "W2", attemptId) };
  assert.match(show([old, current]), /结果未知，待核对/);
  assert.match(show([old], { attemptId: "lin-w2:2" }), /结果未知，待核对/);
  assert.match(show([old], { applyCall: {} }), /结果未知，待核对/);
  assert.match(show([old], { before: "old", after: "new" }), /结果未知，待核对/);
});

for (const status of ["refused", "unknown", "needs-reconciliation"] as const) {
  test(`read B ledger after v1.1 integrator ${status} without replaying the request`, async t => {
    const root = await mkdtemp(join(tmpdir(), "sparkle-e-apply-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const ledger = new ActionLedger(root);
    const ids = { goalId: "csv-export", goalVersion: 1, itemId: "W2", attemptId: "lin-w2:1" };
    const targetRef = "refs/heads/goal/csv-export", candidateWriteActionId = "candidate-2";
    const binding: ApplyBinding = { ...ids, checkRunId: "ck2", targetKind: "goal-branch", targetRef, previousHead: "old",
      sourceRepo: root, candidateWriteActionId, candidateSignature: "signature", attemptOrdinal: 1, lineageId: "lin-w2", retryAllowed: false };
    const checkReceipt: CheckReceipt = { checkRunId: "ck2", attemptId: ids.attemptId, phase: "pre-apply", checkedHeadOrCandidate: "candidate",
      allPassed: true, results: [{ clauseId: "C2", recipeId: "check-c2-empty", status: "pass", summary: "test" }] };
    const calls: ApplyReceipt[] = [];
    const integrator: GoalIntegratorPort = {
      async verifyCandidate() { throw new Error("unexpected verification"); },
      async observeGitApplyState() { throw new Error("unexpected reconciliation"); },
      async applyToGoal({ actionId, idempotencyKey }) {
        const receipt: ApplyReceipt = { actionId, idempotencyKey, status, targetKind: "goal-branch", targetRef,
          candidateWriteActionId, checkRunId: "ck2", reason: "private-output: 已合入 main" };
        calls.push(receipt);
        return receipt;
      }
    };
    const outcome = await applyGoalCandidate(ledger, integrator, binding, { ...ids, targetRef, checkReceipt, candidateWriteActionId,
      candidatePath: "candidate", candidateBaseHead: "old", scopePolicy: { allowedWritePaths: ["src/export"], protectedPaths: [] } });
    assert.equal(outcome.status, status === "refused" ? "refused" : "unknown");
    const actions = await ledger.list();
    const input = { ...binding, checkReceipt, applyReceipt: calls[0], before: "old", after: "old" };
    const view = projectDelivery(input, { ledger: { actions } });
    const expected = status === "refused" ? /工地写入被拒绝/ : /结果未知，待核对/;
    assert.match(renderProgress(view), expected);
    assert.match(renderDelivery(view), expected);
    assert.ok(renderDelivery(view).includes(calls[0]!.actionId));
    assert.doesNotMatch(renderDelivery(view), /private-output|已合入|已写入工地分支|未发起工地写入/);
    const ledgerOnly = projectDelivery({ ...binding, checkReceipt }, { ledger: { actions } });
    assert.doesNotMatch(renderDelivery(ledgerOnly), /private-output|已合入|写入被拒绝/);
    assert.match(renderProgress(ledgerOnly), status === "refused" ? /工地写入未完成/ : expected);
    const mismatched = projectDelivery({ ...input, applyReceipt: { ...calls[0], actionId: "other" } }, { ledger: { actions } });
    assert.match(renderProgress(mismatched), /结果未知，待核对/);
    assert.doesNotMatch(renderDelivery(mismatched), /动作 \||工地写入被拒绝/);
    const stale = { ...ids, status: "integrated", integratedCommit: "stale" };
    const conflict = projectDelivery({ ...input, items: [stale] }, { ledger: { actions } });
    assert.match(renderProgress(conflict), /结果未知，待核对/);
    assert.doesNotMatch(renderDelivery(conflict), /已集成到工地|已写入工地分支/);
    assert.deepEqual(await ledger.list(), actions);
    assert.equal(calls.length, 1);
  });
}
