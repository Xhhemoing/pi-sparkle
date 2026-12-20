import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { main } from "../../../src/cli/main.js";
import { CSV_DEMO_V1 as csv } from "../../../src/long-task/contracts/index.js";
import { goalApplyIdempotencyKey } from "../../../src/long-task/scheduler/apply-ledger.js";
import { createDeliveryPanel, deliveryCommand, projectHandoff, readHandoff, renderDelivery } from "../../../src/long-task/cli/index.js";

const ids = { goalId: csv.goalId, goalVersion: 1 };
const base = "a".repeat(40), first = "b".repeat(40), last = "c".repeat(40), tree = "d".repeat(40);
const sample = Buffer.from("\ufeff示例\n1\n2\n");
const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

function record(kind: string, actionId: string, idempotencyKey: string, state: string, input: object, result?: object) {
  const at = "2026-12-18T10:10:10Z";
  return { kind, actionId, idempotencyKey, state, attempt: 1, version: 3, createdAt: at, updatedAt: at,
    inputCanonicalJson: JSON.stringify(input), resultCanonicalJson: JSON.stringify(result),
    history: [{ state: "prepared", at, version: 1, attempt: 0 }, { state: "running", at, version: 2, attempt: 1 },
      { state, at, version: 3, attempt: 1, evidence: { summary: "action", references: [] } }] };
}

function step(name: string, itemId: string, ordinal: number, before: string, after: string, status: string) {
  const lineageId = itemId === "W1" ? "header" : "empty", attemptId = `${lineageId}:${ordinal}`;
  const scene = status === "refused" || status === "unknown" ? status : "journey";
  const sourceRepo = scene === "journey" ? "C:\\联调 D\\source" : `${scene}/source`;
  const candidatePath = scene === "journey" ? `C:\\联调 D\\candidates\\${name}` :
    scene === "refused" ? `/tmp/联调 D/${"workspace/".repeat(26)}${name}` : `${scene}/candidates/${name}`;
  const candidateWriteActionId = `write-${name}`, candidateSignature = `sig-${name}`, checkRunId = `ck-${name}`;
  const actionId = `apply-${name}`, idempotencyKey = goalApplyIdempotencyKey(csv.goalId, 1, itemId, attemptId);
  const runKey = `goal:csv-export:v1:run:${encodeURIComponent(attemptId)}`;
  const audit = { ...ids, itemId, attemptId, targetKind: "goal-branch", targetRef: csv.goalBranchRef, previousHead: before,
    candidateWriteActionId, checkRunId };
  const write = record("candidate-write", candidateWriteActionId, runKey, "completed", { ...ids, attemptId, itemId, lineageId,
    attemptOrdinal: ordinal, baseHead: before, repoPath: sourceRepo, idempotencyKey: runKey },
  { attemptId, candidateWriteActionId, candidateSignature, candidatePath, effectsSettled: true, status: "candidate" });
  const accepted = status === "applied", intercepted = status === "declined", paused = status === "unknown";
  const reason = `candidate re-verification failed before apply (exitCode=${paused ? 3 : 1})`;
  const apply = record("candidate-apply", actionId, idempotencyKey, accepted ? "completed" : paused ? "needs-reconciliation" : "failed",
    { ...audit, sourceRepo, candidateSignature, lineageId, attemptOrdinal: ordinal, retryAllowed: true },
    accepted ? { ...audit, newHead: after } : paused ? undefined : { ...audit, reason });
  const clauseIds = itemId === "W1" ? ["C1", "C3"] as const : ["C1", "C2", "C3"] as const;
  const receipt = { attemptId, checkRunId, phase: "pre-apply", checkedHeadOrCandidate: candidatePath, allPassed: !intercepted,
    results: clauseIds.flatMap(clauseId => csv.recipes[clauseId].map((recipeId, i) => ({ clauseId, recipeId,
      status: intercepted && i === 1 ? "fail" : "pass", summary: "private detail" }))) };
  const result = { status: accepted ? "integrated" : paused ? "paused-needs-human" : "refused", item: { ...ids, itemId,
    lineageId, attemptsUsed: ordinal, clauseIds, status: accepted ? "integrated" : paused ? "paused-needs-human" : "planned",
    ...(accepted ? { integratedCommit: after } : { lastCandidateSignature: candidateSignature }),
    ...(!accepted && !paused ? { lastFailureClass: intercepted ? "check-refused" : "apply-refused" } : {}) } };
  const common = { actionId, idempotencyKey, targetKind: audit.targetKind, targetRef: audit.targetRef, checkRunId, candidateWriteActionId };
  const prepared = { checkpoint: { ...audit, actionId, idempotencyKey, candidatePath, plannedNewHead: after }, observedHead: before };
  const observation = { targetRef: audit.targetRef, expectedPreviousHead: before, expectedNewHead: after, observedHead: after,
    indexClean: true, worktreeClean: true, outcome: "applied-at-expected-head" };
  return { write, apply, prepared, success: { receipt, result, observation, newHead: after,
    applied: { ...common, status, previousHead: before, newHead: after } }, declined: { receipt, result, observedGoalHead: before },
    exception: { cause: paused ? "output limit" : "recipe exit 3", checkReceipt: receipt, applyReceipt: { ...common, status, reason },
      runNext: { first: result, ...(paused ? { next: result } : {}) }, ledger: [write, apply],
      git: { baseHead: before, targetHead: before, initialMainHead: before, mainHead: before, goalStatus: "" } } };
}

