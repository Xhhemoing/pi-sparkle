/**
 * Long-task v1.1 shared contracts (isolated under src/long-task/).
 *
 * Owner-authorized v1.1 delta over v1.0:
 *  1) Multi-recipe binding per clause (`checkIds: readonly string[]`) for C3 public + hidden checks.
 *  2) Direct persistent audit linkage on `ApplyReceipt` and `ActionLedger` (`checkRunId`, `candidateWriteActionId`).
 *
 * Zero mutations to frozen main CLI/event/JSON contracts or src/development/ safety core.
 */

export const LONG_TASK_CONTRACT_VERSION = "1.1" as const;

export type ClauseKind = "new" | "keep" | "manual";

export interface RecipeBindingRef {
  readonly clauseId: string;
  readonly recipeId: string;
  readonly verifierVersion: string;
  readonly visibleToWorker: boolean;
}

export interface GoalClause {
  readonly clauseId: string;
  readonly sourceQuote: string;
  readonly kind: ClauseKind;
  readonly description: string;
  readonly ownerItemId: string | "delivery";
  /** v1.1: multi-recipe binding (empty array for manual clauses). */
  readonly checkIds: readonly string[];
  /** Optional v1.0 single-id projection (primary checkId, or null for manual). */
  readonly checkId?: string | null;
}

export interface GoalCard {
  readonly goalId: string;
  readonly version: number;
  readonly repoPath: string;
  readonly goalBranch: string;
  readonly userPrompt: string;
  readonly nonGoals: readonly string[];
  readonly autoIntegrateInGoalBranch: boolean;
  /** Integer micro-USD ($1 = 1_000_000). */
  readonly budgetMicros: number;
  readonly deadlineUtc: string;
  readonly clauses: readonly GoalClause[];
}

export interface ApprovalRecord {
  readonly goalId: string;
  readonly version: number;
  readonly goalHash: string;
  readonly entryPointId: string;
  readonly approvedAtUtc: string;
  readonly approverId: string;
}

export interface ApprovalLookupPort {
  getApproval(goalId: string, version: number, goalHash: string): Promise<ApprovalRecord | null>;
}

export type WorkItemKind = "research" | "experiment" | "change";
export type WorkItemRunStatus =
  | "planned"
  | "running"
  | "blocked"
  | "ready"
  | "integrated"
  | "paused-needs-human";

export interface WorkItem {
  readonly itemId: string;
  readonly goalId: string;
  readonly goalVersion: number;
  /** Stable problem lineage key; renaming or splitting an item never resets the 2-strike counter. */
  readonly lineageId: string;
  readonly kind: WorkItemKind;
  readonly dependsOn: readonly string[];
  readonly priority: number;
  readonly clauseIds: readonly string[];
  readonly allowedWritePaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly status: WorkItemRunStatus;
  readonly attemptsUsed: number;
  readonly lastFailureClass?: string;
  readonly lastCandidateSignature?: string;
  readonly integratedCommit?: string;
  readonly blockedReason?: string;
}

export type CostObservation =
  | { readonly state: "known"; readonly micros: number }
  | { readonly state: "unknown"; readonly observedMicros?: number; readonly reservedMicros: number };

export interface RunInput {
  readonly attemptId: string;
  readonly idempotencyKey: string;
  readonly goalId: string;
  readonly goalVersion: number;
  readonly itemId: string;
  readonly lineageId: string;
  readonly attemptOrdinal: 1 | 2;
  readonly kind: WorkItemKind;
  readonly baseHead: string;
  readonly repoPath: string;
  readonly instruction: string;
  readonly contextFiles: readonly string[];
  readonly allowedWritePaths: readonly string[];
  readonly protectedPaths: readonly string[];
  readonly timeoutMs: number;
  readonly maxCostMicros: number;
}

export type RunReceiptStatus = "candidate" | "done" | "failed" | "cancelled" | "unknown";

export interface RunReceipt {
  readonly attemptId: string;
  readonly kind: WorkItemKind;
  readonly status: RunReceiptStatus;
  readonly candidatePath: string | null;
  /** Deterministic content signature of the candidate diff/tree for objective-progress checks. */
  readonly candidateSignature: string | null;
  readonly reportSummary: string;
  readonly cost: CostObservation;
  readonly effectsSettled: boolean;
  readonly failureClass?: string;
  /** Optional ActionLedger actionId for the candidate-write effect. */
  readonly candidateWriteActionId?: string;
  readonly changedPaths?: readonly string[];
}

export type CheckPhase = "pre-apply" | "async-full" | "pre-merge-main";

export interface ClauseCheckResult {
  readonly clauseId: string;
  readonly status: "pass" | "fail" | "unavailable";
  readonly summary: string;
  readonly recipeId?: string;
}

export interface CheckReceipt {
  readonly checkRunId: string;
  readonly attemptId: string;
  readonly checkedHeadOrCandidate: string;
  readonly phase: CheckPhase;
  readonly allPassed: boolean;
  readonly results: readonly ClauseCheckResult[];
}

export type ApplyTargetKind = "goal-branch" | "main";

export type ApplyReceipt =
  | {
      readonly actionId: string;
      readonly idempotencyKey: string;
      readonly status: "applied";
      readonly targetKind: ApplyTargetKind;
      readonly targetRef: string;
      readonly previousHead: string;
      readonly newHead: string;
      /** v1.1 persistent audit linkage to the authorizing check receipt. */
      readonly checkRunId: string;
      /** v1.1 persistent audit linkage to the producing candidate-write action. */
      readonly candidateWriteActionId?: string;
    }
  | {
      readonly actionId: string;
      readonly idempotencyKey: string;
      readonly status: "refused" | "unknown" | "needs-reconciliation";
      readonly reason: string;
      readonly targetKind: ApplyTargetKind;
      readonly targetRef: string;
      readonly checkRunId: string;
      readonly candidateWriteActionId?: string;
    };

