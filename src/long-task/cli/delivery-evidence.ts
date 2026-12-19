import { createHash } from "node:crypto";
import { canonicalizeStableJson } from "../../domain/canonical-json.js";
import { CSV_DEMO_V1 as csv, type CheckPhase, type ClauseCheckResult, type WorkItemRunStatus } from "../contracts/index.js";
import { readBranchWrite } from "./delivery-write.js";
import { fields, identifier, type Fields } from "./delivery-fields.js";

export interface DeliverySources {
  readonly ledger?: unknown;
  readonly trial?: unknown;
  readonly sample?: { readonly byteLength: number; readonly sha256: string };
}

type Clause = { id: string; label: string; recipes: readonly string[]; manual: boolean;
  source?: string; owner?: string; kind?: string };
type CheckState = ClauseCheckResult["status"] | "missing" | "conflict" | "coverage" | "inapplicable";
type CheckRow = { clause: Clause; state: CheckState };
const labels = ["中英文表头", "空数据仅输出表头", "原六列顺序与字段值", "Excel 打开中文表头"];

function clausesFor(data: Fields): Clause[] {
  if (data.goal === undefined) {
    if (data.goalId !== csv.goalId || data.goalVersion !== csv.goalVersion) return [];
    return csv.clauseIds.map((id, i) => ({ id, label: labels[i]!, recipes: csv.recipes[id], manual: id === "C4" }));
  }
  const goal = fields(data.goal);
  if (goal.goalId !== data.goalId || goal.version !== data.goalVersion || !Array.isArray(goal.clauses) ||
      !goal.clauses.length || goal.clauses.length > 256) throw new Error("Invalid goal");
  const seen = new Set<string>();
  return goal.clauses.map(value => {
    const c = fields(value);
    if (!identifier(c.clauseId) || seen.has(c.clauseId) || typeof c.description !== "string" || !c.description.trim() ||
        typeof c.sourceQuote !== "string" || !c.sourceQuote.trim() || !identifier(c.ownerItemId) ||
        typeof c.kind !== "string" || !["new", "keep", "manual"].includes(c.kind) || !Array.isArray(c.checkIds) ||
        !c.checkIds.every(identifier) || new Set(c.checkIds).size !== c.checkIds.length ||
        (c.kind === "manual") !== (c.checkIds.length === 0) ||
        (c.checkId !== undefined && c.checkId !== (c.checkIds[0] ?? null))) throw new Error("Invalid clause");
    seen.add(c.clauseId);
    return { id: c.clauseId, label: c.description, recipes: [...c.checkIds], manual: c.kind === "manual",
      source: c.sourceQuote, owner: c.ownerItemId, kind: c.kind };
  });
}

function goalTerms(input: unknown) {
  if (input === undefined) return;
  const { userPrompt, nonGoals, budgetMicros, goalBranch, deadlineUtc, autoIntegrateInGoalBranch, repoPath } = fields(input);
  if (typeof userPrompt !== "string" || !userPrompt.trim() || !Array.isArray(nonGoals) ||
      !nonGoals.every((s): s is string => typeof s === "string" && !!s.trim()) ||
      typeof budgetMicros !== "number" || !Number.isSafeInteger(budgetMicros) || budgetMicros < 0 ||
      !identifier(goalBranch) || /^(?:refs\/heads\/)?main$/i.test(goalBranch) ||
      typeof autoIntegrateInGoalBranch !== "boolean" || typeof repoPath !== "string" || !repoPath.trim() ||
      typeof deadlineUtc !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(deadlineUtc) ||
      !Number.isFinite(Date.parse(deadlineUtc)) || new Date(deadlineUtc).toISOString().slice(0, 19) !== deadlineUtc.slice(0, 19)) return;
  return { userPrompt, nonGoals: [...nonGoals], budgetMicros, goalBranch, deadlineUtc, autoIntegrateInGoalBranch, repoPath };
}

