import { CSV_DEMO_V1 as csv } from "../contracts/index.js";
import { projectDelivery, type DeliverySources } from "./delivery-evidence.js";
import { fields, identifier, type Fields } from "./delivery-fields.js";
import { hasHistory } from "./delivery-write.js";

/** D's CSV export. Each exception contains a separate ledger, even when keys coincide. */
export interface HandoffFiles {
  journey: unknown;
  ledger: unknown;
  preMerge: unknown;
  sample: NonNullable<DeliverySources["sample"]>;
  refused: unknown;
  unknown: unknown;
}

function requireMatch(ok: unknown): asserts ok {
  if (!ok) throw new Error("Inconsistent CSV handoff");
}

function oid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
}

// Paths are evidence from the exporting host. Compare them verbatim, never resolve or open them.
function evidencePath(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value);
}

function one(rows: unknown, key: string, value: unknown) {
  requireMatch(Array.isArray(rows) && typeof value === "string" && value.length > 0);
  const matches = rows.map(fields).filter(r => r[key] === value);
  requireMatch(matches.length === 1);
  return matches[0]!;
}

function nested(json: unknown) {
  requireMatch(typeof json === "string");
  return fields(JSON.parse(json));
}

function ledger(input: unknown, count: number) {
  requireMatch(Array.isArray(input) && input.length === count);
  const actions = input.map(fields);
  // B percent-encodes attempt IDs in keys. Keys are compared verbatim, never rendered.
  requireMatch(actions.every(a => identifier(a.actionId) && typeof a.idempotencyKey === "string" && a.idempotencyKey.length > 0));
  for (const key of ["actionId", "idempotencyKey"]) requireMatch(new Set(actions.map(a => a[key])).size === count);
  return actions;
}

type Stage = "w1" | "declined" | "fixed" | "refused" | "unknown";

function step(stage: Stage, actions: Fields[], run: Fields, check: Fields, receipt: unknown, before: string, after: string) {
  const item = fields(run.item), apply = fields(receipt);
  const itemId = stage === "fixed" || stage === "declined" ? "W2" : "W1";
  const ordinal = stage === "fixed" ? 2 : 1;
  const { goalId, goalVersion } = csv;
  const { attemptId, checkRunId, checkedHeadOrCandidate: path } = check;
  requireMatch(item.itemId === itemId && item.attemptsUsed === ordinal && identifier(item.lineageId) &&
    identifier(attemptId) && attemptId === `${item.lineageId}:${ordinal}` && identifier(checkRunId) && check.phase === "pre-apply");
  const key = `goal:${goalId}:v${goalVersion}:run:${encodeURIComponent(attemptId)}`;
  // Before an apply exists, verify the unique original worker key, path and signature together.
  const write = stage === "declined" ? one(actions, "idempotencyKey", key) : one(actions, "actionId", apply.candidateWriteActionId);
  const input = nested(write.inputCanonicalJson), output = nested(write.resultCanonicalJson);
  requireMatch(write.kind === "candidate-write" && write.state === "completed" && hasHistory(write) &&
    write.idempotencyKey === key && input.idempotencyKey === key && input.goalId === goalId && input.goalVersion === goalVersion &&
    input.itemId === itemId && input.attemptId === attemptId && input.attemptOrdinal === ordinal && input.lineageId === item.lineageId &&
    input.baseHead === before && evidencePath(input.repoPath) && output.candidateWriteActionId === write.actionId &&
    output.attemptId === attemptId && output.status === "candidate" && output.effectsSettled === true &&
    identifier(output.candidateSignature) && output.candidatePath === path && evidencePath(path));
  const view = projectDelivery({ goalId, goalVersion, itemId, attemptId, items: [item], runResult: run,
    before, after, sourceRepo: input.repoPath, candidateSignature: output.candidateSignature,
    checkReceipt: check, applyReceipt: receipt }, { ledger: { actions } });
  const rows = view.checks.rows;
  requireMatch(!view.conflict && rows.map(r => r.clause.id).join() ===
    (itemId === "W1" ? "C1,C3" : "C1,C2,C3") && check.allPassed === (stage !== "declined") &&
    rows.every(r => r.state === (stage === "declined" && r.clause.id === "C3" ? "fail" : "pass")));
  if (stage === "declined") {
    // A failure alone is enough to block a write. To link this specific journey,
    // both C3 recipe rows must also be present exactly once.
    requireMatch(run.status === "refused" && view.write?.state === "intercepted" &&
      item.lastCandidateSignature === output.candidateSignature && Array.isArray(check.results));
    const c3 = check.results.map(fields).filter(r => r.clauseId === "C3");
    requireMatch(c3.length === csv.recipes.C3.length && csv.recipes.C3.every(id => {
      const row = one(c3, "recipeId", id);
      return row.status === "pass" || row.status === "fail";
    }));
  } else {
    const action = one(actions, "actionId", apply.actionId);
    const bound = nested(action.inputCanonicalJson);
    const state = stage === "unknown" ? "needs-reconciliation" : stage === "refused" ? "failed" : "completed";
    requireMatch(action.state === state && action.kind === "candidate-apply" && bound.lineageId === item.lineageId &&
      bound.attemptOrdinal === ordinal && view.write?.action === apply.actionId && view.write?.candidate === write.actionId &&
      view.write?.state === (state === "completed" ? "applied" : stage));
    if (state === "completed") requireMatch(run.status === "integrated" && apply.newHead === after);
    else requireMatch(item.lastCandidateSignature === output.candidateSignature && apply.status === stage);
    if (stage === "refused") requireMatch(nested(action.resultCanonicalJson).reason === apply.reason);
    if (stage === "unknown") requireMatch(action.resultCanonicalJson === undefined && apply.newHead === undefined);
  }
  return { view, repo: input.repoPath, checkRunId, candidate: write.actionId };
}

