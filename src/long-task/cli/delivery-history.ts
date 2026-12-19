import { CSV_DEMO_V1 as csv } from "../contracts/index.js";
import { fields, identifier, type Fields } from "./delivery-fields.js";

export interface HistoryFiles {
  snapshot: unknown;
  request: unknown;
  lookup: unknown;
  review: unknown;
  dispatch: unknown;
  status: unknown;
  handoff: unknown;
}

function unique(rows: unknown, matches: (record: Fields) => boolean) {
  const hits = Array.isArray(rows) ? rows.map(fields).filter(matches) : [];
  if (hits.length !== 1) throw new Error("Missing or ambiguous history");
  return hits[0]!;
}

function canonical(json: unknown) {
  if (typeof json !== "string") throw new Error("Missing record");
  return fields(JSON.parse(json));
}

function gitId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{40}$/.test(value);
}

// B and the historical develop CLI have different action namespaces and original keys.
function correlate(files: HistoryFiles) {
  const snapshot = fields(files.snapshot), goal = fields(snapshot.goal);
  const query = fields(files.request), lookup = fields(fields(files.lookup).action);
  const dispatch = fields(files.dispatch), review = fields(files.review);
  const status = fields(files.status), handoff = fields(files.handoff);
  const { goalId, goalVersion, goalBranch, goalBranchRef } = csv;
  if (query.goal !== goalId || query.version !== goalVersion || goal.goal_id !== goalId ||
      goal.version !== goalVersion || goal.goal_branch !== goalBranch || status.queueId !== goalId ||
      review.queueId !== goalId || !identifier(lookup.action_id) || !identifier(lookup.attempt_id)) return;

  const row = unique(snapshot.actions, a => a.idempotency_key === query.key || a.action_id === lookup.action_id);
  const { item_id: item, previous_head: before, new_head: after, attempt_id: attempt } = row;
  if (!identifier(item) || !gitId(before) || !gitId(after) || before === after || attempt !== lookup.attempt_id ||
      row.goal_id !== goalId || row.kind !== "candidate-apply" || row.action_id !== lookup.action_id ||
      row.target_kind !== "goal-branch" || row.target_ref !== goalBranchRef || lookup.target_ref !== goalBranchRef ||
      lookup.new_head !== after || row.idempotency_key !== query.key ||
      query.key !== `${goalId}:v${goalVersion}:${attempt}:candidate-apply:${goalBranch}:${after}`) return;

  const work = unique(snapshot.work_items, w => w.item_id === item);
  const run = unique(snapshot.attempts, a => a.attempt_id === attempt);
  if (work.goal_id !== goalId || work.goal_version !== goalVersion || run.goal_id !== goalId || run.item_id !== item ||
      run.base_head !== before || dispatch.item_id !== item || dispatch.attempt_id !== attempt || dispatch.base_head !== before ||
      !identifier(dispatch.idempotency_key) || dispatch.idempotency_key !== run.idempotency_key ||
      review.itemId !== item || review.baseRevision !== before || review.historicalOnly !== true || review.historicalAccepted !== true ||
      !Array.isArray(work.clause_ids) || work.clause_ids.length !== 2 || !work.clause_ids.includes("C1") || !work.clause_ids.includes("C3")) return;

  const checkpoint = fields(row.checkpoint);
  const { tree, candidateActionId: candidate, cliApplyId: apply, checks } = checkpoint;
  if (!gitId(tree) || !identifier(candidate) || !identifier(apply) || !Array.isArray(checks) || checks.length !== 2 ||
      candidate !== review.actionId || candidate !== handoff.candidateActionId || apply !== handoff.applyActionId ||
      handoff.idempotencyKey !== `${goalId}:${goalVersion}:${tree}:candidate-apply`) return;
  const sameTarget = (v: Fields) => v.targetKind === "goal-branch" && v.targetRef === goalBranchRef &&
    v.previousHead === before && v.newHead === after && v.tree === tree;
  if (!sameTarget(checkpoint) || !sameTarget(handoff)) return;

  function completed(id: string, kind: string) {
    const action = unique(status.actions, a => a.actionId === id ||
      (kind === "candidate-apply" && a.idempotencyKey === handoff.idempotencyKey));
    const input = canonical(action.inputCanonicalJson);
    if (action.actionId !== id || action.kind !== kind || action.state !== "completed" || input.itemId !== item) {
      throw new Error("CLI action mismatch");
    }
    return { input, result: canonical(action.resultCanonicalJson), key: action.idempotencyKey };
  }
  const write = completed(candidate, "candidate-write"), commit = completed(apply, "candidate-apply");
  if (write.input.queueId !== goalId || write.input.sourceRevision !== before || write.result.sourceRevision !== before ||
      write.result.itemId !== item || write.result.accepted !== true || !identifier(review.runId) || review.runId !== write.result.runId ||
      typeof write.input.sourceRepo !== "string" || !write.input.sourceRepo.trim() ||
      typeof write.result.candidatePath !== "string" || !write.result.candidatePath.trim() ||
      run.candidate_path !== write.result.candidatePath || review.candidatePath !== write.result.candidatePath ||
      commit.key !== handoff.idempotencyKey || !sameTarget(commit.input) || !sameTarget(commit.result)) return;

  const receipts = ["C1", "C3"].map(clause => {
    const { checkActionId, checkId, exitCode } = unique(checks, c => c.clause === clause);
    if (!identifier(checkActionId) || !identifier(checkId) || exitCode !== 0) throw new Error("Invalid check");
    const { input, result } = completed(checkActionId, "candidate-check");
    if (input.cwd !== write.result.candidatePath || input.sourceRepo !== write.input.sourceRepo ||
        result.checkId !== checkId || result.exitCode !== 0 || result.ok !== true) throw new Error("Check mismatch");
    return { clause, checkId, checkActionId };
  });
  if (new Set(receipts.map(c => c.checkId)).size !== receipts.length) return;
  // The snapshot can be newer than the selected lookup. Never promote a prepared result.
  const applied = lookup.status === "applied" && row.status === "applied" && work.status === "integrated";
  return { goalId, goalVersion, item, attempt, applied, before, after, candidate, receipts,
    action: lookup.action_id, apply, running: goal.status === "running" };
}

export function projectHistory(files: HistoryFiles) {
  try { return { history: correlate(files) }; }
  catch { return { history: undefined }; }
}

export type HistoryView = ReturnType<typeof projectHistory>;
