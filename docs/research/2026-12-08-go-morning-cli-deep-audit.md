<!--
- Model: Carbon + Neon (Cross-Review)
-->

---

1. **核心闭环存在 3 处 P0 损坏**：`go-morning.ts:786-787` 的 `git diff | git apply` 静默丢弃未跟踪新文件与已提交改动且在 PowerShell 管道下损坏 UTF-8；`go-morning.ts:692,956,971,983` 与 `task-run.ts:47,154-178` 使 `thorough` 强绑 `stdin` 致夜间挂死丢晨报、失败态误弹确认，且误输词会致退出码 `1` 却落盘 `accepted`；`go-morning.ts:108,123,662` 每次新建不清理的 Cargo `--target-dir` 并均分 40s 超时，冷编译必挂且泄漏磁盘。
2. **跨平台、入口与日志存在多处 P1 断裂**：`main.ts:2475` 未解软链比对 `argv[1]` 致全局 shim 启动静默退出 `0`；`go-morning.ts:125-127,181,245-275` 存在 Win32 子进程树残留锁目录、环境变量误裁（漏 `SystemDrive`/`ProgramFiles`/`VSCMD_*` 及截断 `>240` 字符值）与 `nlink !== 1` 误杀硬链接仓库；`go-morning.ts:581,782,844,851,947,1058` 存在尾行截断致晨报全崩、`--project` 软链失配、多行 `objective` 注入破行及 `--state-root` 校验滞后于 `--dry-run`。
3. **体验割裂且 E2E 漏掉核心执行器**：运行态混吐 `task-run.ts:152` 英文内部字段与中文摘要、盲审无文件列表、`morning` 不核验候选目录存活；`go-morning.test_2.ts` 因命中 `go-morning.ts:413` `node --test` 快路径致 `HOST_EXEC_WRAPPER` 实跑覆盖率为 0%，且零覆盖新建文件应用与异常分支。

## 1. 真实 P0/P1 代码 Bug、状态损坏与 Windows 兼容性坑

- **[P0] `applyHint` 丢新文件/提交 + PowerShell 管道毁编码**（`go-morning.ts:731-750,786-787`）：`observeCandidateChanges` 统计了 untracked 新文件与 `sourceRevision..HEAD` 提交，但裸 `git diff | git apply` 仅输出已跟踪未暂存修改，新建文件与提交全丢（纯新增时补丁为空直接报错）；PowerShell 5.1 管道转码会破坏中文与 LF，且绕过 `TaskSpecSession.apply` 二次校验。
- **[P0] `thorough` 挂死丢晨报 + 失败误弹 review + 状态/退出码脑裂**（`go-morning.ts:688-692,956,971,983`；`task-run.ts:46-57,154-178`）：`thorough` 硬编码阻塞读 `stdin`，夜间挂机致 `appendMorningLogEntry`（`983`）永不执行；`if (input.review)`（`154`）早于 `if (!result.accepted)`（`164`），失败仍索要 `apply`；已通过任务若误输 `y`/空行，`decision()`（`53`）抛错使 `catch`（`173`）返回 `exitCode: 1` 却保留 `accepted: true`，致 `971` 误记 `accepted`。
- **[P0] Cargo 临时目录泄漏与 40s 均分超时必挂**（`go-morning.ts:108,123,481,662`）：`40_000 / rawChecks.length` 使单项仅 13.3s～20s；wrapper 每次 `mkdtempSync` 建空 `--target-dir` 且永不删除，废除增量编译并持续堆积 `go-cache/cargo/t-*`。
- **[P1] 全局入口静默失效 + Win32 环境/进程树/硬链接坑**（`main.ts:2475`；`go-morning.ts:125-127,181,245-275`）：`main.ts:2475` 未 `realpath` 比对 `argv[1]`，经全局 symlink/shim 启动静默退 `0`；超时未杀 Win32 `cmd.exe` 子进程树致清理报 `EBUSY`；`minimalHostEnv` 剥离 `SystemDrive`/`ProgramFiles`/`VSCMD_*` 并丢弃 `>240` 字符值（`261,272`），破坏 MSVC `cargo` 与跨盘包管理器寻址；`nlink !== 1`（`181`）把 `git clone --local`/NTFS 硬链接仓库静默降级为 `generic` 并解除 `package.json` 写保护。
- **[P1] 晨报坏行全崩 + `--project` 软链失配 + 注入破行与校验滞后**（`go-morning.ts:581,782,788,804,815,844,851-854,947,1028,1058`；`main.ts:1049,1197,2070,2138`）：日志非 `fsync` 写入遇断电半行即令 `readMorningLogEntries` 全崩（未复用 `warnTruncatedJsonl`），且游离于 `retain`/`delete` 清理外；写入用物理路径（`581`）而 `--project` 仅 `path.resolve`（`1058`），在 symlink/junction 下匹配为 0；未转义含换行/`"`/`$(...)` 的 `objective` 拼入双引号命令，击穿 `<=3` 行契约并引入粘贴注入风险；`assertTaskSpecStateOutside`（`947`）晚于 `--dry-run` 致非法目录预演假绿。

