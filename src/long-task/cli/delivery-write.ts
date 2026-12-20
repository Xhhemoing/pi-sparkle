import { isDeepStrictEqual } from "node:util";
import type { ActionRecord } from "../../development/action-ledger.js";
import { CSV_DEMO_V1 as csv } from "../contracts/index.js";
import { applyAudit, goalApplyIdempotencyKey, readApplyBinding, readApplyHead } from "../scheduler/apply-ledger.js";
import { fields, identifier, type Fields } from "./delivery-fields.js";

type Write = { state: "applied" | "refused" | "failed" | "running" | "prepared" | "absent" | "intercepted" | "unknown";
  action?: string; candidate?: string; before?: string; after?: string };
const unknown: Write = { state: "unknown" };

function targetFor(data: Fields): string | undefined {
  const branch = fields(data.goal).goalBranch;
  if (identifier(branch)) return branch.startsWith("refs/heads/") ? branch : `refs/heads/${branch}`;
  if (data.goalId === csv.goalId && data.goalVersion === csv.goalVersion) return csv.goalBranchRef;
  return undefined;
}

// Ledger exports bypass the mutable store's snapshot reader. Check the transition evidence
// before trusting a terminal state, especially after a stopped worker was reconciled.
export function hasHistory(record: ActionRecord | Fields) {
  const { history } = record;
  if (!Array.isArray(history) || !history.length || history.length !== record.version) return false;
  const first = history[0]!;
  if (first.state !== "prepared" || first.attempt !== 0 || first.version !== 1 || first.at !== record.createdAt ||
      first.resolution !== undefined || first.workerStopped !== undefined || first.evidence !== undefined) return false;
  for (let i = 1; i < history.length; i++) {
    const prior = history[i - 1]!;
    const step = history[i]!;
    const claim = prior.state === "prepared";
    if (step.version !== i + 1 || step.attempt !== prior.attempt + Number(claim) || typeof step.at !== "string") return false;
    if (claim) {
      if (step.state !== "running" || step.evidence !== undefined || step.workerStopped !== undefined || step.resolution !== undefined) return false;
      continue;
    }
    if (typeof step.evidence?.summary !== "string" || !step.evidence.summary.trim() || !Array.isArray(step.evidence.references)) return false;
    if (prior.state === "needs-reconciliation") {
      if (step.workerStopped !== true || (step.state !== "completed" && step.state !== "prepared") ||
          step.resolution !== (step.state === "prepared" ? "safe-to-retry" : "completed")) return false;
    } else if (prior.state !== "running" || step.resolution !== undefined ||
        !["running", "failed", "completed", "needs-reconciliation"].includes(step.state) ||
        (step.workerStopped !== undefined && (step.workerStopped !== true || step.state !== "needs-reconciliation"))) return false;
  }
  const last = history.at(-1)!;
  return last.state === record.state && last.attempt === record.attempt && last.at === record.updatedAt;
}

// Reuse the scheduler's original key and audit checks on plain exported records only.
function fromLedger(data: Fields, ledger: unknown): Write {
  const records = fields(ledger).actions;
  const { goalId, goalVersion, itemId, attemptId } = data;
  if (!Array.isArray(records) || !identifier(goalId) || typeof goalVersion !== "number" ||
      !identifier(itemId) || !identifier(attemptId)) return unknown;
  const key = goalApplyIdempotencyKey(goalId, goalVersion, itemId, attemptId);
  const hits = records.filter(record => fields(record).idempotencyKey === key);
  if (hits.length !== 1 || (data.idempotencyKey !== undefined && data.idempotencyKey !== key)) return unknown;
  const record = hits[0] as ActionRecord;
  if (records.filter(row => fields(row).actionId === record.actionId).length !== 1 || !hasHistory(record)) return unknown;
  const goal = fields(data.goal);
  const repo = goal.repoPath ?? data.sourceRepo;
  const check = fields(data.checkReceipt);
  const binding = readApplyBinding(record);
  if (!binding || !identifier(record.actionId) || (data.actionId !== undefined && data.actionId !== record.actionId) ||
      binding.sourceRepo !== repo || binding.targetRef !== targetFor(data) ||
      binding.targetRef === "refs/heads/main" || !binding.targetRef.startsWith("refs/heads/") ||
      (data.sourceRepo !== undefined && data.sourceRepo !== binding.sourceRepo) ||
      (data.before !== undefined && data.before !== binding.previousHead) ||
      (data.candidateSignature !== undefined && data.candidateSignature !== binding.candidateSignature) ||
      (data.applyReceipt !== undefined && fields(data.applyReceipt).candidateWriteActionId !== binding.candidateWriteActionId) ||
      binding.checkRunId !== (data.checkRunId ?? check.checkRunId) ||
      (data.targetRef !== undefined && data.targetRef !== binding.targetRef) ||
      (data.checkReceipt !== undefined && (check.checkRunId !== binding.checkRunId || check.attemptId !== attemptId || check.phase !== "pre-apply")) ||
      (data.candidateWriteActionId !== undefined && data.candidateWriteActionId !== binding.candidateWriteActionId) ||
      (data.previousHead !== undefined && data.previousHead !== binding.previousHead)) return unknown;
  const info = { action: record.actionId, ...(identifier(binding.candidateWriteActionId) ? { candidate: binding.candidateWriteActionId } : {}) };
  if (record.state === "prepared" && record.history.at(-1)?.resolution === "safe-to-retry") {
    if (data.after !== undefined && data.after !== binding.previousHead) return unknown;
    return { ...info, state: "absent" };
  }
  if (record.state === "running" || record.state === "prepared") return { ...info, state: record.state };
  if (record.state === "completed") {
    const head = readApplyHead(record, binding, "newHead");
    if (!identifier(head) || !identifier(binding.previousHead) || head === binding.previousHead ||
        (data.after !== undefined && data.after !== head)) return unknown;
    return { ...info, state: "applied", before: binding.previousHead, after: head };
  }
  if (record.state === "failed" && record.resultCanonicalJson) {
    const result = fields(JSON.parse(record.resultCanonicalJson));
    if (Object.entries(applyAudit(binding)).every(([k, v]) => result[k] === v) && typeof result.reason === "string") {
      return { ...info, state: "failed" };
    }
  }
  return { ...info, state: "unknown" };
}

