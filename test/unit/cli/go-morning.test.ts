import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, appendFile, link, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  appendMorningLogEntry,
  buildAutoTaskPlan,
  buildMorningEntry,
  GO_USAGE,
  hashProjectCacheKey,
  minimalHostEnv,
  MORNING_USAGE,
  morningLogPath,
  renderMorningEntryLines,
  type MorningLogEntry
} from "../../../src/cli/go-morning.js";
import { main, type CliIo } from "../../../src/cli/main.js";

function capture(): { io: CliIo; stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: text => out.push(text),
      stderr: text => err.push(text)
    },
    stdout: () => out.join(""),
    stderr: () => err.join("")
  };
}

function git(cwd: string, args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(res.status, 0, res.stderr);
}

async function withTempGitRepo(
  files: Record<string, string>,
  body: (ctx: { root: string; repo: string; stateRoot: string }) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(path.join(tmpdir(), "sparkle-go-unit-"));
  const repo = path.join(root, "demo-app");
  const stateRoot = path.join(root, "state");
  await mkdir(repo, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "user.name", "Sparkle Unit"]);
  git(repo, ["config", "user.email", "unit@example.invalid"]);
  git(repo, ["add", "."]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "initial"]);
  try {
    await body({ root, repo, stateRoot });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("go --help and morning --help print usage and exit 0", async () => {
  const goOut = capture();
  assert.equal(await main(["go", "--help"], goOut.io), 0, goOut.stderr());
  assert.equal(goOut.stdout(), GO_USAGE);

  const morningOut = capture();
  assert.equal(await main(["morning", "--help"], morningOut.io), 0, morningOut.stderr());
  assert.equal(morningOut.stdout(), MORNING_USAGE);
});

test("go --dry-run detects Node pnpm scripts, reports dirty git status, and produces zero side effects", async () => {
  await withTempGitRepo(
    {
      "package.json": JSON.stringify({
        name: "demo-node",
        packageManager: "pnpm@10.17.1",
        scripts: {
          typecheck: "tsc --noEmit",
          lint: "eslint .",
          test: "node --test test/app.test.js"
        }
      }),
      "tsconfig.json": "{}",
      "src/app.js": "export const ok = true;\n",
      "test/app.test.js": "import assert from 'node:assert/strict'; assert.equal(1, 1);\n"
    },
    async ({ repo, stateRoot }) => {
      // Introduce an uncommitted change to verify --dry-run observes dirty Git state without side effects.
      await writeFile(path.join(repo, "NOTES.md"), "draft\n", "utf8");

      const fastJson = capture();
      const code = await main(
        ["go", "修复按钮防抖", "--project", repo, "--state-root", stateRoot, "--dry-run", "--json"],
        fastJson.io
      );
      assert.equal(code, 0, fastJson.stderr());
      const parsed = JSON.parse(fastJson.stdout()) as {
        type: string;
        dryRun: boolean;
        mode: string;
        reviewOnFinish: boolean;
        ecosystem: string;
        git: { branch: string; clean: boolean; dirtyCount: number };
        detectedChecks: Array<{ id: string; label: string }>;
        taskSpec: {
          budget: { checkSeconds: number };
          write: { allow: string[]; protect: string[] };
          worker: { maxAttempts: number };
        };
      };
      assert.equal(parsed.type, "GO_DRY_RUN");
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.mode, "fast");
      assert.equal(parsed.reviewOnFinish, false);
      assert.equal(parsed.ecosystem, "node");
      assert.equal(parsed.git.branch, "main");
      assert.equal(parsed.git.clean, false);
      assert.equal(parsed.git.dirtyCount, 1);
      assert.deepEqual(
        parsed.detectedChecks.map(c => c.label),
        ["pnpm run typecheck", "node --test test/app.test.js"]
      );
      assert.deepEqual(parsed.taskSpec.write.allow, ["src"]);
      assert.ok(parsed.taskSpec.write.protect.includes("package.json"));
      assert.ok(parsed.taskSpec.write.protect.includes("test"));
      assert.equal(parsed.taskSpec.worker.maxAttempts, 1);
      assert.equal(parsed.taskSpec.budget.checkSeconds, 120);

      const thoroughHuman = capture();
      assert.equal(
        await main(
          ["go", "全面排查类型与规范", "--mode", "thorough", "--project", repo, "--state-root", stateRoot, "--dry-run"],
          thoroughHuman.io
        ),
        0,
        thoroughHuman.stderr()
      );
      assert.match(thoroughHuman.stdout(), /预演模式 --dry-run/);
      assert.match(thoroughHuman.stdout(), /pnpm run typecheck && pnpm run lint && node --test test\/app\.test\.js/);
      assert.match(thoroughHuman.stdout(), /mode=thorough/);
      assert.match(thoroughHuman.stdout(), /完成后隔离保留候选，绝不自动改源码/);

      // Zero side effects: stateRoot and morning-log.jsonl were never created.
      await assert.rejects(access(stateRoot), { code: "ENOENT" });
      await assert.rejects(access(morningLogPath(stateRoot)), { code: "ENOENT" });

      // Real run (non --dry-run) on dirty repository fails fast in Chinese at validation stage.
      const dirtyRun = capture();
      assert.equal(
        await main(
          ["go", "修复按钮防抖", "--project", repo, "--state-root", stateRoot, "--executor", "fake"],
          dirtyRun.io
        ),
        1
      );
      assert.match(dirtyRun.stderr(), /目标仓库存在 1 处未提交改动.*NOTES\.md/);
      await assert.rejects(access(morningLogPath(stateRoot)), { code: "ENOENT" });
    }
  );
});

