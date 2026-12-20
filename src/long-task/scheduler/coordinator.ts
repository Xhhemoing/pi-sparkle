import type { ActionLedger, ActionRecord } from "../../development/action-ledger.js";
import { ActionAdmissionConflictError } from "../../development/action-ledger.js";
import { DomainValidationError } from "../../domain/errors.js";
import { isIsoTimestamp } from "../../domain/timestamp.js";
import type {
  ApprovalLookupPort, CheckReceipt, CleanupGoalWorkspaceForceGrant, GoalCard, GoalClause, GoalIntegratorPort,
  HostCapabilityPorts, LiveGoalStepApproval, ObservedGitApplyState, RunInput, RunReceipt, WorkerPodPort, WorkItem
} from "../contracts/index.js";
import { applyAudit, applyEvidence, applyGoalCandidate, lookupActionByIdempotencyKey, nonempty, readApplyBinding, readApplyHead, sameRepo } from "./apply-ledger.js";
import type { ApplyBinding } from "./apply-ledger.js";
import { GoalBudgetLedger, isMicros } from "./budget.js";
import type { GoalBudgetSnapshot } from "./budget.js";
import { selectNextItem } from "./selection.js";

export const TRANSIENT_INFRASTRUCTURE_FAILURE = "transient-infrastructure";

export interface GoalCoordinatorOptions {
  readonly goal: GoalCard;
  readonly goalHash: string;
  readonly items: readonly WorkItem[];
  readonly approvalLookup: ApprovalLookupPort;
  readonly worker: WorkerPodPort;
  readonly integrator: GoalIntegratorPort;
  readonly ledger: ActionLedger;
  readonly hostCapabilities?: HostCapabilityPorts;
  readonly budgetLedger?: GoalBudgetLedger;
  readonly nowMs?: () => number;
}

export interface RunNextInput {
  readonly baseHead: string;
  readonly instruction?: string;
  readonly contextFiles?: readonly string[];
  readonly timeoutMs: number;
  readonly maxCostMicros: number;
  readonly signal?: AbortSignal;
}

export interface GoalRunResult {
  readonly status: "integrated" | "ready" | "failed" | "refused" | "paused-needs-human" | "no-ready-item" | "budget-exhausted";
  readonly item?: WorkItem;
  readonly reason?: string;
}

export interface ReconcileGoalApplyInput {
  readonly idempotencyKey: string;
  readonly workerStopped: boolean;
  readonly forceCleanupReason?: string;
}

export interface ReconcileGoalApplyResult {
  readonly status: "integrated" | "planned" | "paused-needs-human" | "refused";
  readonly item?: WorkItem;
  readonly reason?: string;
  readonly cleanupGrant?: CleanupGoalWorkspaceForceGrant;
}

interface LineageAttempt {
  readonly count: number;
  readonly retryAllowed: boolean;
  readonly signature?: string;
}

const NO_ATTEMPTS: LineageAttempt = { count: 0, retryAllowed: false };
const MAX_TIMER_MS = 2_147_483_647;

export class GoalCoordinator {
  private readonly goal: GoalCard;
  private readonly goalHash: string;
  private readonly targetRef: string;
  private readonly work = new Map<string, WorkItem>();
  private readonly lineages = new Map<string, LineageAttempt>();
  private readonly active = new Set<string>();
  private readonly budgetLedger: GoalBudgetLedger;

  constructor(private readonly options: GoalCoordinatorOptions) {
    this.goal = structuredClone(options.goal);
    this.goalHash = options.goalHash;
    this.targetRef = this.goal.goalBranch.startsWith("refs/heads/") ? this.goal.goalBranch : `refs/heads/${this.goal.goalBranch}`;
    if (!nonempty(this.goal.goalBranch) || this.targetRef.toLowerCase() === "refs/heads/main" || this.targetRef.length === "refs/heads/".length) {
      throw new DomainValidationError("a goal branch distinct from main is required");
    }
    this.budgetLedger = options.budgetLedger ?? new GoalBudgetLedger(this.goal.budgetMicros);
    if (this.budgetLedger.budgetMicros !== this.goal.budgetMicros) throw new DomainValidationError("goal budget does not match its ledger");
    for (const item of structuredClone(options.items)) {
      if (item.goalId !== this.goal.goalId || item.goalVersion !== this.goal.version || this.work.has(item.itemId) ||
          !nonempty(item.itemId) || !nonempty(item.lineageId) || !isMicros(item.attemptsUsed)) {
        throw new DomainValidationError("work item identity does not match the goal or is duplicated");
      }
      this.work.set(item.itemId, item);
      this.remember(item.lineageId, { count: item.attemptsUsed,
        retryAllowed: item.status === "planned" && (nonempty(item.lastCandidateSignature) || item.lastFailureClass === TRANSIENT_INFRASTRUCTURE_FAILURE),
        ...(item.lastCandidateSignature === undefined ? {} : { signature: item.lastCandidateSignature }) });
    }
  }