// Only old handoffs without v1.1 identifiers can rely solely on the flat applyCall.
function fromReceipt(data: Fields): Write {
  const receipt = fields(data.applyReceipt);
  const call = fields(data.applyCall);
  const check = fields(data.checkReceipt);
  const action = receipt.actionId;
  if (!identifier(action) || (data.actionId !== undefined && data.actionId !== action) ||
      !identifier(data.itemId) || !identifier(data.attemptId) || !identifier(check.checkRunId) ||
      check.phase !== "pre-apply" || check.attemptId !== data.attemptId || receipt.targetKind !== "goal-branch" ||
      receipt.targetRef !== targetFor(data) || !identifier(receipt.targetRef) || receipt.targetRef === "refs/heads/main" ||
      (data.targetRef !== undefined && data.targetRef !== receipt.targetRef) ||
      (data.checkRunId !== undefined && data.checkRunId !== check.checkRunId) ||
      (receipt.checkRunId !== undefined && receipt.checkRunId !== check.checkRunId)) return unknown;
  const candidate = receipt.candidateWriteActionId;
  if ((candidate !== undefined && !identifier(candidate)) ||
      (data.candidateWriteActionId !== undefined && data.candidateWriteActionId !== candidate)) return unknown;
  for (const key of ["goalId", "goalVersion", "itemId", "attemptId"]) {
    if ((receipt[key] !== undefined && receipt[key] !== data[key]) || (call[key] !== undefined && call[key] !== data[key])) return unknown;
  }
  const legacy = data.applyCall !== undefined && receipt.idempotencyKey === undefined && receipt.checkRunId === undefined &&
    candidate === undefined && call.checkReceipt === undefined && call.idempotencyKey === undefined && data.idempotencyKey === undefined;
  if (!legacy) {
    if (!identifier(data.goalId) || typeof data.goalVersion !== "number" || receipt.checkRunId !== check.checkRunId) return unknown;
    const key = goalApplyIdempotencyKey(data.goalId, data.goalVersion, data.itemId, data.attemptId);
    if (receipt.idempotencyKey !== key || (data.idempotencyKey !== undefined && data.idempotencyKey !== key) ||
        (call.idempotencyKey !== undefined && call.idempotencyKey !== key)) return unknown;
  }
  if (data.applyCall !== undefined) {
    if (call.actionId !== action || call.attemptId !== data.attemptId ||
        (call.checkReceipt !== undefined && !isDeepStrictEqual(call.checkReceipt, check)) ||
        ((call.checkReceipt === undefined || call.checkRunId !== undefined) && call.checkRunId !== check.checkRunId) ||
        (call.candidateWriteActionId !== undefined && call.candidateWriteActionId !== candidate) ||
        (call.targetRef !== undefined && call.targetRef !== receipt.targetRef) ||
        (call.targetKind !== undefined && call.targetKind !== receipt.targetKind) ||
        !identifier(call.candidateBaseHead) || (legacy && !identifier(data.before)) ||
        typeof call.candidatePath !== "string" || !call.candidatePath.trim() || call.candidatePath !== check.checkedHeadOrCandidate) return unknown;
  }
  const heads = [data.before, data.previousHead, call.candidateBaseHead, receipt.previousHead].filter(h => h !== undefined);
  if (!heads.every(identifier) || new Set(heads).size > 1) return unknown;
  const info = { action, ...(identifier(candidate) ? { candidate } : {}) };
  if (receipt.status === "applied") {
    if (!identifier(receipt.previousHead) || !identifier(receipt.newHead) || receipt.previousHead === receipt.newHead ||
        (data.after !== undefined && data.after !== receipt.newHead)) return unknown;
    return { ...info, state: "applied", before: receipt.previousHead, after: receipt.newHead };
  }
  if (typeof receipt.reason !== "string" || !receipt.reason.trim()) return unknown;
  if (receipt.status === "refused" && receipt.newHead === undefined &&
      (data.after === undefined ? !legacy : data.after === heads[0])) return { ...info, state: "refused" };
  if (receipt.status === "unknown" || receipt.status === "needs-reconciliation") return { ...info, state: "unknown" };
  return unknown;
}

