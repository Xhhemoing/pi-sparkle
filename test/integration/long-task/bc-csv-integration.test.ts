import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ActionLedger } from "../../../src/development/action-ledger.js";
import {
  CSV_DEMO_V1,
  type CheckReceipt,
  type GoalIntegratorPort,
  type WorkItem
} from "../../../src/long-task/contracts/index.js";
import {
  GoalBudgetLedger,
  type GoalRunResult,
  goalApplyIdempotencyKey,
  lookupActionByIdempotencyKey
} from "../../../src/long-task/scheduler/index.js";
import { projectDelivery } from "../../../src/long-task/cli/index.js";
import { delivered } from "../../../src/long-task/goal/goal-delivery.js";
import type { GoalCard } from "../../../src/long-task/goal/goal-card.js";
import { createOwnerHost } from "../../../src/long-task/goal/owner-host.js";
import {
  createCsvDemoFakeWorker,
  createCsvDemoFixtureRepo,
  runCsvDemoCheck,
  type CsvDemoRecipeId
} from "../../../src/long-task/worker/index.js";

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

test("B + C CSV end-to-end integration: W1 applied, W2 bad refused on C3, W2 fixed applied with ActionLedger audit", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-sparkle-bc-csv-"));
  const repoDir = join(root, "csv-repo");
  const ledgerDir = join(root, "ledger");
  const workspaceRoot = join(root, "worker-workspaces");

  try {
    const fixture = await createCsvDemoFixtureRepo(repoDir);
    // Create the isolated goal branch starting from main head.
    git(repoDir, ["branch", CSV_DEMO_V1.goalBranch, fixture.initialHead]);

    const goal: GoalCard = {
      goalId: CSV_DEMO_V1.goalId,
      version: CSV_DEMO_V1.goalVersion,
      repoPath: repoDir,
      goalBranch: CSV_DEMO_V1.goalBranch,
      userPrompt: "给订单 CSV 导出加上中英文表头，没数据时别报错而是只输出表头；注意原来的列顺序千万别乱。",
      nonGoals: [],
      autoIntegrateInGoalBranch: true,
      budgetMicros: CSV_DEMO_V1.defaultBudgetMicros,
      deadlineUtc: new Date(Date.now() + 3_600_000).toISOString(),
      clauses: [
        {
          clauseId: "C1",
          sourceQuote: "给订单 CSV 导出加上中英文表头",
          kind: "new",
          description: "Output UTF-8 BOM bilingual header on row 1",
          ownerItemId: "W1",
          checkIds: CSV_DEMO_V1.recipes.C1
        },
        {
          clauseId: "C2",
          sourceQuote: "没数据时别报错而是只输出表头",
          kind: "new",
          description: "Empty array returns header-only row and exits 0",
          ownerItemId: "W2",
          checkIds: CSV_DEMO_V1.recipes.C2
        },
        {
          clauseId: "C3",
          sourceQuote: "注意原来的列顺序千万别乱",
          kind: "keep",
          description: "Keep original 6 column order and values",
          ownerItemId: "delivery",
          checkIds: CSV_DEMO_V1.recipes.C3
        },
        {
          clauseId: "C4",
          sourceQuote: "中英文表头",
          kind: "manual",
          description: "Human verifies Chinese header renders cleanly in Excel",
          ownerItemId: "delivery",
          checkIds: CSV_DEMO_V1.recipes.C4
        }
      ]
    };

    const draft = delivered(goal, { goalId: goal.goalId, version: goal.version, status: "草案",
      clauseIds: goal.clauses.map(c => c.clauseId), openQuestions: [], rejectReasons: [] });
    const host = () => createOwnerHost({ directory: join(root, "host-state"),
      current: async () => ({ actorId: "test-operator", draft }) });

    const items: WorkItem[] = [
      {
        itemId: "W1",
        goalId: goal.goalId,
        goalVersion: goal.version,
        lineageId: "lin-w1",
        kind: "change",
        dependsOn: [],
        priority: 100,
        clauseIds: ["C1", "C3"],
        allowedWritePaths: ["src/export/csv.mjs"],
        protectedPaths: ["checks"],
        status: "planned",
        attemptsUsed: 0
      },
      {
        itemId: "W2",
        goalId: goal.goalId,
        goalVersion: goal.version,
        lineageId: "lin-w2",
        kind: "change",
        dependsOn: ["W1"],
        priority: 90,
        clauseIds: ["C1", "C2", "C3"],
        allowedWritePaths: ["src/export/csv.mjs"],
        protectedPaths: ["checks"],
        status: "planned",
        attemptsUsed: 0
      }
    ];

    const worker = createCsvDemoFakeWorker(
      {
        W1: "w1-pass",
        W2: ["w2-break-c3", "w2-fixed"]
      },
      { workspaceRoot }
    );

    let checkCounter = 0;
    let lastCheck: CheckReceipt;
    const integrator: GoalIntegratorPort = {
      async verifyCandidate(input) {
        checkCounter += 1;
        const checkRunId = `ck_bc_int_${checkCounter}`;
        const results = [];
        for (const recipeId of input.recipeIds) {
          const run = await runCsvDemoCheck(input.candidatePath, recipeId as CsvDemoRecipeId);
          const clauseId = recipeId === "check-c1-header" ? "C1" : recipeId === "check-c2-empty" ? "C2" : "C3";
          results.push({
            clauseId,
            recipeId,
            status: run.passed ? ("pass" as const) : ("fail" as const),
            summary: run.passed ? `check ${recipeId} passed` : (run.stderr || run.stdout || `check ${recipeId} failed`)
          });
        }
        lastCheck = {
          checkRunId,
          attemptId: input.attemptId,
          checkedHeadOrCandidate: input.candidatePath,
          phase: input.phase,
          allPassed: results.every((entry) => entry.status === "pass"),
          results
        };
        return lastCheck;
      },

      async applyToGoal(request) {
        const currentHead = git(repoDir, ["rev-parse", request.targetRef]);
        if (!request.checkReceipt.allPassed) {
          return {
            actionId: request.actionId,
            idempotencyKey: request.idempotencyKey,
            status: "refused",
            reason: "CheckReceipt.allPassed is false; refusing candidate integration",
            targetKind: "goal-branch",
            targetRef: request.targetRef,
            checkRunId: request.checkReceipt.checkRunId,
            ...(request.candidateWriteActionId === undefined ? {} : { candidateWriteActionId: request.candidateWriteActionId })
          };
        }

        // Write durable checkpoint via Module B BEFORE mutating the goal branch.
        await request.onPrepared({
          actionId: request.actionId,
          idempotencyKey: request.idempotencyKey,
          goalId: request.goalId,
          goalVersion: request.goalVersion,
          itemId: request.itemId,
          attemptId: request.attemptId,
          checkRunId: request.checkReceipt.checkRunId,
          ...(request.candidateWriteActionId === undefined ? {} : { candidateWriteActionId: request.candidateWriteActionId }),
          targetKind: "goal-branch",
          targetRef: request.targetRef,
          previousHead: currentHead,
          candidatePath: request.candidatePath
        });

        // Apply candidate file cleanly onto goal branch (keeping main untouched).
        git(repoDir, ["checkout", CSV_DEMO_V1.goalBranch]);
        await copyFile(join(request.candidatePath, "src/export/csv.mjs"), join(repoDir, "src/export/csv.mjs"));
        git(repoDir, ["add", "src/export/csv.mjs"]);
        git(repoDir, ["commit", "-m", `apply ${request.itemId} (${request.checkReceipt.checkRunId})`]);
        const newHead = git(repoDir, ["rev-parse", request.targetRef]);
        git(repoDir, ["checkout", "main"]);

        return {
          actionId: request.actionId,
          idempotencyKey: request.idempotencyKey,
          status: "applied",
          targetKind: "goal-branch",
          targetRef: request.targetRef,
          previousHead: currentHead,
          newHead,
          checkRunId: request.checkReceipt.checkRunId,
          ...(request.candidateWriteActionId === undefined ? {} : { candidateWriteActionId: request.candidateWriteActionId })
        };
      },

      async observeGitApplyState(input) {
        const observedHead = git(input.repoPath, ["rev-parse", input.targetRef]);
        return {
          outcome: observedHead === input.expectedNewHead ? "applied-at-expected-head" : "not-applied-clean",
          targetRef: input.targetRef,
          observedHead,
          expectedPreviousHead: input.expectedPreviousHead,
          ...(input.expectedNewHead === undefined ? {} : { expectedNewHead: input.expectedNewHead }),
          indexClean: true,
          worktreeClean: true,
          reason: "observed goal ref"
        };
      }
    };

    const ledger = new ActionLedger(ledgerDir, { completedCheckArchive: true });
    const budgetLedger = new GoalBudgetLedger(goal.budgetMicros);
    const ports = { items, worker, integrator, ledger, budgetLedger };
    await assert.rejects(host().coordinator(ports));
    await host().review({ confirm: async () => true, select: async () => assert.fail("approval only"), notify() {} });
    // A JavaScript embedder may omit the goal's budget when reattaching.
    const incomplete = { items, worker, integrator, ledger } as typeof ports;
    await assert.rejects(host().coordinator(incomplete), /budget/i);
    budgetLedger.reserve(340_000)!(undefined);
    let coordinator = await host().coordinator(ports);
    const reported = async (runResult: GoalRunResult, receipt = lastCheck) => projectDelivery({
      goal, goalHash: draft.goalHash, goalId: goal.goalId, goalVersion: goal.version, items: coordinator.items,
      runResult, itemId: runResult.item?.itemId, attemptId: receipt.attemptId, checkReceipt: receipt,
      ledger: { actions: await ledger.list() }
    }).write?.state;

    // Act 1: W1 passes real C1 + C3 (public + hidden) and integrates onto goal/csv-export.
    const w1Result = await coordinator.runNext({
      baseHead: fixture.initialHead,
      timeoutMs: 15_000,
      maxCostMicros: 500_000
    });
    assert.equal(w1Result.status, "integrated");
    assert.equal(w1Result.item?.itemId, "W1");
    const w1Head = git(repoDir, ["rev-parse", CSV_DEMO_V1.goalBranchRef]);
    assert.notEqual(w1Head, fixture.initialHead);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/main"]), fixture.initialHead);

    // Verify independent persistent ActionLedger audit linkage for W1.
    const w1ApplyKey = goalApplyIdempotencyKey(goal.goalId, goal.version, "W1", "lin-w1:1");
    const w1Action = await lookupActionByIdempotencyKey(ledger, w1ApplyKey);
    assert.ok(w1Action);
    assert.equal(w1Action.state, "completed");
    assert.equal(w1Action.kind, "candidate-apply");
    const w1Stored = JSON.parse(w1Action.resultCanonicalJson ?? "{}") as Record<string, unknown>;
    assert.equal(w1Stored.checkRunId, "ck_bc_int_1");
    assert.equal(w1Stored.targetKind, "goal-branch");
    assert.equal(w1Stored.newHead, w1Head);
    assert.equal(await reported(w1Result), "applied");

    const spent = coordinator.budget;
    assert.ok(spent.knownMicros > 0);
    assert.equal(spent.reservedMicros, 340_000);
    coordinator = await host().coordinator({ ...ports, items: coordinator.items,
      budgetLedger: new GoalBudgetLedger(goal.budgetMicros, spent) });
    assert.deepEqual(coordinator.budget, spent);
    const excess = await coordinator.runNext({ baseHead: w1Head, timeoutMs: 15_000, maxCostMicros: spent.remainingMicros + 1 });
    assert.equal(excess.status, "budget-exhausted");
    assert.equal((await ledger.list()).length, 1);

    // Act 2: W2 attempt #1 swaps amount/status -> real C3 check fails -> goal branch stays at w1Head.
    const w2BadResult = await coordinator.runNext({
      baseHead: w1Head,
      timeoutMs: 15_000,
      maxCostMicros: 500_000
    });
    assert.equal(w2BadResult.status, "refused");
    assert.equal(w2BadResult.item?.itemId, "W2");
    assert.equal(await reported(w2BadResult), "intercepted");
    assert.equal((await ledger.list()).length, 1);
    assert.equal(git(repoDir, ["rev-parse", CSV_DEMO_V1.goalBranchRef]), w1Head);

    // Act 3: W2 attempt #2 (fixed candidate) passes all 4 real checks -> integrates onto goal/csv-export.
    const w2FixedResult = await coordinator.runNext({
      baseHead: w1Head,
      timeoutMs: 15_000,
      maxCostMicros: 500_000
    });
    assert.equal(w2FixedResult.status, "integrated");
    assert.equal(w2FixedResult.item?.itemId, "W2");
    const w2Head = git(repoDir, ["rev-parse", CSV_DEMO_V1.goalBranchRef]);
    assert.notEqual(w2Head, w1Head);
    assert.equal(git(repoDir, ["rev-parse", "refs/heads/main"]), fixture.initialHead);

    const w2ApplyKey = goalApplyIdempotencyKey(goal.goalId, goal.version, "W2", "lin-w2:2");
    const w2Action = await lookupActionByIdempotencyKey(ledger, w2ApplyKey);
    assert.ok(w2Action);
    assert.equal(w2Action.state, "completed");
    const w2Stored = JSON.parse(w2Action.resultCanonicalJson ?? "{}") as Record<string, unknown>;
    assert.equal(w2Stored.checkRunId, "ck_bc_int_3");
    assert.equal(w2Stored.previousHead, w1Head);
    assert.equal(w2Stored.newHead, w2Head);
    assert.equal(await reported(w2FixedResult), "applied");
    assert.equal(await reported(w2FixedResult, { ...lastCheck!, checkRunId: "ck_bc_int_1" }), "unknown");
    assert.equal(await reported(w2FixedResult), "applied");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
