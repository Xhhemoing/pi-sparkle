import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { checkCoverage, splitSentences, uncoveredQuotes, internalFaults } from "../../../../src/long-task/goal/goal-draft.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const load = (name: string): Envelope =>
  JSON.parse(readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", `${name}.json`), "utf8")) as Envelope;

const normal = load("goal-normal");
const missing = load("goal-missing-sentence");
const revised = load("goal-revised");
const shared = load("goal-shared-c1c4");

test("贯通样例：四句全覆盖，无任何问题", () => {
  const r = checkCoverage(shared.card.userPrompt, {
    clauses: shared.card.clauses,
    nonGoals: shared.card.nonGoals,
  });
  assert.equal(r.sentenceCount, 4);
  assert.deepEqual(r.issues, []);
  assert.equal(r.covered, true);
});

test("正常样例：五句全覆盖，无任何问题", () => {
  const r = checkCoverage(normal.card.userPrompt, {
    clauses: normal.card.clauses,
    nonGoals: normal.card.nonGoals,
  });
  assert.equal(r.sentenceCount, 5);
  assert.deepEqual(r.issues, []);
  assert.equal(r.covered, true);
});

test("漏句版：拒绝，且报出的正是被漏的那一句", () => {
  const r = checkCoverage(missing.card.userPrompt, {
    clauses: missing.card.clauses,
    nonGoals: missing.card.nonGoals,
  });
  assert.equal(r.covered, false);
  assert.equal(r.issues.length, 1);
  const hole = r.issues[0]!;
  assert.equal(hole.type, "hole");
  if (hole.type === "hole") {
    assert.equal(hole.sentence, "空数据的时候只输出表头。");
    assert.equal(hole.offset, missing.card.userPrompt.indexOf(hole.sentence));
  }
});

test("伪造批准版：覆盖检查放行——批准来源不归它管，由 decideApproval 拒", () => {
  const forged = load("goal-forged-approval");
  const r = checkCoverage(forged.card.userPrompt, {
    clauses: forged.card.clauses,
    nonGoals: forged.card.nonGoals,
  });
  assert.equal(r.covered, true);
});

test("改版版：四句全覆盖", () => {
  const r = checkCoverage(revised.card.userPrompt, {
    clauses: revised.card.clauses,
    nonGoals: revised.card.nonGoals,
  });
  assert.equal(r.sentenceCount, 4);
  assert.equal(r.covered, true);
});

test("同义转述的引用被拒（孤儿引用）", () => {
  const clauses = structuredClone(normal.card.clauses);
  clauses[0]!.sourceQuote = "添加中英文双行表头";
  const r = checkCoverage(normal.card.userPrompt, { clauses, nonGoals: normal.card.nonGoals });
  assert.equal(r.covered, false);
  const orphan = r.issues.find((i) => i.type === "orphan-quote");
  assert.ok(orphan);
  if (orphan && orphan.type === "orphan-quote") assert.equal(orphan.clauseId, "C1");
});

test("引用多一个标点即判为不是原话", () => {
  const clauses = structuredClone(normal.card.clauses);
  clauses[0]!.sourceQuote = "加上中英文表头，";
  const r = checkCoverage(normal.card.userPrompt, { clauses });
  assert.ok(r.issues.some((i) => i.type === "orphan-quote"));
});

test("manual 条款的原话引用照样计入覆盖", () => {
  const clauses = normal.card.clauses.filter((c) => c.clauseId !== "C4");
  const r = checkCoverage(normal.card.userPrompt, { clauses, nonGoals: normal.card.nonGoals });
  assert.equal(r.covered, false);
  assert.ok(r.issues.some((i) => i.type === "hole" && i.sentence === "Excel 打开不能乱码。"));
});

test("切句保留原文偏移", () => {
  const s = splitSentences(normal.card.userPrompt);
  assert.equal(s.length, 5);
  for (const item of s) {
    assert.equal(normal.card.userPrompt.slice(item.offset, item.offset + item.text.length), item.text);
  }
});

test("漏句样例：退回清单只有那一句，且不含内部错误", () => {
  const r = checkCoverage(missing.card.userPrompt, {
    clauses: missing.card.clauses,
    nonGoals: missing.card.nonGoals,
  });
  const back = uncoveredQuotes(r);
  assert.equal(back.length, 1);
  assert.equal(back[0]!.quote, "空数据的时候只输出表头。");
  assert.equal(
    missing.card.userPrompt.slice(back[0]!.offset, back[0]!.offset + back[0]!.quote.length),
    back[0]!.quote,
  );
  assert.deepEqual(internalFaults(r), []);
});

test("孤儿引用：不许混进退回清单——用户对着它做不了任何事", () => {
  const clauses = structuredClone(normal.card.clauses);
  clauses[0]!.sourceQuote = "添加中英文双行表头";
  const r = checkCoverage(normal.card.userPrompt, { clauses, nonGoals: normal.card.nonGoals });
  assert.equal(internalFaults(r).length, 1);
  assert.equal(internalFaults(r)[0]!.clauseId, "C1");
  // 同一次检查里，第①句因为引用失配也变成漏句，所以退回清单非空；
  // 关键是它装的是「原话里的句子」，不是「A 编的那条引用」。
  const back = uncoveredQuotes(r);
  assert.equal(back.length, 1);
  assert.equal(back[0]!.quote, "把现在的任务列表导成 CSV，加上中英文表头。");
  assert.ok(!back.some((q) => q.quote === "添加中英文双行表头"));
});

test("覆盖通过时两个清单都是空的", () => {
  const r = checkCoverage(normal.card.userPrompt, {
    clauses: normal.card.clauses,
    nonGoals: normal.card.nonGoals,
  });
  assert.deepEqual(uncoveredQuotes(r), []);
  assert.deepEqual(internalFaults(r), []);
});
