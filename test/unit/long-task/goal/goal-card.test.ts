import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  assertGoalCard,
  validateClauseIdConvention,
  validateGoalCard,
  validateSchedulableCard,
} from "../../../../src/long-task/goal/goal-card.js";
import type { GoalCard } from "../../../../src/long-task/goal/goal-card.js";

type Envelope = { card: GoalCard };

const here = dirname(fileURLToPath(import.meta.url));
const card = (JSON.parse(
  readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", "goal-normal.json"), "utf8"),
) as Envelope).card;

function mutate(fn: (c: Record<string, unknown>) => void): Record<string, unknown> {
  const copy = structuredClone(card) as unknown as Record<string, unknown>;
  fn(copy);
  return copy;
}

function issuePaths(value: unknown): string[] {
  return validateGoalCard(value).map((i) => i.path);
}

function clausesOf(c: Record<string, unknown>): Record<string, unknown>[] {
  return c["clauses"] as Record<string, unknown>[];
}

test("正常样例通过全部校验", () => {
  assert.deepEqual(validateGoalCard(card), []);
  assert.equal(assertGoalCard(card), card);
  assert.deepEqual(validateClauseIdConvention(card), []);
});

test("贯通样例通过全部校验，且只含 C1 至 C4", () => {
  const shared = (JSON.parse(
    readFileSync(join(here, "..", "..", "..", "fixtures", "long-task", "goal", "goal-shared-c1c4.json"), "utf8"),
  ) as Envelope).card;
  assert.deepEqual(validateGoalCard(shared), []);
  assert.deepEqual(validateClauseIdConvention(shared), []);
  assert.deepEqual(
    shared.clauses.map((c) => c.clauseId),
    ["C1", "C2", "C3", "C4"],
  );
});

test("删除任一字段被拒，且报出具体路径", () => {
  const broken = mutate((c) => {
    delete c["repoPath"];
  });
  assert.ok(issuePaths(broken).includes("$.repoPath"));
});

test("kind 填 new/keep/manual 之外的值被拒", () => {
  const broken = mutate((c) => {
    clausesOf(c)[0]!["kind"] = "maybe";
  });
  assert.ok(issuePaths(broken).includes("clauses[0].kind"));
});

test("clauseId 重复被拒", () => {
  const broken = mutate((c) => {
    const clauses = clausesOf(c);
    clauses[1]!["clauseId"] = clauses[0]!["clauseId"];
  });
  const issues = validateGoalCard(broken);
  assert.ok(issues.some((i) => i.path === "$.clauses" && i.message.includes("重复")));
});

test("budgetMicros 填小数被拒", () => {
  const broken = mutate((c) => {
    c["budgetMicros"] = 8000.5;
  });
  assert.ok(issuePaths(broken).includes("$.budgetMicros"));
});

test("manual 条款绑定 checkId 被拒", () => {
  const broken = mutate((c) => {
    const manual = clausesOf(c).find((x) => x["kind"] === "manual");
    assert.ok(manual);
    manual["checkId"] = "check-encoding";
  });
  assert.deepEqual(issuePaths(broken), ["clauses[3].checkId"]);
});

test("manual 条款的 checkIds 非空被拒", () => {
  const broken = mutate((c) => {
    const manual = clausesOf(c).find((x) => x["kind"] === "manual");
    assert.ok(manual);
    manual["checkIds"] = ["check-encoding"];
  });
  assert.deepEqual(issuePaths(broken), ["clauses[3].checkIds"]);
});

test("缺 checkIds 被拒，且报出具体路径", () => {
  const broken = mutate((c) => {
    delete clausesOf(c)[0]!["checkIds"];
  });
  assert.ok(issuePaths(broken).includes("clauses[0].checkIds"));
});

test("checkIds 元素为空字符串被拒", () => {
  const broken = mutate((c) => {
    clausesOf(c)[0]!["checkIds"] = ["  "];
  });
  assert.ok(issuePaths(broken).includes("clauses[0].checkIds"));
});

test("checkIds 里配方 ID 重复被拒", () => {
  const broken = mutate((c) => {
    clausesOf(c)[0]!["checkIds"] = ["check-c1-header", "check-c1-header"];
  });
  assert.ok(issuePaths(broken).includes("clauses[0].checkIds"));
});

test("checkId 不在 checkIds 里被拒", () => {
  const broken = mutate((c) => {
    const clause = clausesOf(c)[0]!;
    clause["checkIds"] = ["check-c1-header"];
    clause["checkId"] = "check-c2-empty";
  });
  assert.ok(issuePaths(broken).includes("clauses[0].checkId"));
});

test("A 产出的卡不写可选投影 checkId", () => {
  assert.ok(card.clauses.every((c) => !("checkId" in c)));
});

test("写了与 checkIds 一致的可选投影 checkId 仍通过（契约允许它存在）", () => {
  const withProjection = mutate((c) => {
    const clause = clausesOf(c)[0]!;
    clause["checkIds"] = ["check-c1-header"];
    clause["checkId"] = "check-c1-header";
  });
  assert.deepEqual(issuePaths(withProjection), []);
});

test("可选投影 checkId 写成空字符串被拒", () => {
  const broken = mutate((c) => {
    clausesOf(c)[0]!["checkId"] = "   ";
  });
  assert.ok(issuePaths(broken).includes("clauses[0].checkId"));
});

test("交付前检查：非 manual 条款没绑配方即不可交付，绑齐后放行", () => {
  const issues = validateSchedulableCard(card);
  assert.equal(issues.length, 4);
  assert.ok(issues.every((i) => i.path.endsWith(".checkIds")));

  const bound = card.clauses.map((c) => (c.kind === "manual" ? c : { ...c, checkIds: ["check-x"] }));
  assert.deepEqual(validateSchedulableCard({ ...card, clauses: bound }), []);
});

test("增加契约外字段被拒（锁死契约不接受增补）", () => {
  const broken = mutate((c) => {
    c["approvedBy"] = "u-1042";
  });
  assert.ok(issuePaths(broken).includes("$.approvedBy"));
});

test("deadlineUtc 不是可解析时间被拒", () => {
  const broken = mutate((c) => {
    c["deadlineUtc"] = "下周五之前";
  });
  assert.ok(issuePaths(broken).includes("$.deadlineUtc"));
});

test("条款编号不符合 C1、C2 约定时单独报出", () => {
  const broken = mutate((c) => {
    clausesOf(c)[2]!["clauseId"] = "clause-3";
  }) as unknown as GoalCard;
  const issues = validateClauseIdConvention(broken);
  assert.equal(issues.length, 1);
  assert.ok(issues[0]!.message.includes("clause-3"));
});
