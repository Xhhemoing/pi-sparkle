/**
 * 送审稿里的三个 JSON 实例必须是真的：本文件把文档中的实例逐个喂给同一套校验。
 * 文档改动而实例未同步时，这里会红。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { assertGoalCard, validateClauseIdConvention } from "../../../../src/long-task/goal/goal-card.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";
import { assertNoUnapprovedNonGoalsInCard, validateGoalDraft } from "../../../../src/long-task/goal/goal-draft.js";
import type { GoalDraft } from "../../../../src/long-task/goal/goal-draft.js";
import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { decideApproval } from "../../../../src/long-task/goal/goal-approval.js";
import type { ApprovalRecord } from "../../../../src/long-task/goal/goal-approval.js";

const here = dirname(fileURLToPath(import.meta.url));
const load = (name: string): unknown =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", "format", `${name}.json`), "utf8"));

test("实例一：GoalCard 通过锁死契约校验与编号约定", () => {
  const card = assertGoalCard(load("goal-card"));
  assert.deepEqual(validateClauseIdConvention(card), []);
  assert.equal(card.clauses.length, 5);
});

test("实例二：GoalDraft 合法，且未批准的非目标不在卡片里", () => {
  const raw = load("goal-draft");
  assert.deepEqual(validateGoalDraft(raw), []);
  const draft = raw as GoalDraft;
  assertNoUnapprovedNonGoalsInCard(draft);
  assert.equal(draft.nonGoalProposals.filter((p) => p.origin === "ai-proposed-unapproved").length, 1);
  assert.equal(draft.card.nonGoals.includes("不做云端同步"), false);
});

test("实例二的反例：未批准的提议混进非目标即抛错", () => {
  const draft = structuredClone(load("goal-draft")) as GoalDraft;
  draft.card.nonGoals.push("不做云端同步");
  assert.throws(() => assertNoUnapprovedNonGoalsInCard(draft), /未批准的 AI 提议/);
});

test("实例三：ApprovalRecord 恰好六项字段，指纹与卡片一致，可信入口接受", () => {
  const record = load("approval-record") as ApprovalRecord;
  assert.deepEqual(
    Object.keys(record).sort(),
    ["approvedAtUtc", "approverId", "entryPointId", "goalHash", "goalId", "version"],
  );

  const card = load("goal-card") as GoalCard;
  const hash = computeGoalHash(card);
  assert.equal(record.goalHash, hash);
  assert.equal(record.goalId, card.goalId);
  assert.equal(record.version, card.version);

  const d = decideApproval({
    source: "trusted-host-ui",
    record,
    expected: { goalId: card.goalId, version: card.version, goalHash: hash },
  });
  assert.equal(d.accepted, true);
});
