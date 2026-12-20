/**
 * 机械反向覆盖检查。
 *
 * 规则（蓝图要求，A 的红线第一条）：用户原话按句切分，每句都必须被某条
 * sourceQuote / 非目标 / 待问问题的**精确子串**覆盖；落空即拒绝生成，并指出落空的是哪一句。
 *
 * 判定只认精确子串：除首尾空格外不做任何归一化，不接受同义转述、不接受近似。
 * 两个方向都查，缺一不可：
 *   1. 正向（孤儿引用）：每条 sourceQuote 必须是原话的精确子串——防止起草时「编引用」；
 *   2. 反向（漏句）：每句原话必须含至少一条引用——防止「漏一句仍然放行」。
 *
 * 关于 manual 条款：照样参与覆盖判定，因为它的 sourceQuote 同样是原话的精确子串；
 * AI 推导出来、原话里找不到对应句子的派生条款，会在正向检查里被判为孤儿引用，
 * 从而自动不计入覆盖（这就是 v0.7 §12「AI 建议待批」在机械层面的落法，不需要额外标记位）。
 *
 * 非目标与待问问题：调用方只传**已获批准或用户自己写明**的条目；
 * AI 提议、尚未点头的条目不得传入，否则等于给覆盖检查开了个垃圾桶（P-09）。
 */

import type { Clause, GoalCard, Issue } from "./goal-card.js";
import { validateGoalCard } from "./goal-card.js";

export type Sentence = { text: string; offset: number };

export type CoverageIssue =
  | { type: "orphan-quote"; clauseId: string; quote: string }
  | { type: "hole"; sentence: string; offset: number };

/** 覆盖判定只用到这两个字段，所以起草期条款缺配方字段时也能传进来。 */
export type CoverageClause = Pick<Clause, "clauseId" | "sourceQuote">;

export type CoverageInput = {
  clauses: readonly CoverageClause[];
  nonGoals?: string[];
  openQuestions?: string[];
};

export type CoverageResult = {
  covered: boolean;
  sentenceCount: number;
  issues: CoverageIssue[];
};

/** 按句末标点与换行切句，保留每句在原话中的偏移，供报错定位。 */
export function splitSentences(text: string): Sentence[] {
  const out: Sentence[] = [];
  // 句末标点留在句子里，报「漏了哪一句」时可以直接照抄给用户看。
  const re = /[^。！？；!?;\n]+[。！？；!?;]*/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    const lead = raw.length - raw.trimStart().length;
    out.push({ text: trimmed, offset: m.index + lead });
  }
  return out;
}

export function checkCoverage(userPrompt: string, input: CoverageInput): CoverageResult {
  const issues: CoverageIssue[] = [];

  const quotes = input.clauses
    .map((c) => ({ clauseId: c.clauseId, quote: c.sourceQuote.trim() }))
    .filter((q) => q.quote !== "");

  for (const q of quotes) {
    if (!userPrompt.includes(q.quote)) {
      issues.push({ type: "orphan-quote", clauseId: q.clauseId, quote: q.quote });
    }
  }

  // 只有落在原话里的引用才算覆盖；孤儿引用不能拿来充数。
  const counted = quotes.filter((q) => userPrompt.includes(q.quote)).map((q) => q.quote);
  const extras = [...(input.nonGoals ?? []), ...(input.openQuestions ?? [])]
    .map((s) => s.trim())
    .filter((s) => s !== "");

  const sentences = splitSentences(userPrompt);
  for (const s of sentences) {
    const hit = [...counted, ...extras].some((q) => s.text.includes(q));
    if (!hit) issues.push({ type: "hole", sentence: s.text, offset: s.offset });
  }

  return { covered: issues.length === 0, sentenceCount: sentences.length, issues };
}

/**
 * GoalDraft：A 自己的起草层，不属于锁死契约。
 * 锁死契约里没有「待问问题」，也没有「非目标的来源」，这两样只能在 A 这一层挂着。
 * 送审稿要定清楚的就是这个层：卡片本体照抄契约，其余信息一律挂在外面。
 */
export type NonGoalOrigin = "user" | "ai-proposed-unapproved" | "ai-proposed-approved";