function fixture() {
  const w1 = step("w1", "W1", 1, base, first, "applied"), bad = step("bad", "W2", 1, first, first, "declined");
  const fixed = step("fixed", "W2", 2, first, last, "applied");
  return { journey: { w1: w1.success, declined: bad.declined, fixed: fixed.success, prepared: [w1.prepared, fixed.prepared],
    initialMainHead: base, mainAfter: base, goalTree: tree }, ledger: [w1.write, w1.apply, bad.write, fixed.write, fixed.apply],
    refused: step("refused", "W1", 1, base, base, "refused").exception,
    unknown: step("unknown", "W1", 1, base, base, "unknown").exception,
    sample: { byteLength: sample.length, sha256: digest(sample) },
    preMerge: { status: "ready", protectedTampered: false, cleanupUnsettled: false, rehearsalCommit: "e".repeat(40),
      snapshot: { ...ids, observedMainHead: base, observedGoalHead: last, preMergedTreeId: tree, checkRunId: "pre",
        trialArtifacts: [{ clauseId: "C4", relativePath: "sample.csv", exportedPath: "sample.csv", byteLength: sample.length }] },
      checkReceipt: { phase: "pre-merge-main", checkRunId: "pre", attemptId: "pre-1", checkedHeadOrCandidate: tree,
        allPassed: true, results: ["C1", "C2", "C3"].map(clauseId => ({ clauseId, status: "pass" })) } } };
}

async function writeHandoff(dir: string, { preMerge, sample: info, ...rest }: ReturnType<typeof fixture>) {
  await mkdir(join(dir, "data"), { recursive: true });
  const files = { ...rest, "pre-merge": preMerge };
  const sums = [`${info.sha256}  data/sample.csv`];
  for (const [key, value] of Object.entries(files)) {
    const body = JSON.stringify(value);
    await writeFile(join(dir, "data", key + ".json"), body);
    sums.push(`${digest(body)}  data/${key}.json`);
  }
  await writeFile(join(dir, "SHA256SUMS"), sums.join("\n"));
  await writeFile(join(dir, "data/sample.csv"), sample);
}

