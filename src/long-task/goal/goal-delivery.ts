/**
 * A 交给 E 的那一包：DraftResult 三支。
 *
 * 三支不是三个接口，是同一个类型的三支，靠 ok / fault 判别：
 *   成功          —— 卡片、指纹、投影
 *   用户需要补话  —— 未覆盖原句、重试次数、投影
 *   A 内部错误    —— 日志用的说明 + 投影
 *
 * 内部错误也带投影，但原因码只有一个：「A 内部错误」。判据是「谁修得动」——
 * 漏句是用户能补的，A 的故障用户改多久原话也没用，所以两支的投影必须能分开。
 * 内部错误的投影条款清单一律为空：失败那次的条款没有通过校验，列出来等于把半成品当目标。
 *
 * 为什么不带「这一句为什么变不成条款」：做这个判断的正是刚刚失手的起草环节，
 * 把它的猜测当诊断显示出去，用户会照着改、改完还是被拒。所以只给可核的事实
 * （原句、位置），外加一句问句——问句不会说谎。
 */

import { assertGoalCard } from "./goal-card.js";
import type { GoalCard } from "./goal-card.js";
import { computeGoalHash } from "./goal-hash.js";
import { GOAL_STATUSES, REJECT_REASONS } from "./goal-projection.js";
import type { GoalProjection, RejectReason } from "./goal-projection.js";

export type UncoveredQuote = {
  quote: string;
  offset: number;
  askUser?: string;
};

export type DraftFault = "用户需要补话" | "A 内部错误";

export const DRAFT_FAULTS: readonly DraftFault[] = ["用户需要补话", "A 内部错误"];

export type DraftResult =
  | { ok: true; card: GoalCard; goalHash: string; projection: GoalProjection }
  | {
      ok: false;
      fault: "用户需要补话";
      uncoveredQuotes: UncoveredQuote[];
      attempts: number;
      projection: GoalProjection;
    }
  | { ok: false; fault: "A 内部错误"; detail: string; projection: GoalProjection };

export type DraftSuccess = Extract<DraftResult, { ok: true }>;
export type DraftFailure = Extract<DraftResult, { ok: false }>;
export type UserInputFault = Extract<DraftFailure, { fault: "用户需要补话" }>;
export type InternalFaultResult = Extract<DraftFailure, { fault: "A 内部错误" }>;

/** 问话只留问句：以问号结尾、非空、不超过 80 字。其余一律丢弃，原句照常保留。 */
export function sanitizeAskUser(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const t = text.trim();
  if (t === "" || t.length > 80) return undefined;
  if (!/[?？]$/.test(t)) return undefined;
  return t;
}

/** 组装一条退回项：问话只留问句，被丢弃时原句与位置照常保留。 */
export function withAsk(quote: string, offset: number, raw?: unknown): UncoveredQuote {
  const askUser = sanitizeAskUser(raw);
  return askUser === undefined ? { quote, offset } : { quote, offset, askUser };
}

export function delivered(card: GoalCard, projection: GoalProjection): DraftSuccess {
  return assertDraftResult({ ok: true, card, goalHash: computeGoalHash(card), projection }) as DraftSuccess;
}

export function needsUserInput(
  uncoveredQuotes: UncoveredQuote[],
  attempts: number,
  projection: GoalProjection,
): UserInputFault {
  return assertDraftResult({
    ok: false,
    fault: "用户需要补话",
    uncoveredQuotes,
    attempts,
    projection,
  }) as UserInputFault;
}

export function internalFault(detail: string, projection: GoalProjection): InternalFaultResult {
  return assertDraftResult({ ok: false, fault: "A 内部错误", detail, projection }) as InternalFaultResult;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function requireExactKeys(v: Record<string, unknown>, keys: readonly string[]): void {
  for (const k of keys) {
    if (!(k in v)) throw new Error(`DraftResult 缺少字段：${k}`);
  }
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new Error(`DraftResult 出现不该有的字段：${k}`);
  }
}

