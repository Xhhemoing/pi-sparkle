import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { DomainValidationError } from "../../../../src/domain/errors.js";
import { CSV_DEMO_V1, type RunInput } from "../../../../src/long-task/contracts/index.js";
import {
  CSV_DEMO_BILINGUAL_HEADER,
  CSV_DEMO_CHECK_RECIPES,
  IsolatedWorkerPod,
  createCsvDemoFakeWorker,
  createCsvDemoFakeWorkerHandler,
  createCsvDemoFixtureRepo,
  runCsvDemoCheck
} from "../../../../src/long-task/worker/index.js";

function makeRunInput(overrides: Partial<RunInput> & { readonly repoPath: string; readonly baseHead: string }): RunInput {
  return {
    attemptId: "att-1",
    idempotencyKey: "idem-1",
    goalId: CSV_DEMO_V1.goalId,
    goalVersion: CSV_DEMO_V1.goalVersion,
    itemId: "w1",
    lineageId: "lin-w1",
    attemptOrdinal: 1,
    kind: "change",
    instruction: "Implement CSV export clause.",
    contextFiles: ["src/export/csv.mjs"],
    allowedWritePaths: ["src/export"],
    protectedPaths: ["checks"],
    timeoutMs: 5_000,
    maxCostMicros: 500_000,
    ...overrides
  };
}

async function createTempDir(prefix: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `pi-sparkle-worker-test-${prefix}-`));
}

