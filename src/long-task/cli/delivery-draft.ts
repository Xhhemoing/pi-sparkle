import { isDeepStrictEqual } from "node:util";
import type { DeliveryTrialSubmission } from "../contracts/index.js";
import type { DeliveryView } from "./delivery-evidence.js";
import { fields } from "./delivery-fields.js";

type Answer = DeliveryTrialSubmission["manualResults"][number];

/** Local form validation only. A draft carries neither authorization nor a submission capability. */
export function draftTrial(opened: DeliveryView, current: DeliveryView, decision: unknown,
  answers: unknown): DeliveryTrialSubmission | undefined {
  if (decision !== "accept-merge" && decision !== "request-rework" && decision !== "abandon") return;
  const { goalId, version, checks, terms, manual } = opened;
  const { tree, observedMainHead, observedGoalHead } = checks;
  if (!tree || !checks.bound || !current.checks.bound || !observedMainHead || !observedGoalHead || !terms ||
      goalId !== current.goalId || version !== current.version || !isDeepStrictEqual(terms, current.terms) ||
      !isDeepStrictEqual(opened.cardBinding, current.cardBinding) ||
      !isDeepStrictEqual(opened.clauses, current.clauses) || !isDeepStrictEqual(checks, current.checks) ||
      opened.trial.sampleSha256 !== current.trial.sampleSha256 || !Array.isArray(answers)) return;

  const byClause = new Map<string, Answer>();
  for (const entry of answers) {
    const { clauseId, outcome, note } = fields(entry);
    if (typeof clauseId !== "string" || !manual.some(c => c.id === clauseId) || byClause.has(clauseId) ||
        (outcome !== "pass" && outcome !== "fail" && outcome !== "untried") ||
        (note !== undefined && typeof note !== "string")) return;
    if (clauseId === "C4" && outcome !== "untried" && !opened.trial.available) return;
    byClause.set(clauseId, { clauseId, outcome, ...(note === undefined ? {} : { note }) });
  }
  const manualResults = manual.map(({ id }): Answer => byClause.get(id) ?? { clauseId: id, outcome: "untried" });
  if (decision === "accept-merge" && (!checks.passed || manualResults.some(a => a.outcome !== "pass"))) return;
  return { goalId, goalVersion: version, preMergedTreeId: tree, manualResults, decision };
}