## 2. CLI 顺手度与零 JSON 人类体验挑刺

- **启动假死、双语割裂与底层报错裸奔**：`go` 启动后十余分钟零首行反馈；结束时 `task-run.ts:152` 先吐 4 行英文内部状态与 `.pi-sparkle` 路径，`go-morning.ts:988` 再接中文；脏仓库只在 `--dry-run` 友好提示，实跑拖入底层抛英文 `TaskSpec operation refused`（`task-run.ts:177`）。
- **深度模式无法免打扰 + 盲审一字判死**：缺独立 `--review` 开关，无法“睡前跑 `thorough`、明早确认”；`Candidate review`（`task-run.ts:46`）不印改动文件或 diff 统计就要求盲敲 `apply/discard`，输错即崩。
- **僵尸状态、信息藏匿与输入摩擦**：`morning`（`go-morning.ts:1004,1069`）不检查 `candidatePath` 是否尚存，删目录后仍永久挂着 `[待确认]`；采了 `changedPaths`（`831`）却只印文件数不印文件名（`1024-1030`），第 3 行超长裸 `git` 命令窄屏折行难拷；帮助全写 `pi-sparkle` 而非 `sparkle`，忘加引号的多词目标（`887`）直接被拒。

## 3. 测试盲区

- **E2E 零覆盖 `HOST_EXEC_WRAPPER`**：`go-morning.test_2.ts` 使用 `"node --test ..."` 命中 `go-morning.ts:413` 直跑快路径，致 wrapper、Win32 `.cmd` 转义及 Rust/Python 实跑覆盖率为 **0%**；夹具建在仓库内 `.agent_workspace`（`test_2.ts:33`）而非 `os.tmpdir()`，易残留句柄污染工作区。
- **漏测新建文件与 `applyHint` 真执行**：仅覆写已跟踪文件（`test_2.ts:139,205`），未测 Agent 新建 untracked 文件并执行 `applyHint`，放过丢文件 P0。
- **零异常与边界覆盖**：未测失败态 `thorough`、`discard`/空行/错词输入、`SIGINT` 中断、日志尾行截断、并发写、`--project` 软链、`nlink > 1` 硬链接，且用短串 mock（`test.ts:258,285`）掩盖多行/引号 `objective` 破行。

## 4. Top 5 高 ROI 最小外科优化清单

1. **解耦 `thorough` 阻塞、修复失败误弹与双语噪音**（`go-morning.ts:688-692,879,956`；`task-run.ts:46-57,151-164`）
   - **根因**：`thorough` 强绑 `stdin` 致夜间漏记晨报；`review` 未判 `accepted`、零容错且直出英文行。
   - **最小改法**：默认 `reviewOnFinish: false`，仅显式 `--review` 且 `stdin.isTTY` 时交互；`154` 改为 `if (input.review && result.accepted)`，`decision()` 错词提示重试、空行默认 `retain`；加 `quietHuman` 屏蔽 `152` 英文行并补启动中文提示。
   - **验收**：非 TTY 跑 `thorough` 退 `0`、落盘晨报且无英文内部字段；失败不弹 `review`；误输 `y` 可重试。
