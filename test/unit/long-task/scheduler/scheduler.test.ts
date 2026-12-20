import assert from "node:assert/strict";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { ActionLedger } from "../../../../src/development/action-ledger.js";
import type { ActionLedgerOptions } from "../../../../src/development/action-ledger.js";
import { CSV_DEMO_V1 } from "../../../../src/long-task/contracts/index.js";
import type {
  ApprovalLookupPort, ApprovalRecord, CheckReceipt, GoalApplyRequest, GoalCard, GoalIntegratorPort,
  HostCapabilityPorts, LiveGoalStepApproval, RunInput, RunReceipt, WorkItem, WorkerPodPort
} from "../../../../src/long-task/contracts/index.js";
import { GoalCoordinator, lookupActionByIdempotencyKey, selectNextItem } from "../../../../src/long-task/scheduler/index.js";
import { IsolatedWorkerPod } from "../../../../src/long-task/worker/index.js";

const csv = CSV_DEMO_V1;
const goalHash = "approved-csv-v1";
const approval: ApprovalRecord = {
  goalId: csv.goalId, version: 1, goalHash, approverId: "owner", entryPointId: "host",
  approvedAtUtc: "2026-12-06T00:00:00.000Z"
};
const run = { baseHead: "head-0", timeoutMs: 1000, maxCostMicros: 5 };

function item(itemId: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    itemId, goalId: csv.goalId, goalVersion: 1, lineageId: itemId, kind: "change",
    dependsOn: [], priority: 1, clauseIds: ["C1"], allowedWritePaths: [`src/${itemId}.ts`],
    protectedPaths: ["test"], status: "planned", attemptsUsed: 0, ...overrides
  };
}

function candidate(input: RunInput, overrides: Partial<RunReceipt> = {}): RunReceipt {
  return {
    attemptId: input.attemptId, kind: input.kind, status: "candidate", candidatePath: `candidate-${input.attemptId}`,
    candidateSignature: `diff-${input.itemId}-${input.attemptOrdinal}`, reportSummary: "candidate ready",
    cost: { state: "known", micros: 2 }, effectsSettled: true,
    candidateWriteActionId: `write-${input.attemptId}`, ...overrides
  };
}

function liveApproval(input: Pick<LiveGoalStepApproval, "goalId" | "goalVersion" | "itemId" | "checkRunId">): LiveGoalStepApproval {
  return { ...input, kind: "live-goal-step-approval", issuedAtUtc: approval.approvedAtUtc, issuerId: "owner" };
}

function check(input: Parameters<GoalIntegratorPort["verifyCandidate"]>[0], failedRecipe?: string): CheckReceipt {
  return {
    checkRunId: `check-${input.attemptId}`, attemptId: input.attemptId,
    phase: input.phase, checkedHeadOrCandidate: input.candidatePath, allPassed: failedRecipe === undefined,
    results: input.clauseIds.flatMap((clauseId) => {
      const recipes = csv.recipes[clauseId as keyof typeof csv.recipes] ?? [];
      return recipes.map((recipeId) => ({ clauseId, recipeId, status: recipeId === failedRecipe ? "fail" : "pass", summary: recipeId }));
    })
  };
}

function applyFields(request: GoalApplyRequest) {
  return {
    actionId: request.actionId, idempotencyKey: request.idempotencyKey,
    targetKind: "goal-branch" as const, targetRef: request.targetRef, checkRunId: request.checkReceipt.checkRunId,
    ...(request.candidateWriteActionId === undefined ? {} : { candidateWriteActionId: request.candidateWriteActionId })
  };
}

async function prepareApply(request: GoalApplyRequest, plannedNewHead: string): Promise<void> {
  await request.onPrepared({
    ...applyFields(request), goalId: request.goalId, goalVersion: request.goalVersion, itemId: request.itemId,
    attemptId: request.attemptId, previousHead: request.candidateBaseHead, plannedNewHead, candidatePath: request.candidatePath
  });
}

