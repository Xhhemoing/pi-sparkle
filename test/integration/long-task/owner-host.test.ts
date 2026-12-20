import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { createSparkleExtension } from "../../../extensions/pi-sparkle/index.js";
import { createOwnerHost } from "../../../src/long-task/goal/owner-host.js";
import { delivered } from "../../../src/long-task/goal/goal-delivery.js";
import type { GoalCard } from "../../../src/long-task/goal/goal-card.js";
import { projectDelivery } from "../../../src/long-task/cli/delivery-evidence.js";
import { CSV_DEMO_V1 as csv } from "../../../src/long-task/contracts/index.js";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "试用 27-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const card: GoalCard = JSON.parse(await readFile("test/fixtures/long-task/goal/goal-shared-c1c4-v11.json", "utf8")).card;
  card.repoPath = join(dir, "repo");
  card.deadlineUtc = "2099-01-02T00:00:00.000Z";
  const state = { actorId: "test-operator", draft: delivered(card, {
    goalId: card.goalId, version: card.version, clauseIds: card.clauses.map(c => c.clauseId),
    status: "草案", openQuestions: [], rejectReasons: []
  }) };
  const samplePath = join(dir, "sample.csv");
  const bytes = Buffer.from("订单,金额\n27,85.70");
  await writeFile(samplePath, bytes);
  const sample = { byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const ids = { goalId: card.goalId, goalVersion: card.version };
  const snapshot = { ...ids, goalHash: state.draft.goalHash, preMergedTreeId: "pre27", checkRunId: "run27",
    observedMainHead: "main27", observedGoalHead: "goal27", trialArtifacts: [{ clauseId: "C4", exportedPath: "sample.csv", ...sample }] };
  const checkReceipt = { phase: "pre-merge-main" as const, attemptId: "W2:2", checkedHeadOrCandidate: "pre27", checkRunId: "run27",
    allPassed: true, results: Object.entries(csv.recipes).flatMap(([clauseId, recipes]) =>
      recipes.map(recipeId => ({ clauseId, recipeId, status: "pass" as const, summary: "checked" }))) };
  const evidence = { mainHead: "main27", goalHead: "goal27", snapshot, checkReceipt, samplePath, settled: true };
  const options = { directory: join(dir, "trusted"), current: async () => state, delivery: async () => evidence };
  const open = () => createOwnerHost(options);
  const notices: string[] = [], prompts: string[] = [];
  const ui = { async confirm(title: string, detail: string) { prompts.push(title + detail); return true; },
    async select(_title: string, choices: string[]): Promise<string | undefined> {
      return choices.find(s => ["试用通过", "同意交货"].includes(s));
    }, notify(message: string) { notices.push(message); } };
  return { open, ui, state, options, evidence, card, prompts, notices, sample, ids, bytes };
}

async function extensionFor(host?: ReturnType<typeof createOwnerHost>) {
  const loader = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { loadExtensionFromFactory } = await import(loader.href);
  return loadExtensionFromFactory(createSparkleExtension(host ? { owner: host } : {}), process.cwd(),
    createEventBus(), createExtensionRuntime());
}

test("Pi only binds the owner command when configured, ignores argv and no-UI, then reads back after restart", async t => {
  const f = await fixture(t);
  assert.equal((await extensionFor()).commands.has("sparkle-owner"), false);
  const extension = await extensionFor(f.open());
  const command = extension.commands.get("sparkle-owner");
  assert.ok(command);
  assert.equal(extension.tools.has("sparkle-owner"), false);
  const ctx = { hasUI: true, ui: f.ui };
  await command.handler("accept-merge", ctx);
  await command.handler("", { ...ctx, hasUI: false });
  assert.equal(f.prompts.length, 0);
  assert.equal((await f.open().read()).approval, null);
  await command.handler("", ctx);
  assert.ok(f.prompts[0]?.includes(f.card.repoPath));
  assert.ok(f.prompts[0]?.includes("check-c3-keep-columns"));
  const { approval } = await f.open().read();
  assert.equal(approval?.approverId, "test-operator");
  assert.deepEqual(await f.open().approvalLookup.getApproval("csv-export", 1, f.state.draft.goalHash), approval);
  assert.equal(await f.open().approvalLookup.getApproval("csv-export", 1, "another-card"), null);
  await command.handler("", ctx);
  const { trial, decision } = await f.open().read();
  assert.equal(decision, null);
  assert.ok(trial && !("decision" in trial));
  assert.equal(projectDelivery({ ...f.ids, goal: f.card, snapshot: f.evidence.snapshot,
    checkReceipt: f.evidence.checkReceipt }, { sample: f.sample, trial }).trial.outcome, "pass");
  await command.handler("", ctx);
  assert.equal((await f.open().read()).decision?.decision, "accept-merge");
  await command.handler("", ctx);
  assert.equal(f.prompts.length, 3);
  assert.match(f.notices.at(-1)!, /同意交货.*未合入/);
  const changed = { ...f.card, budgetMicros: 1 };
  f.state.draft = delivered(changed, f.state.draft.projection);
  assert.equal((await f.open().read()).approval, null);
  assert.equal((await f.open().read()).decision, null);
});

