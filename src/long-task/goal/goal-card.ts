/**
 * GoalCard / Clause 的类型定义与运行时结构校验。
 *
 * 契约来源：会议讨论/long-task-architecture-v1.0.html:781-799（Day 1 全员锁死的 5 份对接结构之一），
 * 条款字段按 v1.1 适配：checkIds 必填，checkId 是可选的 v1.0 投影（远端 contracts/index.ts:22-32）。
 * 卡片九字段一字不差；A 不增删任何字段。
 *
 * checkId 的口径（总负责人 2026-12-07 裁定 7）：v1.1 卡片统一省略它，A 产出的卡一律不写；
 * 契约仍允许它作为可选投影出现，所以校验只在它出现时管类型与一致性，不因缺它而报错。
 *
 * 校验分三层，故意分开：
 *   validateGoalCard          —— 只管契约本身（字段齐不齐、类型对不对、明显语义是否成立）；
 *   validateClauseIdConvention —— 只管 A 自己的编号约定（C1、C2……），这不是契约的一部分，
 *                               但 A 的「永不复用、永不重排、退役留痕」全靠它，所以单列；
 *   validateSchedulableCard   —— 只管能不能交给调度器：起草期允许未绑定，交接前不允许。
 */

export type ClauseKind = "new" | "keep" | "manual";

export type Clause = {
  clauseId: string;
  sourceQuote: string;
  kind: ClauseKind;
  description: string;
  ownerItemId: string | "delivery";
  checkIds: readonly string[];
  /** v1.0 投影，v1.1 可选；A 产出的卡不写它。 */
  checkId?: string | null;
};

export type GoalCard = {
  goalId: string;
  version: number;
  repoPath: string;
  goalBranch: string;
  userPrompt: string;
  nonGoals: string[];
  autoIntegrateInGoalBranch: boolean;
  budgetMicros: number;
  deadlineUtc: string;
  clauses: Clause[];
};

export type Issue = { path: string; message: string };

const CARD_FIELDS = [
  "goalId",
  "version",
  "repoPath",
  "goalBranch",
  "userPrompt",
  "nonGoals",
  "autoIntegrateInGoalBranch",
  "budgetMicros",
  "deadlineUtc",
  "clauses",
] as const;

const CLAUSE_FIELDS = [
  "clauseId",
  "sourceQuote",
  "kind",
  "description",
  "ownerItemId",
  "checkIds",
] as const;

/** v1.1 允许出现也可以不出现的字段：缺了不报错，出现则仍受契约约束。 */
const OPTIONAL_CLAUSE_FIELDS = ["checkId"] as const;

const CLAUSE_KINDS: readonly string[] = ["new", "keep", "manual"];

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function checkExactFields(
  obj: Record<string, unknown>,
  fields: readonly string[],
  path: string,
  issues: Issue[],
  optionalFields: readonly string[] = [],
): void {
  for (const f of fields) {
    if (!(f in obj)) {
      issues.push({ path: `${path}.${f}`, message: "缺少字段" });
    }
  }
  for (const k of Object.keys(obj)) {
    if (!fields.includes(k) && !optionalFields.includes(k)) {
      issues.push({ path: `${path}.${k}`, message: "多余字段（契约锁死，不接受增补）" });
    }
  }
}

function checkNonEmptyString(v: unknown, path: string, issues: Issue[]): void {
  if (typeof v !== "string" || v.trim() === "") {
    issues.push({ path, message: "须为非空字符串" });
  }
}

function checkPositiveInteger(v: unknown, path: string, issues: Issue[]): void {
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) {
    issues.push({ path, message: "须为正整数" });
  }
}

function validateClause(v: unknown, index: number, issues: Issue[]): void {
  const path = `clauses[${index}]`;
  if (!isPlainObject(v)) {
    issues.push({ path, message: "须为对象" });
    return;
  }
  checkExactFields(v, CLAUSE_FIELDS, path, issues, OPTIONAL_CLAUSE_FIELDS);

  checkNonEmptyString(v["clauseId"], `${path}.clauseId`, issues);
  checkNonEmptyString(v["sourceQuote"], `${path}.sourceQuote`, issues);
  checkNonEmptyString(v["description"], `${path}.description`, issues);
  checkNonEmptyString(v["ownerItemId"], `${path}.ownerItemId`, issues);

  const kind = v["kind"];
  if (typeof kind !== "string" || !CLAUSE_KINDS.includes(kind)) {
    issues.push({ path: `${path}.kind`, message: `须为 new / keep / manual 之一，实得 ${String(kind)}` });
  }

  const checkIds = v["checkIds"];
  const idsAreStrings =
    Array.isArray(checkIds) && checkIds.every((id) => typeof id === "string" && id.trim() !== "");
  if (!Array.isArray(checkIds)) {
    issues.push({ path: `${path}.checkIds`, message: "须为字符串数组" });
  } else if (!idsAreStrings) {
    issues.push({ path: `${path}.checkIds`, message: "元素须为非空字符串" });
  } else if (new Set(checkIds).size !== checkIds.length) {
    issues.push({ path: `${path}.checkIds`, message: "配方 ID 不得重复" });
  }

  // 契约原文：「manual 条款为 null」，v1.1 写作空数组。命中即收尾，不再做投影一致性检查，
  // 免得同一路径报两条问题。
  if (kind === "manual") {
    if (Array.isArray(checkIds) && checkIds.length > 0) {
      issues.push({ path: `${path}.checkIds`, message: "manual 条款的 checkIds 必须为空数组，不得绑定自动检查配方" });
    }
    if (v["checkId"] !== undefined && v["checkId"] !== null) {
      issues.push({ path: `${path}.checkId`, message: "manual 条款不得绑定自动检查配方" });
    }
    return;
  }

  // checkId 是可选投影：写了才管它，缺它不算问题。
  if ("checkId" in v) {
    const checkId = v["checkId"];
    const checkIdText = typeof checkId === "string" && checkId.trim() !== "" ? checkId : null;
    if (checkId !== null && checkIdText === null) {
      issues.push({ path: `${path}.checkId`, message: "须为 null 或非空字符串" });
    } else if (checkIdText !== null && idsAreStrings && !(checkIds as string[]).includes(checkIdText)) {
      issues.push({ path: `${path}.checkId`, message: "须为 null 或 checkIds 中的某个配方 ID" });
    }
  }
}

