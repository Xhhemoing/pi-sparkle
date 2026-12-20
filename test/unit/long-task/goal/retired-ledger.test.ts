/**
 * 退役编号落盘后的行为。
 *
 * 关键一条：换一个 service 实例（相当于换一个进程）仍不许复用编号——这只能靠账落盘，
 * 内存 Map 做不到。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createApprovalStore } from "../../../../src/long-task/goal/approval-store.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { createPersistentGoalService } from "../../../../src/long-task/goal/goal-drafting.js";
import type { DraftAttempt, GoalHead } from "../../../../src/long-task/goal/goal-drafting.js";
import { createRetiredLedger } from "../../../../src/long-task/goal/retired-ledger.js";
import type { RetiredLedger } from "../../../../src/long-task/goal/retired-ledger.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const load = (name: string): Envelope =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", `${name}.json`), "utf8")) as Envelope;

const normal = load("goal-normal");
const revised = load("goal-revised");

const head: GoalHead = {
  repoPath: normal.card.repoPath,
  goalBranch: normal.card.goalBranch,
  autoIntegrateInGoalBranch: normal.card.autoIntegrateInGoalBranch,
  budgetMicros: normal.card.budgetMicros,
  deadlineUtc: normal.card.deadlineUtc,
};

const goodAttempt = (): DraftAttempt => ({
  clauses: structuredClone(normal.card.clauses),
  nonGoals: [...normal.card.nonGoals],
});

/** 改版：删掉 C5（确认框），其余照旧。 */
const reviseAttempt = (): DraftAttempt => ({
  clauses: structuredClone(revised.card.clauses),
  nonGoals: [...revised.card.nonGoals],
  retired: [{ clauseId: "C5", reason: "用户改口：导出前不再需要确认框" }],
});

/** 改版时把已退役的 C5 加回来——覆盖仍然合格，但编号被复用。 */
const reuseAttempt = (): DraftAttempt => ({
  clauses: [
    ...structuredClone(revised.card.clauses),
    {
      clauseId: "C5",
      sourceQuote: "加上中英文表头",
      kind: "new",
      description: "把确认框加回来。",
      ownerItemId: "W1",
    },
  ],
  nonGoals: [...revised.card.nonGoals],
});

/** 改版失败：漏一句。 */
const holeAttempt = (): DraftAttempt => ({
  clauses: structuredClone(revised.card.clauses).slice(0, 3),
  nonGoals: [...revised.card.nonGoals],
});

async function withLedger(
  run: (dir: string, makeLedger: () => RetiredLedger) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "retired-ledger-"));
  try {
    await run(dir, () => createRetiredLedger(createApprovalStore(dir)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("账：空账读出空数组，追加后读回，重复不叠加，不同任务互不干扰", async () => {
  await withLedger(async (_dir, makeLedger) => {
    const ledger = makeLedger();
    assert.deepEqual(await ledger.read("csv-export"), []);
    assert.deepEqual(await ledger.append("csv-export", ["C5"]), ["C5"]);
    assert.deepEqual(await ledger.append("csv-export", ["C5", "C6"]), ["C5", "C6"]);
    assert.deepEqual(await ledger.read("csv-export"), ["C5", "C6"]);
    assert.deepEqual(await ledger.read("another-goal"), []);
  });
});

test("换一个 service 实例仍不许复用退役编号", async () => {
  await withLedger(async (_dir, makeLedger) => {
    const first = createPersistentGoalService({
      drafter: reviseAttempt,
      head,
      retiredLedger: makeLedger(),
    });
    const r1 = await first.revise(normal.card, revised.card.userPrompt);
    assert.ok(r1.ok);
    if (!r1.ok) return;
    assert.deepEqual(r1.retiredIds, ["C5"]);

    // 新实例、新账对象，只共享磁盘上的那个目录。
    const second = createPersistentGoalService({
      drafter: reuseAttempt,
      head,
      retiredLedger: makeLedger(),
    });
    await assert.rejects(
      () => second.revise(r1.card, revised.card.userPrompt),
      /退役编号被复用：C5/,
    );
  });
});

test("失败改版不动账", async () => {
  await withLedger(async (_dir, makeLedger) => {
    const ledger = makeLedger();
    const svc = createPersistentGoalService({ drafter: holeAttempt, head, retiredLedger: ledger });
    const failed = await svc.revise(normal.card, revised.card.userPrompt);
    assert.equal(failed.ok, false);
    assert.deepEqual(await ledger.read(normal.card.goalId), []);
  });
});

test("账里已有的号不被移除，新退役的号接在后面", async () => {
  await withLedger(async (_dir, makeLedger) => {
    const ledger = makeLedger();
    await ledger.append(normal.card.goalId, ["C9"]);

    const svc = createPersistentGoalService({ drafter: reviseAttempt, head, retiredLedger: ledger });
    const r1 = await svc.revise(normal.card, revised.card.userPrompt);
    assert.ok(r1.ok);
    if (!r1.ok) return;
    assert.deepEqual(r1.retiredIds, ["C9", "C5"]);
    assert.deepEqual(await ledger.read(normal.card.goalId), ["C9", "C5"]);
  });
});

test("持久门面：起草返回 Promise，结果与同步门面一致", async () => {
  await withLedger(async (_dir, makeLedger) => {
    const svc = createPersistentGoalService({
      drafter: goodAttempt,
      head,
      retiredLedger: makeLedger(),
    });
    const pending = svc.draft(normal.card.userPrompt);
    assert.ok(pending instanceof Promise);
    const r = await pending;
    assert.equal(r.ok, true);
    if (r.ok) assert.equal(r.card.version, 1);
  });
});