2. **无管道补丁修复 `applyHint` 丢文件与晨报僵尸态**（`go-morning.ts:786-796,1001-1030,1069`）
   - **根因**：裸 `git diff` 漏新文件/提交且管道毁编码；`morning` 不核验候选目录存活。
   - **最小改法**：先 `git -C "<cand>" add -N .`，再生成无管道 `git -C "<cand>" diff <sourceRevision> --binary --output "<patch>" && git -C "<proj>" apply --check "<patch>" && git -C "<proj>" apply "<patch>"`；`morning` 若 `!existsSync(candidatePath)` 将 `accepted` 标为 `[已清理]` 并在第 2 行附前 3 个 `changedPaths`。
   - **验收**：新建含中文文件按 `applyHint` 在 PowerShell/bash 执行无损落地；删候选目录后 `morning` 显示 `[已清理]`。
3. **复用 Cargo 缓存并上调单项校验超时**（`go-morning.ts:108,123,481,662`）
   - **根因**：`mkdtempSync` 冷编译泄漏磁盘；40s 均分预算过短。
   - **最小改法**：按项目物理路径哈希复用 `path.join(cacheRoot, projectHash)` 作 `--target-dir`；单项超时设为 `fast: 60_000` / `thorough: 120_000` 并同步上调 `budget.checkSeconds`。
   - **验收**：连跑两次 Rust 仓库仅留 1 个缓存目录，二次增量编译命中不超时。
4. **日志抗崩、`--project` 物理路径归一、前置校验与消毒**（`go-morning.ts:581,782-816,844,851-854,917-947,1028,1058`）
   - **根因**：非 fsync 坏尾行致全崩；`--project` 未解软链；`objective` 未转义；校验滞后。
   - **最小改法**：`appendJsonlLine(..., true)` 落盘，`readMorningLogEntries` 忽略截断尾行并向 `stderr` 告警；`--project` 先走 `physicalDirectoryWithoutLinks`；`assertTaskSpecStateOutside` 与脏仓库中文拦截提至 `--dry-run` 前；命令拼接与 `line3` 统一过 `singleLineText` 与引号转义。
   - **验收**：追加半行坏 JSON 后 `morning` 退 `0` 并告警；软链目录过滤命中；含 `\n`/`"` 的目标严格 `<=3` 行。
5. **修复全局入口、Win32 环境/进程树与硬链接兼容**（`main.ts:2475`；`go-morning.ts:125-127,181,245-275`）
   - **根因**：`argv[1]` 未解软链；Win32 缺系统/编译变量且残留子进程树；`nlink !== 1` 误杀硬链接。
   - **最小改法**：`main.ts:2475` 两端 `realpathSync` 比对；删 `info.nlink !== 1`；`minimalHostEnv` 补 `SystemDrive`/`ProgramFiles*`/`VSCMD_*` 并放宽上限至 `4096`；Win32 中断调 `taskkill /pid <pid> /T /F`。
   - **验收**：symlink 启动正常；硬链接仓库识别为 `node`；Win32 超时中断后删目录无 `EBUSY`。

### 交叉互审修订要点

- **收敛候选应用最小改法**：删去初稿 A 扩增 CLI 子命令的重方案，吸收 B 的 `git add -N .` + `--output "<patch>"` 无管道补丁方案，零新增命令即可同时解决丢新文件、漏提交与 PowerShell 编码损坏，并融合 A 的 `[已清理]` 动态核验与 `changedPaths` 透出。
- **补入入口与软链过滤盲区**：吸收 B 发现的 `main.ts:2475` 全局 symlink/shim 启动静默退 `0`、`go-morning.ts:581 vs 1058` `--project` 软链路径失配及 `ProgramFiles`/`VSCMD_*` 缺失致 Windows `cargo` 报错。
- **修正 E2E 假覆盖根因**：吸收 B 定位的精准盲区——`go-morning.test_2.ts` 因 `"node --test ..."` 命中 `go-morning.ts:413` 直跑快路径致 `HOST_EXEC_WRAPPER` 实为 0% E2E 覆盖，而非初稿 A 仅归因于 Rust/Python 用了 `--dry-run`。
- **纠偏失实描述并保留独有硬伤**：将初稿 A“默认混出全局记录”纠偏为 `--project` 物理路径失配与多词目标（`go-morning.ts:887`）摩擦；保留 B 遗漏的退出码 `1` 却记 `accepted` 脑裂、Win32 孤儿进程树锁目录、`--state-root` 晚于 `--dry-run` 校验及 `quietHuman` 消噪方案。