export type DraftNonGoal = { text: string; origin: NonGoalOrigin };

export type GoalDraft = {
  card: GoalCard;
  /** 待问问题不递增版本号，也不算改版。 */
  openQuestions: string[];
  nonGoalProposals: DraftNonGoal[];
};

const ORIGINS: readonly string[] = ["user", "ai-proposed-unapproved", "ai-proposed-approved"];

export function validateGoalDraft(value: unknown): Issue[] {
  const issues: Issue[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [{ path: "$", message: "须为对象" }];
  }
  const v = value as Record<string, unknown>;

  const cardIssues = validateGoalCard(v["card"]);
  issues.push(...cardIssues.map((i) => ({ path: `card.${i.path}`, message: i.message })));

  const qs = v["openQuestions"];
  if (!Array.isArray(qs) || qs.some((q) => typeof q !== "string" || q.trim() === "")) {
    issues.push({ path: "$.openQuestions", message: "须为非空字符串数组" });
  }

  const proposals = v["nonGoalProposals"];
  if (!Array.isArray(proposals)) {
    issues.push({ path: "$.nonGoalProposals", message: "须为数组" });
  } else {
    proposals.forEach((p, i) => {
      if (typeof p !== "object" || p === null) {
        issues.push({ path: `$.nonGoalProposals[${i}]`, message: "须为对象" });
        return;
      }
      const item = p as Record<string, unknown>;
      if (typeof item["text"] !== "string" || item["text"].trim() === "") {
        issues.push({ path: `$.nonGoalProposals[${i}].text`, message: "须为非空字符串" });
      }
      if (typeof item["origin"] !== "string" || !ORIGINS.includes(item["origin"])) {
        issues.push({ path: `$.nonGoalProposals[${i}].origin`, message: "来源取值越界" });
      }
    });
  }
  return issues;
}

/**
 * P-09 的机械落法：卡片里的每一条非目标，都必须能在提案里找到，且来源不是「AI 提议未批准」。
 * 未批准的非目标一旦混进 GoalCard，覆盖检查就多出一个垃圾桶——把没覆盖的句子塞进非目标，
 * 「漏一句拒绝开工」当场失效。
 */
export function assertNoUnapprovedNonGoalsInCard(draft: GoalDraft): void {
  const unapproved = new Set(
    draft.nonGoalProposals
      .filter((p) => p.origin === "ai-proposed-unapproved")
      .map((p) => p.text),
  );
  const leaked = draft.card.nonGoals.filter((g) => unapproved.has(g));
  if (leaked.length > 0) {
    throw new Error(`未批准的 AI 提议混进了非目标：${leaked.join(" / ")}`);
  }
}

/**
 * 退回给用户看的漏句。只装「用户能补话」的那一类，不含成因。
 *
 * 不记成因的理由：判断「这句为什么变不成条款」的，正是刚刚没能把它变成条款的那个
 * 起草者。把它的猜测当诊断显示出去，用户会照着改、改完还是被拒。所以这里只给可核
 * 的事实——原句和它在原话里的位置。`askUser` 允许是问句：问句不会说谎，最坏是问了
 * 一句没用的，不会给用户一个错的判断。
 */
export type UncoveredQuote = {
  quote: string;
  offset: number;
  askUser?: string;
};

type Hole = Extract<CoverageIssue, { type: "hole" }>;
type OrphanQuote = Extract<CoverageIssue, { type: "orphan-quote" }>;

/** 用户能行动的那一半：漏句，原样退回请他补说。 */
export function uncoveredQuotes(result: CoverageResult): UncoveredQuote[] {
  return result.issues
    .filter((i): i is Hole => i.type === "hole")
    .map((i) => ({ quote: i.sentence, offset: i.offset }));
}

/**
 * A 自己出错的那一半：条款引用了原话里不存在的句子。用户对着它做不了任何事，
 * 所以不许混进退回清单——界面该说「内部错误」，不该说「请你说清楚」。
 */
export function internalFaults(result: CoverageResult): OrphanQuote[] {
  return result.issues.filter((i): i is OrphanQuote => i.type === "orphan-quote");
}