/**
 * 校验一张卡片是否符合锁死契约。
 * 返回全部问题的清单；空数组表示通过。不抛异常，便于一次报全。
 */
export function validateGoalCard(value: unknown): Issue[] {
  const issues: Issue[] = [];
  if (!isPlainObject(value)) {
    return [{ path: "$", message: "须为对象" }];
  }
  checkExactFields(value, CARD_FIELDS, "$", issues);

  checkNonEmptyString(value["goalId"], "$.goalId", issues);
  checkPositiveInteger(value["version"], "$.version", issues);
  checkNonEmptyString(value["repoPath"], "$.repoPath", issues);
  checkNonEmptyString(value["goalBranch"], "$.goalBranch", issues);
  checkNonEmptyString(value["userPrompt"], "$.userPrompt", issues);

  const nonGoals = value["nonGoals"];
  if (!Array.isArray(nonGoals) || nonGoals.some((g) => typeof g !== "string")) {
    issues.push({ path: "$.nonGoals", message: "须为字符串数组" });
  }

  if (typeof value["autoIntegrateInGoalBranch"] !== "boolean") {
    issues.push({ path: "$.autoIntegrateInGoalBranch", message: "须为布尔值" });
  }

  checkPositiveInteger(value["budgetMicros"], "$.budgetMicros", issues);

  const deadline = value["deadlineUtc"];
  if (typeof deadline !== "string" || deadline.trim() === "") {
    issues.push({ path: "$.deadlineUtc", message: "须为非空字符串" });
  } else if (Number.isNaN(Date.parse(deadline))) {
    issues.push({ path: "$.deadlineUtc", message: "须为可解析的时间字符串（ISO-8601）" });
  }

  const clauses = value["clauses"];
  if (!Array.isArray(clauses) || clauses.length === 0) {
    issues.push({ path: "$.clauses", message: "须为非空数组（没有条款的任务单无法验收）" });
  } else {
    clauses.forEach((c, i) => validateClause(c, i, issues));
    const ids = clauses
      .map((c) => (isPlainObject(c) ? c["clauseId"] : undefined))
      .filter((id): id is string => typeof id === "string");
    const dup = ids.filter((id, i) => ids.indexOf(id) !== i);
    if (dup.length > 0) {
      issues.push({ path: "$.clauses", message: `clauseId 重复：${[...new Set(dup)].join(", ")}` });
    }
  }

  return issues;
}

/** 校验失败即抛错；第一行带全部问题清单，便于测试失败时直接看出坏在哪。 */
export function assertGoalCard(value: unknown): GoalCard {
  const issues = validateGoalCard(value);
  if (issues.length > 0) {
    const lines = issues.map((i) => `  ${i.path}: ${i.message}`).join("\n");
    throw new Error(`GoalCard 校验未通过（${issues.length} 处）：\n${lines}`);
  }
  return value as GoalCard;
}

/**
 * 交接给调度器之前的额外检查：非 manual 条款必须已经绑定配方。
 * 起草期允许留空（配方由宿主/D 绑定后回填），但 B 会把 checkIds 为空的自动条款
 * 直接判为未通过检查（远端 coordinator.ts:242），所以空着不能出 A 的门。
 */
export function validateSchedulableCard(card: GoalCard): Issue[] {
  const issues: Issue[] = [];
  card.clauses.forEach((c, i) => {
    if (c.kind !== "manual" && c.checkIds.length === 0) {
      issues.push({
        path: `clauses[${i}].checkIds`,
        message: "非 manual 条款交付前必须绑定至少一个检查配方",
      });
    }
  });
  return issues;
}

export function assertSchedulableCard(card: GoalCard): GoalCard {
  const issues = validateSchedulableCard(card);
  if (issues.length > 0) {
    const lines = issues.map((i) => `  ${i.path}: ${i.message}`).join("\n");
    throw new Error(`卡片尚不能交付给调度器（${issues.length} 处）：\n${lines}`);
  }
  return card;
}

/**
 * A 的条款编号约定：C1、C2……顺序编号，全卡唯一。
 * 这不是锁死契约的一部分，是 A 侧为「永不复用、永不重排、退役留痕」自设的约束。
 * 跨版本的不复用由调用方另查墓碑账（见 clause-invalidation.ts），单卡内只能查重。
 */
export function validateClauseIdConvention(card: GoalCard): Issue[] {
  const issues: Issue[] = [];
  card.clauses.forEach((c, i) => {
    if (!/^C[1-9]\d*$/.test(c.clauseId)) {
      issues.push({ path: `clauses[${i}].clauseId`, message: `须形如 C1、C2，实得 ${c.clauseId}` });
    }
  });
  return issues;
}