// Old D exports contain clause-level results. They cannot establish v1.1 recipe coverage.
function checkState(clause: Clause, results: Fields[]): CheckState {
  const rows = results.filter(r => r.clauseId === clause.id);
  if (!rows.length) return "missing";
  if (rows.some(r => r.status === "fail")) return "fail";
  if (rows.some(r => r.status === "unavailable")) return "unavailable";
  if (rows.some(r => r.status !== "pass")) return "conflict";
  if (rows.length === 1 && rows[0]?.recipeId === undefined) return "coverage";
  const ids = new Set(rows.map(r => r.recipeId));
  if (ids.size !== rows.length || rows.some(r => !identifier(r.recipeId) || !clause.recipes.includes(r.recipeId))) return "conflict";
  return clause.recipes.every(id => ids.has(id)) ? "pass" : "missing";
}

function projectChecks(data: Fields, clauses: Clause[], contextIssue: string | undefined, writeUnknown: boolean) {
  const check = fields(data.checkReceipt);
  const snapshot = fields(data.snapshot);
  const phase: CheckPhase | undefined = check.phase === "pre-apply" || check.phase === "pre-merge-main" ||
    check.phase === "async-full" ? check.phase : undefined;
  const results = Array.isArray(check.results) ? check.results.map(fields) : [];
  const issues: string[] = [];
  if (contextIssue) issues.push(contextIssue);
  if (writeUnknown && phase === "pre-merge-main") issues.push("工地写入结果未知，待核对");
  if (data.goalId === csv.goalId && data.goalVersion === csv.goalVersion && csv.clauseIds.some(id => {
    const clause = clauses.find(c => c.id === id);
    return !clause || clause.manual !== (id === "C4") || csv.recipes[id].some(recipe => !clause.recipes.includes(recipe));
  })) issues.push("CSV v1 条款或配方清单不完整");
  let auto = clauses.filter(c => !c.manual);
  if (phase === "pre-apply" && data.itemId !== undefined && Array.isArray(data.items)) {
    const selected = data.items.map(fields).filter(item => item.itemId === data.itemId);
    const ids = selected[0]?.clauseIds;
    if (selected.length !== 1 || !Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length ||
        !ids.every(id => clauses.some(c => c.id === id))) issues.push("候选工作项的条款范围待核对");
    else auto = auto.filter(c => ids.includes(c.id));
  }
  const rows: CheckRow[] = auto.map(clause => ({ clause, state: checkState(clause, results) }));
  if (!auto.length) issues.push("缺少自动条款清单");
  if (!identifier(check.checkRunId) || !identifier(check.attemptId) || typeof check.checkedHeadOrCandidate !== "string" || !check.checkedHeadOrCandidate.trim() ||
      (data.checkRunId !== undefined && data.checkRunId !== check.checkRunId) ||
      (data.attemptId !== undefined && data.attemptId !== check.attemptId)) issues.push("检查号、尝试或受检对象缺失或不匹配");
  if ((check.goalId !== undefined && check.goalId !== data.goalId) ||
      (check.goalVersion !== undefined && check.goalVersion !== data.goalVersion)) issues.push("检查回执的目标或版本不匹配");
  if (check.itemId !== undefined && check.itemId !== data.itemId) issues.push("检查回执的工作项不匹配");
  if (phase === "pre-merge-main") {
    if (snapshot.goalId !== data.goalId || snapshot.goalVersion !== data.goalVersion) issues.push("目标或版本不匹配");
    if (!identifier(snapshot.preMergedTreeId) || snapshot.preMergedTreeId !== check.checkedHeadOrCandidate ||
        (data.preMergedTreeId !== undefined && data.preMergedTreeId !== snapshot.preMergedTreeId)) issues.push("预合并树不匹配");
    if (snapshot.checkRunId !== check.checkRunId) issues.push("预合并检查号不匹配");
    if ((data.mainHead !== undefined && data.mainHead !== snapshot.observedMainHead) ||
        (data.goalHead !== undefined && data.goalHead !== snapshot.observedGoalHead)) issues.push("分支已变化，需重新检查和试用");
  }
  const bound = phase === "pre-merge-main" && issues.length === 0;
  if (results.some(r => !auto.some(c => c.id === r.clauseId))) issues.push("回执含未绑定的条款");
  const complete = rows.every(r => r.state === "pass");
  if (check.allPassed === true && rows.some(r => r.state !== "pass" && r.state !== "coverage") ||
      check.allPassed === false && complete && auto.length) issues.push("逐项结果与汇总不一致");
  if (check.allPassed !== true && check.allPassed !== false) issues.push("缺少检查汇总");
  if (!phase || issues.length > 0) {
    for (const row of rows) if (row.state === "pass" || row.state === "coverage") row.state = "inapplicable";
  }
  if (phase !== "pre-merge-main") issues.push("缺少本树预合并检查");
  return { phase, rows, issues, bound, passed: complete && issues.length === 0 && check.allPassed === true,
    attemptId: identifier(check.attemptId) ? check.attemptId : undefined,
    observedMainHead: identifier(snapshot.observedMainHead) ? snapshot.observedMainHead : undefined,
    observedGoalHead: identifier(snapshot.observedGoalHead) ? snapshot.observedGoalHead : undefined,
    checkRunId: identifier(check.checkRunId) ? check.checkRunId : undefined,
    tree: identifier(snapshot.preMergedTreeId) ? snapshot.preMergedTreeId : undefined };
}