describe("Module C: IsolatedWorkerPod & CSV Demo Fake Worker", () => {
  it("1) w1-pass produces an isolated candidate passing c1-header, c3-keep-columns, c3-keep-hidden while leaving source repo untouched", async () => {
    const tempRoot = await createTempDir("w1-pass");
    try {
      const repoDir = path.join(tempRoot, "repo");
      const workspaceRoot = path.join(tempRoot, "workspaces");
      const fixture = await createCsvDemoFixtureRepo(repoDir);

      // Baseline verification: LF .gitattributes, fails C1 & C2, passes C3 keep checks.
      const gitattributes = await readFile(path.join(repoDir, ".gitattributes"), "utf8");
      assert.equal(gitattributes, "* text=auto eol=lf\n");

      const baselineExporterBefore = await readFile(path.join(repoDir, "src/export/csv.mjs"));
      const baseC1 = await runCsvDemoCheck(repoDir, "check-c1-header");
      const baseC2 = await runCsvDemoCheck(repoDir, "check-c2-empty");
      const baseC3 = await runCsvDemoCheck(repoDir, "check-c3-keep-columns");
      const baseC3Hidden = await runCsvDemoCheck(repoDir, "check-c3-keep-hidden");
      assert.equal(baseC1.passed, false);
      assert.equal(baseC2.passed, false);
      assert.equal(baseC3.passed, true);
      assert.equal(baseC3Hidden.passed, true);

      const pod = createCsvDemoFakeWorker("w1-pass", { workspaceRoot });
      const receipt = await pod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-w1-1",
          itemId: "w1"
        })
      );

      assert.equal(receipt.status, "candidate");
      assert.equal(receipt.effectsSettled, true);
      assert.ok(receipt.candidatePath !== null);
      assert.notEqual(receipt.candidatePath, repoDir);
      assert.equal(existsSync(path.join(receipt.candidatePath, ".git")), false);
      assert.deepEqual(receipt.changedPaths, ["src/export/csv.mjs"]);
      assert.ok(typeof receipt.candidateSignature === "string" && receipt.candidateSignature.length > 0);
      assert.equal(receipt.cost.state, "known");

      const c1 = await runCsvDemoCheck(receipt.candidatePath, "check-c1-header");
      const c2 = await runCsvDemoCheck(receipt.candidatePath, "check-c2-empty");
      const c3 = await runCsvDemoCheck(receipt.candidatePath, "check-c3-keep-columns");
      const c3Hidden = await runCsvDemoCheck(receipt.candidatePath, "check-c3-keep-hidden");
      assert.equal(c1.passed, true, c1.stderr);
      assert.equal(c2.passed, false);
      assert.equal(c3.passed, true, c3.stderr);
      assert.equal(c3Hidden.passed, true, c3Hidden.stderr);

      // Source repo is 100% untouched.
      const baselineExporterAfter = await readFile(path.join(repoDir, "src/export/csv.mjs"));
      assert.equal(baselineExporterBefore.equals(baselineExporterAfter), true);
      const gitStatus = execFileSync("git", ["-C", repoDir, "status", "--porcelain"], {
        encoding: "utf8",
        windowsHide: true
      });
      assert.equal(gitStatus.trim(), "");
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("2) w2-break-c3 passes c2-empty and fails c3-keep-columns with column-swap error", async () => {
    const tempRoot = await createTempDir("w2-break");
    try {
      const repoDir = path.join(tempRoot, "repo");
      const workspaceRoot = path.join(tempRoot, "workspaces");
      const fixture = await createCsvDemoFixtureRepo(repoDir);

      const pod = createCsvDemoFakeWorker("w2-break-c3", { workspaceRoot });
      const receipt = await pod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-w2-1",
          itemId: "w2",
          lineageId: "lin-w2",
          attemptOrdinal: 1
        })
      );

      assert.equal(receipt.status, "candidate");
      assert.ok(receipt.candidatePath !== null);

      const c2 = await runCsvDemoCheck(receipt.candidatePath, "check-c2-empty");
      const c3 = await runCsvDemoCheck(receipt.candidatePath, "check-c3-keep-columns");
      const c3Hidden = await runCsvDemoCheck(receipt.candidatePath, "check-c3-keep-hidden");

      assert.equal(c2.passed, true, c2.stderr);
      assert.equal(c2.exitCode, 0);

      assert.equal(c3.passed, false);
      assert.equal(c3.exitCode, 1);
      assert.match(c3.stderr, /column-swap/i);
      assert.match(c3.stderr, /amount/);
      assert.match(c3.stderr, /status/);

      assert.equal(c3Hidden.passed, false);
      assert.equal(c3Hidden.exitCode, 1);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("3) w2-fixed passes all 4 checks, exports valid UTF-8 BOM CSV, and supports per-item/attempt scripted switching & non-HEAD baseHead", async () => {
    const tempRoot = await createTempDir("w2-fixed");
    try {
      const repoDir = path.join(tempRoot, "repo");
      const workspaceRoot = path.join(tempRoot, "workspaces");
      const fixture = await createCsvDemoFixtureRepo(repoDir);

      // Scripted modes across w1 and w2 attempts 1 & 2.
      const pod = createCsvDemoFakeWorker(
        {
          w1: "w1-pass",
          w2: ["w2-break-c3", "w2-fixed"]
        },
        { workspaceRoot }
      );

      const w1Receipt = await pod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-w1-1",
          itemId: "w1"
        })
      );
      assert.equal(w1Receipt.status, "candidate");
      assert.ok(w1Receipt.candidatePath !== null);

      // Simulate integrating w1 onto goal/csv-export ref while keeping repoDir checked out on main!
      const w1CsvBytes = await readFile(path.join(w1Receipt.candidatePath, "src/export/csv.mjs"));
      const blobSha = execFileSync("git", ["-C", repoDir, "hash-object", "-w", "--stdin"], {
        input: w1CsvBytes,
        encoding: "utf8",
        windowsHide: true
      }).trim();
      const baseTree = execFileSync("git", ["-C", repoDir, "ls-tree", "-r", fixture.initialHead], {
        encoding: "utf8",
        windowsHide: true
      });
      assert.match(baseTree, /src\/export\/csv\.mjs/);
      // Create a branch commit on goal/csv-export in an isolated git index without touching main worktree.
      const tempIndex = path.join(tempRoot, "goal.index");
      execFileSync("git", ["-C", repoDir, "read-tree", fixture.initialHead], {
        env: { ...process.env, GIT_INDEX_FILE: tempIndex },
        windowsHide: true
      });
      execFileSync(
        "git",
        ["-C", repoDir, "update-index", "--cacheinfo", `100644,${blobSha},src/export/csv.mjs`],
        {
          env: { ...process.env, GIT_INDEX_FILE: tempIndex },
          windowsHide: true
        }
      );
      const goalTreeSha = execFileSync("git", ["-C", repoDir, "write-tree"], {
        env: { ...process.env, GIT_INDEX_FILE: tempIndex },
        encoding: "utf8",
        windowsHide: true
      }).trim();
      const goalCommitSha = execFileSync(
        "git",
        ["-C", repoDir, "commit-tree", goalTreeSha, "-p", fixture.initialHead, "-m", "integrate w1"],
        {
          encoding: "utf8",
          windowsHide: true
        }
      ).trim();
      execFileSync("git", ["-C", repoDir, "update-ref", CSV_DEMO_V1.goalBranchRef, goalCommitSha], {
        windowsHide: true
      });

      // Attempt 1 of w2 -> w2-break-c3 (materialized from goalCommitSha while repoDir is still on main!)
      const w2Attempt1 = await pod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: goalCommitSha,
          attemptId: "att-w2-1",
          itemId: "w2",
          lineageId: "lin-w2",
          attemptOrdinal: 1
        })
      );
      assert.equal(w2Attempt1.status, "candidate");
      assert.ok(w2Attempt1.candidatePath !== null);

      // Attempt 2 of w2 -> w2-fixed
      const w2Attempt2 = await pod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: goalCommitSha,
          attemptId: "att-w2-2",
          itemId: "w2",
          lineageId: "lin-w2",
          attemptOrdinal: 2
        })
      );
      assert.equal(w2Attempt2.status, "candidate");
      assert.ok(w2Attempt2.candidatePath !== null);
      assert.notEqual(w2Attempt2.candidateSignature, w2Attempt1.candidateSignature);

      // Determinism check: running w2-fixed again against the same baseHead gives identical signature.
      const repeatPod = createCsvDemoFakeWorker("w2-fixed", { workspaceRoot });
      const w2Repeat = await repeatPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: goalCommitSha,
          attemptId: "att-w2-repeat",
          itemId: "w2",
          lineageId: "lin-w2",
          attemptOrdinal: 2
        })
      );
      assert.equal(w2Repeat.candidateSignature, w2Attempt2.candidateSignature);

      // All 4 checks in CSV_DEMO_CHECK_RECIPES pass on w2-fixed!
      for (const recipe of Object.values(CSV_DEMO_CHECK_RECIPES)) {
        const res = await runCsvDemoCheck(w2Attempt2.candidatePath, recipe.recipeId);
        assert.equal(res.passed, true, `${recipe.recipeId} failed: ${res.stderr}`);
        assert.equal(res.exitCode, 0);
      }

      // Direct UTF-8 BOM + CSV structure check.
      const exporterUrl = pathToFileURL(path.join(w2Attempt2.candidatePath, "src/export/csv.mjs")).href;
      const mod = (await import(exporterUrl)) as {
        exportOrdersCsv: (
          orders: readonly {
            orderId: string;
            customer: string;
            amount: string;
            status: string;
            createdAt: string;
            region: string;
          }[]
        ) => string;
      };
      const csvText = mod.exportOrdersCsv([
        {
          orderId: "ORD-1001",
          customer: "张三",
          amount: "199.00",
          status: "paid",
          createdAt: "2026-11-30",
          region: "北京"
        }
      ]);
      const csvBytes = Buffer.from(csvText, "utf8");
      assert.equal(csvBytes[0], 0xef);
      assert.equal(csvBytes[1], 0xbb);
      assert.equal(csvBytes[2], 0xbf);
      assert.equal(csvText.includes("\r"), false);
      assert.equal(
        csvText,
        `\uFEFF${CSV_DEMO_BILINGUAL_HEADER}\nORD-1001,张三,199.00,paid,2026-11-30,北京`
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("4) rejects protected-path tampering, out-of-scope edits, deletions, symlinks, and invalid inputs, cleaning up candidate", async () => {
    const tempRoot = await createTempDir("scope");
    try {
      const repoDir = path.join(tempRoot, "repo");
      const workspaceRoot = path.join(tempRoot, "workspaces");
      await mkdir(workspaceRoot, { recursive: true });
      const fixture = await createCsvDemoFixtureRepo(repoDir);

      // Add a symlink inside repoDir to verify source symlinks are skipped on copy.
      const externalDir = path.join(tempRoot, "external-target");
      await mkdir(externalDir, { recursive: true });
      await writeFile(path.join(externalDir, "secret.txt"), "do-not-copy\n", "utf8");
      await symlink(externalDir, path.join(repoDir, "linked-external"), "junction");

      // 4a) Protected-path tampering (even if allowedWritePaths overlaps checks!)
      const protectedPod = createCsvDemoFakeWorker("scope-violation-protected", { workspaceRoot });
      const protectedReceipt = await protectedPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-prot",
          allowedWritePaths: ["src/export", "checks"],
          protectedPaths: ["checks"]
        })
      );
      assert.equal(protectedReceipt.status, "failed");
      assert.equal(protectedReceipt.failureClass, "scope-violation");
      assert.equal(protectedReceipt.candidatePath, null);
      assert.equal(protectedReceipt.candidateSignature, null);
      assert.equal(protectedReceipt.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 4b) Out-of-scope edit (README.md)
      const outsidePod = createCsvDemoFakeWorker("scope-violation-outside", { workspaceRoot });
      const outsideReceipt = await outsidePod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-out",
          allowedWritePaths: ["src/export"],
          protectedPaths: ["checks"]
        })
      );
      assert.equal(outsideReceipt.status, "failed");
      assert.equal(outsideReceipt.failureClass, "scope-violation");
      assert.equal(outsideReceipt.candidatePath, null);
      assert.equal(outsideReceipt.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 4c) Deleting a protected file
      const deleteProtectedPod = new IsolatedWorkerPod(
        async ({ workspacePath }) => {
          // Also verify the source junction was skipped when creating the workspace!
          assert.equal(existsSync(path.join(workspacePath, "linked-external")), false);
          await unlink(path.join(workspacePath, "checks/c3-keep-columns.mjs"));
          return { reportSummary: "Deleted check script." };
        },
        { workspaceRoot }
      );
      const deleteProtectedReceipt = await deleteProtectedPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-del-prot"
        })
      );
      assert.equal(deleteProtectedReceipt.status, "failed");
      assert.equal(deleteProtectedReceipt.failureClass, "scope-violation");
      assert.equal(deleteProtectedReceipt.candidatePath, null);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 4d) Worker creating a symlink/junction inside allowedWritePaths
      const symlinkEscapePod = new IsolatedWorkerPod(
        async ({ workspacePath }) => {
          await symlink(externalDir, path.join(workspacePath, "src/export/escape-link"), "junction");
          return { reportSummary: "Created junction inside allowed path." };
        },
        { workspaceRoot }
      );
      const symlinkReceipt = await symlinkEscapePod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-sym"
        })
      );
      assert.equal(symlinkReceipt.status, "failed");
      assert.equal(symlinkReceipt.failureClass, "scope-violation");
      assert.equal(symlinkReceipt.candidatePath, null);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 4e) Input validation checks
      await assert.rejects(
        () =>
          protectedPod.runWorker(
            makeRunInput({ repoPath: repoDir, baseHead: fixture.initialHead, maxCostMicros: 0 })
          ),
        DomainValidationError
      );
      await assert.rejects(
        () =>
          protectedPod.runWorker(
            makeRunInput({
              repoPath: repoDir,
              baseHead: fixture.initialHead,
              kind: "research",
              allowedWritePaths: ["src/export"]
            })
          ),
        DomainValidationError
      );
      await assert.rejects(
        () =>
          protectedPod.runWorker(
            makeRunInput({
              repoPath: repoDir,
              baseHead: fixture.initialHead,
              allowedWritePaths: ["../escape"]
            })
          ),
        DomainValidationError
      );
      await assert.rejects(
        () =>
          protectedPod.runWorker(
            makeRunInput({
              repoPath: repoDir,
              baseHead: fixture.initialHead,
              allowedWritePaths: [".git"]
            })
          ),
        DomainValidationError
      );
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("5) research forbids writes, experiment disposes sandbox, fail cleans up, and timeout/AbortSignal cancel cleanly with effectsSettled: true", async () => {
    const tempRoot = await createTempDir("modes");
    try {
      const repoDir = path.join(tempRoot, "repo");
      const workspaceRoot = path.join(tempRoot, "workspaces");
      await mkdir(workspaceRoot, { recursive: true });
      const fixture = await createCsvDemoFixtureRepo(repoDir);

      // 5a) Clean research-report succeeds and disposes workspace
      const researchPod = createCsvDemoFakeWorker("research-report", { workspaceRoot });
      const researchOk = await researchPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-res-ok",
          kind: "research",
          allowedWritePaths: []
        })
      );
      assert.equal(researchOk.status, "done");
      assert.equal(researchOk.candidatePath, null);
      assert.equal(researchOk.candidateSignature, null);
      assert.equal(researchOk.effectsSettled, true);
      assert.match(researchOk.reportSummary, /src\/export\/csv\.mjs/);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 5b) Research attempting any mutation fails closed with scope-violation
      const mutatingResearchPod = createCsvDemoFakeWorker("w1-pass", { workspaceRoot });
      const researchBad = await mutatingResearchPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-res-bad",
          kind: "research",
          allowedWritePaths: []
        })
      );
      assert.equal(researchBad.status, "failed");
      assert.equal(researchBad.failureClass, "scope-violation");
      assert.equal(researchBad.candidatePath, null);
      assert.equal(researchBad.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 5c) Experiment runs in sandbox and always disposes workspace afterwards
      const experimentPod = new IsolatedWorkerPod(
        async ({ workspacePath }) => {
          await writeFile(path.join(workspacePath, "scratch-bench.txt"), "42ms\n", "utf8");
          return { reportSummary: "Measured CSV throughput in sandbox." };
        },
        { workspaceRoot }
      );
      const experimentReceipt = await experimentPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-exp-1",
          kind: "experiment",
          allowedWritePaths: []
        })
      );
      assert.equal(experimentReceipt.status, "done");
      assert.equal(experimentReceipt.candidatePath, null);
      assert.equal(experimentReceipt.candidateSignature, null);
      assert.equal(experimentReceipt.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 5d) Timeout cancels cleanly and cleans up temp workspace
      const timeoutPod = createCsvDemoFakeWorker("timeout", { workspaceRoot });
      const timeoutReceipt = await timeoutPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-timeout",
          timeoutMs: 40
        })
      );
      assert.equal(timeoutReceipt.status, "cancelled");
      assert.equal(timeoutReceipt.failureClass, "timeout");
      assert.equal(timeoutReceipt.candidatePath, null);
      assert.equal(timeoutReceipt.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 5e) External AbortSignal cancels mid-flight cleanly
      const abortController = new AbortController();
      const externalCancelPod = new IsolatedWorkerPod(
        async ({ workspacePath, signal }) => {
          await writeFile(path.join(workspacePath, "src/export/csv.mjs"), "// partial\n", "utf8");
          abortController.abort(new Error("user cancelled"));
          await new Promise<void>((_, reject) => {
            if (signal.aborted) {
              reject(new Error("aborted"));
              return;
            }
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
          return { reportSummary: "unreachable" };
        },
        { workspaceRoot }
      );
      const cancelledReceipt = await externalCancelPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-abort",
          timeoutMs: 5_000
        }),
        abortController.signal
      );
      assert.equal(cancelledReceipt.status, "cancelled");
      assert.equal(cancelledReceipt.failureClass, "cancelled");
      assert.equal(cancelledReceipt.candidatePath, null);
      assert.equal(cancelledReceipt.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);

      // 5f) Explicit fail mode cleans up workspace
      const failPod = createCsvDemoFakeWorker("fail", { workspaceRoot });
      const failReceipt = await failPod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-fail"
        })
      );
      assert.equal(failReceipt.status, "failed");
      assert.equal(failReceipt.candidatePath, null);
      assert.equal(failReceipt.effectsSettled, true);
      assert.deepEqual(await readdir(workspaceRoot), []);
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("does not start a worker cancelled during workspace preparation", async (t) => {
    const root = await createTempDir("preparation-cancel");
    t.after(() => rm(root, { recursive: true, force: true }));
    const repoPath = path.join(root, "repo");
    const workspaceRoot = path.join(root, "workspaces");
    await mkdir(repoPath);
    await mkdir(workspaceRoot);
    const controller = new AbortController();
    let calls = 0;
    const pod = new IsolatedWorkerPod(async () => {
      calls++;
      return { reportSummary: "unexpected dispatch", cost: { state: "known", micros: 9 } };
    }, {
      // Trigger a real signal between admission and dispatch without relying on a timer.
      get workspaceRoot() {
        controller.abort();
        return workspaceRoot;
      }
    });
    const receipt = await pod.runWorker(makeRunInput({ repoPath, baseHead: "fixture" }), controller.signal);
    assert.equal(receipt.status, "cancelled");
    assert.equal(calls, 0);
    assert.equal(receipt.candidatePath, null);
    assert.equal(receipt.effectsSettled, true);
    assert.deepEqual(receipt.cost, { state: "known", micros: 0 });
    assert.deepEqual(await readdir(workspaceRoot), []);
  });

  for (const stop of ["cancelled", "timeout"] as const) {
    it(`never releases a candidate when stopped during the output scan (${stop})`, async (t) => {
      const root = await createTempDir("scan-cancel");
      t.after(() => rm(root, { recursive: true, force: true }));
      const repoPath = path.join(root, "repo");
      const workspaceRoot = path.join(root, "workspaces");
      await mkdir(repoPath);
      const controller = new AbortController();
      const input = makeRunInput({ repoPath, baseHead: "fixture" });
      if (stop === "timeout") t.mock.timers.enable({ apis: ["setTimeout"] });
      const pod = new IsolatedWorkerPod(async ({ workspacePath }) => {
        await mkdir(path.join(workspacePath, "src/export"), { recursive: true });
        await writeFile(path.join(workspacePath, "src/export/csv.mjs"), "export default 27;");
        // Handler resolution runs as microtasks. The scan must yield for real filesystem I/O.
        setImmediate(() => {
          if (stop === "timeout") t.mock.timers.tick(input.timeoutMs);
          else controller.abort();
        });
        return { reportSummary: "generated", cost: { state: "known", micros: 27 }, effectsSettled: stop !== "timeout" };
      }, { workspaceRoot });
      const receipt = await pod.runWorker(input, controller.signal);
      assert.equal(receipt.status, "cancelled");
      assert.equal(receipt.failureClass, stop);
      assert.equal(receipt.candidatePath, null);
      assert.equal(receipt.candidateSignature, null);
      assert.equal(receipt.effectsSettled, stop !== "timeout");
      assert.deepEqual(receipt.cost, { state: "known", micros: 27 });
      assert.deepEqual(await readdir(workspaceRoot), []);
    });
  }

  for (const [boundary, maxWorkspaceFiles, maxWorkspaceBytes] of [
    ["file count", 1, 6], ["cumulative bytes", 2, 5], ["exact limits", 2, 6]
  ] as const) {
    it(`checks post-run workspace ${boundary} before releasing a candidate`, async (t) => {
      const root = await createTempDir("post-run-size");
      t.after(() => rm(root, { recursive: true, force: true }));
      const repoPath = path.join(root, "repo");
      const workspaceRoot = path.join(root, "workspaces");
      await mkdir(repoPath);
      await writeFile(path.join(repoPath, "base.txt"), "abc");
      const pod = new IsolatedWorkerPod(async ({ workspacePath }) => {
        await writeFile(path.join(workspacePath, "new.txt"), "中");
        return { reportSummary: "wrote file", cost: { state: "known", micros: 9 } };
      }, { workspaceRoot, maxWorkspaceFiles, maxWorkspaceBytes });
      const receipt = await pod.runWorker(makeRunInput({
        repoPath, baseHead: "fixture", contextFiles: [], allowedWritePaths: ["new.txt"]
      }));
      assert.deepEqual(receipt.cost, { state: "known", micros: 9 });
      assert.equal(receipt.effectsSettled, true);
      if (boundary === "exact limits") {
        assert.equal(receipt.status, "candidate");
        assert.deepEqual(receipt.changedPaths, ["new.txt"]);
      } else {
        assert.equal(receipt.status, "failed");
        assert.equal(receipt.failureClass, "scope-violation");
        assert.equal(receipt.candidatePath, null);
        assert.equal(receipt.candidateSignature, null);
        assert.deepEqual(await readdir(workspaceRoot), []);
      }
    });
  }

  it("reads tracked route names and long tree paths without accepting them as write policies", async () => {
    const root = await createTempDir("tree-paths");
    try {
      const repoPath = path.join(root, "repo");
      await createCsvDemoFixtureRepo(repoPath);
      const files = ["src/routes/[id].mjs", "src/{locale}/index.ts", "long/".repeat(53) + "page.ts"];
      for (const name of files) {
        const fullPath = path.join(repoPath, name);
        await mkdir(path.dirname(fullPath), { recursive: true });
        await writeFile(fullPath, name);
      }
      execFileSync("git", ["-C", repoPath, "-c", "core.longpaths=true", "add", "--all"]);
      execFileSync("git", ["-C", repoPath, "-c", "core.longpaths=true", "commit", "-m", "add routes"]);
      const input = makeRunInput({ repoPath, baseHead: "HEAD" });
      const seen: string[] = [];
      const pod = new IsolatedWorkerPod(async ({ workspacePath }) => {
        for (const name of files) seen.push(await readFile(path.join(workspacePath, name), "utf8"));
        return { reportSummary: "read routes", cost: { state: "known", micros: 0 } };
      });
      for (const name of files) {
        await assert.rejects(pod.runWorker({ ...input, allowedWritePaths: [name] }), /literal relative/);
      }
      const receipt = await pod.runWorker({ ...input, kind: "research", allowedWritePaths: [] });
      assert.equal(receipt.status, "done");
      assert.deepEqual(seen, files);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("uses the requested Git commit even at HEAD and refuses unresolved bases before dispatch", async () => {
    const root = await createTempDir("committed-base");
    try {
      const repoPath = path.join(root, "repo");
      const { initialHead } = await createCsvDemoFixtureRepo(repoPath);
      const file = "src/export/csv.mjs";
      const expected = execFileSync("git", ["-C", repoPath, "show", initialHead + ":" + file], { encoding: "utf8" });
      await writeFile(path.join(repoPath, file), "local edits");
      await writeFile(path.join(repoPath, "local.txt"), "not committed");
      const seen: string[] = [];
      const pod = new IsolatedWorkerPod(async ({ workspacePath }) => {
        seen.push(await readFile(path.join(workspacePath, file), "utf8"));
        assert.equal(existsSync(path.join(workspacePath, "local.txt")), false);
        return { reportSummary: "inspected", cost: { state: "known", micros: 0 } };
      }, { workspaceRoot: path.join(root, "workspaces") });
      const input = makeRunInput({ repoPath, baseHead: initialHead, kind: "research", allowedWritePaths: [] });
      const result = await pod.runWorker(input);
      assert.deepEqual(seen, [expected]);
      assert.equal(result.status, "done");
      await assert.rejects(pod.runWorker({ ...input, baseHead: "missing-base" }), /valid git commit/);
      assert.equal(seen.length, 1);
      assert.deepEqual(await readdir(path.join(root, "workspaces")), []);
      assert.equal(await readFile(path.join(repoPath, file), "utf8"), "local edits");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("cancellation cannot settle a handler still running after the grace period", async () => {
    const tempRoot = await createTempDir("cancel-pending");
    const controller = new AbortController();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    try {
      const pod = new IsolatedWorkerPod(async ({ reportCost }) => {
        reportCost({ state: "known", micros: 7 });
        controller.abort();
        await pending;
        return { reportSummary: "finished later" };
      });
      const fixture = await createCsvDemoFixtureRepo(tempRoot);
      const receipt = await pod.runWorker(makeRunInput({ repoPath: tempRoot, baseHead: fixture.initialHead }), controller.signal);
      assert.equal(receipt.status, "cancelled");
      assert.equal(receipt.candidatePath, null);
      assert.equal(receipt.effectsSettled, false);
      assert.deepEqual(receipt.cost, { state: "unknown", observedMicros: 7, reservedMicros: 500_000 });
    } finally {
      finish();
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("6) preserves unknown-cost reporting truthfully and complies with ADR-008 (zero cryptographic hash primitives)", async () => {
    const tempRoot = await createTempDir("unknown-cost");
    try {
      const repoDir = path.join(tempRoot, "repo");
      const workspaceRoot = path.join(tempRoot, "workspaces");
      const fixture = await createCsvDemoFixtureRepo(repoDir);

      const pod = new IsolatedWorkerPod(createCsvDemoFakeWorkerHandler("unknown-cost"), { workspaceRoot });
      const receipt = await pod.runWorker(
        makeRunInput({
          repoPath: repoDir,
          baseHead: fixture.initialHead,
          attemptId: "att-unk-cost",
          maxCostMicros: 750_000
        })
      );

      assert.equal(receipt.status, "candidate");
      assert.equal(receipt.effectsSettled, true);
      assert.deepEqual(receipt.cost, {
        state: "unknown",
        observedMicros: 40_000,
        reservedMicros: 750_000
      });

      // ADR-008 source scan over src/long-task/worker/*.ts
      const workerSrcDir = path.resolve(process.cwd(), "src/long-task/worker");
      const workerFiles = (await readdir(workerSrcDir)).filter((name) => name.endsWith(".ts"));
      assert.ok(workerFiles.length >= 3);
      for (const fileName of workerFiles) {
        const source = await readFile(path.join(workerSrcDir, fileName), "utf8");
        assert.doesNotMatch(source, /createHash|sha256|sha-256/i);
      }
    } finally {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });
});
