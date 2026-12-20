import type { DeliveryView, GoalPreview } from "./delivery-evidence.js";
import type { HistoryView } from "./delivery-history.js";
import type { HandoffView } from "./delivery-handoff.js";

// Normalize external text before splitting long fields for the terminal.
function plain(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/gu, " ").trim();
}

// Split only after sanitizing. Keep the end of a long requirement visible on later pages.
function wrapLine(line: string) {
  if (line.length <= 96) return [line];
  return (line.match(/.{1,96}/gu) ?? []).map((part, i) => i ? `  ↳ ${part}` : part);
}

const checkLabel = { pass: "通过", fail: "未通过", unavailable: "不可用", missing: "缺少检查结果",
  coverage: "条款回执通过，配方覆盖待核对", conflict: "回执冲突", inapplicable: "回执不适用，待核对" };
const writeLabel = { applied: "已写入工地分支", refused: "工地写入被拒绝", intercepted: "检查拦截，未发起工地写入",
  failed: "工地写入未完成", running: "工地写入进行中", prepared: "工地写入已准备", absent: "对账确认未写入", unknown: "结果未知，待核对" };
const phaseLabel = { "pre-apply": "候选检查", "async-full": "异步全量检查", "pre-merge-main": "预合并检查" };

function progressLine(view: DeliveryView, includeWrite: boolean): string {
  const uncertain = view.write?.state === "unknown";
  const items = view.items.map(item => uncertain && (!view.itemId || item.id === view.itemId) ? item.id : `${item.id} ${item.status}`);
  const selected = view.items.some(item => item.id === view.itemId) ? undefined : view.itemId;
  const notice = includeWrite && view.write ? writeLabel[view.write.state] : view.notice;
  return [`${view.goalId} v${view.version}`, ...items, selected, view.attemptId, notice].filter(Boolean).join(" · ");
}

export function renderProgress(view: DeliveryView): string {
  return progressLine(view, true);
}

function acceptanceBlocker(view: DeliveryView) {
  const { checks, trial } = view;
  if (view.conflict || view.write?.state === "unknown") return writeLabel.unknown;
  if (checks.phase !== "pre-merge-main") return "缺少本树预合并检查";
  if (!checks.bound) return checks.issues[0];
  const row = checks.rows.find(r => r.state !== "pass" && r.state !== "inapplicable") ?? checks.rows.find(r => r.state !== "pass");
  if (row) return `${row.clause.id} ${checkLabel[row.state]}`;
  if (!checks.passed) return checks.issues[0] ?? "预合并检查待核对";
  if (!checks.observedMainHead || !checks.observedGoalHead) return "缺少分支基线";
  for (const clause of view.manual) {
    if (clause.id !== "C4") return `${clause.id} 待验`;
    if (trial.mismatch) return `C4 ${writeLabel.unknown}`;
    if (!trial.available) return "C4 缺少匹配的试用文件";
    if (trial.outcome !== "pass") return trial.outcome === "fail" ? "C4 不对" : "C4 待验";
  }
  return "只读导出，需在可信宿主确认";
}

function renderHistory({ history }: HistoryView): string {
  const lines = ["验收台 · B 历史原键查回（离线演练）"];
  if (!history) return [...lines, `工地 | ${writeLabel.unknown}`, "提示 | 请核对原键、快照、候选、检查与写入回执"].join("\n");
  const h = history;
  lines.push(`${h.goalId} v${h.goalVersion} · ${h.item} · ${h.attempt}${h.running ? " · 目标运行中" : ""}`,
    `工地 | ${h.applied ? "已写入工地分支（离线演练）" : writeLabel.unknown}`,
    `B 动作 | ${h.action} · CLI 动作 | ${h.apply}`, `候选 | ${h.candidate}`);
  for (const c of h.receipts) lines.push(`${c.clause} 候选检查通过 | ${c.checkId} · ${c.checkActionId}`);
  if (h.applied) lines.push(`HEAD | ${h.before} → ${h.after}`);
  lines.push("仅限历史工地动作，收货与 main 合入状态待宿主确认");
  return lines.join("\n");
}

function renderTerms(terms: DeliveryView["terms"]) {
  const lines: string[] = [];
  if (terms) {
    const micros = String(terms.budgetMicros).padStart(7, "0");
    lines.push(`任务原话 | ${plain(terms.userPrompt)}`,
      `预算 | ${micros.slice(0, -6)}.${micros.slice(-6)} USD · 截止 ${plain(terms.deadlineUtc)}`,
      `工地分支 | ${terms.goalBranch} · ${terms.autoIntegrateInGoalBranch ? "自动集成" : "专家模式，逐次确认工地写入"}`);
    if (!terms.nonGoals.length) lines.push("范围外 | 未列出");
    for (const entry of terms.nonGoals) lines.push(`范围外 | ${plain(entry)}`);
  }
  return lines;
}