function assertProjectionShape(v: unknown): GoalProjection {
  if (!isPlainObject(v)) throw new Error("projection 须为对象");
  const p = v as unknown as GoalProjection;
  const statuses: readonly string[] = GOAL_STATUSES;
  if (!statuses.includes(p.status)) {
    throw new Error(`投影状态越界：${String(p.status)}（只允许 ${GOAL_STATUSES.join(" / ")}）`);
  }
  if (!Array.isArray(p.rejectReasons)) throw new Error("projection.rejectReasons 须为数组");
  for (const r of p.rejectReasons) {
    if (!(REJECT_REASONS as readonly RejectReason[]).includes(r)) {
      throw new Error(`投影原因码越界：${String(r)}`);
    }
  }
  if (!Array.isArray(p.openQuestions)) throw new Error("projection.openQuestions 须为数组");
  p.openQuestions.forEach((q, i) => {
    if (!isPlainObject(q)) throw new Error(`projection.openQuestions[${i}] 须为对象`);
    if (typeof q["questionId"] !== "string" || q["questionId"].trim() === "") {
      throw new Error(`projection.openQuestions[${i}].questionId 须为非空字符串`);
    }
    if (typeof q["text"] !== "string" || q["text"].trim() === "") {
      throw new Error(`projection.openQuestions[${i}].text 须为非空字符串`);
    }
  });
  return p;
}

/**
 * 运行时校验一整包 DraftResult。构造器都走这里，所以「成功却带着不存在的卡片」
 * 这种自相矛盾的状态根本构造不出来。
 */
export function assertDraftResult(value: unknown): DraftResult {
  if (!isPlainObject(value)) throw new Error("DraftResult 须为对象");

  if (value["ok"] === true) {
    requireExactKeys(value, ["ok", "card", "goalHash", "projection"]);
    const card = assertGoalCard(value["card"]);
    const hash = value["goalHash"];
    if (typeof hash !== "string") throw new Error("goalHash 须为字符串");
    const recomputed = computeGoalHash(card);
    if (hash !== recomputed) {
      throw new Error(`goalHash 与卡片内容不符：${hash} ≠ ${recomputed}`);
    }
    assertProjectionShape(value["projection"]);
    return value as unknown as DraftResult;
  }

  if (value["ok"] === false) {
    const fault = value["fault"];
    if (typeof fault !== "string" || !(DRAFT_FAULTS as readonly string[]).includes(fault)) {
      throw new Error(`未知 fault：${String(fault)}（只允许 ${DRAFT_FAULTS.join(" / ")}）`);
    }

    if (fault === "A 内部错误") {
      requireExactKeys(value, ["ok", "fault", "detail", "projection"]);
      const detail = value["detail"];
      if (typeof detail !== "string" || detail.trim() === "") {
        throw new Error("detail 须为非空字符串");
      }
      const p = assertProjectionShape(value["projection"]);
      if (p.status !== "被拒") throw new Error("A 内部错误时，投影状态必须为「被拒」");
      if (!p.rejectReasons.includes("A 内部错误")) {
        throw new Error("A 内部错误时，投影原因必须含「A 内部错误」");
      }
      if (p.rejectReasons.includes("漏了哪一句")) {
        throw new Error("A 内部错误时，投影原因不得含「漏了哪一句」（那是用户能修的）");
      }
      return value as unknown as DraftResult;
    }

    requireExactKeys(value, ["ok", "fault", "uncoveredQuotes", "attempts", "projection"]);
    const quotes = value["uncoveredQuotes"];
    if (!Array.isArray(quotes) || quotes.length === 0) {
      throw new Error("uncoveredQuotes 须为非空数组（这一支存在的理由就是有漏句）");
    }
    quotes.forEach((q, i) => {
      if (!isPlainObject(q)) throw new Error(`uncoveredQuotes[${i}] 须为对象`);
      if (typeof q["quote"] !== "string" || q["quote"].trim() === "") {
        throw new Error(`uncoveredQuotes[${i}].quote 须为非空字符串`);
      }
      const off = q["offset"];
      if (typeof off !== "number" || !Number.isInteger(off) || off < 0) {
        throw new Error(`uncoveredQuotes[${i}].offset 须为非负整数`);
      }
      if ("askUser" in q && typeof q["askUser"] !== "string") {
        throw new Error(`uncoveredQuotes[${i}].askUser 须为字符串`);
      }
    });

    const attempts = value["attempts"];
    if (typeof attempts !== "number" || !Number.isInteger(attempts) || attempts < 1) {
      throw new Error("attempts 须为不小于 1 的整数");
    }

    const p = assertProjectionShape(value["projection"]);
    if (p.status !== "被拒") throw new Error("用户需要补话时，投影状态必须为「被拒」");
    if (!p.rejectReasons.includes("漏了哪一句")) {
      throw new Error("用户需要补话时，投影原因必须含「漏了哪一句」");
    }
    return value as unknown as DraftResult;
  }

  throw new Error("DraftResult.ok 须为布尔值");
}
