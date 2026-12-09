/**
 * 只读投影：给模块 E 展示用的一份快照。
 *
 * A 的输出边界（内部报告红线第四条）：只对外提供版本号与条款事实，
 * **不输出任何蓝图枚举**——`ready` / `integrated` 这两个词在投影里出现即为回归，
 * 因为仓库侧已有 `ready-for-review` / `accepted`，两套词混用会让白板对不上账。
 *
 * 状态与原因码的取值就是已对外交付的那份清单，一个字都不能改，
 * 否则 E 的文案表会失配（交付报告「模块 E · 交付内容」第 5 项）。
 */

import { sha256Hex } from "./goal-hash.js";

export type GoalStatus = "草案" | "待回答问题" | "已批准" | "已被新版本取代" | "被拒";

export type RejectReason =
  | "漏了哪一句"
  | "来源不可信"
  | "指纹不匹配"
  | "还有待问问题"
  | "条款没人负责"
  | "预算冲突"
  | "A 内部错误";

export const GOAL_STATUSES: readonly GoalStatus[] = [
  "草案",
  "待回答问题",
  "已批准",
  "已被新版本取代",
  "被拒",
];

export const REJECT_REASONS: readonly RejectReason[] = [
  "漏了哪一句",
  "来源不可信",
  "指纹不匹配",
  "还有待问问题",
  "条款没人负责",
  "预算冲突",
  "A 内部错误",
];

/**
 * 一条待问问题。编号由 A 发、E 原样带回。
 *
 * 编号取自问题正文（`Q` + 正文哈希的前 8 位），不用位置序号：序号在问题清单增删后会错位，
 * 把用户的答案安到另一个问题上；正文不变则编号不变，正文一改编号就变，旧答案自然失效。
 */
export type OpenQuestion = {
  questionId: string;
  text: string;
};

export type ProjectionInput = {
  goalId: string;
  version: number;
  clauseIds: string[];
  status: GoalStatus;
  /** 输入只收正文；编号由 projectGoal 统一发，调用方不许自己编。 */
  openQuestions?: string[];
  rejectReasons?: RejectReason[];
};

export type GoalProjection = {
  goalId: string;
  version: number;
  status: GoalStatus;
  clauseIds: string[];
  openQuestions: OpenQuestion[];
  rejectReasons: RejectReason[];
};

export function questionIdOf(text: string): string {
  return `Q${sha256Hex(text.trim()).slice(0, 8)}`;
}

function buildOpenQuestions(texts: readonly string[]): OpenQuestion[] {
  const byId = new Map<string, string>();
  for (const raw of texts) {
    const text = raw.trim();
    if (text === "") throw new Error("待问问题的正文不能为空");
    const questionId = questionIdOf(text);
    const seen = byId.get(questionId);
    if (seen === undefined) {
      byId.set(questionId, text);
    } else if (seen !== text) {
      throw new Error(`问题编号冲突：${questionId} 同时对应两条不同的问题`);
    }
  }
  return [...byId].map(([questionId, text]) => ({ questionId, text }));
}

/**
 * 组装并校验投影。状态或原因码越界直接抛错——宁可 E 拿到错误，也不让界面显示一个
 * 不在清单里的词。
 */
export function projectGoal(input: ProjectionInput): GoalProjection {
  if (!GOAL_STATUSES.includes(input.status)) {
    throw new Error(`未知状态：${String(input.status)}（只允许 ${GOAL_STATUSES.join(" / ")}）`);
  }
  const reasons = input.rejectReasons ?? [];
  for (const r of reasons) {
    if (!REJECT_REASONS.includes(r)) {
      throw new Error(`未知原因码：${String(r)}（只允许 ${REJECT_REASONS.join(" / ")}）`);
    }
  }
  if (input.status === "被拒" && reasons.length === 0) {
    throw new Error("状态为「被拒」时必须至少给出一个原因码");
  }
  return {
    goalId: input.goalId,
    version: input.version,
    status: input.status,
    clauseIds: [...input.clauseIds],
    openQuestions: buildOpenQuestions(input.openQuestions ?? []),
    rejectReasons: [...reasons],
  };
}
