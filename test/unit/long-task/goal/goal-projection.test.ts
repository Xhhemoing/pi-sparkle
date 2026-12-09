import test from "node:test";
import assert from "node:assert/strict";

import { GOAL_STATUSES, REJECT_REASONS, projectGoal, questionIdOf } from "../../../../src/long-task/goal/goal-projection.js";
import type { GoalStatus, RejectReason } from "../../../../src/long-task/goal/goal-projection.js";

const base = {
  goalId: "csv-export",
  version: 1,
  clauseIds: ["C1", "C2", "C3", "C4", "C5"],
};

test("正常投影：字段原样带出，顺序稳定", () => {
  const p = projectGoal({ ...base, status: "草案", openQuestions: ["导出要不要带筛选条件？"] });
  assert.equal(p.status, "草案");
  assert.deepEqual(p.clauseIds, base.clauseIds);
  assert.deepEqual(p.openQuestions, [
    { questionId: questionIdOf("导出要不要带筛选条件？"), text: "导出要不要带筛选条件？" },
  ]);
  assert.deepEqual(p.rejectReasons, []);
});

test("问题编号由正文决定：正文不变编号不变，正文改了编号就变", () => {
  const idOfOnlyQuestion = (text: string) => {
    const qs = projectGoal({ ...base, status: "待回答问题", openQuestions: [text] }).openQuestions;
    const first = qs[0];
    if (first === undefined) throw new Error("问题清单为空");
    return first.questionId;
  };
  assert.equal(idOfOnlyQuestion("导出要不要带筛选条件？"), idOfOnlyQuestion("导出要不要带筛选条件？ "));
  assert.notEqual(idOfOnlyQuestion("导出要不要带筛选条件？"), idOfOnlyQuestion("导出要不要带表头选项？"));
});

test("问题调换顺序，各自编号不变", () => {
  const one = "导出要不要带筛选条件？";
  const two = "表头用中文还是英文？";
  const p = projectGoal({ ...base, status: "待回答问题", openQuestions: [one, two] });
  const q = projectGoal({ ...base, status: "待回答问题", openQuestions: [two, one] });
  const idOf = (proj: typeof p, text: string) =>
    proj.openQuestions.find((x) => x.text === text)?.questionId;
  assert.equal(idOf(p, one), idOf(q, one));
  assert.equal(idOf(p, two), idOf(q, two));
});

test("同一问题重复出现只留一条", () => {
  const p = projectGoal({
    ...base,
    status: "待回答问题",
    openQuestions: ["导出要不要带筛选条件？", "导出要不要带筛选条件？"],
  });
  assert.equal(p.openQuestions.length, 1);
});

test("空白问题正文即抛错", () => {
  assert.throws(
    () => projectGoal({ ...base, status: "待回答问题", openQuestions: ["  "] }),
    /不能为空/,
  );
});

test("状态越界即抛错", () => {
  assert.throws(
    () => projectGoal({ ...base, status: "ready" as GoalStatus }),
    /未知状态/,
  );
});

test("原因码越界即抛错", () => {
  assert.throws(
    () => projectGoal({ ...base, status: "被拒", rejectReasons: ["不知道" as RejectReason] }),
    /未知原因码/,
  );
});

test("被拒却无原因码即抛错", () => {
  assert.throws(() => projectGoal({ ...base, status: "被拒" }), /至少给出一个原因码/);
});

test("状态与原因码的取值恰好等于已对外交付的清单", () => {
  assert.deepEqual([...GOAL_STATUSES], ["草案", "待回答问题", "已批准", "已被新版本取代", "被拒"]);
  assert.deepEqual(
    [...REJECT_REASONS],
    ["漏了哪一句", "来源不可信", "指纹不匹配", "还有待问问题", "条款没人负责", "预算冲突", "A 内部错误"],
  );
});

test("投影输出不得出现任何蓝图枚举", () => {
  const json = JSON.stringify(projectGoal({ ...base, status: "已批准" }));
  assert.equal(json.includes("ready"), false);
  assert.equal(json.includes("integrated"), false);
  assert.equal(json.includes("ready-for-review"), false);
  assert.equal(json.includes("accepted"), false);
});