  get items(): readonly WorkItem[] { return structuredClone([...this.work.values()]); }
  get budget(): GoalBudgetSnapshot { return this.budgetLedger.snapshot; }

  private remainingMs(): number {
    const now = (this.options.nowMs ?? Date.now)();
    if (!Number.isSafeInteger(now) || !isIsoTimestamp(this.goal.deadlineUtc)) return 0;
    return Math.max(0, Date.parse(this.goal.deadlineUtc) - now);
  }

  async runNext(input: RunNextInput): Promise<GoalRunResult> {
    if (!nonempty(input.baseHead) || !isMicros(input.maxCostMicros) || !isMicros(input.timeoutMs) || input.timeoutMs === 0) {
      return { status: "refused", reason: "Invalid worker limits or base head" };
    }
    if (!await this.approved()) return { status: "refused", reason: "Matching GoalCard approval required" };
    if (this.budget.remainingMicros === 0) return { status: "budget-exhausted", reason: "Goal budget is exhausted" };

    const pending = this.refreshActions(await this.options.ledger.list());
    const item = selectNextItem([...this.work.values()]);
    if (item === undefined) return pending ?? { status: "no-ready-item" };
    const prior = this.lineages.get(item.lineageId) ?? NO_ATTEMPTS;
    if (prior.count >= 2) return this.pause(item, prior, "Lineage reached its two-attempt limit");
    if (prior.count === 1 && !prior.retryAllowed) {
      return { status: "refused", item: this.update(item, { status: "blocked", attemptsUsed: prior.count,
        blockedReason: "Retry requires objective progress or a transient infrastructure failure" }),
        reason: "Retry requires objective progress or a transient infrastructure failure" };
    }
    if (input.signal?.aborted === true) return { status: "refused", reason: "Worker dispatch cancelled" };
    const remainingMs = this.remainingMs();
    const timeoutMs = Math.min(input.timeoutMs, remainingMs, MAX_TIMER_MS);
    if (timeoutMs === 0) return { status: "refused", reason: "Goal deadline invalid or elapsed" };
    const settleCost = this.budgetLedger.reserve(input.maxCostMicros);
    if (settleCost === undefined) return { status: "budget-exhausted", reason: "Insufficient unreserved goal budget" };

    const ordinal = prior.count === 0 ? 1 : 2;
    const attemptId = `${item.lineageId}:${ordinal}`;
    const attempt = { ...prior, count: ordinal, retryAllowed: false };
    this.lineages.set(item.lineageId, attempt);
    this.update(item, { status: "running", attemptsUsed: ordinal });
    this.active.add(item.itemId);
    const run: RunInput = {
      attemptId, idempotencyKey: `goal:${encodeURIComponent(this.goal.goalId)}:v${this.goal.version}:run:${encodeURIComponent(attemptId)}`,
      goalId: this.goal.goalId, goalVersion: this.goal.version, itemId: item.itemId, lineageId: item.lineageId, attemptOrdinal: ordinal,
      kind: item.kind, baseHead: input.baseHead, repoPath: this.goal.repoPath, instruction: input.instruction ?? this.goal.userPrompt,
      contextFiles: [...input.contextFiles ?? []], allowedWritePaths: [...item.allowedWritePaths], protectedPaths: [...item.protectedPaths],
      timeoutMs, maxCostMicros: input.maxCostMicros
    };
    try {
      let receipt: RunReceipt;
      // The pod's own timeout starts after workspace preparation. Cover that interval too.
      const deadline = new AbortController();
      const signal = input.signal === undefined ? deadline.signal : AbortSignal.any([input.signal, deadline.signal]);
      const timer = remainingMs <= MAX_TIMER_MS ? setTimeout(() => deadline.abort(), remainingMs) : undefined;
      try { receipt = await this.options.worker.runWorker(structuredClone(run), signal); }
      catch {
        settleCost(undefined);
        return this.pause(item, attempt, "Worker stopped without a settled receipt");
      } finally {
        clearTimeout(timer);
      }
      if (receipt?.attemptId !== attemptId || receipt.kind !== item.kind) {
        settleCost(undefined);
        return this.pause(item, attempt, "Worker receipt does not match the dispatched attempt");
      }
      settleCost(receipt.cost);
      if (receipt.effectsSettled !== true || receipt.status === "unknown") return this.pause(item, attempt, "Worker effects require settlement");
      return await this.finishWorker(item, prior, run, receipt, signal);
    } catch {
      return this.pause(item, attempt, "Goal attempt stopped without confirmed settlement");
    } finally {
      this.active.delete(item.itemId);
    }
  }

