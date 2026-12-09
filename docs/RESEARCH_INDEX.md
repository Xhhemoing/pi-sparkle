# pi-sparkle 调研与规划单一索引（docs/RESEARCH_INDEX.md）

> **反文档膨胀铁律**：本仓库历史已积累 399 篇计划/研究/复盘文档，禁止再开纯“现状梳理/方向讨论”新线程或新增过程报告。开工前先读 [`tasks/plan.md`](../tasks/plan.md) 与本表；确有新外部调研时 `saveToFile` 落盘并同轮追加 1 行。

| 日期 | 主题 | 核心硬结论（≤3 句） | 失效 / 复核条件 | 报告路径 |
|---|---|---|---|---|
| 2026-11-30 | 当前主线范围与唯一活计划（含长任务优先级） | 所有当前阶段出口条件、长任务演进边界与剩余切片统一收口于 `tasks/plan.md`；新会话直接认领具体代码切片，不重复做全局盘点。 | 阶段里程碑完成后在 `tasks/plan.md` 原地更新 | [plan.md](../tasks/plan.md) |
| 2026-11-06 | ADR-010 & ADR-011 证据绑定与真实任务闭环 | 1) 以真实任务结果而非测试条数排序工作；2) 保留候选/校验分离、预算、取消、未知影响拒执行与原 Soul 只读隔离红线；3) P4/P5 与通用调度器冻结，仅按授权范围推进。 | 仅在用户批准新 ADR 时变更 | [0010-evidence-bound-changes.md](decisions/0010-evidence-bound-changes.md) |
| 2026-12-08 | `pi-sparkle` Wave 2 `sparkle go` / `morning` CLI 双核源码与体验深审（Carbon × Neon 双盲互审） | ① 揪出 3 处破坏“睡前跑、明早收”闭环的 P0：`applyHint` 裸 `git diff \| git apply` 丢未跟踪新文件与已提交改动且在 PowerShell 管道毁编码、`thorough` 硬绑 stdin 阻塞致夜间挂死丢晨报且失败误弹 review/误输词退出码 1 却落盘 `accepted`、Cargo 临时 `--target-dir` 泄漏与 40s 均分超时必挂；② 定位 `main.ts:2475` 未 `realpath` 致全局 shim 启动静默退 0、Win32 子进程树锁目录/`SystemDrive` 缺失与 `nlink!==1` 误杀硬链接、晨报坏尾行全崩、`--project` 软链失配与测试 0% 覆盖 `HOST_EXEC_WRAPPER`；③ 锁定 Top 5 最小外科修复方案。 | 完成 Top 5 修复并跑通 `pnpm typecheck` + `pnpm test` 后复核 | [2026-12-08-go-morning-cli-deep-audit.md](research/2026-12-08-go-morning-cli-deep-audit.md) |