function projectTrial(data: Fields, sources: DeliverySources, bound: boolean) {
  const snapshot = fields(data.snapshot);
  const files = Array.isArray(snapshot.trialArtifacts) ? snapshot.trialArtifacts.map(fields).filter(f => f.clauseId === "C4") : [];
  const file = files[0];
  const sample = sources.sample;
  const available = bound && files.length === 1 && file?.exportedPath === "sample.csv" &&
    (file.relativePath === undefined || file.relativePath === "sample.csv") && sample !== undefined &&
    file.byteLength === sample.byteLength && sample.byteLength > 0 && /^[a-f0-9]{64}$/.test(sample.sha256) &&
    (file.sha256 === undefined || file.sha256 === sample.sha256);
  const trial = fields(sources.trial);
  const result = Array.isArray(trial.manualResults) && trial.manualResults.length === 1 ? fields(trial.manualResults[0]) : {};
  const matches = available && trial.decision === undefined && trial.goalId === data.goalId &&
    trial.checkRunId === snapshot.checkRunId &&
    trial.goalVersion === data.goalVersion && trial.preMergedTreeId === snapshot.preMergedTreeId &&
    trial.sampleSha256 === sample.sha256 && result.clauseId === "C4" &&
    (result.outcome === "pass" || result.outcome === "fail" || result.outcome === "untried");
  const outcome = matches && (result.outcome === "pass" || result.outcome === "fail") ? result.outcome : "untried";
  const source = typeof trial.recordedAtSource === "string" && /^[\p{L}\p{N}._#-]{1,200}$/u.test(trial.recordedAtSource)
    ? trial.recordedAtSource : undefined;
  return { available, outcome, sampleSha256: available ? sample.sha256 : undefined, mismatch: sources.trial !== undefined && !matches,
    fileIssue: !available && (files.length > 0 || sources.trial !== undefined),
    recordedUntried: data.manualC4 === "untried", source };
}

const statuses: Record<WorkItemRunStatus, string> = { planned: "计划中", running: "执行中", blocked: "阻塞",
  ready: "就绪", integrated: "已集成到工地", "paused-needs-human": "暂停，等待人工决定" };

// Only project structured scheduler fields. Free-form reasons may contain private worker output.
function projectProgress(data: Fields) {
  const run = fields(data.runResult);
  const current = fields(run.item);
  const items = Array.isArray(data.items) ? data.items.map(fields) : run.item === undefined ? [] : [current];
  const unknown = { items: [], notice: "结果未知，待核对", conflict: true };
  if ((data.items !== undefined && !Array.isArray(data.items)) || new Set(items.map(i => i.itemId)).size !== items.length ||
      (run.goalId !== undefined && run.goalId !== data.goalId) || (run.goalVersion !== undefined && run.goalVersion !== data.goalVersion)) return unknown;
  if (run.item !== undefined) {
    const match = items.find(i => i.itemId === current.itemId);
    if ((run.status === "refused" || run.status === "failed") && current.status !== "planned" && current.status !== "blocked") return unknown;
    if (!match || (data.itemId !== undefined && data.itemId !== current.itemId) ||
        ["goalId", "goalVersion", "status", "lineageId", "attemptsUsed", "integratedCommit", "lastFailureClass"].some(k => match[k] !== current[k]) ||
        (current.goalId !== data.goalId || current.goalVersion !== data.goalVersion)) return unknown;
  }
  let notice: string | undefined;
  switch (run.status) {
    case undefined: if (data.runResult !== undefined) return unknown; break;
    case "budget-exhausted": notice = "可用预算不足"; break;
    case "no-ready-item": notice = "暂无就绪工作项"; break;
    case "failed": notice = "本次执行失败"; break;
    case "refused": notice = current.lastFailureClass === "approval-refused" ? "授权未通过" : "本次执行被拒绝"; break;
    case "integrated": case "planned": case "ready": case "paused-needs-human":
      if (current.status !== run.status) return unknown;
      break;
    default: return unknown;
  }
  const projected = items.map(item => {
    if (item.goalId !== data.goalId || item.goalVersion !== data.goalVersion || !identifier(item.itemId) ||
        typeof item.status !== "string" || !Object.hasOwn(statuses, item.status)) throw new Error("Invalid work item");
    return { id: item.itemId, status: statuses[item.status as WorkItemRunStatus] };
  });
  return { items: projected, notice, conflict: false };
}

function identity(goalId: unknown, version: unknown) {
  if (!identifier(goalId) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) {
    throw new Error("Invalid goal identity");
  }
  return { goalId, version };
}

function projectGoal(data: Fields) {
  const ids = identity(data.goalId, data.goalVersion);
  const terms = goalTerms(data.goal);
  if (data.goal !== undefined && !terms) throw new Error("Invalid goal terms");
  return { ...ids, clauses: clausesFor(data), terms };
}

function projectFault(draft: Fields, sample: boolean) {
  const projection = fields(draft.projection);
  const internal = draft.fault === "A 内部错误";
  const required = internal ? ["detail"] : ["attempts", "uncoveredQuotes"];
  const keys = ["ok", "fault", "projection", ...required];
  if (Object.keys(draft).some(k => !keys.includes(k)) || (!internal && draft.fault !== "用户需要补话") ||
      projection.status !== "被拒" || !Array.isArray(projection.rejectReasons) ||
      !projection.rejectReasons.includes(internal ? "A 内部错误" : "漏了哪一句") ||
      !Array.isArray(projection.openQuestions) || projection.openQuestions.length || !Array.isArray(projection.clauseIds)) {
    throw new Error("Invalid draft failure");
  }
  const ids = identity(projection.goalId, projection.version);
  const quotes: { quote: string; ask?: string }[] = [];
  if (internal) {
    if (typeof draft.detail !== "string" || !draft.detail.trim()) throw new Error("Invalid internal fault");
  } else {
    if (typeof draft.attempts !== "number" || !Number.isSafeInteger(draft.attempts) || draft.attempts < 1 ||
        !Array.isArray(draft.uncoveredQuotes) || !draft.uncoveredQuotes.length) throw new Error("Missing user input");
    for (const entry of draft.uncoveredQuotes) {
      const { quote, offset, askUser } = fields(entry);
      if (typeof quote !== "string" || !quote.trim() || typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
          (askUser !== undefined && typeof askUser !== "string")) throw new Error("Invalid uncovered quote");
      const ask = askUser?.trim();
      quotes.push(ask && ask.length <= 80 ? { quote, ask } : { quote });
    }
  }
  return { ...ids, sample, fault: internal ? "A 内部错误" : "用户需要补话", quotes };
}

// A #163 uses SHA-256 over the complete canonical card, including the undisplayed repository path.
// The digest proves consistency only. The exported projection cannot authorize a decision.
function cardDigest(goal: unknown) {
  return createHash("sha256").update(canonicalizeStableJson(goal)).digest("hex");
}

function verifiedDraft(draft: Fields, goal: Fields, clauses: Clause[]) {
  const projection = fields(draft.projection);
  const ids = projection.clauseIds;
  if (projection.goalId !== goal.goalId || projection.version !== goal.version || !Array.isArray(ids) ||
      ids.length !== clauses.length || clauses.some((c, i) => c.id !== ids[i]) || !Array.isArray(projection.openQuestions) ||
      projection.status !== (projection.openQuestions.length ? "待回答问题" : "草案") ||
      !Array.isArray(projection.rejectReasons) || projection.rejectReasons.length) throw new Error("Inconsistent draft projection");
  const seen = new Set<string>();
  const questions = projection.openQuestions.map(entry => {
    const { questionId, text } = fields(entry);
    if (!identifier(questionId) || seen.has(questionId) || typeof text !== "string" || !text.trim()) throw new Error("Invalid question");
    seen.add(questionId);
    return { questionId, text };
  });
  const hash = cardDigest(goal);
  if (draft.goalHash !== hash) throw new Error("Draft hash mismatch");
  return { goalHash: hash, questions };
}

export function projectGoalPreview(input: unknown) {
  const envelope = fields(input);
  const sample = typeof envelope.sampleName === "string" && !!envelope.sampleName.trim();
  const nested = envelope.draftResult !== undefined;
  if (nested && (!sample || envelope.card !== undefined || envelope.ok !== undefined ||
      envelope.goalHash !== undefined || envelope.projection !== undefined)) throw new Error("Ambiguous draft");
  const draft = nested ? fields(envelope.draftResult) : envelope;
  if (draft.ok === false) return projectFault(draft, sample);
  if ((nested || draft.ok !== undefined || (!sample && draft.card !== undefined)) && draft.ok !== true) throw new Error("Invalid draft");
  const goal = sample || draft.ok === true ? fields(draft.card) : draft;
  const view = projectGoal({ goalId: goal.goalId, goalVersion: goal.version, goal });
  const checked = nested || (draft.ok === true && draft.projection !== undefined)
    ? verifiedDraft(draft, goal, view.clauses) : { goalHash: undefined, questions: [] };
  return { ...view, ...checked, preview: nested ? "样例 · 派生草案" : sample ? "样例" : "草案" };
}

export type GoalPreview = ReturnType<typeof projectGoalPreview>;

/** Project only the supplied export. No session, capability or mutable ledger is opened. */
export function projectDelivery(input: unknown, sources: DeliverySources = {}) {
  const data = fields(input);
  const goal = projectGoal(data);
  const { clauses } = goal;
  const digest = data.goal === undefined ? undefined : cardDigest(data.goal);
  const snapshotHash = fields(data.snapshot).goalHash;
  const mismatch = [data.goalHash, snapshotHash].some(hash => hash !== undefined && hash !== digest);
  const cardBinding = { digest, exported: data.goalHash !== undefined, snapshot: snapshotHash !== undefined };
  const progress = mismatch ? { items: [], notice: "任务单指纹不匹配，结果未知，待核对", conflict: true } : projectProgress(data);
  const issue = mismatch ? progress.notice : progress.conflict ? "调度结果与工作项不一致" : undefined;
  const write = readBranchWrite(data, sources.ledger === undefined ? data.ledger : sources.ledger);
  const checks = projectChecks(data, clauses, issue, write?.state === "unknown");
  return { ...goal, ...progress, cardBinding, checks,
    itemId: identifier(data.itemId) ? data.itemId : undefined,
    attemptId: identifier(data.attemptId) ? data.attemptId : undefined,
    manual: clauses.filter(c => c.manual), trial: projectTrial(data, sources, checks.bound),
    write: progress.conflict && write ? { state: "unknown" as const } : write };
}

export type DeliveryView = ReturnType<typeof projectDelivery>;