test("D handoff: separate cases with the same key, clause aggregate and fresh manual trial", async t => {
  const dir = await mkdtemp(join(tmpdir(), "联调 D "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const data = fixture();
  const info = data.sample;
  await writeHandoff(dir, data);
  const out: string[] = [], errors: string[] = [];
  const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => errors.push(s) };
  assert.equal(await deliveryCommand(["--handoff", dir], io), 0, errors.join());
  const text = out[0]!;
  assert.match(text, /W1.*已写入工地分支.*C1.*C3/);
  assert.doesNotMatch(text.split("\n").find(l => l.includes("W1"))!, /C2/);
  assert.match(text, /W2.*检查拦截，未发起工地写入.*C3.*未通过/);
  assert.match(text, /候选 \| write-bad/);
  assert.match(text, /W2.*已写入工地分支.*C1.*C2.*C3/);
  assert.match(text, /工地写入被拒绝.*复验未通过/);
  assert.match(text, /结果未知，待核对.*暂停.*禁止自动重试/);
  assert.match(text, /预合并检查通过（D 条款汇总）/);
  assert.match(text, /C4.*待验.*sample.csv/);
  assert.ok(text.includes(info.sha256));
  assert.match(text, /收货已禁用/);
  assert.doesNotMatch(text, /联调 D|workspace\//);
  assert.doesNotMatch(text, /private detail|hidden|已合入|真人答复记录/);
  const pages: string[] = [];
  const panel = createDeliveryPanel({ hasUI: true, ui: { setWidget(_, lines) { if (lines) pages.push(...lines.slice(1)); },
    async select(_, options) { return options.find(o => o === "下一页"); } } });
  await panel.show(await readHandoff(dir));
  assert.equal(pages.join("\n"), text);
  assert.equal(await deliveryCommand(["--handoff", dir, "--trial", "old.json"], io), 2);
  await writeFile(join(dir, "data/sample.csv"), Buffer.alloc(sample.length));
  assert.equal(await deliveryCommand(["--handoff", dir], io), 1);
  assert.match(errors.at(-1)!, /结果未知，待核对/);
  assert.equal(out.length, 1);
});

test("public delivery route distinguishes rendering from verification, IO and usage errors", async t => {
  const dir = await mkdtemp(join(tmpdir(), "联调 D "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const out: string[] = [], errors: string[] = [];
  const io = { stdout: (s: string) => out.push(s), stderr: (s: string) => errors.push(s) };
  const args = ["delivery", "--handoff", dir];
  const data = fixture();
  await writeHandoff(dir, data);
  assert.equal(await main(args, io), 0);
  assert.match(out[0]!, /W2.*已写入工地分支/);
  assert.equal(out.pop(), renderDelivery(await readHandoff(dir)) + "\n");
  data.preMerge.checkReceipt.checkRunId = "stale";
  await writeHandoff(dir, data);
  assert.equal(await main(args, io), 0);
  const stale = out.pop()!;
  assert.match(stale, /重新检查/);
  assert.doesNotMatch(stale, /预合并检查通过|C4 待验/);
  assert.deepEqual(errors, []);
  await writeFile(join(dir, "data/sample.csv"), Buffer.alloc(sample.length));
  assert.equal(await main(args, io), 1);
  assert.match(errors.pop()!, /结果未知，待核对\n$/);
  assert.equal(await main([...args, "--trial", "old.json"], io), 2);
  assert.match(errors.pop()!, /只读验收台/);
  assert.deepEqual(out, []);
  assert.equal(await main(["delivery", "--help"], io), 0);
  assert.match(out.pop()!, /pi-sparkle delivery/);
  assert.equal(await main(["help"], io), 0);
  assert.match(out.pop()!, /pi-sparkle delivery/);
});

test("Pi user command opens the same handoff as the CLI and clears a stale panel", async t => {
  const dir = await mkdtemp(join(tmpdir(), "联调 D "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeHandoff(dir, fixture());
  const loader = new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent"));
  const { loadExtensions } = await import(loader.href);
  const loaded = await loadExtensions([join(process.cwd(), "extensions/pi-sparkle/index.ts")], dirname(dir));
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions[0];
  const command = extension.commands.get("sparkle-delivery");
  assert.ok(command);
  const pages: string[] = [], notices: string[] = [];
  let visible = false;
  const ctx = { cwd: dirname(dir), hasUI: true, ui: {
    setWidget(key: string, lines?: string[]) {
      assert.equal(key, "sparkle-delivery");
      visible = !!lines;
      if (lines) pages.push(...lines.slice(1));
    },
    async select(_title: string, options: string[]) { return options.find(o => o === "下一页"); },
    notify(message: string) { notices.push(message); }
  } };
  await command.handler(basename(dir), { ...ctx, hasUI: false });
  assert.deepEqual(pages, []);
  await command.handler(`"${basename(dir)}"`, ctx);
  const shown = pages.join("\n");
  assert.equal(shown, renderDelivery(await readHandoff(dir)));
  assert.match(shown, /工地写入被拒绝/);
  assert.equal(visible, true);
  await command.handler("missing-private-path", ctx);
  assert.equal(visible, false);
  assert.match(notices.at(-1)!, /结果未知/);
  assert.doesNotMatch(notices.at(-1)!, /missing-private-path/);
  await command.handler(basename(dir), ctx);
  assert.equal(visible, true);
  await extension.handlers.get("session_shutdown")[0]();
  assert.equal(visible, false);
  await assert.rejects(command.handler(basename(dir), ctx), /shut down/);
});

test("D handoff rejects even matching malformed candidate paths", () => {
  for (const path of ["   ", "one\ntwo", "bad\0name"]) {
    const data = fixture();
    const write = data.refused.ledger[0]!;
    const output = JSON.parse(write.resultCanonicalJson!);
    write.resultCanonicalJson = JSON.stringify({ ...output, candidatePath: path });
    data.refused.checkReceipt.checkedHeadOrCandidate = path;
    assert.equal(projectHandoff(data).refused, undefined);
  }
});

test("D handoff: conflicting bindings and incomplete pre-merge exports cannot confirm delivery", () => {
  const edits: ((f: ReturnType<typeof fixture>) => void)[] = [
    f => { f.journey.declined.receipt.checkedHeadOrCandidate += " "; },
    f => { f.journey.declined.receipt.checkedHeadOrCandidate = f.journey.declined.receipt.checkedHeadOrCandidate.replaceAll("\\", "/"); },
    f => { f.journey.declined.receipt.results.splice(2, 1); },
    f => { f.journey.declined.receipt.results[3]!.recipeId = csv.recipes.C3[0]; },
    f => { f.journey.declined.receipt.results[3]!.status = "unavailable"; },
    f => { f.journey.declined.receipt.results.push({ ...f.journey.declined.receipt.results[3]! }); },
    f => { f.journey.prepared[0]!.observedHead = last; }, f => { f.journey.fixed.observation.observedHead = base; },
    f => { f.journey.mainAfter = last; }, f => { f.journey.declined.observedGoalHead = base; },
    f => { f.ledger[0] = f.refused.ledger[0]!; }, f => { f.journey.fixed.receipt.results.pop(); },
    f => { f.ledger[3]!.resultCanonicalJson = f.ledger[0]!.resultCanonicalJson; },
    f => { f.preMerge.snapshot.goalVersion++; }, f => { f.preMerge.snapshot.observedGoalHead = first; },
    f => { f.preMerge.snapshot.preMergedTreeId = base; }, f => { f.preMerge.checkReceipt.checkRunId = "old"; },
    f => { Reflect.deleteProperty(f.preMerge, "checkReceipt"); }, f => { f.preMerge.checkReceipt.results.pop(); },
    f => { f.preMerge.checkReceipt.results[1]!.status = "fail"; }, f => { f.preMerge.protectedTampered = true; },
    f => { f.preMerge.cleanupUnsettled = true; }, f => { f.preMerge.snapshot.trialArtifacts[0]!.exportedPath = "../sample.csv"; }
  ];
  for (const edit of edits) {
    const data = fixture();
    edit(data);
    const text = renderDelivery(projectHandoff(data));
    assert.doesNotMatch(text, /预合并检查通过|C4.*待验.*sample.csv/, String(edit));
    assert.match(text, /结果未知，待核对|重新检查/);
  }
  const mixed = fixture();
  mixed.refused.ledger = mixed.unknown.ledger;
  assert.doesNotMatch(renderDelivery(projectHandoff(mixed)), /写入被拒绝/);
  const conflict = fixture();
  conflict.unknown.ledger[1]!.resultCanonicalJson = conflict.refused.ledger[1]!.resultCanonicalJson;
  assert.equal(projectHandoff(conflict).unknown, undefined);
});