function applied(stage: "w1" | "fixed", row: Fields, prepared: unknown[], actions: Fields[], before: string) {
  const apply = fields(row.applied), obs = fields(row.observation), after = row.newHead;
  requireMatch(oid(after) && after !== before && obs.targetRef === csv.goalBranchRef && obs.expectedPreviousHead === before &&
    obs.expectedNewHead === after && obs.observedHead === after && obs.outcome === "applied-at-expected-head" &&
    obs.indexClean === true && obs.worktreeClean === true);
  const receipt = fields(row.receipt);
  const result = step(stage, actions, fields(row.result), receipt, row.applied, before, after);
  const checkpoints = prepared.map(p => ({ ...fields(fields(p).checkpoint), observed: fields(p).observedHead }));
  const cp = one(checkpoints, "actionId", apply.actionId);
  requireMatch(cp.observed === before && cp.previousHead === before && cp.plannedNewHead === after &&
    cp.goalId === csv.goalId && cp.goalVersion === csv.goalVersion && cp.itemId === result.view.itemId &&
    cp.attemptId === receipt.attemptId && cp.candidatePath === receipt.checkedHeadOrCandidate &&
    ["targetKind", "targetRef", "idempotencyKey", "checkRunId", "candidateWriteActionId"].every(k => cp[k] === apply[k]));
  return { ...result, after };
}

function journey(files: HandoffFiles) {
  const j = fields(files.journey), actions = ledger(files.ledger, 5);
  const { initialMainHead: main, goalTree: tree, prepared } = j;
  requireMatch(oid(main) && j.mainAfter === main && oid(tree) && Array.isArray(prepared) && prepared.length === 2);
  const w1 = applied("w1", fields(j.w1), prepared, actions, main);
  const bad = fields(j.declined);
  requireMatch(bad.observedGoalHead === w1.after && bad.applied === undefined && bad.applyReceipt === undefined && bad.newHead === undefined);
  const declined = step("declined", actions, fields(bad.result), fields(bad.receipt), undefined, w1.after, w1.after);
  const fixed = applied("fixed", fields(j.fixed), prepared, actions, w1.after);
  const stages = [w1, declined, fixed];
  requireMatch(new Set(stages.map(s => s.repo)).size === 1 && new Set(stages.map(s => s.candidate)).size === 3 &&
    new Set(stages.map(s => s.checkRunId)).size === 3);
  return { stages, main, tree, goal: fixed.after };
}

function exception(stage: "refused" | "unknown", value: unknown) {
  const data = fields(value), git = fields(data.git), runs = fields(data.runNext), run = fields(runs.first);
  const item = fields(run.item), next = fields(runs.next), nextItem = fields(next.item);
  requireMatch(oid(git.baseHead) && git.targetHead === git.baseHead && git.initialMainHead === git.mainHead &&
    oid(git.mainHead) && git.goalStatus === "");
  if (stage === "refused") requireMatch(run.status === "refused" && item.lastFailureClass === "apply-refused" && runs.next === undefined);
  else requireMatch(run.status === "paused-needs-human" && next.status === run.status &&
    ["goalId", "goalVersion", "itemId", "lineageId", "attemptsUsed", "status", "lastCandidateSignature"].every(k => nextItem[k] === item[k]));
  const result = step(stage, ledger(data.ledger, 2), run, fields(data.checkReceipt), data.applyReceipt, git.baseHead, git.targetHead);
  return { ...result, recheck: stage === "refused" && data.cause === "recipe exit 3" &&
    fields(data.applyReceipt).reason === "candidate re-verification failed before apply (exitCode=1)" };
}

function preMerge(files: HandoffFiles, main: ReturnType<typeof journey>) {
  const data = fields(files.preMerge), receipt = fields(data.checkReceipt);
  requireMatch(data.status === "ready" && data.protectedTampered === false && data.cleanupUnsettled === false && oid(data.rehearsalCommit));
  const view = projectDelivery({ goalId: csv.goalId, goalVersion: csv.goalVersion, mainHead: main.main, goalHead: main.goal,
    preMergedTreeId: main.tree, snapshot: data.snapshot, checkReceipt: data.checkReceipt }, { sample: files.sample });
  // D's buildClauseResults folds every supplied recipe into a single result per clause.
  // Keep this display separate from checks.passed and from draftTrial eligibility.
  requireMatch(view.checks.bound && view.checks.issues.length === 0 && receipt.allPassed === true &&
    view.checks.rows.length === 3 && view.checks.rows.every(r => r.state === "coverage") &&
    !main.stages.some(s => s.checkRunId === receipt.checkRunId) && view.trial.available);
  return { tree: main.tree, check: view.checks.checkRunId, bytes: files.sample.byteLength, sha256: files.sample.sha256 };
}

function checked<T>(read: () => T): T | undefined {
  try { return read(); } catch { return undefined; }
}

export function projectHandoff(files: HandoffFiles) {
  const main = checked(() => journey(files));
  return { handoff: true as const, main, preMerge: main && checked(() => preMerge(files, main)),
    refused: checked(() => exception("refused", files.refused)), unknown: checked(() => exception("unknown", files.unknown)) };
}

export type HandoffView = ReturnType<typeof projectHandoff>;
