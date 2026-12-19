import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deliveryCommand } from "../../../src/long-task/cli/index.js";

function history() {
  const previousHead = "a".repeat(40), newHead = "b".repeat(40), tree = "c".repeat(40);
  const targetRef = "refs/heads/goal/csv-export", itemId = "header";
  const git = { previousHead, newHead, tree, targetRef, targetKind: "goal-branch" };
  const request = { goal: "csv-export", version: 1, key: `csv-export:v1:try:candidate-apply:goal/csv-export:${newHead}` };
  const action = { action_id: "b-apply", attempt_id: "try", target_ref: targetRef, new_head: newHead, status: "applied" };
  const checks = ["C1", "C3"].map(clause => ({ clause, checkId: `check-${clause}`, checkActionId: `act-${clause}`, exitCode: 0 }));
  const checkpoint = { ...git, checks, candidateActionId: "write", cliApplyId: "cli-apply" };
  const dispatch = { item_id: itemId, attempt_id: "try", base_head: previousHead, idempotency_key: "dispatch-key" };
  const row = { ...action, item_id: itemId, goal_id: request.goal, kind: "candidate-apply", previous_head: previousHead,
    target_kind: "goal-branch", idempotency_key: request.key, checkpoint };
  const snapshot = { goal: { goal_id: request.goal, version: 1, goal_branch: "goal/csv-export", status: "running" },
    work_items: [{ goal_id: request.goal, goal_version: 1, item_id: itemId, status: "integrated", clause_ids: ["C1", "C3"] }],
    attempts: [{ ...dispatch, goal_id: request.goal, candidate_path: "private-path" }], actions: [row] };
  const handoff = { ...git, candidateActionId: "write", applyActionId: "cli-apply", idempotencyKey: `csv-export:1:${tree}:candidate-apply` };
  const review = { queueId: request.goal, itemId, actionId: "write", baseRevision: previousHead, historicalOnly: true,
    historicalAccepted: true, candidatePath: "private-path", runId: "run" };
  const record = (kind: string, actionId: string, input: object, result: object) => ({ kind, actionId, state: "completed",
    inputCanonicalJson: JSON.stringify({ itemId, ...input }), resultCanonicalJson: JSON.stringify(result) });
  const status = { queueId: request.goal, actions: [
    record("candidate-write", "write", { queueId: request.goal, sourceRevision: previousHead, sourceRepo: "repo" },
      { itemId, sourceRevision: previousHead, accepted: true, runId: "run", candidatePath: "private-path" }),
    ...checks.map(c => record("candidate-check", c.checkActionId, { cwd: "private-path", sourceRepo: "repo" },
      { checkId: c.checkId, exitCode: 0, ok: true })),
    { ...record("candidate-apply", "cli-apply", git, git), idempotencyKey: handoff.idempotencyKey }
  ] };
  return { "b-snapshot": snapshot, "lookup-request": request, "lookup-after": { action, display: "untrusted text" },
    "lookup-before": { action: { ...action, status: "prepared" } }, dispatch, status, review, handoff };
}

test("history follows the selected lookup without promoting prepared from the later snapshot", async t => {
  const dir = await mkdtemp(join(tmpdir(), "B 查回 "));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const save = (name: string, data: unknown) => writeFile(join(dir, `${name}.json`), JSON.stringify(data));
  const files = history();
  await Promise.all(Object.entries(files).map(([name, data]) => save(name, data)));
  const read = async (stage: string, ...args: string[]) => {
    let text = "";
    const capture = (line: string) => { text += line; };
    const code = await deliveryCommand(["--history", join(dir, `lookup-${stage}.json`), ...args], { stdout: capture, stderr: capture });
    return { text, code };
  };
  const before = await read("before");
  assert.equal(before.code, 0);
  assert.match(before.text, /结果未知，待核对/);
  assert.doesNotMatch(before.text, /已写入|已集成|已合入|private-path|untrusted text/);
  const after = await read("after");
  assert.equal(after.code, 0);
  assert.match(after.text, /已写入工地分支（离线演练）/);
  assert.match(after.text, /C3.*check-C3/);
  assert.match(after.text, /b-apply.*cli-apply/);
  assert.doesNotMatch(after.text, /已合入|预合并检查通过|private-path|untrusted text/);
  assert.equal((await read("after", "--trial", "other.json")).code, 2);
  for (const [name, body] of Object.entries(files)) {
    assert.equal(await readFile(join(dir, `${name}.json`), "utf8"), JSON.stringify(body));
  }
  for (const change of [
    { ...files["lookup-request"], version: 2 }, { ...files["lookup-request"], key: "other" }
  ]) {
    await save("lookup-request", change);
    assert.match((await read("after")).text, /结果未知，待核对/);
  }
  await save("lookup-request", files["lookup-request"]);
  const actions = files.status.actions;
  for (const altered of [actions.slice(1), [...actions, actions[1]], actions.map((row, i) =>
    i === 1 ? { ...row, resultCanonicalJson: "{" } : row)]) {
    await save("status", { ...files.status, actions: altered });
    assert.match((await read("after")).text, /结果未知，待核对/);
  }
  await save("status", files.status);
  const snapshot = files["b-snapshot"];
  for (const [name, changed] of [
    ["b-snapshot", { ...snapshot, actions: [...snapshot.actions, ...snapshot.actions] }],
    ["lookup-after", { action: { ...files["lookup-after"].action, attempt_id: "different" } }],
    ["lookup-after", { action: { ...files["lookup-after"].action, new_head: "f".repeat(40) } }],
    ["dispatch", { ...files.dispatch, idempotency_key: "different" }],
    ["review", { ...files.review, candidatePath: "foreign" }],
    ["b-snapshot", { ...snapshot, work_items: [{ ...snapshot.work_items[0], clause_ids: ["C1"] }] }],
    ["b-snapshot", { ...snapshot, attempts: [{ ...snapshot.attempts[0], candidate_path: "different" }] }]
  ] as const) {
    await save(name, changed);
    const conflict = (await read("after")).text;
    assert.match(conflict, /结果未知，待核对/, name);
    assert.doesNotMatch(conflict, /已写入|候选检查通过/);
    await save(name, files[name]);
  }
  await save("handoff", { ...files.handoff, targetRef: "refs/heads/main" });
  assert.match((await read("after")).text, /结果未知，待核对/);
  await rm(join(dir, "status.json"));
  assert.equal((await read("after")).code, 1);
});