function checkInterception(data: Fields, item: Fields, ledger: unknown): Write {
  const check = fields(data.checkReceipt);
  const attempt = data.attemptId ?? check.attemptId;
  if (data.applyReceipt !== undefined || data.applyCall !== undefined || data.idempotencyKey !== undefined ||
      (data.before !== undefined && data.after !== undefined && data.before !== data.after) ||
      item.goalId !== data.goalId || item.goalVersion !== data.goalVersion || !identifier(item.itemId) ||
      (data.itemId !== undefined && data.itemId !== item.itemId) ||
      (data.checkReceipt !== undefined && (check.phase !== "pre-apply" || check.attemptId !== attempt ||
        !identifier(check.checkRunId) || (data.checkRunId !== undefined && data.checkRunId !== check.checkRunId)))) return unknown;
  if (attempt !== undefined || ledger !== undefined) {
    if (!identifier(attempt) || !identifier(item.lineageId) || (item.attemptsUsed !== 1 && item.attemptsUsed !== 2) ||
        attempt !== `${item.lineageId}:${item.attemptsUsed}`) return unknown;
    if (ledger !== undefined) {
      const actions = fields(ledger).actions;
      if (!identifier(data.goalId) || typeof data.goalVersion !== "number" || !Array.isArray(actions)) return unknown;
      const key = goalApplyIdempotencyKey(data.goalId, data.goalVersion, item.itemId, attempt);
      if (actions.some(a => typeof fields(a).idempotencyKey !== "string" || fields(a).idempotencyKey === key)) return unknown;
    }
  }
  return { state: "intercepted" };
}

export function readBranchWrite(data: Fields, ledger: unknown = data.ledger): Write | undefined {
  if (data.ledger !== undefined && !isDeepStrictEqual(data.ledger, ledger)) return unknown;
  const run = fields(data.runResult);
  const item = fields(run.item);
  const check = fields(data.checkReceipt);
  if (data.targetKind !== undefined && data.targetKind !== "goal-branch") return unknown;
  if ((ledger !== undefined || data.applyReceipt !== undefined || data.applyCall !== undefined || item.lastFailureClass === "check-refused") &&
      ["goalId", "goalVersion", "itemId"].some(key => check[key] !== undefined && check[key] !== data[key])) return unknown;
  if ((run.status === "refused" || run.status === "paused-needs-human") && item.lastFailureClass === "check-refused") {
    return checkInterception(data, item, ledger);
  }
  if (ledger === undefined && data.applyReceipt === undefined) {
    return data.applyCall !== undefined || data.idempotencyKey !== undefined ? unknown : undefined;
  }
  if (data.applyCall !== undefined && data.applyReceipt === undefined) return unknown;
  try {
    const receipt = data.applyReceipt === undefined ? undefined : fromReceipt(data);
    const write = ledger === undefined ? receipt : fromLedger(data, ledger);
    if (!write) return unknown;
    if (run.status === "integrated" && (write.state !== "applied" || item.goalId !== data.goalId ||
        item.goalVersion !== data.goalVersion || item.itemId !== data.itemId || item.integratedCommit !== write.after)) return unknown;
    const selected = Array.isArray(data.items) ? data.items.map(fields).find(i => i.itemId === data.itemId) : undefined;
    if (selected?.status === "integrated" && (write.state !== "applied" || selected.integratedCommit !== write.after)) return unknown;
    if (write.state === "applied" && (run.status === "refused" || run.status === "failed")) return unknown;
    if (receipt && ledger !== undefined && (receipt.action !== write.action || receipt.before !== write.before ||
        receipt.after !== write.after || (receipt.state !== write.state && !(receipt.state === "refused" && write.state === "failed")))) return unknown;
    if (write.state === "applied" && data.checkReceipt !== undefined && (check.allPassed !== true ||
        !Array.isArray(check.results) || !check.results.length || check.results.some(row => fields(row).status !== "pass"))) return unknown;
    return receipt?.state === "refused" ? receipt : write;
  } catch {
    return unknown;
  }
}
