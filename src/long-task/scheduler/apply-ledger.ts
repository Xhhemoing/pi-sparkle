import { resolve } from "node:path";
import type { ActionEvidence, ActionLedger, ActionRecord } from "../../development/action-ledger.js";
import type { GoalApplyRequest, GoalIntegratorPort } from "../contracts/index.js";

interface ApplyAudit {
  readonly targetKind: "goal-branch";
  readonly targetRef: string;
  readonly previousHead: string;
  readonly checkRunId: string;
  readonly candidateWriteActionId?: string;
  readonly goalId: string;
  readonly goalVersion: number;
  readonly itemId: string;
  readonly attemptId: string;
}

export interface ApplyBinding extends ApplyAudit {
  readonly sourceRepo: string;
  readonly lineageId: string;
  readonly attemptOrdinal: 1 | 2;
  readonly candidateSignature: string;
  readonly retryAllowed: boolean;
}

export type ApplyOutcome =
  | { readonly status: "applied"; readonly newHead: string }
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "unknown"; readonly reason: string };

export function goalApplyIdempotencyKey(goalId: string, version: number, itemId: string, attemptId: string): string {
  return `goal:${encodeURIComponent(goalId)}:v${version}:${encodeURIComponent(itemId)}:apply:${encodeURIComponent(attemptId)}`;
}

export async function lookupActionByIdempotencyKey(ledger: ActionLedger, idempotencyKey: string): Promise<ActionRecord | undefined> {
  return (await ledger.list()).find((record) => record.idempotencyKey === idempotencyKey);
}

