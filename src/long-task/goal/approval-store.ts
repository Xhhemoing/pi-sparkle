/**
 * 批准存放层：卡、批准记录、退役编号、草案与改版历史都落在一个 JSON 文件里。
 *
 * 依据总负责人裁定 3：这些数据统一存宿主侧本地运行目录；同 `(goalId, version)` 只保留一条记录，
 * 一次写入后不可改；`ApprovalLookupPort` 由 A 实现，读取走本文件。
 *
 * 边界：目录由调用方注入（本文件不拼宿主状态根，注入方式待宿主确认），
 * 文件名固定为 `goal-approvals.json`，互斥靠 `goal-approvals.lock`。
 * 写入一律经 `canonicalizeStableJson` 再落盘，读回的数据先过结构校验，坏数据抛错而不是读成空。
 */

import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { ApprovalRecord } from "./goal-approval.js";
import type { GoalCard } from "./goal-card.js";
import { validateGoalCard } from "./goal-card.js";
import { canonicalizeStableJson } from "../../domain/canonical-json.js";
import { writeFileAtomic } from "../../persist/atomic-file.js";
import type { FileLockOptions } from "../../persist/file-lock.js";
import { withExclusiveFileLock } from "../../persist/file-lock.js";

const STATE_FILE = "goal-approvals.json";
const LOCK_FILE = "goal-approvals.lock";
const FILE_MODE = 0o600;
const STATE_KEYS = ["cards", "records", "retired", "drafts", "history"] as const;
const RECORD_FIELDS = [
  "goalId",
  "version",
  "goalHash",
  "entryPointId",
  "approvedAtUtc",
  "approverId",
] as const;

export function approvalKey(goalId: string, version: number): string {
  return `${goalId}@${version}`;
}

export type ApprovalState = {
  cards: Record<string, GoalCard>;
  records: Record<string, ApprovalRecord>;
  retired: Record<string, string[]>;
  drafts: Record<string, unknown>;
  history: Record<string, unknown>;
};

export function emptyApprovalState(): ApprovalState {
  return { cards: {}, records: {}, retired: {}, drafts: {}, history: {} };
}

function errorCode(error: unknown): unknown {
  return error !== null && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`存放层字段 ${label} 必须是对象`);
  return value;
}

function requireApprovalRecord(value: unknown, key: string): ApprovalRecord {
  const record = requireRecord(value, `records.${key}`);
  for (const field of Object.keys(record)) {
    if (!(RECORD_FIELDS as readonly string[]).includes(field)) {
      throw new Error(`批准记录 ${key} 含未知字段 ${field}`);
    }
  }
  for (const field of RECORD_FIELDS) {
    if (!(field in record)) throw new Error(`批准记录 ${key} 缺字段 ${field}`);
  }
  if (!isNonEmptyString(record["goalId"])) throw new Error(`批准记录 ${key}.goalId 必须是非空字符串`);
  if (typeof record["version"] !== "number" || !Number.isInteger(record["version"]) || record["version"] < 1) {
    throw new Error(`批准记录 ${key}.version 必须是正整数`);
  }
  for (const field of ["goalHash", "entryPointId", "approvedAtUtc", "approverId"] as const) {
    if (!isNonEmptyString(record[field])) {
      throw new Error(`批准记录 ${key}.${field} 必须是非空字符串`);
    }
  }
  if (approvalKey(record["goalId"], record["version"]) !== key) {
    throw new Error(`批准记录 ${key} 与自身 goalId@version 不一致`);
  }
  return record as unknown as ApprovalRecord;
}

function requireStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`存放层字段 ${label} 必须是字符串数组`);
  for (const item of value) {
    if (typeof item !== "string") throw new Error(`存放层字段 ${label} 含非字符串项`);
  }
  return [...(value as string[])];
}

/** 读到的数据一律过这里；坏数据抛错，绝不退化成空状态。 */
export function validateApprovalState(value: unknown): ApprovalState {
  const raw = requireRecord(value, "$");
  for (const key of Object.keys(raw)) {
    if (!(STATE_KEYS as readonly string[]).includes(key)) {
      throw new Error(`存放层出现未知字段 ${key}`);
    }
  }
  const state = emptyApprovalState();
  for (const key of STATE_KEYS) {
    if (!(key in raw)) throw new Error(`存放层缺字段 ${key}`);
  }

  for (const [key, stored] of Object.entries(requireRecord(raw["cards"], "cards"))) {
    const issues = validateGoalCard(stored);
    if (issues.length > 0) {
      const first = issues[0];
      throw new Error(`存放的卡 ${key} 不合法：${first?.path ?? ""} ${first?.message ?? ""}`.trim());
    }
    const card = stored as GoalCard;
    if (approvalKey(card.goalId, card.version) !== key) {
      throw new Error(`存放的卡 ${key} 与自身 goalId@version 不一致`);
    }
    state.cards[key] = card;
  }
  for (const [key, record] of Object.entries(requireRecord(raw["records"], "records"))) {
    state.records[key] = requireApprovalRecord(record, key);
  }
  for (const [key, ids] of Object.entries(requireRecord(raw["retired"], "retired"))) {
    state.retired[key] = requireStringArray(ids, `retired.${key}`);
  }
  for (const [key, draft] of Object.entries(requireRecord(raw["drafts"], "drafts"))) {
    if (!isPlainObject(draft)) throw new Error(`草案 ${key} 必须是对象`);
    state.drafts[key] = draft;
  }
  for (const [key, entries] of Object.entries(requireRecord(raw["history"], "history"))) {
    if (!Array.isArray(entries)) throw new Error(`改版历史 ${key} 必须是数组`);
    state.history[key] = entries;
  }
  return state;
}