interface FixtureOptions {
  readonly nowMs?: () => number;
  readonly items?: readonly WorkItem[];
  readonly goal?: Partial<GoalCard>;
  readonly approvalLookup?: ApprovalLookupPort;
  readonly worker?: WorkerPodPort;
  readonly integrator?: Partial<GoalIntegratorPort>;
  readonly hostCapabilities?: HostCapabilityPorts;
  readonly ledgerOptions?: ActionLedgerOptions;
}

async function fixture(t: TestContext, options: FixtureOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "sparkle-scheduler-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const ledger = new ActionLedger(directory, options.ledgerOptions);
  const goal: GoalCard = {
    goalId: csv.goalId, version: 1, repoPath: directory, goalBranch: csv.goalBranch,
    userPrompt: "Export CSV while keeping existing columns", nonGoals: [], autoIntegrateInGoalBranch: true,
    budgetMicros: 20, deadlineUtc: "2027-01-01T00:00:00.000Z",
    clauses: csv.clauseIds.map((clauseId) => ({
      clauseId, sourceQuote: clauseId, kind: clauseId === "C4" ? "manual" : "new", description: clauseId,
      ownerItemId: clauseId === "C4" ? "delivery" : "w1", checkIds: csv.recipes[clauseId]
    })), ...options.goal
  };
  const workerCalls: RunInput[] = [];
  const applyCalls: GoalApplyRequest[] = [];
  const integrator: GoalIntegratorPort = {
    verifyCandidate: async (input) => check(input),
    applyToGoal: async (request) => {
      await prepareApply(request, "head-1");
      return { ...applyFields(request), status: "applied", previousHead: request.candidateBaseHead, newHead: "head-1" };
    },
    observeGitApplyState: async () => assert.fail("unexpected reconciliation"), ...options.integrator
  };
  const config = {
    nowMs: options.nowMs ?? (() => Date.parse(approval.approvedAtUtc)),
    goal, goalHash, items: options.items ?? [item("w1")], ledger,
    approvalLookup: options.approvalLookup ?? { getApproval: async () => approval },
    worker: { runWorker: async (input: RunInput, signal?: AbortSignal) => {
      workerCalls.push(input);
      return options.worker === undefined ? candidate(input) : options.worker.runWorker(input, signal);
    } },
    integrator: { ...integrator, applyToGoal: async (request: GoalApplyRequest) => {
      applyCalls.push(request);
      return integrator.applyToGoal(request);
    } },
    ...(options.hostCapabilities === undefined ? {} : { hostCapabilities: options.hostCapabilities })
  };
  return { coordinator: new GoalCoordinator(config), config, directory, ledger, workerCalls, applyCalls };
}

test("B-C1 rejects missing, mismatched, blank and step-only GoalCard approvals before worker dispatch", async (t) => {
  const step = liveApproval({ goalId: csv.goalId, goalVersion: 1, itemId: "w1", checkRunId: "check" });
  for (const record of [null, { ...approval, version: 2 }, { ...approval, goalHash: "old" },
    { ...approval, goalId: "other" }, { ...approval, entryPointId: " " }, { ...approval, approverId: "" }, step]) {
    const { coordinator, workerCalls, ledger } = await fixture(t, {
      approvalLookup: { getApproval: async (id, version, hash) => {
        assert.deepEqual([id, version, hash], [csv.goalId, 1, goalHash]);
        return record as ApprovalRecord | null;
      } }
    });
    assert.equal((await coordinator.runNext(run)).status, "refused");
    assert.equal(workerCalls.length, 0);
    assert.deepEqual(await ledger.list(), []);
  }
});

test("an invalid or elapsed deadline cannot consume an attempt or reserve budget", async (t) => {
  for (const deadlineUtc of ["not-a-date", "2026-12-05T23:59:59.999Z", approval.approvedAtUtc]) {
    const f = await fixture(t, { goal: { deadlineUtc } });
    const before = f.coordinator.budget;
    const result = await f.coordinator.runNext(run);
    assert.equal(result.status, "refused");
    assert.match(result.reason ?? "", /deadline/i);
    assert.equal(f.workerCalls.length, 0);
    assert.equal(f.coordinator.items[0]?.attemptsUsed, 0);
    assert.deepEqual(f.coordinator.budget, before);
    assert.deepEqual(await f.ledger.list(), []);
  }
});