test("go --dry-run detects Cargo.toml checks with deterministic hashed targetDir and non-blocking thorough defaults", async () => {
  await withTempGitRepo(
    {
      "Cargo.toml": '[package]\nname = "demo_crate"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n"
    },
    async ({ repo, stateRoot }) => {
      const fast = capture();
      assert.equal(
        await main(["go", "优化加法边界", "--project", repo, "--state-root", stateRoot, "--dry-run", "--json"], fast.io),
        0,
        fast.stderr()
      );
      const fastPlan = JSON.parse(fast.stdout()) as {
        project: string;
        reviewOnFinish: boolean;
        ecosystem: string;
        detectedChecks: Array<{ label: string }>;
        taskSpec: {
          budget: { checkSeconds: number };
          checks: Array<{ args: string[] }>;
          write: { allow: string[]; protect: string[] };
        };
      };
      assert.equal(fastPlan.ecosystem, "rust");
      assert.equal(fastPlan.reviewOnFinish, false);
      assert.deepEqual(fastPlan.detectedChecks.map(c => c.label), ["cargo test"]);
      assert.deepEqual(fastPlan.taskSpec.write.allow, ["src"]);
      assert.ok(fastPlan.taskSpec.write.protect.includes("Cargo.toml"));
      assert.equal(fastPlan.taskSpec.budget.checkSeconds, 60);

      const expectedHash = hashProjectCacheKey(fastPlan.project);
      const expectedTargetDir = path.join(stateRoot, "go-cache", "cargo", expectedHash);
      const fastPayload = JSON.parse(fastPlan.taskSpec.checks[0]!.args.slice(2).join("")) as {
        kind: string;
        projectHash: string;
        targetDir: string;
      };
      assert.equal(fastPayload.kind, "cargo");
      assert.equal(fastPayload.projectHash, expectedHash);
      assert.equal(fastPayload.targetDir, expectedTargetDir);

      const thorough = capture();
      assert.equal(
        await main(
          ["go", "优化加法边界", "--mode", "thorough", "--project", repo, "--state-root", stateRoot, "--dry-run", "--json"],
          thorough.io
        ),
        0,
        thorough.stderr()
      );
      const thoroughPlan = JSON.parse(thorough.stdout()) as {
        reviewOnFinish: boolean;
        detectedChecks: Array<{ label: string }>;
        taskSpec: {
          budget: { checkSeconds: number };
          checks: Array<{ args: string[] }>;
        };
      };
      assert.equal(thoroughPlan.reviewOnFinish, false, "thorough mode must not force reviewOnFinish");
      assert.deepEqual(thoroughPlan.detectedChecks.map(c => c.label), ["cargo check", "cargo test"]);
      assert.equal(thoroughPlan.taskSpec.budget.checkSeconds, 240);
      for (const check of thoroughPlan.taskSpec.checks) {
        const payload = JSON.parse(check.args.slice(2).join("")) as { targetDir: string };
        assert.equal(payload.targetDir, expectedTargetDir, "all Rust checks share one deterministic per-project targetDir");
      }
    }
  );
});