test("no authority from questions, revoked operator, stale card, cancelled confirmation or absent delivery", async t => {
  const f = await fixture(t);
  const original = structuredClone(f.state.draft);
  f.state.draft.projection.openQuestions.push({ questionId: "Q1", text: "which currency?" });
  f.state.draft.projection.status = "待回答问题";
  await assert.rejects(f.open().review(f.ui));
  f.state.draft = structuredClone(original);
  await f.open().review({ ...f.ui, confirm: async () => false });
  assert.equal((await f.open().read()).approval, null);
  const controller = new AbortController();
  await assert.rejects(f.open().review({ ...f.ui, confirm: async () => { controller.abort(); return true; } }, controller.signal));
  await assert.rejects(f.open().review({ ...f.ui, confirm: async () => { f.state.actorId = "other"; return true; } }));
  f.state.actorId = "test-operator";
  await assert.rejects(f.open().review({ ...f.ui, confirm: async () => {
    f.state.draft = delivered({ ...f.card, budgetMicros: 1 }, original.projection);
    return true;
  } }));
  f.state.draft = original;
  assert.equal((await f.open().read()).approval, null);
  const noDelivery = createOwnerHost({ ...f.options, delivery: async () => null });
  await noDelivery.review(f.ui);
  const count = f.prompts.length;
  await noDelivery.review(f.ui);
  assert.equal(f.prompts.length, count);
  assert.equal((await noDelivery.read()).decision, null);
});

test("a different file of equal size or stale tree cannot inherit a trial or authorize acceptance", async t => {
  const f = await fixture(t);
  await f.open().review(f.ui);
  await f.open().review(f.ui);
  const path = f.evidence.samplePath;
  await assert.rejects(f.open().review({ ...f.ui, confirm: async () => {
    await writeFile(path, Buffer.alloc(f.bytes.length, 65));
    return true;
  } }));
  await assert.rejects(f.open().read());
  await writeFile(path, f.bytes);
  assert.equal((await f.open().read()).decision, null);
  await f.open().review(f.ui);
  f.evidence.snapshot.checkRunId = f.evidence.checkReceipt.checkRunId = "new";
  assert.equal((await f.open().read()).trial, null);
  f.evidence.snapshot.checkRunId = f.evidence.checkReceipt.checkRunId = "run27";
  f.evidence.snapshot.preMergedTreeId = f.evidence.checkReceipt.checkedHeadOrCandidate = "newtree";
  assert.equal((await f.open().read()).decision, null);
  f.evidence.mainHead = "different";
  await assert.rejects(f.open().read());
  f.evidence.mainHead = "main27";
  f.evidence.settled = false;
  await assert.rejects(f.open().read());
});

test("no acceptance from clause-only coverage, an unknown operator or stale confirmations", async t => {
  const f = await fixture(t);
  await f.open().review(f.ui);
  await f.open().review(f.ui);
  const revoked = createOwnerHost({ ...f.options, current: async () => null });
  assert.equal(await revoked.approvalLookup.getApproval(f.card.goalId, f.card.version, f.state.draft.goalHash), null);
  await assert.rejects(revoked.review(f.ui));
  const old = f.evidence.checkReceipt.results;
  f.evidence.checkReceipt.results = old.filter(row => row.recipeId !== "check-c3-keep-hidden");
  await assert.rejects(f.open().review(f.ui));
  f.evidence.checkReceipt.results = old;
  const changed = { ...f.ui, confirm: async () => {
    f.evidence.goalHead = f.evidence.snapshot.observedGoalHead = "committed-again";
    return true;
  } };
  await assert.rejects(f.open().review(changed));
  assert.equal((await f.open().read()).trial, null);
  f.evidence.goalHead = f.evidence.snapshot.observedGoalHead = "goal27";
  assert.equal((await f.open().read()).decision, null);
});

test("a competing confirmation cannot overwrite the first recorded decision", async t => {
  const f = await fixture(t);
  await f.open().review(f.ui);
  await f.open().review(f.ui);
  await assert.rejects(f.open().review({ ...f.ui, confirm: async () => {
    await f.open().review({ ...f.ui, select: async () => "要求返工" });
    return true;
  } }));
  assert.equal((await f.open().read()).decision?.decision, "request-rework");
});

for (const [label, expected] of [["要求返工", "request-rework"], ["放弃", "abandon"]] as const) {
  test("a failed trial allows " + expected + " but never acceptance", async t => {
    const f = await fixture(t);
    await f.open().review(f.ui);
    await f.open().review({ ...f.ui, select: async () => "试用未通过" });
    await assert.rejects(f.open().review({ ...f.ui, select: async () => "同意交货" }));
    await f.open().review({ ...f.ui, select: async () => label });
    const read = await f.open().read();
    assert.equal(read.trial?.manualResults[0]?.outcome, "fail");
    assert.equal(read.decision?.decision, expected);
  });
}