export type ApprovalStoreOptions = {
  lockTimeoutMs?: number;
};

export type ApprovalStateChange<R> = {
  state: ApprovalState;
  result: R;
  changed: boolean;
};

export type ApprovalStore = {
  /** 只读：拿锁后读当前状态；文件不存在时返回空状态。 */
  read(): Promise<ApprovalState>;
  /** 读改写一次完成；`changed: false` 时不写盘。 */
  update<R>(change: (state: ApprovalState) => ApprovalStateChange<R>): Promise<R>;
  /** 写入一条批准记录；同键已存在且字节相同则不写盘并返回既有记录。 */
  writeApproval(
    card: GoalCard,
    record: ApprovalRecord,
  ): Promise<{ record: ApprovalRecord; created: boolean }>;
  /** 退役编号只增不减、重复不叠加；返回合并后的完整列表。 */
  appendRetiredIds(goalId: string, ids: readonly string[]): Promise<readonly string[]>;
};

export function createApprovalStore(directory: string, options: ApprovalStoreOptions = {}): ApprovalStore {
  if (!isNonEmptyString(directory)) throw new Error("存放目录必须是非空字符串");
  const root = resolve(directory);
  const statePath = join(root, STATE_FILE);
  const lockPath = join(root, LOCK_FILE);
  const lockOptions: FileLockOptions =
    options.lockTimeoutMs === undefined ? {} : { timeoutMs: options.lockTimeoutMs };

  function locked<R>(operation: () => Promise<R>): Promise<R> {
    return withExclusiveFileLock(lockPath, operation, lockOptions);
  }

  async function load(): Promise<ApprovalState> {
    let text: string;
    try {
      text = await readFile(statePath, "utf8");
    } catch (error: unknown) {
      if (errorCode(error) === "ENOENT") return emptyApprovalState();
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`存放层不是合法 JSON：${statePath}`);
    }
    return validateApprovalState(parsed);
  }

  async function publish(state: ApprovalState): Promise<void> {
    const bytes = canonicalizeStableJson(validateApprovalState(state));
    await writeFileAtomic(statePath, bytes, { mode: FILE_MODE });
  }

  return {
    read: () => locked(load),

    update: (change) =>
      locked(async () => {
        const current = await load();
        const next = change(current);
        if (next.changed) await publish(next.state);
        return next.result;
      }),

    writeApproval: (card, record) =>
      locked(async () => {
        const key = approvalKey(card.goalId, card.version);
        if (record.goalId !== card.goalId || record.version !== card.version) {
          throw new Error(
            `批准记录与卡不同键：${key} ← ${approvalKey(record.goalId, record.version)}`,
          );
        }
        const current = await load();
        const existingRecord = current.records[key];
        if (existingRecord !== undefined) {
          if (canonicalizeStableJson(existingRecord) !== canonicalizeStableJson(record)) {
            throw new Error(`批准记录一次写入不可改：${key}`);
          }
          return { record: existingRecord, created: false };
        }
        const existingCard = current.cards[key];
        if (existingCard !== undefined && canonicalizeStableJson(existingCard) !== canonicalizeStableJson(card)) {
          throw new Error(`卡片一次写入不可改：${key}`);
        }
        const next: ApprovalState = {
          ...current,
          cards: { ...current.cards, [key]: card },
          records: { ...current.records, [key]: record },
        };
        await publish(next);
        return { record, created: true };
      }),

    appendRetiredIds: (goalId, ids) =>
      locked(async () => {
        const current = await load();
        const existing = current.retired[goalId] ?? [];
        const merged = [...existing];
        for (const id of ids) {
          if (!merged.includes(id)) merged.push(id);
        }
        if (merged.length === existing.length) return existing;
        await publish({ ...current, retired: { ...current.retired, [goalId]: merged } });
        return merged;
      }),
  };
}