  async reconcileGoalApply(input: ReconcileGoalApplyInput): Promise<ReconcileGoalApplyResult> {
    if (input.workerStopped !== true) return { status: "refused", reason: "Host must attest the worker stopped" };
    let record = await lookupActionByIdempotencyKey(this.options.ledger, input.idempotencyKey);
    const binding = record === undefined ? undefined : readApplyBinding(record);
    const item = binding === undefined ? undefined : this.work.get(binding.itemId);
    if (record === undefined || binding === undefined || item === undefined || item.lineageId !== binding.lineageId ||
        binding.goalVersion !== this.goal.version || !this.belongsToGoal(binding) || this.active.has(item.itemId)) {
      return { status: "refused", reason: "No stopped apply action matches this goal and item" };
    }
    if (record.state === "completed") {
      const head = readApplyHead(record, binding, "newHead");
      return head === undefined ? { status: "refused", reason: "Completed apply lacks matching audit evidence" }
        : { status: "integrated", item: this.integrated(item, binding.attemptOrdinal, head) };
    }
    const attempt = { count: binding.attemptOrdinal, signature: binding.candidateSignature, retryAllowed: false };
    if (record.state === "prepared" && record.history.at(-1)?.resolution === "safe-to-retry" &&
        item.status !== "integrated" && item.attemptsUsed <= attempt.count && (this.lineages.get(item.lineageId)?.count ?? 0) <= attempt.count) {
      return this.restorePlanned(item, attempt);
    }
    if (record.state !== "running" && record.state !== "needs-reconciliation") {
      return { status: "refused", reason: "Apply action does not require reconciliation" };
    }

    this.remember(item.lineageId, attempt);
    if (record.state === "running") {
      record = await this.options.ledger.recoverInterrupted(record.actionId, { expectedVersion: record.version, workerStopped: true,
        evidence: applyEvidence("Host observed the interrupted worker stopped", binding) });
    }
    const expectedNewHead = readApplyHead(record, binding, "plannedNewHead");
    const observation = await this.observeApply(binding, expectedNewHead);
    const observationMatches = observation?.targetRef === binding.targetRef && observation.expectedPreviousHead === binding.previousHead &&
      observation.expectedNewHead === expectedNewHead && observation.indexClean === true && observation.worktreeClean === true;
    const evidence = applyEvidence("Host observed goal branch and workspace state", binding);
    if (observationMatches && observation.outcome === "applied-at-expected-head" && expectedNewHead !== undefined &&
        observation.observedHead === expectedNewHead) {
      await this.options.ledger.reconcile(record.actionId, { expectedVersion: record.version, resolution: "completed", workerStopped: true,
        evidence, result: { ...applyAudit(binding), newHead: expectedNewHead } });
      return { status: "integrated", item: this.integrated(item, attempt.count, expectedNewHead) };
    }
    if (observationMatches && observation.outcome === "not-applied-clean" && observation.observedHead === binding.previousHead) {
      await this.options.ledger.reconcile(record.actionId, { expectedVersion: record.version, resolution: "safe-to-retry", workerStopped: true,
        evidence });
      return this.restorePlanned(item, attempt);
    }

    const reason = observation?.reason ?? "Git apply state is unavailable";
    const paused = this.pause(item, attempt, reason).item;
    const cleanupGrant = observation !== undefined && (!observation.indexClean || !observation.worktreeClean) &&
      nonempty(input.forceCleanupReason) ? await this.requestCleanup(binding, input.forceCleanupReason) : undefined;
    return { status: "paused-needs-human", item: paused, reason, ...(cleanupGrant === undefined ? {} : { cleanupGrant }) };
  }