test("goal deadline cancels the worker signal even during workspace preparation", async (t) => {
  let now = Date.parse(approval.approvedAtUtc);
  let observed = false;
  const f = await fixture(t, {
    nowMs: () => now, goal: { deadlineUtc: new Date(now + 250).toISOString() },
    worker: { runWorker: async (input, signal) => {
      now += 250;
      t.mock.timers.tick(250);
      observed = signal?.aborted === true;
      return candidate(input, { status: "cancelled", candidatePath: null, candidateSignature: null, cost: { state: "known", micros: 0 } });
    } }
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = await f.coordinator.runNext({ ...run, signal: new AbortController().signal });
  assert.equal(observed, true);
  assert.equal(result.status, "refused");
  assert.equal(f.applyCalls.length, 0);
  assert.equal(f.coordinator.budget.remainingMicros, 20);
});

test("worker timeout reflects the time left after approval lookup", async (t) => {
  let now = Date.parse(approval.approvedAtUtc);
  const f = await fixture(t, {
    nowMs: () => now, goal: { deadlineUtc: new Date(now + 400).toISOString() },
    approvalLookup: { getApproval: async () => { now += 100; return approval; } }
  });
  assert.equal((await f.coordinator.runNext(run)).status, "integrated");
  assert.equal(f.workerCalls[0]?.timeoutMs, 300);
});

for (const stop of ["cancel", "expire"] as const) {
  test(`${stop} during verification skips expert approval and admission`, async (t) => {
    const controller = new AbortController();
    let now = Date.parse(approval.approvedAtUtc);
    let prompts = 0;
    const f = await fixture(t, {
      nowMs: () => now, goal: { deadlineUtc: new Date(now + 1000).toISOString(), autoIntegrateInGoalBranch: false },
      integrator: { verifyCandidate: async (input) => {
        if (stop === "cancel") controller.abort();
        else now += 1000;
        return check(input);
      } },
      hostCapabilities: { issueLiveGoalStepApproval: async (input) => { prompts++; return liveApproval(input); } }
    });
    const result = await f.coordinator.runNext({ ...run, signal: controller.signal });
    assert.equal(prompts, 0);
    assert.equal(result.status, "refused");
    assert.equal(f.coordinator.budget.knownMicros, 2);
    assert.equal(f.applyCalls.length, 0);
    assert.deepEqual(await f.ledger.list(), []);
  });

  for (const phase of ["before", "during"] as const) {
    test(`${stop} ${phase} the durable checkpoint prevents Git mutation`, async (t) => {
      const controller = new AbortController();
      let now = Date.parse(approval.approvedAtUtc);
      let writes = 0;
      function interrupt() {
        if (stop === "cancel") controller.abort();
        else now += 1000;
      }
      const f = await fixture(t, {
        nowMs: () => now, goal: { deadlineUtc: new Date(now + 1000).toISOString() },
        integrator: { applyToGoal: async (request) => {
          if (phase === "before") interrupt();
          await prepareApply(request, "head-1");
          writes++;
          return { ...applyFields(request), status: "applied", previousHead: request.candidateBaseHead, newHead: "head-1" };
        } }
      });
      const checkpoint = f.ledger.checkpoint.bind(f.ledger);
      t.mock.method(f.ledger, "checkpoint", async (...args: Parameters<typeof checkpoint>) => {
        const claim = await checkpoint(...args);
        if (phase === "during") interrupt();
        return claim;
      });
      const result = await f.coordinator.runNext({ ...run, signal: controller.signal });
      assert.equal(f.applyCalls.length, 1);
      assert.equal(writes, 0);
      assert.equal(result.status, phase === "before" ? "refused" : "paused-needs-human");
      const records = await new ActionLedger(f.directory).list();
      assert.deepEqual(records.map(record => record.state), [phase === "before" ? "failed" : "needs-reconciliation"]);
    });
  }
}

test("expiry during the final approval lookup does not open a write action", async (t) => {
  let now = Date.parse(approval.approvedAtUtc);
  const f = await fixture(t, {
    nowMs: () => now, goal: { deadlineUtc: new Date(now + 200).toISOString() },
    approvalLookup: { getApproval: async () => { now += 100; return approval; } }
  });
  const result = await f.coordinator.runNext(run);
  assert.equal(result.status, "refused");
  assert.equal(f.workerCalls.length, 1);
  assert.equal(f.applyCalls.length, 0);
  assert.deepEqual(await f.ledger.list(), []);
});

test("expiry while admitting the action stops before calling the integrator", async (t) => {
  let now = Date.parse(approval.approvedAtUtc);
  const f = await fixture(t, { nowMs: () => now, goal: { deadlineUtc: new Date(now + 100).toISOString() } });
  const admit = f.ledger.admit.bind(f.ledger);
  t.mock.method(f.ledger, "admit", async (...args: Parameters<typeof admit>) => {
    const claim = await admit(...args);
    now += 100;
    return claim;
  });
  assert.equal((await f.coordinator.runNext(run)).status, "refused");
  assert.equal(f.applyCalls.length, 0);
  assert.deepEqual((await f.ledger.list()).map(record => record.state), ["failed"]);
});

test("checks GoalCard approval again after verification and before apply admission", async (t) => {
  let approved = true;
  const { coordinator, applyCalls, ledger } = await fixture(t, {
    approvalLookup: { getApproval: async () => approved ? approval : null },
    integrator: { verifyCandidate: async (input) => {
      approved = false;
      return check(input);
    } }
  });
  assert.equal((await coordinator.runNext(run)).status, "refused");
  assert.equal(applyCalls.length, 0);
  assert.deepEqual(await ledger.list(), []);
});

test("pre-apply refuses a passing check for a different candidate on the same attempt", async (t) => {
  const { coordinator, applyCalls, ledger } = await fixture(t, {
    integrator: { verifyCandidate: async (input) => ({
      ...check(input), checkedHeadOrCandidate: input.candidatePath + "-other"
    }) }
  });
  const result = await coordinator.runNext(run);
  assert.equal(result.status, "refused");
  assert.equal(result.item?.lastFailureClass, "check-refused");
  assert.equal(applyCalls.length, 0);
  assert.deepEqual(await ledger.list(), []);
});

test("cancelled pod reporting unsettled effects pauses the first attempt and retains known cost", async (t) => {
  const controller = new AbortController();
  const worker = new IsolatedWorkerPod(async () => {
    controller.abort();
    return { outcome: "failed", reportSummary: "still settling", effectsSettled: false, cost: { state: "known", micros: 3 } };
  });
  const { coordinator, applyCalls, ledger } = await fixture(t, { worker });
  const result = await coordinator.runNext({ ...run, signal: controller.signal });
  assert.equal(result.status, "paused-needs-human");
  assert.equal(result.item?.attemptsUsed, 1);
  assert.equal(coordinator.budget.knownMicros, 3);
  assert.equal(applyCalls.length, 0);
  assert.deepEqual(await ledger.list(), []);
});

test("missing pod cost after execution keeps the full reservation", async (t) => {
  const worker = new IsolatedWorkerPod(async () => ({ outcome: "failed", reportSummary: "cost unavailable" }));
  const { coordinator } = await fixture(t, { worker });
  const result = await coordinator.runNext(run);
  assert.equal(result.item?.lastFailureClass, "worker-error");
  assert.equal(coordinator.budget.unknownCount, 1);
  assert.equal(coordinator.budget.reservedMicros, run.maxCostMicros);
  assert.equal(coordinator.budget.remainingMicros, 20 - run.maxCostMicros);
});

test("CSV W1 applies with durable audit linkage, W2 is refused on hidden C3 and its fixed candidate applies", async (t) => {
  let ledger!: ActionLedger;
  const f = await fixture(t, {
    items: [item("w1", { clauseIds: ["C1", "C2"] }), item("w2", { clauseIds: ["C3"], dependsOn: ["w1"], priority: 9 })],
    integrator: {
      verifyCandidate: async (input) => {
        if (input.itemId === "w2") assert.deepEqual(input.recipeIds, ["check-c3-keep-columns", "check-c3-keep-hidden"]);
        return check(input, input.itemId === "w2" && !input.attemptId.endsWith(":2") ? "check-c3-keep-hidden" : undefined);
      },
      applyToGoal: async (request) => {
        assert.deepEqual(request.scopePolicy, { allowedWritePaths: [`src/${request.itemId}.ts`], protectedPaths: ["test"] });
        assert.equal((await ledger.get(request.actionId))?.state, "running");
        const head = request.itemId === "w1" ? "head-1" : "head-2";
        await prepareApply(request, head);
        const persisted = await ledger.get(request.actionId);
        assert.deepEqual(JSON.parse(persisted?.resultCanonicalJson ?? "null"), {
          targetKind: "goal-branch", targetRef: "refs/heads/goal/csv-export", goalId: csv.goalId, goalVersion: 1,
          itemId: request.itemId, attemptId: request.attemptId, previousHead: request.candidateBaseHead,
          plannedNewHead: head, checkRunId: request.checkReceipt.checkRunId, candidateWriteActionId: request.candidateWriteActionId
        });
        return { ...applyFields(request), status: "applied", previousHead: request.candidateBaseHead, newHead: head };
      }
    }
  });
  ledger = f.ledger;
  assert.equal((await f.coordinator.runNext(run)).status, "integrated");
  const refused = await f.coordinator.runNext({ ...run, baseHead: "head-1" });
  assert.equal(refused.status, "refused");
  assert.match(refused.reason ?? "", /C3/);
  assert.equal(f.applyCalls.length, 1);
  assert.equal((await f.coordinator.runNext({ ...run, baseHead: "head-1" })).status, "integrated");
  assert.deepEqual(f.workerCalls.map(({ itemId, attemptOrdinal }) => [itemId, attemptOrdinal]), [["w1", 1], ["w2", 1], ["w2", 2]]);
  assert.deepEqual(f.coordinator.items.map(({ status, integratedCommit }) => [status, integratedCommit]), [
    ["integrated", "head-1"], ["integrated", "head-2"]
  ]);
  const persisted = await new ActionLedger(f.directory).list();
  assert.deepEqual(persisted.map((record) => record.state), ["completed", "completed"]);
  for (const [index, record] of persisted.entries()) {
    const request = f.applyCalls[index];
    assert.ok(request);
    assert.deepEqual(JSON.parse(record.resultCanonicalJson ?? "null"), {
      targetKind: "goal-branch", targetRef: "refs/heads/goal/csv-export", goalId: csv.goalId, goalVersion: 1,
      itemId: request.itemId, attemptId: request.attemptId, previousHead: request.candidateBaseHead,
      newHead: `head-${index + 1}`, checkRunId: request.checkReceipt.checkRunId, candidateWriteActionId: request.candidateWriteActionId
    });
  }
});

test("concurrent dispatch reserves budget atomically and an unknown fee keeps the remaining budget frozen", async (t) => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { coordinator, workerCalls } = await fixture(t, {
    goal: { budgetMicros: 5 }, items: [item("w1"), item("w2")],
    worker: { runWorker: async (input) => {
      started.resolve();
      await finish.promise;
      return candidate(input, { cost: { state: "unknown", observedMicros: 1, reservedMicros: 3 } });
    } }
  });
  const pending = coordinator.runNext(run);
  try {
    await Promise.race([started.promise, pending]);
    assert.equal(coordinator.budget.reservedMicros, 5);
    assert.equal((await coordinator.runNext(run)).status, "budget-exhausted");
  } finally {
    finish.resolve();
  }
  assert.equal((await pending).status, "integrated");
  assert.deepEqual(coordinator.budget, {
    budgetMicros: 5, knownMicros: 0, reservedMicros: 5, unknownCount: 1, remainingMicros: 0
  });
  assert.equal((await coordinator.runNext(run)).status, "budget-exhausted");
  assert.equal(workerCalls.length, 1);
});

test("known fees release unused reservations and zero budget prevents even a zero-cost dispatch", async (t) => {
  const known = await fixture(t);
  assert.equal((await known.coordinator.runNext(run)).status, "integrated");
  assert.equal(known.coordinator.budget.remainingMicros, 18);
  const zero = await fixture(t, { goal: { budgetMicros: 0 } });
  assert.equal((await zero.coordinator.runNext({ ...run, maxCostMicros: 0 })).status, "budget-exhausted");
  assert.equal(zero.workerCalls.length, 0);
});

test("a zero-cap worker reporting unknown cost freezes dispatch against the rest of the budget", async (t) => {
  const f = await fixture(t, { items: [item("w1"), item("w2")], worker: { runWorker: async (input) => candidate(input, {
    cost: { state: "unknown", reservedMicros: 0 }
  }) } });
  assert.equal((await f.coordinator.runNext({ ...run, maxCostMicros: 0 })).status, "integrated");
  assert.equal(f.coordinator.budget.unknownCount, 1);
  assert.equal(f.coordinator.budget.remainingMicros, 0);
  assert.equal((await f.coordinator.runNext(run)).status, "budget-exhausted");
  assert.equal(f.workerCalls.length, 1);
});

test("B-C2 selects by integrated dependencies, priority and ID, bypassing only disjoint paths", () => {
  const blocked = item("blocked", { status: "blocked", priority: 20, allowedWritePaths: ["src/export"] });
  const paused = item("paused", { status: "paused-needs-human", allowedWritePaths: ["docs"] });
  const running = item("running", { status: "running", allowedWritePaths: ["data"] });
  const overlapping = item("overlap", { priority: 12, allowedWritePaths: ["src\\export\\out.ts"] });
  const dependent = item("dependent", { priority: 15, dependsOn: ["blocked"] });
  const disjoint = item("a", { priority: 8, allowedWritePaths: ["src/exporter.ts"] });
  assert.equal(selectNextItem([blocked, paused, running, overlapping, dependent, item("b", { priority: 8 }), disjoint])?.itemId, "a");
  assert.equal(selectNextItem([blocked, paused, running, overlapping, dependent,
    item("docs", { allowedWritePaths: ["docs/spec.md"] }), item("data", { allowedWritePaths: ["data/input.csv"] })]), undefined);
});

test("B-C3 persists Module D refusals and stops a third attempt across item renames", async (t) => {
  const lineageId = "csv-columns";
  const f = await fixture(t, {
    items: [item("old-name", { lineageId })],
    integrator: { applyToGoal: async (request) => ({ ...applyFields(request), status: "refused", reason: "C3 regressed" }) }
  });
  assert.equal((await f.coordinator.runNext(run)).status, "refused");
  const restarted = new GoalCoordinator({ ...f.config, items: [item("new-name", { lineageId })] });
  assert.equal((await restarted.runNext(run)).status, "paused-needs-human");
  const split = new GoalCoordinator({ ...f.config, items: [item("split-name", { lineageId })] });
  assert.equal((await split.runNext(run)).status, "paused-needs-human");
  assert.deepEqual(f.workerCalls.map(({ itemId, attemptOrdinal }) => [itemId, attemptOrdinal]), [["old-name", 1], ["new-name", 2]]);
  const actions = await f.ledger.list();
  assert.deepEqual(actions.map((action) => action.state), ["failed", "failed"]);
  for (const action of actions) {
    const result = JSON.parse(action.resultCanonicalJson ?? "null") as { reason: string; checkRunId: string };
    assert.equal(result.reason, "C3 regressed");
    assert.match(result.checkRunId, /^check-/);
  }
});

test("a settled failure with no new candidate evidence does not earn a retry", async (t) => {
  const f = await fixture(t, { worker: { runWorker: async (input) => candidate(input, {
    status: "failed", candidatePath: null, candidateSignature: null, failureClass: "worker-failed"
  }) } });
  assert.equal((await f.coordinator.runNext(run)).status, "failed");
  assert.equal(f.coordinator.items[0]?.status, "blocked");
  assert.equal((await f.coordinator.runNext(run)).status, "no-ready-item");
  assert.equal(f.workerCalls.length, 1);
});

test("a settled transient infrastructure failure earns exactly one budgeted retry", async (t) => {
  const f = await fixture(t, { worker: { runWorker: async (input) => candidate(input, {
    status: "failed", candidatePath: null, candidateSignature: null, failureClass: "transient-infrastructure"
  }) } });
  assert.equal((await f.coordinator.runNext(run)).status, "failed");
  assert.equal(f.coordinator.items[0]?.status, "planned");
  assert.equal((await f.coordinator.runNext(run)).status, "paused-needs-human");
  assert.equal((await f.coordinator.runNext(run)).status, "no-ready-item");
  assert.deepEqual(f.workerCalls.map((input) => input.attemptOrdinal), [1, 2]);
});

test("expert mode obtains the live step approval from the host and refuses a missing grant", async (t) => {
  const denied = await fixture(t, { goal: { autoIntegrateInGoalBranch: false } });
  assert.equal((await denied.coordinator.runNext(run)).status, "refused");
  assert.equal(denied.applyCalls.length, 0);
  assert.deepEqual(await denied.ledger.list(), []);
  const accepted = await fixture(t, {
    goal: { autoIntegrateInGoalBranch: false }, hostCapabilities: { issueLiveGoalStepApproval: async (input) => liveApproval(input) }
  });
  assert.equal((await accepted.coordinator.runNext(run)).status, "integrated");
  const request = accepted.applyCalls[0];
  assert.ok(request);
  assert.deepEqual(request.stepApproval, liveApproval({
    goalId: csv.goalId, goalVersion: 1, itemId: "w1", checkRunId: request.checkReceipt.checkRunId
  }));
});

for (const outcome of ["applied-at-expected-head", "not-applied-clean", "partial-or-unknown"] as const) {
  test(`B-C4 restart reconciliation handles ${outcome} without replay`, async (t) => {
    let observations = 0;
    let grants = 0;
    const f = await fixture(t, {
      integrator: {
        applyToGoal: async (request) => {
          await prepareApply(request, "head-1");
          throw new Error("write timed out");
        },
        observeGitApplyState: async (input) => {
          observations++;
          assert.deepEqual([input.targetRef, input.expectedPreviousHead, input.expectedNewHead], [csv.goalBranchRef, "head-0", "head-1"]);
          return { ...input, outcome, observedHead: outcome === "applied-at-expected-head" ? "head-1" : "head-0",
            indexClean: outcome !== "partial-or-unknown", worktreeClean: outcome !== "partial-or-unknown", reason: outcome };
        }
      },
      hostCapabilities: { issueCleanupGoalWorkspaceForce: async (input) => {
        grants++;
        return { ...input, kind: "cleanup-goal-workspace-force", issuerId: "owner", issuedAtUtc: approval.approvedAtUtc };
      } }
    });
    assert.equal((await f.coordinator.runNext(run)).status, "paused-needs-human");
    const request = f.applyCalls[0];
    assert.ok(request);
    const idempotencyKey = request.idempotencyKey;
    assert.match(idempotencyKey, /^goal:csv-export:v1:w1:apply:/);
    const ledger = new ActionLedger(f.directory);
    assert.equal((await lookupActionByIdempotencyKey(ledger, idempotencyKey))?.state, "needs-reconciliation");
    const restarted = new GoalCoordinator({ ...f.config, ledger });
    assert.equal((await restarted.runNext(run)).status, "paused-needs-human");
    assert.equal((await restarted.reconcileGoalApply({ idempotencyKey, workerStopped: false })).status, "refused");
    assert.equal(observations, 0);

    const reconciled = await restarted.reconcileGoalApply({ idempotencyKey, workerStopped: true });
    const action = await lookupActionByIdempotencyKey(ledger, idempotencyKey);
    assert.ok(action);
    if (outcome === "applied-at-expected-head") {
      assert.equal(reconciled.status, "integrated");
      assert.equal(restarted.items[0]?.integratedCommit, "head-1");
      assert.equal(action.state, "completed");
      assert.deepEqual(JSON.parse(action.resultCanonicalJson ?? "null"), {
        targetKind: "goal-branch", targetRef: csv.goalBranchRef, goalId: csv.goalId, goalVersion: 1,
        itemId: "w1", attemptId: request.attemptId, previousHead: "head-0", newHead: "head-1",
        checkRunId: request.checkReceipt.checkRunId, candidateWriteActionId: request.candidateWriteActionId
      });
    } else if (outcome === "not-applied-clean") {
      assert.equal(reconciled.status, "planned");
      assert.equal(restarted.items[0]?.status, "planned");
      assert.equal(action.state, "prepared");
      assert.equal(action.history.at(-1)?.resolution, "safe-to-retry");
      const afterRestart = new GoalCoordinator({ ...f.config, ledger, items: [item("w1", { status: "paused-needs-human", attemptsUsed: 1 })] });
      assert.equal((await afterRestart.reconcileGoalApply({ idempotencyKey, workerStopped: true })).status, "planned");
      assert.equal(afterRestart.items[0]?.status, "planned");
    } else {
      assert.equal(reconciled.status, "paused-needs-human");
      assert.equal(action.state, "needs-reconciliation");
      assert.equal(grants, 0);
      const cleanup = await restarted.reconcileGoalApply({ idempotencyKey, workerStopped: true, forceCleanupReason: "dirty fixture" });
      assert.equal(cleanup.cleanupGrant?.reason, "dirty fixture");
      assert.equal(grants, 1);
      assert.equal((await lookupActionByIdempotencyKey(ledger, idempotencyKey))?.state, "needs-reconciliation");
    }
    assert.equal(f.workerCalls.length, 1);
    assert.equal(f.applyCalls.length, 1);
  });
}

test("a running apply is recovered when publication of the uncertain state was interrupted", async (t) => {
  let failPublication = false;
  const f = await fixture(t, {
    ledgerOptions: { rename: async (source, destination) => {
      if (failPublication) throw new Error("fixture journal publication interrupted");
      await rename(source, destination);
    } },
    integrator: {
      applyToGoal: async (request) => {
        await prepareApply(request, "head-1");
        failPublication = true;
        throw new Error("fixture worker interrupted");
      },
      observeGitApplyState: async (input) => ({ ...input, outcome: "applied-at-expected-head", observedHead: "head-1",
        indexClean: true, worktreeClean: true, reason: "expected head is present" })
    }
  });
  assert.equal((await f.coordinator.runNext(run)).status, "paused-needs-human");
  const idempotencyKey = f.applyCalls[0]?.idempotencyKey;
  assert.ok(idempotencyKey);
  const ledger = new ActionLedger(f.directory);
  assert.equal((await lookupActionByIdempotencyKey(ledger, idempotencyKey))?.state, "running");
  const restarted = new GoalCoordinator({ ...f.config, ledger });
  assert.equal((await restarted.reconcileGoalApply({ idempotencyKey, workerStopped: true })).status, "integrated");
  const action = await lookupActionByIdempotencyKey(ledger, idempotencyKey);
  assert.deepEqual(action?.history.slice(-2).map(({ state, workerStopped }) => [state, workerStopped]), [
    ["needs-reconciliation", true], ["completed", true]
  ]);
  assert.equal(f.workerCalls.length, 1);
});