---

## 交叉互审 · Neon 独立修订与补充视角

### Neon R2 核心修订摘要

- **吸收模型 B 的关键盲区**：补入 `decision()` 抛错致“退出码 1 但日志记 `accepted`”的状态分裂、Windows 超时残留 `cmd.exe` 子进程树锁死 worktree、`minimalHostEnv` 漏 `SystemDrive` 及 240 字符截断、`assertTaskSpecStateOutside` 晚于 `--dry-run`、盲审缺改动摘要、`changedPaths` 隐藏及测试夹具污染 `.agent_workspace`。
- **保留模型 A 的高价值独有发现**：保留 `morning --project` 未解 symlink 导致过滤归零、`go-morning.test_2.ts` 命中 `413` 快路径致 `HOST_EXEC_WRAPPER` 0% 覆盖、`main.ts:2475` 全局 symlink 静默退出 0。
- **去水合并与字数收敛**：删去双方重复展开的描述和较泛的 `VSCMD_*` 猜测，将 Windows 兼容项与 Rust 缓存/超时合并为高密度单一修复项，严控全篇在 2000 字内。

<details>

<summary>展开 Neon R2 完整交叉修订稿（与 Carbon R2 双盲互审对照）</summary>



**硬结论摘要**：
1. `go-morning.ts` 与 `task-run.ts` 存在 2 个直接破坏“睡前跑、明早收”闭环的 **P0 缺陷**：`applyHint` 静默丢失新增文件与已提交改动且在 PowerShell 损坏编码；`--mode thorough` 强绑 stdin 阻塞导致夜间挂死、晨报失踪，且失败态误弹 review、输错词引发“退出码 1 但日志记 `accepted`”的状态分裂。
2. 跨平台与持久层在真实仓库极易崩溃：40s 均分预算叠加 `cargo` 每次新建不清理的 `--target-dir` 导致 Rust 必超时并泄漏磁盘；Windows 下缺子进程树清理与 `SystemDrive`、硬链接误降级 `generic`、`morning-log.jsonl` 尾行截断即瘫痪。
3. 两份测试几乎只覆盖 happy path：`go-morning.test_2.ts` 命中直跑快路径使 `HOST_EXEC_WRAPPER` 0% E2E 覆盖，且漏测新增文件应用、失败/取消/非法输入分支及真实换行转义。

### 1. 真实 P0/P1 代码 Bug、状态损坏与 Windows 兼容性坑

- **[P0] `applyHint` 丢新增文件/提交 + PowerShell 破坏编码（`go-morning.ts:731-750, 786-787`）**：`observeCandidateChanges` 统计了未跟踪新文件与 candidate 内 commit，但 `applyHint` 仅给 `git -C "<cand>" diff | git -C "<proj>" apply`，会静默丢弃全部新建文件与已提交改动；Windows PowerShell 5.1 管道还会转码破坏 UTF-8 中文与 LF，且绕过 `TaskSpecSession.apply` 前置校验。
- **[P0] `thorough` 挂死 stdin + 拒绝态误弹 review + 状态/退出码分裂（`go-morning.ts:688-692, 956, 971, 983`；`task-run.ts:46-57, 154-178`）**：`thorough` 硬开 `reviewOnFinish: true` 在 `executeTaskSpecRun` 返回前阻塞 stdin，睡前挂机彻夜卡死且永远走不到 `appendMorningLogEntry`（`983`）；`if (input.review)`（`154`）早于 `if (!result.accepted)`（`164`），失败仍索要 `apply`；已通过时输错词（如 `y`），`decision()`（`53`）抛错使 `catch`（`173`）返回退出码 `1`，却因 `execution.accepted === true` 在 `go-morning.ts:971` 落盘 `accepted`。
- **[P1] Rust 冷编译必超时 + 临时目录永久泄漏（`go-morning.ts:108, 123, 662`）**：40s 总预算按校验数均分（`thorough` 仅 13.3s–20s/项），且 `HOST_EXEC_WRAPPER`（`123`）每次 `mkdtempSync` 新建空 `--target-dir` 从不删除，废除增量编译并堆积 GB 级残留。
- **[P1] Windows 进程树锁死、环境截断、硬链接误杀与入口静默退出（`go-morning.ts:125-127, 181, 251-274`；`main.ts:2475`）**：超时/Ctrl-C 未杀 `cmd.exe` 子进程树，残留句柄致 `worktree remove` 报 `EBUSY`；`minimalHostEnv` 漏 `SystemDrive` 且丢弃长度 `>240` 的变量（`261, 272`）破坏工具链寻址；`nlink !== 1`（`181`）把 `git clone --local`/NTFS 硬链接仓库误降级为 `generic` 并解除 `package.json` 写保护；`main.ts:2475` 直接比对 `import.meta.url` 与 `argv[1]`，经全局 symlink/shim 启动会静默退出 0。
- **[P1] 日志抗崩差、路径过滤失效、`--dry-run` 漏校验与卡片注入（`go-morning.ts:581, 782-816, 844, 851-854, 925-947, 1058`）**：非 `fsync` 追加（`844`）遇断电留半行即致 `readMorningLogEntries`（`851`）全量抛错，且游离在 `retain`/`delete` 清理体系外；写入用 `physicalDirectoryWithoutLinks`（`581`）而 `morning --project` 用 `path.resolve`（`1058`），符号链接/junction 下过滤必为 0；`assertTaskSpecStateOutside`（`947`）晚于 `--dry-run`（`925`）；未过滤的 `objective` 含 `\n`/`"` 会击穿 3 行卡片并破坏命令引号。

