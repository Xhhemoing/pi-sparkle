/**
 * `ApprovalLookupPort` 的 A 侧实现。
 *
 * 签名与远端 v1.1 契约一致（`contracts/index.ts:57-59`）：按 `(goalId, version, goalHash)` 查，
 * 命中返回记录，未命中返回 `null`。B 拿到记录后还会自己再判一遍（`coordinator.ts:205-215`），
 * 所以这里只负责「A 存的卡重算指纹后确实等于传入指纹、且记录三项标识对得上」。
 *
 * 任何异常都返回 `null`（fail closed）：读盘失败、坏数据都不外抛，
 * 否则 B 的 catch 会把「查不到」和「存储坏了」混成同一种信号。
 */

import type { ApprovalRecord } from "./goal-approval.js";
import type { ApprovalStore } from "./approval-store.js";
import { approvalKey } from "./approval-store.js";
import { computeGoalHash } from "./goal-hash.js";

export type ApprovalLookupPort = {
  getApproval(goalId: string, version: number, goalHash: string): Promise<ApprovalRecord | null>;
};

export function createApprovalLookupPort(store: ApprovalStore): ApprovalLookupPort {
  return {
    async getApproval(goalId: string, version: number, goalHash: string): Promise<ApprovalRecord | null> {
      try {
        const state = await store.read();
        const key = approvalKey(goalId, version);
        const card = state.cards[key];
        const record = state.records[key];
        if (card === undefined || record === undefined) return null;
        if (computeGoalHash(card) !== goalHash) return null;
        if (record.goalId !== goalId || record.version !== version || record.goalHash !== goalHash) return null;
        if (record.approverId.trim() === "" || record.entryPointId.trim() === "") return null;
        return record;
      } catch {
        return null;
      }
    },
  };
}
