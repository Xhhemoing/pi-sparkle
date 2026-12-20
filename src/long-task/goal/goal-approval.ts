/**
 * 可信批准判定（纯函数本体）。
 *
 * 范围限制（计划 T6 卡点）：本文件**只写判定本体**——给定来源标记与凭证，返回接受或拒绝。
 * 不接宿主入口、不落盘、不做同版本去重（去重靠存储层「同版本最多一条」，待 P-03 定存放层）。
 * 因此本文件的测试结果一律标注为「仅 fixture 验证」，不得说成批准链路已通。
 *
 * 规则（蓝图 + ADR-012）：
 *   1. 只认宿主可信 UI 发出的批准事件；
 *   2. 聊天文本、网页与外部文件、管道、模型输出、界面伪造事件一律拒绝；
 *   3. 凭证里的内容指纹必须与 A 收到批准时重算的一致，否则视为「你批的不是我给的这张卡」。
 * 第 3 条在这里只做比对，重算由调用方传入——A 是唯一有权重算指纹的一方。
 */

import type { RejectReason } from "./goal-projection.js";
import type { ApprovalStore } from "./approval-store.js";
import type { GoalCard } from "./goal-card.js";
import { assertGoalCard } from "./goal-card.js";
import { computeGoalHash } from "./goal-hash.js";

/** 五种不可信来源。界面伪造事件单独一类，不与「聊天文本」合并。 */
export type UntrustedSource =
  | "chat-text"
  | "web-or-external-file"
  | "pipe"
  | "model-output"
  | "forged-ui-event";

export type ApprovalSource = "trusted-host-ui" | UntrustedSource;

/** 宿主侧批准凭证，六项字段（P-03 的建议口径）。exists outside GoalCard by design. */
export type ApprovalRecord = {
  goalId: string;
  version: number;
  goalHash: string;
  entryPointId: string;
  approvedAtUtc: string;
  approverId: string;
};

export type ApprovalRequest = {
  source: ApprovalSource;
  record: ApprovalRecord;
  /** 调用方传入的期望值：当前卡片标识、当前版本、A 本地重算出的指纹。 */
  expected: { goalId: string; version: number; goalHash: string };
};

export type ApprovalDecision =
  | { accepted: true; record: ApprovalRecord }
  | { accepted: false; reason: RejectReason };

export function decideApproval(req: ApprovalRequest): ApprovalDecision {
  if (req.source !== "trusted-host-ui") {
    return { accepted: false, reason: "来源不可信" };
  }
  const { record, expected } = req;
  if (record.goalId !== expected.goalId || record.version !== expected.version) {
    return { accepted: false, reason: "指纹不匹配" };
  }
  if (record.goalHash !== expected.goalHash) {
    return { accepted: false, reason: "指纹不匹配" };
  }
  if (record.approverId.trim() === "" || record.entryPointId.trim() === "") {
    return { accepted: false, reason: "来源不可信" };
  }
  return { accepted: true, record };
}

export type ApproveInput = {
  source: ApprovalSource;
  record: ApprovalRecord;
  card: GoalCard;
};

export type ApproveResult =
  | { accepted: true; record: ApprovalRecord; goalHash: string }
  | { accepted: false; reason: RejectReason };

/**
 * 批准写入入口：先重算指纹再判，判过才落盘。
 * 指纹永远由 A 从卡重算，不信任凭证里带来的那个；落盘规则（去重、一次写入不可改）在存放层。
 */
export async function approveGoal(
  input: ApproveInput,
  deps: { store: ApprovalStore },
): Promise<ApproveResult> {
  const card = assertGoalCard(input.card);
  const goalHash = computeGoalHash(card);
  const decision = decideApproval({
    source: input.source,
    record: input.record,
    expected: { goalId: card.goalId, version: card.version, goalHash },
  });
  if (!decision.accepted) return decision;
  const { record } = await deps.store.writeApproval(card, decision.record);
  return { accepted: true, record, goalHash };
}
