import { test } from "node:test";
import assert from "node:assert/strict";
import { createDeliveryPanel, projectDelivery, projectGoalPreview, renderDelivery, renderProgress } from "../../../src/long-task/cli/index.js";
import { CSV_DEMO_V1 as csv } from "../../../src/long-task/contracts/index.js";

const goal = { goalId: "csv-export", goalVersion: 1 };
const evidence = { ...goal, checkReceipt: { phase: "pre-merge-main" },
  items: [{ ...goal, itemId: "W2", status: "blocked", blockedReason: "核对\n\u001b[2J" }] };

test("progress updates once per visible change without echoing host reasons or inferring a pause", () => {
  const pages: string[][] = [];
  const panel = createDeliveryPanel({ hasUI: true, ui: {
    setWidget(_key, lines) { if (lines) pages.push(lines); }, async select() { assert.fail("progress cannot prompt"); }
  } });
  const item = { ...goal, itemId: "W2", attemptsUsed: 2, status: "running", blockedReason: "private-value" };
  const paused = { ...item, status: "paused-needs-human" };
  const view = projectDelivery({ ...goal, items: [item] });
  panel.progress(view);
  panel.progress(view);
  assert.deepEqual(pages, [["csv-export v1 · W2 执行中"]]);
  for (const reason of ["private-value", "another-private-value"]) {
    const stopped = projectDelivery({ ...goal, items: [paused], runResult: { status: paused.status, item: paused, reason } });
    panel.progress(stopped);
    assert.doesNotMatch(renderDelivery(stopped), /private-value|两振|重试/);
  }
  assert.equal(pages.length, 2);
  assert.match(pages[1]![0]!, /W2 暂停，等待人工决定/);
  for (const stale of [{ ...paused, goalVersion: 2 }, item, { ...paused, attemptsUsed: 1 }]) {
    const mixed = projectDelivery({ ...goal, items: [paused], runResult: { status: paused.status, item: stale } });
    assert.match(renderProgress(mixed), /结果未知，待核对/);
  }
});

test("Pi shows all lines of the CLI projection, once per change, with cancel and no-UI paths", async () => {
  const view = projectDelivery(evidence);
  const pages: string[][] = [];
  let prompts = 0;
  const ui = {
    setWidget(_key: string, lines: string[] | undefined) { pages.push(lines ?? []); },
    async select(_title: string, options: string[]) {
      prompts++;
      return prompts === 1 ? options.find(option => option === "下一页") : undefined;
    }
  };
  const silent = createDeliveryPanel({ hasUI: false, ui });
  silent.progress(view);
  await silent.show(view);
  silent.close();
  assert.equal(prompts, 0);
  assert.equal(pages.length, 0);
  const panel = createDeliveryPanel({ hasUI: true, ui });
  await panel.show(view);
  assert.ok(pages.length > 1);
  assert.ok(pages.every(lines => lines.length <= 10));
  const text = pages.flatMap(lines => lines.slice(1)).join("\n");
  assert.equal(text, renderDelivery(view));
  assert.ok(!text.includes("\u001b"));
  assert.match(text, /C4.*待验/);
  const count = pages.length;
  await panel.show(projectDelivery(evidence));
  assert.equal(pages.length, count);
  await panel.show({ history: undefined });
  assert.match(pages.at(-1)!.join("\n"), /结果未知，待核对/);
  panel.close();
  panel.close();
  assert.equal(pages.length, count + 2);
  assert.deepEqual(pages.at(-1), []);
});

test("Pi reads an incomplete A draft without prompting for answers or showing internal details", async () => {
  const lines: string[] = [];
  const panel = createDeliveryPanel({ hasUI: true, ui: {
    setWidget(_key, page) { if (page) lines.push(...page.slice(1)); }, async select() { assert.fail("no answer prompt"); }
  } });
  const view = projectGoalPreview({ ok: false, fault: "A 内部错误", detail: "private-detail", projection: {
    goalId: "csv", version: 2, status: "被拒", clauseIds: [], openQuestions: [], rejectReasons: ["A 内部错误"] } });
  await panel.show(view);
  await panel.show(view);
  assert.equal(lines.join("\n"), renderDelivery(view));
  assert.match(lines.join("\n"), /A 内部错误/);
  assert.doesNotMatch(JSON.stringify(view), /private-detail/);
});

test("a late navigation choice cannot replace a newer snapshot", async () => {
  const pages: string[][] = [];
  const pending = Promise.withResolvers<string | undefined>();
  const panel = createDeliveryPanel({ hasUI: true, ui: {
    setWidget(_key: string, lines: string[] | undefined) { pages.push(lines ?? []); },
    select() { return pending.promise; }
  } });
  const old = panel.show(projectDelivery(evidence));
  await panel.show({ history: undefined });
  pending.resolve("下一页");
  await old;
  assert.equal(pages.length, 2);
  assert.match(pages.at(-1)!.join("\n"), /结果未知，待核对/);
});

test("manual trial status changes refresh the same panel even when all automatic checks pass", async () => {
  const sample = { byteLength: 5, sha256: "b".repeat(64) };
  const ids = { ...goal, checkRunId: "ck", preMergedTreeId: "tree" };
  const snapshot = { ...ids, trialArtifacts: [{ clauseId: "C4", exportedPath: "sample.csv", byteLength: 5 }] };
  const results = Object.entries(csv.recipes).flatMap(([clauseId, recipes]) => recipes.map(recipeId => ({ clauseId, recipeId, status: "pass" })));
  const checkReceipt = { checkRunId: ids.checkRunId, attemptId: "try", checkedHeadOrCandidate: "tree", phase: "pre-merge-main", allPassed: true, results };
  const lines: string[] = [];
  const panel = createDeliveryPanel({ hasUI: true, ui: {
    setWidget(_key, page) { if (page) lines.push(...page.slice(1)); },
    async select(_title, choices) { return choices.find(choice => choice === "下一页"); }
  } });
  for (const [outcome, expected] of [["untried", /C4.*待验/], ["fail", /C4.*不对/], ["pass", /C4.*通过/]] as const) {
    const trial = { ...ids, sampleSha256: sample.sha256, manualResults: [{ clauseId: "C4", outcome }] };
    const view = projectDelivery({ ...goal, snapshot, checkReceipt }, { sample, trial });
    await panel.show(view);
    const text = lines.splice(0).join("\n");
    assert.equal(text, renderDelivery(view));
    assert.match(text, expected);
    assert.match(text, /预合并检查通过/);
    assert.match(text, /收货已禁用/);
    assert.doesNotMatch(text, /已合入|已收货/);
  }
});
