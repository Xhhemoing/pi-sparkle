/**
 * v1.1 形状的卡片与 A 的口径。
 *
 * 卡片形状抄自 CSV_DEMO_V1（src/long-task/contracts/index.ts:310-323）
 * 与 B/C 联调测试（test/integration/long-task/bc-csv-integration.test.ts:42-85）：
 * 条款只写必填的 checkIds，不写可选投影 checkId。
 *   - 只写 checkIds 的卡通过结构校验；
 *   - 写了与 checkIds 一致的投影也通过——契约允许它存在，A 只是自己不写；
 *   - 配方齐备的卡可以交给调度器。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { assertGoalCard, validateGoalCard, validateSchedulableCard } from "../../../../src/long-task/goal/goal-card.js";

function v11Card(): Record<string, unknown> {
  return {
    goalId: "csv-export",
    version: 1,
    repoPath: "D:/work/task-board",
    goalBranch: "goal/csv-export",
    userPrompt: "给订单 CSV 导出加上中英文表头，没数据时别报错而是只输出表头；注意原来的列顺序千万别乱。",
    nonGoals: [],
    autoIntegrateInGoalBranch: true,
    budgetMicros: 5_000_000,
    deadlineUtc: "2026-12-06T12:00:00.000Z",
    clauses: [
      {
        clauseId: "C1",
        sourceQuote: "给订单 CSV 导出加上中英文表头",
        kind: "new",
        description: "有数据时首行输出指定表头。",
        ownerItemId: "W1",
        checkIds: ["check-c1-header"]
      },
      {
        clauseId: "C2",
        sourceQuote: "没数据时别报错而是只输出表头",
        kind: "new",
        description: "空数组输入返回仅含表头的 1 行，退出码 0。",
        ownerItemId: "W2",
        checkIds: ["check-c2-empty"]
      },
      {
        clauseId: "C3",
        sourceQuote: "注意原来的列顺序千万别乱",
        kind: "keep",
        description: "原有 6 列的顺序与字段值不变。",
        ownerItemId: "delivery",
        checkIds: ["check-c3-keep-columns", "check-c3-keep-hidden"]
      },
      {
        clauseId: "C4",
        sourceQuote: "中英文表头",
        kind: "manual",
        description: "用 Excel 打开中文表头不乱码。",
        ownerItemId: "delivery",
        checkIds: []
      }
    ]
  };
}

test("v1.1 形状：只写 checkIds、省略 checkId 时通过结构校验", () => {
  assert.deepEqual(validateGoalCard(v11Card()), []);
});

test("v1.1 允许可选投影：checkId 与 checkIds 一致时同样通过", () => {
  const card = v11Card();
  const clauses = card["clauses"] as Record<string, unknown>[];
  clauses[0]!["checkId"] = "check-c1-header";
  clauses[3]!["checkId"] = null;
  assert.deepEqual(validateGoalCard(card), []);
});

test("v1.1 形状的整卡过得了 assertGoalCard，配方齐备即可交付给调度器", () => {
  const card = assertGoalCard(v11Card());
  assert.deepEqual(validateSchedulableCard(card), []);
});
