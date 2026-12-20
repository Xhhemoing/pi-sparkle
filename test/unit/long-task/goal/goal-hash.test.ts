/**
 * 指纹口径的可执行断言。规范化算法本身不改，这里只把既定口径钉住：
 * 键序无关、null 与省略不同、数组顺序影响指纹，以及边界输入一律抛错（2026-12-08 收紧，对齐仓库实现）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { computeGoalHash } from "../../../../src/long-task/goal/goal-hash.js";
import { canonicalizeStableJson } from "../../../../src/domain/canonical-json.js";
import { DomainValidationError } from "../../../../src/domain/errors.js";

const clause = (extra: Record<string, unknown>): Record<string, unknown> => ({
  clauseId: "C1",
  sourceQuote: "给订单 CSV 导出加上中英文表头",
  kind: "new",
  description: "有数据时首行输出指定表头。",
  ownerItemId: "W1",
  ...extra
});

test("口径一：键序不同，指纹相同", () => {
  assert.equal(computeGoalHash({ a: 1, b: 2 }), computeGoalHash({ b: 2, a: 1 }));
});

test("口径二：含 undefined 的输入抛错，不再等同缺键", () => {
  assert.throws(() => canonicalizeStableJson({ a: 1, b: undefined }), DomainValidationError);
  assert.throws(() => computeGoalHash({ a: 1, b: undefined }), /non-JSON undefined value/);
  assert.equal(canonicalizeStableJson({ a: 1 }), '{"a":1}');
});

test("口径三：checkId 写 null 与省略 checkId 指纹不同", () => {
  const withNull = clause({ checkId: null });
  const omitted = clause({});
  assert.notEqual(computeGoalHash(withNull), computeGoalHash(omitted));
  assert.ok(canonicalizeStableJson(withNull).includes('"checkId":null'));
  assert.ok(!canonicalizeStableJson(omitted).includes("checkId"));
});

test("口径四：checkIds 数组顺序变化会改变指纹", () => {
  assert.notEqual(
    computeGoalHash(clause({ checkIds: ["check-c3-keep-columns", "check-c3-keep-hidden"] })),
    computeGoalHash(clause({ checkIds: ["check-c3-keep-hidden", "check-c3-keep-columns"] })),
  );
});

test("边界：非有限数抛错", () => {
  assert.throws(() => canonicalizeStableJson({ a: Number.NaN }), /must be a finite number/);
  assert.throws(() => canonicalizeStableJson({ a: Number.POSITIVE_INFINITY }), /must be a finite number/);
});

test("边界：孤立代理字符抛错，成对代理正常", () => {
  assert.throws(() => canonicalizeStableJson({ a: "\ud800" }), /unpaired Unicode surrogate/);
  assert.equal(canonicalizeStableJson({ a: "😀" }), '{"a":"😀"}');
});

test("边界：稀疏数组抛错", () => {
  const sparse = [1, 2, 3];
  delete sparse[1];
  assert.throws(() => canonicalizeStableJson(sparse), /sparse array slot/);
});

test("边界：循环引用抛错", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic["self"] = cyclic;
  assert.throws(() => canonicalizeStableJson(cyclic), /contains a cycle/);
});

test("边界：非纯对象、符号键、访问器属性抛错", () => {
  assert.throws(() => canonicalizeStableJson(new Date(0)), /must be a plain object/);
  assert.throws(() => canonicalizeStableJson({ [Symbol("k")]: 1 }), /symbol-keyed property/);
  assert.throws(
    () => canonicalizeStableJson(Object.defineProperty({}, "a", { get: () => 1, enumerable: true })),
    /accessor property/,
  );
});

test("合法数据：输出无空白、键按字典序、数组保序", () => {
  assert.equal(canonicalizeStableJson({ b: 1, a: [3, 1, 2] }), '{"a":[3,1,2],"b":1}');
});
