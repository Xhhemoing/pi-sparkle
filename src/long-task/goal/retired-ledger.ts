/**
 * 退役编号账：条款编号永不复用，这个判断要跨进程成立，所以必须落盘（总负责人裁定 3）。
 *
 * 账本体在存放层的 `retired` 字段里，这里只做一层薄封装：读一个任务的全部退役编号，
 * 追加一批新编号（只增不减、重复不叠加）。
 */

import type { ApprovalStore } from "./approval-store.js";

export type RetiredLedger = {
  read(goalId: string): Promise<string[]>;
  append(goalId: string, ids: readonly string[]): Promise<string[]>;
};

export function createRetiredLedger(store: ApprovalStore): RetiredLedger {
  return {
    async read(goalId: string): Promise<string[]> {
      const state = await store.read();
      return [...(state.retired[goalId] ?? [])];
    },
    async append(goalId: string, ids: readonly string[]): Promise<string[]> {
      return [...(await store.appendRetiredIds(goalId, ids))];
    },
  };
}
