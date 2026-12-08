/**
 * 内容指纹 goalHash。
 *
 * 口径（已对外交付，见交付报告「模块 E · 交付内容」第 4 项）：
 *   - 由 A 在每次生成或改版时自动重算；
 *   - E 原样显示、原样回传，A 收到批准时自己再算一遍比对；
 *   - 不进 GoalCard（锁死契约里没有它的位置），存宿主侧 ApprovalRecord。
 *
 * 规范化用仓库自己的 `canonicalizeStableJson`（`src/domain/canonical-json.ts`），
 * 不再带本地替身。边界输入（含 `undefined`、非有限数、孤立代理、稀疏数组、循环引用、
 * 访问器属性、符号键、不可枚举属性、非纯对象/非纯数组）由它抛 `DomainValidationError`。
 */

import { createHash } from "node:crypto";

import { canonicalizeStableJson } from "../../domain/canonical-json.js";

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 对整张卡片算指纹。任何字段改动都会改变它——这正是「版本作废」的判定依据。 */
export function computeGoalHash(card: unknown): string {
  return sha256Hex(canonicalizeStableJson(card));
}

/** 展示用短形态，如 9f3a…c1（E 可截断显示，但回传时必须原样）。 */
export function shortHash(hash: string, head = 4, tail = 2): string {
  if (hash.length <= head + tail) return hash;
  return `${hash.slice(0, head)}…${hash.slice(-tail)}`;
}