test("go --dry-run detects pyproject.toml pytest and ruff checks", async () => {
  await withTempGitRepo(
    {
      "pyproject.toml": '[project]\nname = "demo-py"\nversion = "0.1.0"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n\n[tool.ruff]\nline-length = 100\n',
      "src/app.py": "def greet() -> str:\n    return 'hi'\n",
      "tests/test_app.py": "from app import greet\n\ndef test_greet():\n    assert greet() == 'hi'\n"
    },
    async ({ repo, stateRoot }) => {
      const thorough = capture();
      assert.equal(
        await main(
          ["go", "补充空字符串问候处理", "--mode", "thorough", "--project", repo, "--state-root", stateRoot, "--dry-run", "--json"],
          thorough.io
        ),
        0,
        thorough.stderr()
      );
      const plan = JSON.parse(thorough.stdout()) as {
        ecosystem: string;
        reviewOnFinish: boolean;
        detectedChecks: Array<{ label: string }>;
        taskSpec: { write: { allow: string[]; protect: string[] } };
      };
      assert.equal(plan.ecosystem, "python");
      assert.equal(plan.reviewOnFinish, false);
      assert.deepEqual(plan.detectedChecks.map(c => c.label), ["pytest -q", "ruff check ."]);
      assert.deepEqual(plan.taskSpec.write.allow, ["src"]);
      assert.ok(plan.taskSpec.write.protect.includes("pyproject.toml"));
      assert.ok(plan.taskSpec.write.protect.includes("tests"));
    }
  );
});

