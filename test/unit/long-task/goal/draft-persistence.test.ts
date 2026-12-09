/**
 * 草案与改版历史落盘。
 *
 * 只验「落盘后可读回」与「没注入 store 时不落盘」，不做历史查询接口——那是以后的事。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { approvalKey, createApprovalStore } from "../../../../src/long-task/goal/approval-store.js";
import type { ApprovalStore } from "../../../../src/long-task/goal/approval-store.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { createPersistentGoalService } from "../../../../src/long-task/goal/goal-drafting.js";
import type { DraftAttempt, GoalHead, StoredDraft, StoredRevision } from "../../../../src/long-task/goal/goal-drafting.js";
import { createRetiredLedger } from "../../../../src/long-task/goal/retired-ledger.js";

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

const reviseAttempt = (): DraftAttempt => ({
  clauses: structuredClone(revised.card.clauses),
  nonGoals: [...revised.card.nonGoals],
  retired: [{ clauseId: "C5", reason: "用户改口：导出前不再需要确认框" }],
});

const holeAttempt = (): DraftAttempt => ({
  clauses: structuredClone(normal.card.clauses).slice(0, 4),
  nonGoals: [...normal.card.nonGoals],
});

async function withStore(
  run: (store: ApprovalStore, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "draft-persist-"));
  try {
    await run(createApprovalStore(dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function serviceOf(store: ApprovalStore, drafter: () => DraftAttempt) {
  return createPersistentGoalService({
    drafter,
    head,
    retiredLedger: createRetiredLedger(store),
    store,
  });
}

test("起草成功：草案落盘后可读回", async () => {
  await withStore(async (store) => {
    const svc = serviceOf(store, goodAttempt);
    const r = await svc.draft(normal.card.userPrompt);
    assert.ok(r.ok);
    if (!r.ok) return;

    const state = await store.read();
    const stored = state.drafts[approvalKey(r.card.goalId, r.card.version)] as StoredDraft;
    assert.ok(stored);
    assert.equal(stored.userPrompt, normal.card.userPrompt);
    assert.deepEqual(stored.clauses, r.card.clauses);
    assert.equal(stored.attempts, 1);
    assert.equal(stored.withCheckBindings, false);
  });
});

test("起草重试过：落盘的尝试次数是实际调用次数", async () => {
  await withStore(async (store) => {
    let calls = 0;
    const svc = serviceOf(store, () => {
      calls += 1;
      return calls === 1 ? holeAttempt() : goodAttempt();
    });
    const r = await svc.draft(normal.card.userPrompt);
    assert.ok(r.ok);
    if (!r.ok) return;

    const stored = (await store.read()).drafts[approvalKey(r.card.goalId, r.card.version)] as StoredDraft;
    assert.equal(stored.attempts, 2);
  });
});

test("起草失败：不写草案", async () => {
  await withStore(async (store) => {
    const svc = serviceOf(store, holeAttempt);
    const r = await svc.draft(normal.card.userPrompt);
    assert.equal(r.ok, false);
    assert.deepEqual((await store.read()).drafts, {});
  });
});

test("同一版重新起草：草案被覆盖，不留两份", async () => {
  await withStore(async (store) => {
    const first = serviceOf(store, goodAttempt);
    const r1 = await first.draft(normal.card.userPrompt);
    assert.ok(r1.ok);
    if (!r1.ok) return;

    const second = serviceOf(store, goodAttempt);
    const r2 = await second.draft(normal.card.userPrompt);
    assert.ok(r2.ok);
    if (!r2.ok) return;

    const state = await store.read();
    assert.equal(Object.keys(state.drafts).length, 1);
    const stored = state.drafts[approvalKey(r2.card.goalId, r2.card.version)] as StoredDraft;
    assert.equal(stored.userPrompt, normal.card.userPrompt);
  });
});

test("改版成功：改版历史落盘后可读回", async () => {
  await withStore(async (store) => {
    const svc = serviceOf(store, reviseAttempt);
    const r = await svc.revise(normal.card, revised.card.userPrompt);
    assert.ok(r.ok);
    if (!r.ok) return;

    const state = await store.read();
    const entries = state.history[approvalKey(r.card.goalId, r.card.version)] as StoredRevision[];
    assert.equal(entries.length, 1);
    const entry = entries[0]!;
    assert.equal(entry.version, r.card.version);
    assert.deepEqual(entry.invalidated, r.invalidated);
    assert.deepEqual(entry.unchanged, r.unchanged);
    assert.deepEqual(entry.tombstones, r.tombstones);
    assert.deepEqual(entry.retiredIds, r.retiredIds);
  });
});

test("改版失败：不写改版历史", async () => {
  await withStore(async (store) => {
    const svc = serviceOf(store, holeAttempt);
    const r = await svc.revise(normal.card, revised.card.userPrompt);
    assert.equal(r.ok, false);
    assert.deepEqual((await store.read()).history, {});
  });
});

test("同一条改版历史重复落盘不叠加", async () => {
  await withStore(async (store) => {
    const first = serviceOf(store, reviseAttempt);
    const r1 = await first.revise(normal.card, revised.card.userPrompt);
    assert.ok(r1.ok);
    if (!r1.ok) return;

    const second = serviceOf(store, reviseAttempt);
    const r2 = await second.revise(r1.card, revised.card.userPrompt);
    assert.ok(r2.ok);
    if (!r2.ok) return;

    const state = await store.read();
    assert.equal((state.history[approvalKey(r2.card.goalId, r2.card.version)] as unknown[]).length, 1);
    assert.equal((state.history[approvalKey(r1.card.goalId, r1.card.version)] as unknown[]).length, 1);
  });
});

test("未注入 store：不落盘，目录里没有状态文件", async () => {
  const dir = await mkdtemp(join(tmpdir(), "draft-persist-"));
  try {
    const svc = createPersistentGoalService({
      drafter: goodAttempt,
      head,
      retiredLedger: createRetiredLedger(createApprovalStore(dir)),
    });
    const r = await svc.draft(normal.card.userPrompt);
    assert.ok(r.ok);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