/** Host-scoped write/protection policy explicitly passed from B to D. */
export interface GoalScopePolicy {
  readonly allowedWritePaths: readonly string[];
  readonly protectedPaths: readonly string[];
}

/**
 * In-process host capability token for expert mode (`autoIntegrateInGoalBranch: false`).
 * Never substitutes for a GoalCard ApprovalRecord.
 */
export interface LiveGoalStepApproval {
  readonly kind: "live-goal-step-approval";
  readonly goalId: string;
  readonly goalVersion: number;
  readonly itemId: string;
  readonly checkRunId: string;
  readonly issuedAtUtc: string;
  readonly issuerId: string;
}

/** In-process host capability token authorizing forced cleanup of a dirty goal workspace. */
export interface CleanupGoalWorkspaceForceGrant {
  readonly kind: "cleanup-goal-workspace-force";
  readonly goalId: string;
  readonly targetRef: string;
  readonly reason: string;
  readonly issuedAtUtc: string;
  readonly issuerId: string;
}

export interface HostCapabilityPorts {
  issueLiveGoalStepApproval?(input: {
    readonly goalId: string;
    readonly goalVersion: number;
    readonly itemId: string;
    readonly checkRunId: string;
  }): Promise<LiveGoalStepApproval>;
  issueCleanupGoalWorkspaceForce?(input: {
    readonly goalId: string;
    readonly targetRef: string;
    readonly reason: string;
  }): Promise<CleanupGoalWorkspaceForceGrant>;
}

/** Payload passed by D into B's `onPrepared` hook BEFORE mutating the goal branch ref. */
export interface GoalApplyPreparedCheckpoint {
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly goalId: string;
  readonly goalVersion: number;
  readonly itemId: string;
  readonly attemptId: string;
  readonly checkRunId: string;
  readonly candidateWriteActionId?: string;
  readonly targetKind: ApplyTargetKind;
  readonly targetRef: string;
  readonly previousHead: string;
  readonly plannedNewHead?: string;
  readonly candidatePath: string;
}

export interface GoalApplyRequest {
  readonly actionId: string;
  readonly idempotencyKey: string;
  readonly goalId: string;
  readonly goalVersion: number;
  readonly itemId: string;
  readonly attemptId: string;
  readonly targetRef: string;
  readonly candidatePath: string;
  readonly candidateBaseHead: string;
  readonly checkReceipt: CheckReceipt;
  readonly candidateWriteActionId?: string;
  readonly scopePolicy: GoalScopePolicy;
  readonly stepApproval?: LiveGoalStepApproval;
  readonly onPrepared: (checkpoint: GoalApplyPreparedCheckpoint) => Promise<void>;
}

export type ObservedGitApplyOutcome =
  | "applied-at-expected-head"
  | "not-applied-clean"
  | "partial-or-unknown";

export interface ObservedGitApplyState {
  readonly outcome: ObservedGitApplyOutcome;
  readonly targetRef: string;
  readonly observedHead: string | null;
  readonly expectedPreviousHead: string;
  readonly expectedNewHead?: string;
  readonly indexClean: boolean;
  readonly worktreeClean: boolean;
  readonly reason: string;
}

export interface WorkerPodPort {
  runWorker(input: RunInput, signal?: AbortSignal): Promise<RunReceipt>;
}

export interface GoalIntegratorPort {
  verifyCandidate(input: {
    readonly goalId: string;
    readonly goalVersion: number;
    readonly itemId: string;
    readonly attemptId: string;
    readonly candidatePath: string;
    readonly clauseIds: readonly string[];
    readonly recipeIds: readonly string[];
    readonly phase: CheckPhase;
  }): Promise<CheckReceipt>;

  applyToGoal(request: GoalApplyRequest): Promise<ApplyReceipt>;

  /** Read-only Git state inspection used by B during restart reconciliation. */
  observeGitApplyState(input: {
    readonly repoPath: string;
    readonly targetRef: string;
    readonly expectedPreviousHead: string;
    readonly expectedNewHead?: string;
  }): Promise<ObservedGitApplyState>;
}

export interface DeliveryTrialSubmission {
  readonly goalId: string;
  readonly goalVersion: number;
  readonly preMergedTreeId: string;
  readonly manualResults: readonly {
    readonly clauseId: string;
    readonly outcome: "pass" | "fail" | "untried";
    readonly note?: string;
  }[];
  readonly decision: "accept-merge" | "request-rework" | "abandon";
}

/** Shared CSV integration constants aligned across A, B, C, D, and E. */
export const CSV_DEMO_V1 = Object.freeze({
  goalId: "csv-export",
  goalVersion: 1,
  goalBranch: "goal/csv-export",
  goalBranchRef: "refs/heads/goal/csv-export",
  defaultBudgetMicros: 5_000_000,
  clauseIds: Object.freeze(["C1", "C2", "C3", "C4"] as const),
  recipes: Object.freeze({
    C1: Object.freeze(["check-c1-header"] as const),
    C2: Object.freeze(["check-c2-empty"] as const),
    C3: Object.freeze(["check-c3-keep-columns", "check-c3-keep-hidden"] as const),
    C4: Object.freeze([] as const)
  })
});
