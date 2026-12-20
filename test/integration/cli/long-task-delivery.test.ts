import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalizeStableJson } from "../../../src/domain/canonical-json.js";

function run(...args: string[]) {
  return spawnSync(process.execPath, ["--import", "tsx", "src/long-task/cli/standalone.ts", ...args],
    { encoding: "utf8", timeout: 15000 });
}

test("goal preview reads A's card alone, a successful draft or a sample without interpreting approval data", async t => {
  const dir = await mkdtemp(join(tmpdir(), "任务单 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "card.json");
  const card = { goalId: "g", version: 2, repoPath: "private-source", goalBranch: "goal/g", userPrompt: "保留金额",
    nonGoals: ["不改列序"], budgetMicros: 1000, deadlineUtc: "2026-12-20T12:00:00Z", autoIntegrateInGoalBranch: false,
    clauses: [{ clauseId: "M", sourceQuote: "保留金额", kind: "manual", description: "金额一致", checkIds: [], ownerItemId: "delivery" }] };
  for (const input of [card, { ok: true, card, goalHash: "unverified" }, { sampleName: "sample", card, approval: { approved: true } }]) {
    await writeFile(file, JSON.stringify(input));
    const result = run("--goal", file);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /任务单.*只读/);
    assert.match(result.stdout, /保留金额/);
    assert.match(result.stdout, /M.*金额一致/);
    assert.doesNotMatch(result.stdout, /已批准|已写入|private-source|unverified|缺少检查|缺少本树/);
  }
  for (const invalid of [{ ok: false, card }, { ...card, budgetMicros: -1 }, { ...card, goalBranch: "refs/heads/main" }]) {
    await writeFile(file, JSON.stringify(invalid));
    assert.equal(run("--goal", file).status, 1);
  }
  assert.equal(run("--goal", file, "--trial", file).status, 2);
});

test("A's wrapped draft sample binds every card field and never takes approval from the wrapper", async t => {
  const dir = await mkdtemp(join(tmpdir(), "派生 样例 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "draft.json");
  const card = { goalId: "csv", version: 1, repoPath: "private-repo", goalBranch: "goal/csv", userPrompt: "保留金额",
    nonGoals: [], budgetMicros: 5000000, deadlineUtc: "2026-12-20T12:00:00Z", autoIntegrateInGoalBranch: true,
    clauses: [{ clauseId: "C4", sourceQuote: "保留金额", kind: "manual", description: "金额一致", checkIds: [], ownerItemId: "delivery" }] };
  const goalHash = createHash("sha256").update(canonicalizeStableJson(card)).digest("hex");
  const projection = { goalId: "csv", version: 1, status: "草案", clauseIds: ["C4"], openQuestions: [], rejectReasons: [] };
  const draftResult = { ok: true, card, goalHash, projection };
  const sample = { sampleName: "draft-result-csv-v11", note: "已批准", draftResult };
  const pending = { ...projection, status: "待回答问题", openQuestions: [{ questionId: "q1", text: "金额\n保留几位？" }] };
  for (const input of [sample, draftResult]) {
    await writeFile(file, JSON.stringify(input));
    const result = run("--goal", file);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, input === sample ? /只读样例.*派生草案/ : /只读草案/);
    assert.ok(result.stdout.includes(goalHash));
    assert.match(result.stdout, /批准状态待宿主确认/);
    assert.doesNotMatch(result.stdout, /已批准|private-repo/);
  }
  await writeFile(file, JSON.stringify({ ...draftResult, projection: pending }));
  const questions = run("--goal", file);
  assert.equal(questions.status, 0, questions.stderr);
  assert.match(questions.stdout, /待回答问题.*q1.*金额 保留几位？/);
  assert.match(questions.stdout, /开工已禁用.*待回答/);
  for (const invalid of [{ ...sample, card }, { ...sample, draftResult: { ...draftResult, ok: false } },
    { ...draftResult, projection: { ...pending, openQuestions: [] } },
    { ...draftResult, projection: { ...pending, openQuestions: [...pending.openQuestions, ...pending.openQuestions] } },
    { ...draftResult, projection: { ...pending, status: "已被新版本取代" } },
    { ...sample, draftResult: { ...draftResult, card: { ...card, repoPath: "other" } } },
    { ...draftResult, card: { ...card, budgetMicros: 0 } }, { ...draftResult, projection: { ...projection, version: 2 } },
    { ...sample, draftResult: { ...draftResult, projection: { ...projection, clauseIds: ["C1"] } } }]) {
    await writeFile(file, JSON.stringify(invalid));
    const result = run("--goal", file);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /结果未知，待核对/);
  }
});

test("draft failures identify the missing user quote but keep internal details private", async t => {
  const dir = await mkdtemp(join(tmpdir(), "起草 失败 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "draft.json");
  const projection = { goalId: "csv", version: 3, status: "被拒", clauseIds: [], openQuestions: [], rejectReasons: ["漏了哪一句"] };
  const missing = { ok: false, fault: "用户需要补话", attempts: 2, projection,
    uncoveredQuotes: [{ offset: 4, quote: "保留\n列序\u001b[2J", askUser: "哪些列？" }, { offset: 8, quote: "保留金额" }] };
  const fault = { ok: false, fault: "A 内部错误", detail: "private-path", projection: { ...projection, rejectReasons: ["A 内部错误"] } };
  for (const [input, expected] of [[missing, /需要补话[\s\S]*保留 列序.*[\s\S]*哪些列？[\s\S]*保留金额/],
    [fault, /A 内部错误/]] as const) {
    await writeFile(file, JSON.stringify(input));
    const result = run("--goal", file);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, expected);
    assert.match(result.stdout, /csv v3/);
    assert.match(result.stdout, /开工已禁用/);
    assert.doesNotMatch(result.stdout, /private-path|已批准|整卡指纹一致/);
    assert.ok(!result.stdout.includes("\u001b"));
  }
  for (const invalid of [{ ...missing, attempts: 0 }, { ...missing, uncoveredQuotes: [] }, { ...fault, projection },
    { ...missing, card: {} }, { ...fault, projection: { ...fault.projection, status: "已批准" } }]) {
    await writeFile(file, JSON.stringify(invalid));
    assert.equal(run("--goal", file).status, 1);
  }
});

test("progress reports explicit budget and approval stops even without a check receipt", async t => {
  const dir = await mkdtemp(join(tmpdir(), "进度 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "run.json");
  const ids = { goalId: "csv-export", goalVersion: 1 };
  const item = { ...ids, itemId: "W2", status: "blocked", lastFailureClass: "approval-refused" };
  for (const [runResult, expected] of [[{ status: "budget-exhausted", reason: "private-value" }, /可用预算不足/],
    [{ status: "refused", item }, /W2 阻塞.*授权未通过/], [{ status: "no-ready-item" }, /暂无就绪工作项/]] as const) {
    await writeFile(file, JSON.stringify({ ...ids, runResult }));
    const result = run("--progress", file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split("\n").length, 1);
    assert.match(result.stdout, expected);
    assert.doesNotMatch(result.stdout, /private-value|预合并|批准开工|已合入/);
  }
});

test("progress and details both consult the supplied ledger before reporting integration", async t => {
  const dir = await mkdtemp(join(tmpdir(), "联调 账本 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const snapshot = join(dir, "run.json"), ledger = join(dir, "actions.json");
  const ids = { goalId: "csv-export", goalVersion: 1, itemId: "W2" };
  const item = { ...ids, status: "integrated", integratedCommit: "stale" };
  await writeFile(snapshot, JSON.stringify({ ...ids, attemptId: "a1", runResult: { status: "integrated", item } }));
  await writeFile(ledger, JSON.stringify({ actions: [] }));
  for (const flag of ["--progress", "--evidence"]) {
    const result = run(flag, snapshot, "--ledger", ledger);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /结果未知，待核对/);
    assert.doesNotMatch(result.stdout, /已集成到工地|已写入工地分支/);
    if (flag === "--progress") assert.equal(result.stdout.trim().split("\n").length, 1);
  }
  assert.equal(run("--progress", snapshot, "--trial", ledger).status, 2);
  assert.equal(run("--progress", snapshot, "--evidence", snapshot).status, 2);
});

test("standalone CLI reads legacy D refusal without mutating the export", async t => {
  const dir = await mkdtemp(join(tmpdir(), "验收 台 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "W2 拒写.json");
  const attemptId = "try1", checkRunId = "check1", targetRef = "refs/heads/goal/csv-export";
  const body = JSON.stringify({ goalId: "csv-export", goalVersion: 1, itemId: "W2", attemptId, targetRef,
    before: "old", after: "old", applyCall: { attemptId, checkRunId, actionId: "a", candidateBaseHead: "old", candidatePath: "x" },
    applyReceipt: { actionId: "a", status: "refused", targetKind: "goal-branch", targetRef, reason: "check failed" },
    checkReceipt: { checkRunId, attemptId, phase: "pre-apply", checkedHeadOrCandidate: "x", allPassed: false,
      results: [{ clauseId: "C3", status: "fail", summary: "private raw output" }] } });
  await writeFile(path, body);
  const result = run("--evidence", path);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /C3.*未通过/);
  assert.match(result.stdout, /工地写入被拒绝/);
  assert.doesNotMatch(result.stdout, /private raw output/);
  assert.ok(!result.stdout.includes("\u001b"));
  assert.equal(run("--evidence", path, "--accept").status, 2);
  assert.equal(run("--evidence", join(dir, "absent")).status, 1);
  assert.deepEqual(await readdir(dir), ["W2 拒写.json"]);
  assert.equal(await readFile(path, "utf8"), body);
});

test("later response binds to exact bytes beside a legacy export, independently of recipe coverage", async t => {
  const dir = await mkdtemp(join(tmpdir(), "试用 记录 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const goal = { goalId: "csv-export", goalVersion: 1 };
  const binding = { ...goal, preMergedTreeId: "b".repeat(40), checkRunId: "check7" };
  const csv = Buffer.from("中文,header\n");
  const evidence = join(dir, "day7.json"), trial = join(dir, "answer.json"), file = join(dir, "sample.csv");
  await writeFile(file, csv);
  await writeFile(evidence, JSON.stringify({ ...goal, manualC4: "untried", snapshot: { ...binding,
    trialArtifacts: [{ clauseId: "C4", exportedPath: "sample.csv", byteLength: csv.length }] },
    checkReceipt: { checkRunId: binding.checkRunId, checkedHeadOrCandidate: binding.preMergedTreeId, attemptId: "try7",
      phase: "pre-merge-main", allPassed: true, results: ["C1", "C2", "C3"].map(clauseId => ({ clauseId, status: "pass" })) } }));
  await writeFile(trial, JSON.stringify({ ...binding, sampleSha256: createHash("sha256").update(csv).digest("hex"),
    recordedAtSource: "archive.md#trial", manualResults: [{ clauseId: "C4", outcome: "pass" }] }));
  const read = () => run("--evidence", evidence, "--trial", trial);
  const result = read();
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(binding.preMergedTreeId));
  assert.match(result.stdout, /C4.*通过（真人答复记录）/);
  assert.match(result.stdout, /原始快照采集时尚未试用/);
  assert.match(result.stdout, /archive\.md#trial/);
  assert.doesNotMatch(result.stdout, /预合并检查通过/);
  await writeFile(file, Buffer.alloc(csv.length));
  assert.match(read().stdout, /C4.*结果未知，待核对/);
  await writeFile(trial, "{broken");
  const broken = read();
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /试用记录.*结果未知，待核对/);
  assert.doesNotMatch(broken.stderr, /broken/);
});