  private async approved(): Promise<boolean> {
    const { goalId, version } = this.goal;
    const { goalHash } = this;
    if (!nonempty(goalHash)) return false;
    try {
      const record = await this.options.approvalLookup.getApproval(goalId, version, goalHash);
      return record !== null && typeof record === "object" && !("kind" in record && record.kind === "live-goal-step-approval") &&
        record.goalId === goalId && record.version === version && record.goalHash === goalHash &&
        nonempty(record.approverId) && nonempty(record.entryPointId);
    } catch { return false; }
  }

  private async finishWorker(item: WorkItem, prior: LineageAttempt, run: RunInput, receipt: RunReceipt, signal?: AbortSignal): Promise<GoalRunResult> {
    const signature = nonempty(receipt.candidateSignature) ? receipt.candidateSignature : prior.signature;
    const progress = receipt.status === "candidate" && nonempty(receipt.candidatePath) && nonempty(receipt.candidateSignature) &&
      receipt.candidateSignature !== prior.signature;
    const attempt: LineageAttempt = { count: run.attemptOrdinal,
      retryAllowed: progress || receipt.failureClass === TRANSIENT_INFRASTRUCTURE_FAILURE,
      ...(signature === undefined ? {} : { signature }) };
    const expired = () => this.remainingMs() === 0;
    const stopped = () => signal?.aborted === true || expired();
    const refuseStopped = () => signal?.aborted === true
      ? this.failure(item, attempt, "refused", "cancelled", "Goal attempt cancelled before apply")
      : this.failure(item, attempt, "refused", "deadline-elapsed", "Goal deadline elapsed before apply");
    if (stopped()) return refuseStopped();
    if (item.kind !== "change" && receipt.status === "done" && receipt.candidatePath === null) {
      return { status: "ready", item: this.update(item, { status: "ready", attemptsUsed: attempt.count }) };
    }
    if (item.kind !== "change" || receipt.status !== "candidate" || !nonempty(receipt.candidatePath) || !nonempty(receipt.candidateSignature)) {
      return this.failure(item, attempt, "failed", receipt.failureClass ?? "worker-failed", "Worker did not produce a usable candidate");
    }
    const automated: GoalClause[] = [];
    for (const clauseId of item.clauseIds) {
      const clause = this.goal.clauses.find((entry) => entry.clauseId === clauseId);
      if (clause === undefined) return this.failure(item, attempt, "refused", "check-refused", "Work item refers to an unknown goal clause");
      if (clause.kind !== "manual") automated.push(clause);
    }
    const checkInput = { goalId: run.goalId, goalVersion: run.goalVersion, itemId: run.itemId, attemptId: run.attemptId,
      candidatePath: receipt.candidatePath, clauseIds: automated.map((clause) => clause.clauseId),
      recipeIds: [...new Set(automated.flatMap((clause) => clause.checkIds))], phase: "pre-apply" as const };
    let check: CheckReceipt;
    try { check = await this.options.integrator.verifyCandidate(checkInput); }
    catch { return this.failure(item, attempt, "refused", "check-refused", "Candidate verification was unavailable"); }
    if (stopped()) return refuseStopped();
    const unchecked = automated.filter((clause) => clause.checkIds.length === 0 || clause.checkIds.some((recipeId) =>
      !check.results.some((result) => result.clauseId === clause.clauseId && result.recipeId === recipeId && result.status === "pass")));
    const failed = [...new Set([...unchecked.map((clause) => clause.clauseId),
      ...check.results.filter((result) => result.status !== "pass").map((result) => result.clauseId)])];
    if (check.attemptId !== run.attemptId || check.phase !== "pre-apply" || !nonempty(check.checkRunId) ||
        check.checkedHeadOrCandidate !== receipt.candidatePath || check.allPassed !== true || failed.length > 0) {
      return this.failure(item, attempt, "refused", "check-refused", failed.length === 0 ? "Pre-apply checks were not confirmed"
        : `Pre-apply checks refused goal clauses ${failed.join(", ")}`);
    }

    const stepApproval = this.goal.autoIntegrateInGoalBranch === true ? undefined : await this.requestStepApproval(run, check);
    if (stopped()) return refuseStopped();
    if (this.goal.autoIntegrateInGoalBranch !== true && stepApproval === undefined) {
      return this.failure(item, attempt, "refused", "approval-refused", "Live goal step approval required");
    }
    if (!await this.approved()) return this.failure(item, attempt, "refused", "approval-refused", "Matching GoalCard approval required");
    if (stopped()) return refuseStopped();
    const candidateWrite = receipt.candidateWriteActionId === undefined ? {} : { candidateWriteActionId: receipt.candidateWriteActionId };
    const binding: ApplyBinding = { targetKind: "goal-branch", targetRef: this.targetRef, previousHead: run.baseHead,
      checkRunId: check.checkRunId, ...candidateWrite, goalId: run.goalId, goalVersion: run.goalVersion, itemId: run.itemId,
      attemptId: run.attemptId, attemptOrdinal: run.attemptOrdinal, sourceRepo: run.repoPath, lineageId: run.lineageId,
      candidateSignature: receipt.candidateSignature, retryAllowed: attempt.retryAllowed };
    try {
      const outcome = await applyGoalCandidate(this.options.ledger, this.options.integrator, binding, {
        goalId: run.goalId, goalVersion: run.goalVersion, itemId: run.itemId, attemptId: run.attemptId, targetRef: this.targetRef,
        candidatePath: receipt.candidatePath, candidateBaseHead: run.baseHead, checkReceipt: check, ...candidateWrite,
        scopePolicy: { allowedWritePaths: [...item.allowedWritePaths], protectedPaths: [...item.protectedPaths] },
        ...(stepApproval === undefined ? {} : { stepApproval })
      }, signal, expired);
      if (outcome.status === "unknown") return this.pause(item, attempt, outcome.reason);
      if (outcome.status === "refused") return this.failure(item, attempt, "refused", "apply-refused", outcome.reason);
      return { status: "integrated", item: this.integrated(item, attempt.count, outcome.newHead) };
    } catch (error) {
      if (error instanceof ActionAdmissionConflictError) return this.failure(item, { ...attempt, retryAllowed: true }, "refused",
        TRANSIENT_INFRASTRUCTURE_FAILURE, "Another action holds the goal workspace");
      return this.pause(item, attempt, "Apply admission outcome requires settlement");
    }
  }

