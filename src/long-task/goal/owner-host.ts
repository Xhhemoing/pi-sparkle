import { readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { writeFileAtomic } from "../../persist/atomic-file.js";
import { withExclusiveFileLock } from "../../persist/file-lock.js";
import type { ApprovalLookupPort, CheckReceipt, DeliveryTrialSubmission } from "../contracts/index.js";
import { GoalCoordinator, type GoalCoordinatorOptions } from "../scheduler/index.js";
import { readTrialSample } from "../cli/command.js";
import { draftTrial } from "../cli/delivery-draft.js";
import { projectDelivery, projectGoalPreview } from "../cli/delivery-evidence.js";
import { identifier } from "../cli/delivery-fields.js";
import { renderDelivery } from "../cli/delivery-ui.js";
import { createApprovalLookupPort } from "./approval-port.js";
import { createApprovalStore } from "./approval-store.js";
import { approveGoal } from "./goal-approval.js";
import { assertSchedulableCard } from "./goal-card.js";
import { assertDraftResult, type DraftResult } from "./goal-delivery.js";

/** The embedding host authenticates the operator and supplies live observations.
 * Neither command parameters nor offline exports can install these capabilities. */
export interface OwnerHostOptions {
  readonly directory: string;
  current(): Promise<{ actorId: string; draft: DraftResult } | null>;
  delivery?(): Promise<{
    settled: boolean;
    mainHead: string;
    goalHead: string;
    checkReceipt: CheckReceipt;
    samplePath: string;
    snapshot: {
      goalId: string; goalVersion: number; goalHash: string; checkRunId: string;
      preMergedTreeId: string; observedMainHead: string; observedGoalHead: string;
      trialArtifacts: readonly { clauseId: string; exportedPath: string; byteLength: number; sha256: string }[];
    };
  } | null>;
}

interface OwnerUI {
  confirm(title: string, detail: string, options?: { signal: AbortSignal }): Promise<boolean>;
  select(title: string, choices: string[], options?: { signal: AbortSignal }): Promise<string | undefined>;
  notify(message: string): void;
}

const entryPointId = "pi-sparkle-owner";
const labels = { "accept-merge": "同意交货", "request-rework": "要求返工", abandon: "放弃" } as const;
type Choice = DeliveryTrialSubmission["decision"];
type RecordRow = {
  binding: Binding;
  outcome: "pass" | "fail" | "untried";
  recordedAtUtc: string;
  decision?: Choice;
  decidedAtUtc?: string;
};

function requireCurrent(ok: unknown): asserts ok {
  if (!ok) throw new Error("Owner or delivery evidence is not current");
}

async function authorized(options: OwnerHostOptions) {
  const source = structuredClone(await options.current());
  requireCurrent(source && identifier(source.actorId));
  const draft = assertDraftResult(source.draft);
  requireCurrent(draft.ok);
  const card = assertSchedulableCard(draft.card);
  const preview = projectGoalPreview(draft);
  requireCurrent("preview" in preview && !preview.questions.length && preview.goalHash === draft.goalHash);
  requireCurrent(!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(card.repoPath));
  return { actorId: source.actorId, card, goalHash: draft.goalHash, preview };
}

async function verifiedDelivery(options: OwnerHostOptions, owner: Awaited<ReturnType<typeof authorized>>) {
  const source = structuredClone(await options.delivery?.());
  if (!source) return null;
  const { snapshot, checkReceipt, mainHead, goalHead, samplePath } = source;
  const { card, actorId, goalHash } = owner;
  requireCurrent(source.settled === true && snapshot.goalHash === goalHash && mainHead === snapshot.observedMainHead &&
    goalHead === snapshot.observedGoalHead && isAbsolute(samplePath) && basename(samplePath) === "sample.csv" &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(samplePath));
  const sample = await readTrialSample(samplePath);
  requireCurrent(sample && snapshot.trialArtifacts.find(a => a.clauseId === "C4")?.sha256 === sample.sha256);
  const ids = { goalId: card.goalId, goalVersion: card.version };
  const view = projectDelivery({ ...ids, goal: card, goalHash, mainHead, goalHead, snapshot, checkReceipt }, { sample });
  requireCurrent(view.checks.bound && !view.checks.issues.length && view.trial.available &&
    view.manual.length === 1 && view.manual[0]?.id === "C4" && view.checks.observedMainHead && view.checks.observedGoalHead);
  const binding = { ...ids, goalHash, actorId, mainHead, goalHead, preMergedTreeId: snapshot.preMergedTreeId,
    checkRunId: snapshot.checkRunId, attemptId: checkReceipt.attemptId, sampleSha256: sample.sha256,
    results: checkReceipt.results.map(({ clauseId, recipeId, status }) => ({ clauseId, recipeId: recipeId ?? null, status })) };
  return { binding, view, samplePath };
}

type Delivery = NonNullable<Awaited<ReturnType<typeof verifiedDelivery>>>;
type Binding = Delivery["binding"];

function validateRow(row: RecordRow, delivery: Delivery) {
  requireCurrent(["pass", "fail", "untried"].includes(row.outcome) && Number.isFinite(Date.parse(row.recordedAtUtc)));
  const { goalId, goalVersion, preMergedTreeId, checkRunId, sampleSha256 } = delivery.binding;
  const manualResults = [{ clauseId: "C4", outcome: row.outcome }];
  const trial = { goalId, goalVersion, preMergedTreeId, checkRunId, sampleSha256, manualResults,
    recordedAtSource: entryPointId, recordedAtUtc: row.recordedAtUtc };
  if (row.decision === undefined) {
    requireCurrent(row.outcome !== "untried" && row.decidedAtUtc === undefined);
    return { trial, decision: null };
  }
  const decision = draftTrial(delivery.view, delivery.view, row.decision, manualResults);
  requireCurrent(decision && row.decidedAtUtc && Number.isFinite(Date.parse(row.decidedAtUtc)));
  return { trial, decision: { ...decision, decidedAtUtc: row.decidedAtUtc, actorId: row.binding.actorId } };
}

async function history(path: string): Promise<RecordRow[]> {
  try {
    const rows: unknown = JSON.parse(await readFile(path, "utf8"));
    requireCurrent(Array.isArray(rows) && rows.every(row => row && typeof row.binding === "object" && row.binding));
    return rows;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

/** Approval and decisions are records only. This port has no Git write capability. */
export function createOwnerHost(options: OwnerHostOptions) {
  const { directory } = options;
  requireCurrent(isAbsolute(directory));
  const store = createApprovalStore(directory);
  const lookup = createApprovalLookupPort(store);
  const path = join(directory, "owner-trials.json");
  const lock = join(directory, "owner-trials.lock");

  async function approved(owner: Awaited<ReturnType<typeof authorized>>) {
    const record = await lookup.getApproval(owner.card.goalId, owner.card.version, owner.goalHash);
    return record?.entryPointId === entryPointId && record.approverId === owner.actorId ? record : null;
  }
  const approvalLookup: ApprovalLookupPort = {
    async getApproval(id, version, hash) {
      try {
        const owner = await authorized(options);
        return owner.card.goalId === id && owner.card.version === version && owner.goalHash === hash ? await approved(owner) : null;
      } catch { return null; }
    }
  };

  async function open() {
    const owner = await authorized(options);
    const approval = await approved(owner);
    const delivery = approval ? await verifiedDelivery(options, owner) : null;
    const rows = delivery ? await history(path) : [];
    const matches = rows.filter(row => isDeepStrictEqual(row.binding, delivery?.binding));
    requireCurrent(matches.length <= 1);
    const prior = matches[0];
    const saved = prior && delivery ? validateRow(prior, delivery) : { trial: null, decision: null };
    return { owner, delivery, rows, prior, result: { approval, ...saved } };
  }

  async function review(ui: OwnerUI, signal: AbortSignal = new AbortController().signal) {
    signal.throwIfAborted();
    const opened = await open();
    const { owner, result, delivery, prior } = opened;
    const { actorId, card, goalHash, preview } = owner;
    signal.throwIfAborted();
    const subject = `${actorId} · ${card.goalId} v${card.version}\n仓库 | ${card.repoPath}`;
    if (!result.approval) {
      requireCurrent(Date.parse(card.deadlineUtc) > Date.now());
      const recipes = preview.clauses.map(c => c.id + " · " + (c.manual ? "人工" : c.recipes.join(", ")));
      if (await ui.confirm("批准此任务单？", [subject, renderDelivery(preview), ...recipes].join("\n"), { signal }) !== true) return;
      await withExclusiveFileLock(lock, async () => {
        const fresh = await authorized(options);
        requireCurrent(isDeepStrictEqual(fresh, owner) && Date.parse(card.deadlineUtc) > Date.now());
        if (await approved(fresh)) return;
        signal.throwIfAborted();
        const saved = await approveGoal({ source: "trusted-host-ui", card, record: {
          goalId: card.goalId, version: card.version, goalHash, approverId: actorId, entryPointId, approvedAtUtc: new Date().toISOString()
        } }, { store });
        requireCurrent(saved.accepted);
      });
      ui.notify("任务单已批准，尚未派发。");
      return;
    }
    if (!delivery) { ui.notify("任务单已批准。尚无可信预合并结果，不能记录试用或交货。"); return; }
    if (result.decision) { ui.notify(`${subject}\n${labels[result.decision.decision]} · ${result.decision.decidedAtUtc} · 未合入 main`); return; }
    const { view, binding, samplePath } = delivery;
    const choices = ["暂不操作", labels["request-rework"], labels.abandon];
    if (!prior) choices.splice(1, 0, "试用通过", "试用未通过");
    else if (prior.outcome === "pass" && view.checks.passed) choices.splice(1, 0, labels["accept-merge"]);
    const summary = [subject, "试用文件 | " + samplePath, "检查 | " + binding.checkRunId, "预合并树 | " + binding.preMergedTreeId,
      "自动检查 | " + (view.checks.passed ? "通过" : "未通过"), "C4 | " + view.manual[0]!.label.replace(/[\p{Cc}\p{Cf}]/gu, " "),
      "当前试用 | " + (!prior ? "未记录" : prior.outcome === "pass" ? "通过" : "未通过")].join("\n");
    const selected = await ui.select(summary, choices, { signal });
    if (selected === undefined || selected === "暂不操作") return;
    requireCurrent(choices.includes(selected));
    signal.throwIfAborted();
    if (await ui.confirm("确认记录“" + selected + "”？", summary + "\n只记录决定，不执行合并。", { signal }) !== true) return;
    await withExclusiveFileLock(lock, async () => {
      const fresh = await open();
      requireCurrent(fresh.delivery && isDeepStrictEqual(fresh.owner, owner) && isDeepStrictEqual(fresh.delivery, delivery) &&
        isDeepStrictEqual(fresh.result, result));
      const now = new Date().toISOString();
      const decision = (Object.keys(labels) as Choice[]).find(key => labels[key] === selected);
      const row: RecordRow = prior ? { ...prior } : { binding, recordedAtUtc: now,
        outcome: selected === "试用通过" ? "pass" : selected === "试用未通过" ? "fail" : "untried" };
      if (decision) {
        row.decision = decision;
        row.decidedAtUtc = now;
      }
      validateRow(row, fresh.delivery);
      const rows = fresh.rows.filter(item => item !== fresh.prior);
      rows.push(row);
      signal.throwIfAborted();
      await writeFileAtomic(path, JSON.stringify(rows), { mode: 0o600 });
    });
    ui.notify("已记录“" + selected + "”，未合入 main。");
  }

  async function coordinator(ports: Omit<GoalCoordinatorOptions, "goal" | "goalHash" | "approvalLookup" | "nowMs"> &
    Required<Pick<GoalCoordinatorOptions, "budgetLedger">>) {
    const owner = await authorized(options);
    requireCurrent(await approved(owner));
    if (!ports.budgetLedger) throw new Error("The host must supply the goal's shared or restored budget ledger");
    // Take the card and its hash from the same authenticated selection.
    return new GoalCoordinator({ ...ports, goal: owner.card, goalHash: owner.goalHash, approvalLookup, nowMs: Date.now });
  }

  return { approvalLookup, coordinator, read: async () => (await open()).result, review };
}

export type OwnerHost = ReturnType<typeof createOwnerHost>;
