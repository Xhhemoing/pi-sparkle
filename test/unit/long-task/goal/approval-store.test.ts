import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { ApprovalRecord } from "../../../../src/long-task/goal/goal-approval.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import {
  approvalKey,
  createApprovalStore,
  emptyApprovalState,
  validateApprovalState,
} from "../../../../src/long-task/goal/approval-store.js";
import type { ApprovalStore } from "../../../../src/long-task/goal/approval-store.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const baseCard = (JSON.parse(
  readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", "goal-normal.json"), "utf8"),
) as Envelope).card;

function cardOf(overrides: Partial<GoalCard> = {}): GoalCard {
  return { ...structuredClone(baseCard), ...overrides };
}

function recordOf(card: GoalCard, overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    goalId: card.goalId,
    version: card.version,
    goalHash: computeGoalHash(card),
    entryPointId: "cli",
    approvedAtUtc: "2026-12-08T00:00:00.000Z",
    approverId: "user-1042",
    ...overrides,
  };
}

async function withStore(run: (store: ApprovalStore, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "goal-approval-"));
  try {
    await run(createApprovalStore(dir), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("空目录：读出空状态，且不落任何文件", async () => {
  await withStore(async (store, dir) => {
    assert.deepEqual(await store.read(), emptyApprovalState());
    assert.deepEqual(await readdir(dir), []);
  });
});

test("写入批准后可读回卡与记录，键为 goalId@version", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    const record = recordOf(card);
    const written = await store.writeApproval(card, record);
    assert.equal(written.created, true);
    assert.deepEqual(written.record, record);

    const state = await store.read();
    const key = approvalKey(card.goalId, card.version);
    assert.deepEqual(state.cards[key], card);
    assert.deepEqual(state.records[key], record);
    assert.deepEqual(state.retired, {});
    assert.deepEqual(state.drafts, {});
    assert.deepEqual(state.history, {});
  });
});

test("同键重复写入同内容：不写盘并返回既有记录", async () => {
  await withStore(async (store, dir) => {
    const card = cardOf();
    const record = recordOf(card);
    await store.writeApproval(card, record);
    const before = await readFile(join(dir, "goal-approvals.json"));

    const again = await store.writeApproval(card, record);
    assert.equal(again.created, false);
    assert.deepEqual(again.record, record);
    const after = await readFile(join(dir, "goal-approvals.json"));
    assert.deepEqual(after, before);
  });
});

test("同键重复写入不同内容：批准记录一次写入不可改", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    await store.writeApproval(card, recordOf(card));
    await assert.rejects(
      () => store.writeApproval(card, recordOf(card, { approverId: "user-9999" })),
      /批准记录一次写入不可改/,
    );
  });
});

test("同键卡内容不同：卡片一次写入不可改", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    await store.update((state) => ({
      state: { ...state, cards: { ...state.cards, [approvalKey(card.goalId, card.version)]: card } },
      result: null,
      changed: true,
    }));

    const other = cardOf({ userPrompt: "换了原话" });
    await assert.rejects(
      () => store.writeApproval(other, recordOf(other)),
      /卡片一次写入不可改/,
    );
  });
});

test("记录与卡不同键：拒绝写入", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    const record = recordOf(card, { version: card.version + 1 });
    await assert.rejects(() => store.writeApproval(card, record), /不同键/);
    assert.deepEqual(await store.read(), emptyApprovalState());
  });
});

test("坏 JSON：读操作抛错，不退化成空状态", async () => {
  await withStore(async (store, dir) => {
    await writeFile(join(dir, "goal-approvals.json"), "{ not json", "utf8");
    await assert.rejects(() => store.read(), /不是合法 JSON/);
  });
});

test("存放的卡不合法：读操作抛错", async () => {
  await withStore(async (store, dir) => {
    const broken = cardOf();
    const state = {
      ...emptyApprovalState(),
      cards: { [approvalKey(broken.goalId, broken.version)]: { ...broken, budgetMicros: -1 } },
    };
    await writeFile(join(dir, "goal-approvals.json"), JSON.stringify(state), "utf8");
    await assert.rejects(() => store.read(), /不合法/);
  });
});

test("并发写同键：一成一抛，只落一份", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    const first = recordOf(card);
    const second = recordOf(card, { approverId: "user-9999" });
    const settled = await Promise.allSettled([
      store.writeApproval(card, first),
      store.writeApproval(card, second),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);

    const state = await store.read();
    const key = approvalKey(card.goalId, card.version);
    const stored = state.records[key];
    assert.ok(stored);
    assert.deepEqual(stored, [first, second].find((r) => r.approverId === stored.approverId));
  });
});

test("退役编号只增不减、重复不叠加", async () => {
  await withStore(async (store) => {
    assert.deepEqual(await store.appendRetiredIds("csv-export", ["C4"]), ["C4"]);
    assert.deepEqual(await store.appendRetiredIds("csv-export", ["C4", "C5"]), ["C4", "C5"]);
    assert.deepEqual(await store.appendRetiredIds("csv-export", ["C4"]), ["C4", "C5"]);
    const state = await store.read();
    assert.deepEqual(state.retired["csv-export"], ["C4", "C5"]);
  });
});

test("update 声明未改动时不写盘", async () => {
  await withStore(async (store, dir) => {
    const card = cardOf();
    await store.writeApproval(card, recordOf(card));
    const before = await readFile(join(dir, "goal-approvals.json"));

    const kept = await store.update((state) => ({ state, result: state.records, changed: false }));
    assert.equal(Object.keys(kept).length, 1);
    const after = await readFile(join(dir, "goal-approvals.json"));
    assert.deepEqual(after, before);
  });
});

test("落盘只有状态文件，无残留临时文件与锁", async () => {
  await withStore(async (store, dir) => {
    const card = cardOf();
    await store.writeApproval(card, recordOf(card));
    await store.appendRetiredIds("csv-export", ["C4"]);
    const entries = (await readdir(dir)).sort();
    assert.deepEqual(entries, ["goal-approvals.json"]);

    if (process.platform !== "win32") {
      const info = await stat(join(dir, "goal-approvals.json"));
      assert.equal(info.mode & 0o777, 0o600);
    }
  });
});

test("状态文件内容是规范化 JSON，读回与写入一致", async () => {
  await withStore(async (store, dir) => {
    const card = cardOf();
    const record = recordOf(card);
    await store.writeApproval(card, record);
    const text = await readFile(join(dir, "goal-approvals.json"), "utf8");
    assert.deepEqual(validateApprovalState(JSON.parse(text)), await store.read());
    assert.ok(!text.includes("\n"));
  });
});

test("存放目录必须是字符串：传空串直接拒绝", () => {
  assert.throws(() => createApprovalStore("   "), /存放目录必须是非空字符串/);
});

test("嵌套目录会自动创建", async () => {
  const dir = await mkdtemp(join(tmpdir(), "goal-approval-"));
  try {
    const nested = join(dir, "state", "goal");
    const store = createApprovalStore(nested);
    const card = cardOf();
    await store.writeApproval(card, recordOf(card));
    await mkdir(nested, { recursive: true });
    assert.equal(Object.keys((await store.read()).records).length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