  private async requestStepApproval(run: RunInput, check: CheckReceipt): Promise<LiveGoalStepApproval | undefined> {
    const { goalId, goalVersion, itemId } = run;
    try {
      const grant = await this.options.hostCapabilities?.issueLiveGoalStepApproval?.({ goalId, goalVersion, itemId, checkRunId: check.checkRunId });
      return grant?.kind === "live-goal-step-approval" && grant.goalId === goalId && grant.goalVersion === goalVersion &&
        grant.itemId === itemId && grant.checkRunId === check.checkRunId && nonempty(grant.issuerId) && nonempty(grant.issuedAtUtc) ? grant : undefined;
    } catch { return undefined; }
  }

  private async requestCleanup(binding: ApplyBinding, reason: string): Promise<CleanupGoalWorkspaceForceGrant | undefined> {
    const { goalId, targetRef } = binding;
    try {
      const grant = await this.options.hostCapabilities?.issueCleanupGoalWorkspaceForce?.({ goalId, targetRef, reason });
      return grant?.kind === "cleanup-goal-workspace-force" && grant.goalId === goalId && grant.targetRef === targetRef &&
        grant.reason === reason && nonempty(grant.issuerId) && nonempty(grant.issuedAtUtc) ? grant : undefined;
    } catch { return undefined; }
  }