### 2. CLI 顺手度与零 JSON 人类体验挑刺

- **启动“假死”与双语割裂**：`go` 启动后 10+ 分钟无首行进度反馈（缺 `main.ts:694` 式 `started` 提示）；结束时 `task-run.ts:152` 先吐 4 行英文内部状态，`go-morning.ts:988` 再补中文摘要；脏仓库实跑直接抛底层英文拒绝错。
- **盲审与夜间模式矛盾**：`Candidate review`（`task-run.ts:46`）不展示改动文件与 diff 统计即让用户盲选 `apply/discard`，敲错即中止；`thorough` 强绑交互阻塞，无法实现“睡前深度跑、明早再收”。
- **晨报僵尸态与低效操作**：`morning`（`1069`）不校验 `candidatePath` 是否存在，清理后仍永久显示 `[待确认]`；已采集的 `changedPaths`（`831`）在卡片（`1024-1030`）中被隐藏；在项目内运行默认混出全局仓库；收尾仍要求复制百字裸 `git` 命令而非 `sparkle apply/discard <id>`；未加引号的多词目标在 `887` 被直接拒绝。

### 3. 测试盲区

- **绕过核心执行链路**：`go-morning.test_2.ts` 的 fixture 写死 `"node --test ..."`，恰好命中 `go-morning.ts:413` 直跑快路径，导致 `HOST_EXEC_WRAPPER` 与 Windows `.cmd` 转义 **0% E2E 覆盖**；Rust/Python 仅测 `--dry-run`（`go-morning.test.ts:144-211`）。
- **零覆盖新增文件与异常分支**：`go-morning.test_2.ts:139, 205` 仅改已有文件且未实跑 `applyHint`；两份测试全为 happy path，漏测脏仓库实跑、`accepted=false`、`discard`/非法输入、`SIGINT`、截断 JSONL、symlink `--project` 与 `nlink > 1`。
- **Mock 失真与隔离隐患**：`go-morning.test.ts:258, 285` 用短字符串绕过 `buildMorningEntry` 换行破行 Bug；`go-morning.test_2.ts:33` 在仓库 `.agent_workspace` 而非 `os.tmpdir()` 建夹具，Windows 句柄残留会污染工作区。

### 4. Top 5 高 ROI 最小外科优化清单

1. **修复候选应用闭环与晨报状态感知（`go-morning.ts:786-796, 1001-1010, 1024-1030, 1069`）**
   - 根因：裸 `git diff` 丢未跟踪/已提交改动且日志不感知 worktree 已删。
   - 最小改法：改为无管道含新文件方案（或提供 `go --apply/--discard <runId>` 委托底层安全应用）；`morning` 渲染时若 `!existsSync(candidatePath)` 降级标 `[已清理]`，第 2 行展示前 3 个 `changedPaths`。
   - 验收：E2E 新建未跟踪文件并执行提示后源码落地无乱码；删除 worktree 后再跑 `morning` 不再显 `[待确认]`。