test("morning prints empty-state guidance, surfaces top 3 changedPaths, and marks deleted candidatePath as [已清理]", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sparkle-morning-unit-"));
  const stateRoot = path.join(root, "state");
  const projectA = path.resolve(root, "proj-alpha");
  const projectB = path.resolve(root, "proj-beta");
  const candAlpha = path.join(stateRoot, "candidates", "cand_alpha_01");
  try {
    // 1. Empty state (human)
    const emptyHuman = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot], emptyHuman.io), 0, emptyHuman.stderr());
    assert.match(emptyHuman.stdout(), /暂无任务记录/);
    assert.match(emptyHuman.stdout(), /pi-sparkle go "/);

    // 2. Empty state (--json)
    const emptyJson = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot, "--json"], emptyJson.io), 0, emptyJson.stderr());
    const emptyReport = JSON.parse(emptyJson.stdout()) as {
      type: string;
      totalMatched: number;
      entries: unknown[];
      exampleCommand: string;
    };
    assert.equal(emptyReport.type, "MORNING_REPORT");
    assert.equal(emptyReport.totalMatched, 0);
    assert.deepEqual(emptyReport.entries, []);
    assert.match(emptyReport.exampleCommand, /pi-sparkle go/);

    // 3. Populate two records across two projects (create candAlpha dir so it is live [待确认] initially)
    await mkdir(candAlpha, { recursive: true });
    const entry1: MorningLogEntry = {
      schemaVersion: 1,
      timestamp: "2026-12-08T01:15:00.000Z",
      project: projectA,
      projectName: "proj-alpha",
      objective: "修复结账金额四舍五入误差",
      mode: "fast",
      executor: "pi",
      status: "accepted",
      verdictSummary: "独立校验通过（候选隔离保留，待你确认）",
      checks: ["node --test test/math.test.js"],
      modifiedFiles: 4,
      changedPaths: ["src/money.js", "src/cart.js", "src/tax.js", "src/extra.js"],
      runId: "run_alpha_01",
      candidateId: "cand_alpha_01",
      candidatePath: candAlpha,
      applyHint: `git -C "${candAlpha}" add -N .`,
      discardHint: `git -C "${projectA}" worktree remove --force "${candAlpha}"`,
      actionHint: "apply: git apply ｜ discard: git worktree remove"
    };
    const entry2: MorningLogEntry = {
      schemaVersion: 1,
      timestamp: "2026-12-08T02:30:00.000Z",
      project: projectB,
      projectName: "proj-beta",
      objective: "清理过期缓存键",
      mode: "thorough",
      executor: "fake",
      status: "applied",
      verdictSummary: "独立校验通过，已人工确认应用",
      checks: ["pnpm test"],
      modifiedFiles: 1,
      changedPaths: ["src/cache.ts"],
      runId: "run_beta_02",
      candidateId: "cand_beta_02",
      candidatePath: path.join(stateRoot, "candidates", "cand_beta_02"),
      applyHint: "已应用到项目源码",
      discardHint: "候选目录已清理",
      actionHint: "改动已写入项目源码，无需重复 apply"
    };
    await appendMorningLogEntry(stateRoot, entry1);
    await appendMorningLogEntry(stateRoot, entry2);

    // Every entry card must be at most 3 lines.
    for (const sample of [entry1, entry2]) {
      const rendered = renderMorningEntryLines(sample);
      const lines = rendered.trimEnd().split("\n");
      assert.ok(lines.length <= 3, `expected <= 3 lines per entry, got ${lines.length}:\n${rendered}`);
    }

    // 4. Human digest (both entries, newest first, top 3 changedPaths surfaced on line 2)
    const humanAll = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot], humanAll.io), 0, humanAll.stderr());
    const text = humanAll.stdout();
    assert.ok(text.indexOf("清理过期缓存键") < text.indexOf("修复结账金额四舍五入误差"), "most recent entry should appear first");
    assert.match(text, /\[已应用\]/);
    assert.match(text, /\[待确认\]/);
    assert.match(text, /\[src\/money\.js, src\/cart\.js, src\/tax\.js 等\+1\]/);
    assert.doesNotMatch(text, /src\/extra\.js/);
    assert.equal(text.trimEnd().split("\n").length, 6, "2 entries * 3 lines = 6 lines");

    // 5. Delete candidate directory -> morning marks accepted entry as [已清理] instead of [待确认]
    await rm(candAlpha, { recursive: true, force: true });
    const afterClean = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot], afterClean.io), 0, afterClean.stderr());
    assert.match(afterClean.stdout(), /\[已清理\].*修复结账金额四舍五入误差/);
    assert.doesNotMatch(afterClean.stdout(), /\[待确认\]/);
    assert.match(afterClean.stdout(), /候选目录已清理/);

    // 6. Filter by --project and --limit with --json
    const filteredJson = capture();
    assert.equal(
      await main(["morning", "--state-root", stateRoot, "--project", projectA, "--limit", "1", "--json"], filteredJson.io),
      0,
      filteredJson.stderr()
    );
    const report = JSON.parse(filteredJson.stdout()) as {
      type: string;
      totalMatched: number;
      entries: MorningLogEntry[];
    };
    assert.equal(report.type, "MORNING_REPORT");
    assert.equal(report.totalMatched, 1);
    assert.equal(report.entries.length, 1);
    assert.equal(report.entries[0]!.objective, "修复结账金额四舍五入误差");
    assert.equal(report.entries[0]!.modifiedFiles, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("morning tolerates truncated trailing JSONL lines with a stderr warning while rejecting middle-line corruption", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sparkle-morning-trunc-"));
  const stateRoot = path.join(root, "state");
  const project = path.resolve(root, "proj");
  try {
    const validEntry: MorningLogEntry = {
      schemaVersion: 1,
      timestamp: "2026-12-08T03:00:00.000Z",
      project,
      projectName: "proj",
      objective: "验证断电截断容错",
      mode: "fast",
      executor: "fake",
      status: "applied",
      verdictSummary: "独立校验通过，已人工确认应用",
      checks: ["node --test"],
      modifiedFiles: 1,
      changedPaths: ["src/ok.ts"],
      runId: "run_ok_01",
      candidateId: "cand_ok_01",
      candidatePath: null,
      applyHint: "已应用到项目源码",
      discardHint: "候选目录已清理",
      actionHint: "改动已写入项目源码，无需重复 apply"
    };
    const logFile = await appendMorningLogEntry(stateRoot, validEntry);

    // Case A: torn trailing JSON fragment without newline
    await appendFile(logFile, '{"schemaVersion":1,"objective":"断电半行', "utf8");
    const outNoNl = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot, "--json"], outNoNl.io), 0);
    assert.match(outNoNl.stderr(), /warning: ignored truncated morning-log\.jsonl at line 2/);
    const reportA = JSON.parse(outNoNl.stdout()) as { totalMatched: number; entries: MorningLogEntry[] };
    assert.equal(reportA.totalMatched, 1);
    assert.equal(reportA.entries[0]!.objective, "验证断电截断容错");

    // Case B: torn trailing JSON fragment with trailing newline
    await appendFile(logFile, "\n", "utf8");
    const outWithNl = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot], outWithNl.io), 0);
    assert.match(outWithNl.stderr(), /warning: ignored truncated morning-log\.jsonl at line 2/);
    assert.match(outWithNl.stdout(), /验证断电截断容错/);

    // Case C: durable appendMorningLogEntry repairs torn tail when no newline was present,
    // whereas middle-line corruption (corrupt line 2 followed by valid line 3) fails closed.
    await appendFile(logFile, `${JSON.stringify(validEntry)}\n`, "utf8");
    const middleCorrupt = capture();
    assert.equal(await main(["morning", "--state-root", stateRoot], middleCorrupt.io), 1);
    assert.match(middleCorrupt.stderr(), /morning-log\.jsonl is corrupt at line 2/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("multi-line and quoted objectives are sanitized to <=3 lines without unescaped quotes or command substitution", async () => {
  await withTempGitRepo(
    {
      "package.json": JSON.stringify({ name: "sanitize-demo", scripts: { test: "node --test test/a.test.js" } }),
      "src/a.js": "export const a = 1;\n",
      "test/a.test.js": "import assert from 'node:assert/strict'; assert.equal(1, 1);\n"
    },
    async ({ repo, stateRoot }) => {
      const nastyObjective = '第一行 "双引号"\n第二行 $(whoami) `id`\r\n第三行 \\ 路径';
      const plan = await buildAutoTaskPlan({
        objective: nastyObjective,
        mode: "fast",
        executor: "fake",
        project: repo,
        stateRoot
      });

      for (const status of ["discarded", "accepted", "cancelled", "refused"] as const) {
        const entry = buildMorningEntry({
          plan,
          status,
          changedPaths: []
        });
        assert.doesNotMatch(entry.applyHint, /[\r\n]/, `${status} applyHint must be single-line`);
        assert.doesNotMatch(entry.actionHint, /[\r\n]/, `${status} actionHint must be single-line`);
        assert.doesNotMatch(entry.actionHint, /[^\\]\$\(|[^\\]`/, `${status} actionHint must escape $() and backticks`);

        const rendered = renderMorningEntryLines(entry);
        const lines = rendered.trimEnd().split("\n");
        assert.equal(lines.length, 3, `expected exact 3 lines for ${status}, got:\n${rendered}`);
      }
    }
  );
});

test("go enforces state-root outside project before --dry-run, detects hardlinked manifests, normalizes symlink --project, and preserves Win32 minimalHostEnv", async () => {
  await withTempGitRepo(
    {
      "package.json": JSON.stringify({ name: "hardlink-demo", scripts: { test: "node --test test/a.test.js" } }),
      "src/a.js": "export const a = 1;\n",
      "test/a.test.js": "import assert from 'node:assert/strict'; assert.equal(1, 1);\n"
    },
    async ({ root, repo, stateRoot }) => {
      // 1. --state-root inside --project fails even with --dry-run
      const insideState = path.join(repo, ".inside-state");
      const badState = capture();
      assert.equal(
        await main(["go", "测试状态目录越界", "--project", repo, "--state-root", insideState, "--dry-run"], badState.io),
        1
      );
      assert.match(badState.stderr(), /outside the source repository/i);

      // 2. Hardlinked package.json (nlink > 1) is still detected as Node and protected
      const hardlinkPeer = path.join(root, "package.hardlink.json");
      await link(path.join(repo, "package.json"), hardlinkPeer);
      const pkgStat = await lstat(path.join(repo, "package.json"));
      assert.ok(pkgStat.nlink >= 2, "expected hardlink nlink >= 2");

      const plan = await buildAutoTaskPlan({
        objective: "硬链接仓库生态识别",
        mode: "fast",
        executor: "fake",
        project: repo,
        stateRoot
      });
      assert.equal(plan.ecosystem, "node");
      assert.ok(plan.taskSpec.write.protect.includes("package.json"));

      // 3. morning --project resolves directory junction/symlink to match physical project path
      const entry = buildMorningEntry({ plan, status: "applied", changedPaths: ["src/a.js"] });
      await appendMorningLogEntry(stateRoot, entry);
      const aliasDir = path.join(root, "repo-link");
      await symlink(repo, aliasDir, process.platform === "win32" ? "junction" : "dir");

      const viaAlias = capture();
      assert.equal(
        await main(["morning", "--state-root", stateRoot, "--project", aliasDir, "--json"], viaAlias.io),
        0,
        viaAlias.stderr()
      );
      const report = JSON.parse(viaAlias.stdout()) as { totalMatched: number };
      assert.equal(report.totalMatched, 1);

      // 4. minimalHostEnv preserves SystemDrive, ProgramFiles, ProgramFiles(x86), VSCMD_* and up to 4096-char values
      const longVal = "x".repeat(3600);
      const tooLongVal = "y".repeat(4097);
      const syntheticEnv: NodeJS.ProcessEnv = {
        SystemRoot: "C:\\Windows",
        SystemDrive: "D:",
        ProgramFiles: "C:\\Program Files",
        "ProgramFiles(x86)": "C:\\Program Files (x86)",
        VSCMD_ARG_TGT_ARCH: "x64",
        VSCMD_VER: "17.12.0",
        TEMP: longVal,
        HOME: longVal
      };
      const builtEnv = minimalHostEnv([], { EXTRA_OK: longVal, EXTRA_TOO_LONG: tooLongVal }, syntheticEnv);
      assert.equal(builtEnv.EXTRA_OK, longVal);
      assert.equal(builtEnv.EXTRA_TOO_LONG, undefined);
      if (process.platform === "win32") {
        assert.equal(builtEnv.SystemDrive, "D:");
        assert.equal(builtEnv.ProgramFiles, "C:\\Program Files");
        assert.equal(builtEnv["ProgramFiles(x86)"], "C:\\Program Files (x86)");
        assert.equal(builtEnv.VSCMD_ARG_TGT_ARCH, "x64");
        assert.equal(builtEnv.VSCMD_VER, "17.12.0");
        assert.equal(builtEnv.TEMP, longVal);
      } else {
        assert.equal(builtEnv.HOME, longVal);
      }
    }
  );
});

test("go and morning reject invalid flags cleanly", async () => {
  const missingObjective = capture();
  assert.equal(await main(["go"], missingObjective.io), 1);
  assert.match(missingObjective.stderr(), /go requires exactly one/);

  const badMode = capture();
  assert.equal(await main(["go", "测试", "--mode", "turbo", "--dry-run"], badMode.io), 1);
  assert.match(badMode.stderr(), /--mode must be "fast" or "thorough"/);

  const badLimit = capture();
  assert.equal(await main(["morning", "--limit", "0"], badLimit.io), 1);
  assert.match(badLimit.stderr(), /--limit must be an integer/);

  const bothActions = capture();
  assert.equal(await main(["morning", "--apply", "1", "--discard", "1"], bothActions.io), 1);
  assert.match(bothActions.stderr(), /--apply and --discard cannot be used together/);
});

test("morning --html renders escaped self-contained report and --apply/--discard manage real candidate worktrees", async () => {
  await withTempGitRepo(
    {
      "package.json": JSON.stringify({ name: "morning-apply-demo", scripts: { test: "node --test" } }),
      "src/app.js": "export const value = 1;\n"
    },
    async ({ root, repo, stateRoot }) => {
      const baseRev = spawnSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).stdout.trim();
      const candApply = path.join(stateRoot, "candidates", "cand_apply_01");
      const candDiscard = path.join(stateRoot, "candidates", "cand_discard_02");
      await mkdir(path.dirname(candApply), { recursive: true });
      git(repo, ["worktree", "add", "--detach", candApply, baseRev]);
      git(repo, ["worktree", "add", "--detach", candDiscard, baseRev]);

      // Mutate candidate 1 (modify tracked + add untracked UTF-8 file)
      await writeFile(path.join(candApply, "src/app.js"), "export const value = 42;\n", "utf8");
      await writeFile(path.join(candApply, "src/extra.js"), 'export const note = "你好晨报";\n', "utf8");

      const entryApply: MorningLogEntry = {
        schemaVersion: 1,
        timestamp: "2026-12-09T02:00:00.000Z",
        project: repo,
        projectName: "morning-apply-demo",
        objective: '修复 <script>alert("xss")</script> 边界',
        mode: "fast",
        executor: "pi",
        status: "accepted",
        verdictSummary: "独立校验通过（候选隔离保留，待你确认）",
        checks: ["node --test"],
        modifiedFiles: 2,
        changedPaths: ["src/app.js", "src/extra.js"],
        runId: "run_apply_01",
        candidateId: "cand_apply_01",
        candidatePath: candApply,
        sourceRevision: baseRev,
        applyHint: `git -C "${candApply}" diff ${baseRev} --binary`,
        discardHint: `git -C "${repo}" worktree remove --force "${candApply}"`,
        actionHint: "pi-sparkle morning --apply cand_apply_01"
      };
      const entryDiscard: MorningLogEntry = {
        ...entryApply,
        timestamp: "2026-12-09T02:05:00.000Z",
        objective: "实验性重构（准备丢弃）",
        runId: "run_discard_02",
        candidateId: "cand_discard_02",
        candidatePath: candDiscard,
        modifiedFiles: 1,
        changedPaths: ["src/app.js"]
      };
      await appendMorningLogEntry(stateRoot, entryApply);
      await appendMorningLogEntry(stateRoot, entryDiscard);

      // 1. Generate --html report and verify HTML escaping + 1-step apply/discard commands
      const htmlPath = path.join(root, "digest.html");
      const htmlOut = capture();
      assert.equal(
        await main(["morning", "--state-root", stateRoot, "--html-out", htmlPath], htmlOut.io),
        0,
        htmlOut.stderr()
      );
      assert.match(htmlOut.stdout(), /晨报 HTML 已生成/);
      const htmlText = await readFile(htmlPath, "utf8");
      assert.doesNotMatch(htmlText, /<script>alert/);
      assert.match(htmlText, /&lt;script&gt;alert/);
      assert.match(htmlText, /pi-sparkle morning --apply cand_apply_01/);
      assert.match(htmlText, /pi-sparkle morning --discard cand_discard_02/);

      // 2. Discard candidate 2 by candidateId (source untouched, worktree removed)
      const discardOut = capture();
      assert.equal(
        await main(["morning", "--state-root", stateRoot, "--discard", "cand_discard_02", "--json"], discardOut.io),
        0,
        discardOut.stderr()
      );
      const discarded = JSON.parse(discardOut.stdout()) as { type: string; removedWorktree: boolean };
      assert.equal(discarded.type, "MORNING_DISCARDED");
      assert.equal(discarded.removedWorktree, true);
      await assert.rejects(access(candDiscard), { code: "ENOENT" });

      // 3. Refuse --apply if target repo is dirty
      await writeFile(path.join(repo, "DIRTY.tmp"), "uncommitted\n", "utf8");
      const dirtyApply = capture();
      assert.equal(
        await main(["morning", "--state-root", stateRoot, "--apply", "cand_apply_01"], dirtyApply.io),
        1
      );
      assert.match(dirtyApply.stderr(), /uncommitted changes/i);
      await rm(path.join(repo, "DIRTY.tmp"));

      // 4. Apply candidate 1 cleanly and verify both tracked + untracked files landed and worktree cleaned
      const applyOut = capture();
      assert.equal(
        await main(["morning", "--state-root", stateRoot, "--apply", "cand_apply_01", "--json"], applyOut.io),
        0,
        applyOut.stderr()
      );
      const applied = JSON.parse(applyOut.stdout()) as { type: string; removedWorktree: boolean; modifiedFiles: number };
      assert.equal(applied.type, "MORNING_APPLIED");
      assert.equal(applied.removedWorktree, true);
      assert.equal(applied.modifiedFiles, 2);
      assert.equal(await readFile(path.join(repo, "src/app.js"), "utf8"), "export const value = 42;\n");
      assert.equal(await readFile(path.join(repo, "src/extra.js"), "utf8"), 'export const note = "你好晨报";\n');
      await assert.rejects(access(candApply), { code: "ENOENT" });

      // 5. Re-applying an already-settled candidate is rejected cleanly
      const reApply = capture();
      assert.equal(
        await main(["morning", "--state-root", stateRoot, "--apply", "cand_apply_01"], reApply.io),
        1
      );
      assert.match(reApply.stderr(), /already been applied|status "applied"/i);
    }
  );
});