  private async observeApply(binding: ApplyBinding, expectedNewHead: string | undefined): Promise<ObservedGitApplyState | undefined> {
    try { return await this.options.integrator.observeGitApplyState({ repoPath: this.goal.repoPath, targetRef: binding.targetRef,
      expectedPreviousHead: binding.previousHead, ...(expectedNewHead === undefined ? {} : { expectedNewHead }) }); }
    catch { return undefined; }
  }

  private belongsToGoal(binding: ApplyBinding): boolean {
    return binding.goalId === this.goal.goalId && binding.targetRef === this.targetRef && sameRepo(binding.sourceRepo, this.goal.repoPath);
  }

  private refreshActions(records: readonly ActionRecord[]): GoalRunResult | undefined {
    let pending: GoalRunResult | undefined;
    for (const record of records) {
      const binding = readApplyBinding(record);
      if (binding === undefined || !this.belongsToGoal(binding)) continue;
      const retryAllowed = record.state === "failed" ? binding.retryAllowed : record.state === "prepared" &&
        record.history.at(-1)?.resolution === "safe-to-retry";
      const attempt = { count: binding.attemptOrdinal, signature: binding.candidateSignature, retryAllowed };
      this.remember(binding.lineageId, attempt);
      for (const item of this.work.values()) {
        if (item.lineageId !== binding.lineageId || item.status === "integrated" || this.active.has(item.itemId)) continue;
        if (record.state === "running" || record.state === "needs-reconciliation") {
          pending = this.pause(item, attempt, "Existing goal apply requires reconciliation");
        } else if (record.state === "completed" && binding.goalVersion === this.goal.version && item.itemId === binding.itemId) {
          const head = readApplyHead(record, binding, "newHead");
          if (head !== undefined) this.integrated(item, binding.attemptOrdinal, head);
          else pending = this.pause(item, attempt, "Existing apply lacks matching completion evidence");
        }
      }
    }
    return pending;
  }

  private remember(lineageId: string, attempt: LineageAttempt): void {
    const prior = this.lineages.get(lineageId);
    if (prior === undefined || attempt.count >= prior.count) this.lineages.set(lineageId, attempt);
  }

  private restorePlanned(item: WorkItem, attempt: LineageAttempt): ReconcileGoalApplyResult {
    this.remember(item.lineageId, { ...attempt, retryAllowed: true });
    const { blockedReason: _reason, ...planned } = item;
    return { status: "planned", item: this.update(planned, { status: "planned", attemptsUsed: attempt.count,
      lastFailureClass: TRANSIENT_INFRASTRUCTURE_FAILURE }) };
  }

  private failure(item: WorkItem, attempt: LineageAttempt, status: "failed" | "refused", failureClass: string, reason: string): GoalRunResult {
    this.remember(item.lineageId, attempt);
    const changed = this.update(item, { attemptsUsed: attempt.count, lastFailureClass: failureClass,
      ...(attempt.signature === undefined ? {} : { lastCandidateSignature: attempt.signature }) });
    if (attempt.count >= 2) return this.pause(changed, attempt, reason);
    const next = this.update(changed, { status: attempt.retryAllowed ? "planned" : "blocked", blockedReason: reason });
    return { status, item: next, reason };
  }

  private pause(item: WorkItem, attempt: LineageAttempt, reason: string): { status: "paused-needs-human"; item: WorkItem; reason: string } {
    return { status: "paused-needs-human", item: this.update(item, { status: "paused-needs-human", blockedReason: reason,
      attemptsUsed: Math.max(item.attemptsUsed, attempt.count),
      ...(attempt.signature === undefined ? {} : { lastCandidateSignature: attempt.signature }) }), reason };
  }

  private integrated(item: WorkItem, count: number, head: string): WorkItem {
    const { blockedReason: _reason, lastFailureClass: _failure, ...accepted } = item;
    return this.update(accepted, { status: "integrated", attemptsUsed: Math.max(item.attemptsUsed, count), integratedCommit: head });
  }

  private update(item: WorkItem, patch: Partial<WorkItem>): WorkItem {
    const next = { ...item, ...patch };
    this.work.set(item.itemId, next);
    return structuredClone(next);
  }
}