export function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function readObject(json: string | undefined): Record<string, unknown> {
  const value: unknown = json === undefined ? undefined : JSON.parse(json);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function sameRepo(first: string, second: string): boolean {
  const a = resolve(first);
  const b = resolve(second);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function readApplyBinding(record: ActionRecord): ApplyBinding | undefined {
  if (record.kind !== "candidate-apply" || !record.idempotencyKey.startsWith("goal:")) return undefined;
  const input = readObject(record.inputCanonicalJson);
  if (input.targetKind !== "goal-branch" || !nonempty(input.targetRef) || !nonempty(input.previousHead) ||
      !nonempty(input.checkRunId) || (input.candidateWriteActionId !== undefined && !nonempty(input.candidateWriteActionId)) ||
      !nonempty(input.goalId) || typeof input.goalVersion !== "number" || !Number.isSafeInteger(input.goalVersion) ||
      !nonempty(input.itemId) || !nonempty(input.attemptId) || !nonempty(input.sourceRepo) || !nonempty(input.lineageId) ||
      (input.attemptOrdinal !== 1 && input.attemptOrdinal !== 2) || !nonempty(input.candidateSignature) ||
      typeof input.retryAllowed !== "boolean" || record.idempotencyKey !==
        goalApplyIdempotencyKey(input.goalId, input.goalVersion, input.itemId, input.attemptId)) return undefined;
  return input as unknown as ApplyBinding;
}

export function applyAudit(binding: ApplyBinding): ApplyAudit {
  const { targetKind, targetRef, previousHead, checkRunId, candidateWriteActionId, goalId, goalVersion, itemId, attemptId } = binding;
  return { targetKind, targetRef, previousHead, checkRunId, goalId, goalVersion, itemId, attemptId,
    ...(candidateWriteActionId === undefined ? {} : { candidateWriteActionId }) };
}

export function applyEvidence(summary: string, binding: ApplyBinding): ActionEvidence {
  return { summary, references: [binding.targetRef, binding.checkRunId] };
}

export function readApplyHead(record: ActionRecord, binding: ApplyBinding, field: "plannedNewHead" | "newHead"): string | undefined {
  const result = readObject(record.resultCanonicalJson);
  const audit = applyAudit(binding);
  const head = result[field];
  return nonempty(head) && result.candidateWriteActionId === audit.candidateWriteActionId &&
    Object.entries(audit).every(([key, value]) => result[key] === value) ? head : undefined;
}

export async function applyGoalCandidate(
  ledger: ActionLedger, integrator: GoalIntegratorPort, binding: ApplyBinding,
  request: Omit<GoalApplyRequest, "actionId" | "idempotencyKey" | "onPrepared">, signal?: AbortSignal,
  deadlineElapsed?: () => boolean
): Promise<ApplyOutcome> {
  const stopped = () => signal?.aborted === true || deadlineElapsed?.() === true;
  const idempotencyKey = goalApplyIdempotencyKey(binding.goalId, binding.goalVersion, binding.itemId, binding.attemptId);
  let claim = await ledger.admit({ idempotencyKey, kind: "candidate-apply", input: binding }, (record) => {
    const input = readObject(record.inputCanonicalJson);
    return !nonempty(input.sourceRepo) || sameRepo(input.sourceRepo, binding.sourceRepo);
  }, signal);
  const audit = applyAudit(binding);
  let plannedNewHead: string | undefined;
  let checkpoint: Promise<void> | undefined;
  let open = true;
  async function uncertain(reason: string): Promise<ApplyOutcome> {
    try { await ledger.markUncertain(claim, { evidence: applyEvidence(reason, binding) }); }
    catch { /* A running record can still be recovered with host attestation. */ }
    return { status: "unknown", reason };
  }

  try {
    if (stopped()) {
      const reason = signal?.aborted ? "Goal apply cancelled before preparation" : "Goal deadline elapsed before preparation";
      await ledger.fail(claim, { evidence: applyEvidence(reason, binding), result: { ...audit, reason } });
      return { status: "refused", reason };
    }
    const receipt = await integrator.applyToGoal({ ...request, idempotencyKey, actionId: claim.actionId,
      onPrepared: async (prepared) => {
        if (stopped()) throw new Error("Goal apply stopped before preparation");
        if (!open || checkpoint !== undefined || prepared.actionId !== claim.actionId || prepared.idempotencyKey !== idempotencyKey ||
            prepared.candidatePath !== request.candidatePath || prepared.candidateWriteActionId !== audit.candidateWriteActionId ||
            (prepared.plannedNewHead !== undefined && !nonempty(prepared.plannedNewHead)) ||
            !Object.entries(audit).every(([key, value]) => prepared[key as keyof ApplyAudit] === value)) {
          throw new Error("Apply preparation does not match the admitted candidate and check");
        }
        checkpoint = (async () => {
          claim = await ledger.checkpoint(claim, { evidence: applyEvidence("Goal apply prepared before Git mutation", binding),
            result: { ...audit, ...(prepared.plannedNewHead === undefined ? {} : { plannedNewHead: prepared.plannedNewHead }) } });
          if (stopped()) throw new Error("Goal apply stopped during preparation");
          plannedNewHead = prepared.plannedNewHead;
        })();
        await checkpoint;
      } });
    open = false;
    await checkpoint;
    if (receipt.actionId !== claim.actionId || receipt.idempotencyKey !== idempotencyKey || receipt.targetKind !== audit.targetKind ||
        receipt.targetRef !== audit.targetRef || receipt.checkRunId !== audit.checkRunId ||
        receipt.candidateWriteActionId !== audit.candidateWriteActionId) {
      return await uncertain("Apply receipt does not match the admitted candidate and check");
    }
    if (receipt.status === "applied") {
      if (checkpoint === undefined || receipt.previousHead !== audit.previousHead || !nonempty(receipt.newHead) ||
          (plannedNewHead !== undefined && receipt.newHead !== plannedNewHead)) {
        return await uncertain("Applied receipt does not match a durable preparation");
      }
      await ledger.complete(claim, { evidence: applyEvidence("Goal branch updated", binding), result: { ...audit, newHead: receipt.newHead } });
      return { status: "applied", newHead: receipt.newHead };
    }
    const reason = nonempty(receipt.reason) && receipt.reason.length <= 512 ? receipt.reason : "Integrator did not settle goal apply";
    if (receipt.status !== "refused") return await uncertain(reason);
    await ledger.fail(claim, { evidence: applyEvidence("Integrator refused goal apply", binding), result: { ...audit, reason } });
    return { status: "refused", reason };
  } catch {
    open = false;
    if (checkpoint !== undefined) {
      await checkpoint.catch(() => undefined);
      return await uncertain("Apply interrupted during or after preparation");
    }
    const reason = "Integrator stopped before goal apply preparation";
    try {
      await ledger.fail(claim, { evidence: applyEvidence(reason, binding), result: { ...audit, reason } });
      return { status: "refused", reason };
    } catch {
      return await uncertain("Apply interruption could not be durably settled");
    }
  }
}