function renderHandoff({ main, preMerge, refused, unknown }: HandoffView) {
  const lines = ["验收台 · CSV 联调包（只读）", "主线 | csv-export v1"];
  if (!main) lines.push(`主线关联未知 | ${writeLabel.unknown}，请核对候选、检查、写前记录与账本`);
  else {
    for (const { view, checkRunId, candidate } of main.stages) {
      const checks = view.checks.rows.map(r => `${r.clause.id} ${checkLabel[r.state]}`).join(" · ");
      lines.push(`${view.itemId} ${view.attemptId} | ${writeLabel[view.write!.state]} · ${checks}`, `检查 | ${checkRunId}`);
      lines.push(`候选 | ${candidate}`);
      if (view.write?.action) lines.push(`动作 | ${view.write.action}`);
      if (view.write?.after) lines.push(`工地 HEAD | ${view.write.after}`);
    }
    lines.push("主线记录 | main 未变，尚未合入");
  }
  if (preMerge) lines.push("预合并检查通过（D 条款汇总） | C1、C2、C3，未单列配方明细",
    `预合并树 | ${preMerge.tree} · 检查 ${preMerge.check}`, `C4 待验 | data/sample.csv（${preMerge.bytes} 字节），需本次人工确认`,
    `文件 SHA-256 | ${preMerge.sha256}`);
  else lines.push("预合并 | 快照、检查或试用文件不适用，请核对版本、分支和树后重新检查");
  lines.push("独立异常场景 | 各自使用单独账本");
  if (refused) lines.push(`拒写样例 | 候选检查通过，${writeLabel.refused}${refused.recheck ? "（写入前复验未通过）" : ""}`,
    `检查 | ${refused.checkRunId} · 动作 ${refused.view.write!.action}`);
  else lines.push(`拒写样例 | 关联未知，${writeLabel.unknown}`);
  if (unknown) lines.push(`未决样例 | ${writeLabel.unknown}，暂停等待人工处理，禁止自动重试`,
    `检查 | ${unknown.checkRunId} · 动作 ${unknown.view.write!.action}`);
  else lines.push(`未决样例 | 关联未知，${writeLabel.unknown}，禁止自动重试`);
  lines.push("收货已禁用 | 只读材料，未收到本次真人确认");
  return lines.flatMap(wrapLine).join("\n");
}

export function renderDelivery(view: DeliveryView | HistoryView | GoalPreview | HandoffView): string {
  if ("handoff" in view) return renderHandoff(view);
  if ("history" in view) return renderHistory(view);
  if ("fault" in view) {
    const lines = [`任务单 · 只读${view.sample ? "样例" : "起草记录"}`, `${view.goalId} v${view.version} · ${view.fault}`];
    for (const { quote, ask } of view.quotes) {
      lines.push(`待补充原话 | ${plain(quote)}`);
      if (ask) lines.push(`问题 | ${plain(ask)}`);
    }
    lines.push(view.quotes.length ? "开工已禁用 | 请向起草人补充以上要求" : "开工已禁用 | 请由 A 核对起草记录");
    return lines.flatMap(wrapLine).join("\n");
  }
  if ("preview" in view) {
    const lines = [`任务单 · 只读${view.preview}`, `${view.goalId} v${view.version}`, ...renderTerms(view.terms)];
    for (const clause of view.clauses) {
      const kind = clause.manual ? "人工试用" : clause.kind === "keep" ? "保留原行为" : "新增要求";
      lines.push(`${clause.id} 引用 | ${plain(clause.source!)}`,
        `${clause.id} ${kind} · ${clause.owner} | ${plain(clause.label)}`);
    }
    if (view.goalHash) lines.push(`整卡指纹一致 | ${view.goalHash}`);
    for (const question of view.questions) lines.push(`待回答问题 ${question.questionId} | ${plain(question.text)}`);
    if (view.questions.length) lines.push("开工已禁用 | 仍有待回答的问题");
    else lines.push(view.goalHash ? "批准状态待宿主确认" : "任务单指纹和批准状态待宿主确认");
    return lines.flatMap(wrapLine).join("\n");
  }
  const { checks, write, trial, terms } = view;
  const lines = ["验收台 · 只读导出记录", progressLine(view, false), ...renderTerms(terms)];
  if (write) {
    lines.push(`工地 | ${writeLabel[write.state]}`);
    if (write.action) lines.push(`动作 | ${write.action} · 候选${write.candidate ? ` ${write.candidate}` : "关联待补"}`);
    if (write.before && write.after) lines.push(`HEAD | ${write.before} → ${write.after}`);
  }
  if (checks.tree) lines.push(`预合并树 | ${checks.tree}`);
  if (checks.phase) lines.push(`${phaseLabel[checks.phase]} | ${checks.checkRunId ?? "缺少检查号"}`);
  const states = new Map(checks.rows.map(row => [row.clause.id, row.state]));
  for (const clause of view.clauses) {
    const state = states.get(clause.id);
    if (!clause.manual && !state) continue;
    if (clause.source) lines.push(`${clause.id} 引用 | ${plain(clause.source)}`);
    if (state) {
      lines.push(`${clause.id}  ${plain(clause.label)} · ${checkLabel[state]}`);
      continue;
    }
    const csv = clause.id === "C4";
    const status = csv && trial.mismatch ? "结果未知，待核对 / 待验" :
      csv && trial.outcome === "pass" ? "通过（真人答复记录）" : csv && trial.outcome === "fail" ? "不对" : "没试 / 待验";
    lines.push(`${clause.id}  ${plain(clause.label)} · ${status}`);
    if (csv && trial.available) lines.push("试用文件 | 验收材料同目录的 sample.csv");
    if (csv && trial.fileIssue) lines.push("试用文件 | 缺失或与本次快照无法核对");
    if (csv && trial.mismatch) lines.push("试用记录 | 请核对目标、版本、树、检查号、文件指纹和人工结果");
    if (csv && trial.recordedUntried && trial.outcome !== "untried") lines.push("原始快照采集时尚未试用");
    if (csv && trial.outcome !== "untried" && trial.source) lines.push(`答复归档 | ${plain(trial.source)}`);
  }
  if (checks.passed) lines.push("预合并检查通过");
  else if (checks.phase === "pre-merge-main") lines.push("预合并检查尚未确认通过");
  for (const issue of checks.issues) lines.push(`提示 | ${issue}`);
  lines.push(`收货已禁用 | ${acceptanceBlocker(view)}`, "收货与 main 合入状态待宿主确认");
  return lines.flatMap(wrapLine).join("\n");
}
