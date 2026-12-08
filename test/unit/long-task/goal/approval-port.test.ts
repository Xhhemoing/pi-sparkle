import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createApprovalLookupPort } from "../../../../src/long-task/goal/approval-port.js";
import type { ApprovalLookupPort } from "../../../../src/long-task/goal/approval-port.js";
import { approvalKey, createApprovalStore, emptyApprovalState } from "../../../../src/long-task/goal/approval-store.js";
import type { ApprovalStore } from "../../../../src/long-task/goal/approval-store.js";
import type { ApprovalRecord, UntrustedSource } from "../../../../src/long-task/goal/goal-approval.js";
import { approveGoal } from "../../../../src/long-task/goal/goal-approval.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";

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

function nonempty(value: unknown): boolean {
  return typeof value === "string" && value.trim() !== "";
}

/** 照抄 B 侧 `coordinator.ts:205-215` 的判定条件，用来证明端口返回的记录 B 会接受。 */
function bAccepts(record: ApprovalRecord | null, goalId: string, version: number, goalHash: string): boolean {
  return (
    record !== null &&
    typeof record === "object" &&
    !("kind" in record && (record as { kind?: unknown }).kind === "live-goal-step-approval") &&
    record.goalId === goalId &&
    record.version === version &&
    record.goalHash === goalHash &&
    nonempty(record.approverId) &&
    nonempty(record.entryPointId)
  );
}

async function withStore(
  run: (store: ApprovalStore, port: ApprovalLookupPort, dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "goal-approval-port-"));
  try {
    const store = createApprovalStore(dir);
    await run(store, createApprovalLookupPort(store), dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function plant(
  store: ApprovalStore,
  patch: (state: ReturnType<typeof emptyApprovalState>) => ReturnType<typeof emptyApprovalState>,
): Promise<void> {
  await store.update((state) => ({ state: patch(state), result: null, changed: true }));
}

test("端口返回的记录满足 B 的判定条件", async () => {
  await withStore(async (store, port) => {
    const card = cardOf();
    const record = recordOf(card);
    await store.writeApproval(card, record);

    const found = await port.getApproval(card.goalId, card.version, computeGoalHash(card));
    assert.ok(found);
    assert.deepEqual(found, record);
    assert.equal(bAccepts(found, card.goalId, card.version, computeGoalHash(card)), true);
  });
});

test("传入错指纹：返回 null", async () => {
  await withStore(async (store, port) => {
    const card = cardOf();
    await store.writeApproval(card, recordOf(card));
    assert.equal(await port.getApproval(card.goalId, card.version, "0".repeat(64)), null);
  });
});

test("传入错版本：返回 null", async () => {
  await withStore(async (store, port) => {
    const card = cardOf();
    await store.writeApproval(card, recordOf(card));
    assert.equal(await port.getApproval(card.goalId, card.version + 1, computeGoalHash(card)), null);
  });
});

test("未批准（只有卡没有记录）：返回 null", async () => {
  await withStore(async (store, port) => {
    const card = cardOf();
    await plant(store, (state) => ({
      ...state,
      cards: { ...state.cards, [approvalKey(card.goalId, card.version)]: card },
    }));
    assert.equal(await port.getApproval(card.goalId, card.version, computeGoalHash(card)), null);
  });
});

test("存放的卡被改过：重算指纹对不上，返回 null", async () => {
  await withStore(async (store, port) => {
    const card = cardOf();
    const tampered = cardOf({ userPrompt: "有人偷偷改了原话" });
    await plant(store, (state) => ({
      ...state,
      cards: { ...state.cards, [approvalKey(card.goalId, card.version)]: tampered },
      records: { ...state.records, [approvalKey(card.goalId, card.version)]: recordOf(card) },
    }));
    assert.equal(await port.getApproval(card.goalId, card.version, computeGoalHash(card)), null);
    assert.equal(await port.getApproval(card.goalId, card.version, computeGoalHash(tampered)), null);
  });
});

test("读盘失败：返回 null，不外抛", async () => {
  await withStore(async (_store, port, dir) => {
    await writeFile(join(dir, "goal-approvals.json"), "{ 坏数据", "utf8");
    assert.equal(await port.getApproval("csv-export", 1, "0".repeat(64)), null);
  });
});

test("approveGoal：五种不可信来源全拒，且什么都不写", async () => {
  const sources: readonly UntrustedSource[] = [
    "chat-text",
    "web-or-external-file",
    "pipe",
    "model-output",
    "forged-ui-event",
  ];
  await withStore(async (store) => {
    const card = cardOf();
    for (const source of sources) {
      const result = await approveGoal({ source, record: recordOf(card), card }, { store });
      assert.deepEqual(result, { accepted: false, reason: "来源不可信" });
    }
    assert.deepEqual(await store.read(), emptyApprovalState());
  });
});

test("approveGoal：凭证指纹与卡重算的不一致时拒绝", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    const result = await approveGoal(
      { source: "trusted-host-ui", record: recordOf(card, { goalHash: "0".repeat(64) }), card },
      { store },
    );
    assert.deepEqual(result, { accepted: false, reason: "指纹不匹配" });
    assert.deepEqual(await store.read(), emptyApprovalState());
  });
});

test("approveGoal：可信入口写入后端口查得到", async () => {
  await withStore(async (store, port) => {
    const card = cardOf();
    const record = recordOf(card);
    const result = await approveGoal({ source: "trusted-host-ui", record, card }, { store });
    assert.equal(result.accepted, true);
    if (result.accepted) {
      assert.equal(result.goalHash, computeGoalHash(card));
      assert.deepEqual(result.record, record);
    }
    const found = await port.getApproval(card.goalId, card.version, computeGoalHash(card));
    assert.deepEqual(found, record);
  });
});

test("approveGoal：同键二次批准，同内容不报错、不同内容抛错", async () => {
  await withStore(async (store) => {
    const card = cardOf();
    const record = recordOf(card);
    const first = await approveGoal({ source: "trusted-host-ui", record, card }, { store });
    assert.equal(first.accepted, true);

    const again = await approveGoal({ source: "trusted-host-ui", record, card }, { store });
    assert.equal(again.accepted, true);

    await assert.rejects(
      () =>
        approveGoal(
          { source: "trusted-host-ui", record: recordOf(card, { approverId: "user-9999" }), card },
          { store },
        ),
      /批准记录一次写入不可改/,
    );
  });
});

test("approveGoal：卡不合法直接抛错，不写盘", async () => {
  await withStore(async (store) => {
    const broken = { ...cardOf(), budgetMicros: -1 };
    await assert.rejects(
      () =>
        approveGoal(
          { source: "trusted-host-ui", record: recordOf(cardOf()), card: broken as GoalCard },
          { store },
        ),
      /预算|budget/i,
    );
    assert.deepEqual(await store.read(), emptyApprovalState());
  });
});