2. **解耦 `thorough` 与 stdin 阻塞并修复 `review` 状态机（`go-morning.ts:688-692, 956`；`task-run.ts:46-57, 154-178`）**
   - 根因：夜间模式强阻塞且失败态误弹确认、输错词致退出码与日志分裂。
   - 最小改法：`go` 默认 `reviewOnFinish: false`（仅显式 `--review` 交互并先打印改动摘要）；`task-run.ts:154` 改为 `if (input.review && result.accepted)`；`decision()` 输错重试而非抛错。
   - 验收：非 TTY 跑 `thorough` 正常退出 0 且落盘晨报；失败态不弹 review；输错词可重试。
3. **修复 Rust 缓存泄漏、超时预算与 Windows 兼容性（`go-morning.ts:108, 123-127, 181, 251-274, 662`）**
   - 根因：`mkdtempSync` 不清理、40s 均分过短、未杀进程树、缺 `SystemDrive`、`nlink !== 1` 误杀。
   - 最小改法：按项目哈希复用 `--target-dir`；单项超时提至 `fast: 60s / thorough: 120s`；Win32 超时调用 `taskkill /pid <pid> /T /F`；补 `SystemDrive` 并放宽路径变量长度上限；移除 `nlink !== 1` 检查。
   - 验收：Cargo 连跑两次命中热缓存无残留目录；硬链接仓库识别为 `node`；Win32 超时后删除目录无 `EBUSY`。
4. **加固日志抗崩、`--project` 规范化与 `--dry-run` 前置校验（`go-morning.ts:844, 851-854, 925-947, 1058`）**
   - 根因：非 fsync 写 + 严苛读易瘫痪；路径未解 symlink；`--state-root` 校验滞后。
   - 最小改法：`appendJsonlLine(..., true)`；`readMorningLogEntries` 跳过尾部截断行并 stderr 告警；`projectFilter` 用 `physicalDirectoryWithoutLinks`；`assertTaskSpecStateOutside` 提至 `--dry-run` 前，脏仓实跑直接中文拦截。
   - 验收：日志尾部写入半行残缺 JSON 后 `morning` 退出 0 并告警；symlink 目录过滤 100% 命中。
5. **收拢人类模式双语噪音、`objective` 消毒与入口兼容（`task-run.ts:151-152`；`go-morning.ts:782-816, 988, 1028`；`main.ts:2475`）**
   - 根因：复用英文内部输出、未转义命令内 `objective`、入口比对未解符号链接。
   - 最小改法：`go` 传 `quietHuman: true` 屏蔽英文内部字段并补启动回显；`actionHint` 对 `objective` 做 `singleLineText` + 安全转义；`main.ts:2475` 改用 `realpathSync` 比对入口。
   - 验收：人类模式无英文内部字段泄漏；含 `\n`/`"` 目标严格 `<=3` 行；symlink 调用正常执行。

### 交叉互审修订要点
- **吸收模型 B 的关键盲区**：补入 `decision()` 抛错致“退出码 1 但日志记 `accepted`”的状态分裂、Windows 超时残留 `cmd.exe` 子进程树锁死 worktree、`minimalHostEnv` 漏 `SystemDrive` 及 240 字符截断、`assertTaskSpecStateOutside` 晚于 `--dry-run`、盲审缺改动摘要、`changedPaths` 隐藏及测试夹具污染 `.agent_workspace`。
- **保留模型 A 的高价值独有发现**：保留 `morning --project` 未解 symlink 导致过滤归零、`go-morning.test_2.ts` 命中 `413` 快路径致 `HOST_EXEC_WRAPPER` 0% 覆盖、`main.ts:2475` 全局 symlink 静默退出 0。
- **去水合并与字数收敛**：删去双方重复展开的描述和较泛的 `VSCMD_*` 猜测，将 Windows 兼容项与 Rust 缓存/超时合并为高密度单一修复项，严控全篇在 2000 字内。



</details>
