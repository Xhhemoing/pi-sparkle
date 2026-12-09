import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { goCommand, HOST_EXEC_WRAPPER, minimalHostEnv, morningLogPath, type MorningLogEntry } from "../../../src/cli/go-morning.js";
import { main, type CliIo } from "../../../src/cli/main.js";
import { saveProvidersConfig } from "../../../src/config/providers-config.js";
import { startLoopbackOpenAiProvider } from "../../helpers/loopback-openai-provider.js";

const CLI = fileURLToPath(new URL("../../../src/cli/main.ts", import.meta.url));
const TSX = import.meta.resolve("tsx");
const LOOPBACK_MODEL = "loopback-go";

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function capture(): { io: CliIo; stdout: () => string; stderr: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: text => out.push(text), stderr: text => err.push(text) },
    stdout: () => out.join(""),
    stderr: () => err.join("")
  };
}

function cleanSubprocessEnv(root: string, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "Path", "SystemRoot", "SYSTEMROOT", "SystemDrive", "SYSTEMDRIVE",
    "WINDIR", "ComSpec", "PATHEXT", "ProgramFiles", "ProgramFiles(x86)"
  ]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TEMP: root,
    TMP: root,
    TMPDIR: root,
    PI_API_KEY: "synthetic-loopback-key"
  });
  return env;
}

async function createIsolatedProjectFixture(options: { useWrapperScript?: boolean } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "sparkle-go-e2e-"));
  const repo = path.join(root, "sample-project");
  const stateRoot = path.join(root, "state");
  const home = path.join(root, "home");

  await mkdir(path.join(repo, "src"), { recursive: true });
  await mkdir(path.join(repo, "test"), { recursive: true });
  await mkdir(home, { recursive: true });

  await writeFile(path.join(repo, ".gitattributes"), "* text=auto eol=lf\n", "utf8");
  // When useWrapperScript is true, quotes/parens bypass the simple `node ...` fast path
  // so `detectNodeChecks` exercises `npm test` through `HOST_EXEC_WRAPPER` (and `.cmd` on Win32).
  const testScript = options.useWrapperScript === true
    ? 'node -e "require(\'./test/greeting.test.cjs\')"'
    : "node --test test/greeting.test.cjs";
  await writeFile(
    path.join(repo, "package.json"),
    JSON.stringify({
      name: "sample-project",
      version: "1.0.0",
      scripts: {
        test: testScript
      }
    }, null, 2) + "\n",
    "utf8"
  );
  await writeFile(path.join(repo, "src/greeting.cjs"), 'module.exports = { greet: () => "hello" };\n', "utf8");
  await writeFile(
    path.join(repo, "test/greeting.test.cjs"),
    options.useWrapperScript === true
      ? [
          'const assert = require("node:assert/strict");',
          'const { greet } = require("../src/greeting.cjs");',
          'assert.equal(typeof greet(), "string");',
          'assert.ok(greet().length > 0);',
          ""
        ].join("\n")
      : [
          'const assert = require("node:assert/strict");',
          'const { test } = require("node:test");',
          'const { greet } = require("../src/greeting.cjs");',
          'test("greet returns a non-empty string", () => {',
          '  assert.equal(typeof greet(), "string");',
          '  assert.ok(greet().length > 0);',
          '});',
          ""
        ].join("\n"),
    "utf8"
  );

  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, ["config", "user.name", "Go Morning E2E"]);
  git(repo, ["config", "user.email", "e2e@example.invalid"]);
  git(repo, ["add", "."]);
  git(repo, ["-c", "commit.gpgsign=false", "commit", "-m", "baseline"]);
  const revision = git(repo, ["rev-parse", "HEAD"]);

  return { root, repo, stateRoot, home, revision };
}

test("go --executor fake prints immediate Chinese startup line, suppresses internal English noise, and morning shows [已清理] after candidate removal", { timeout: 120_000 }, async () => {
  const f = await createIsolatedProjectFixture();
  try {
    const goOut = capture();
    const exitCode = await main(
      ["go", "验证基础问候模块健康度", "--project", f.repo, "--state-root", f.stateRoot, "--executor", "fake"],
      goOut.io
    );
    assert.equal(exitCode, 0, goOut.stderr());
    assert.match(goOut.stdout(), /正在执行隔离候选任务 \[fast\]：验证基础问候模块健康度/);
    assert.match(goOut.stdout(), /独立校验通过/);
    assert.doesNotMatch(goOut.stdout(), /TaskSpec accepted:|Host evidence:|Effects settled:/);

    // User source repository must remain 100% clean and at original HEAD.
    assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.revision);
    assert.equal(git(f.repo, ["status", "--porcelain=v1", "--untracked-files=all"]), "");
    assert.equal(
      await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"),
      'module.exports = { greet: () => "hello" };\n'
    );

    // morning-log.jsonl must contain 1 structured entry.
    const rawLog = await readFile(morningLogPath(f.stateRoot), "utf8");
    const lines = rawLog.trim().split("\n");
    assert.equal(lines.length, 1);
    const logged = JSON.parse(lines[0]!) as MorningLogEntry;
    assert.equal(logged.objective, "验证基础问候模块健康度");
    assert.equal(logged.status, "accepted");
    assert.equal(logged.executor, "fake");
    assert.equal(logged.modifiedFiles, 0);
    assert.ok(typeof logged.runId === "string" && logged.runId.startsWith("run_"));
    assert.ok(typeof logged.candidatePath === "string" && logged.candidatePath.length > 0);
    await access(logged.candidatePath);

    // morning CLI reads the record in both human (<=3 lines) and --json modes.
    const morningHuman = capture();
    assert.equal(await main(["morning", "--state-root", f.stateRoot], morningHuman.io), 0, morningHuman.stderr());
    assert.match(morningHuman.stdout(), /\[待确认\].*验证基础问候模块健康度/);
    assert.ok(morningHuman.stdout().trimEnd().split("\n").length <= 3);

    const morningJson = capture();
    assert.equal(await main(["morning", "--state-root", f.stateRoot, "--json"], morningJson.io), 0, morningJson.stderr());
    const report = JSON.parse(morningJson.stdout()) as { totalMatched: number; entries: MorningLogEntry[] };
    assert.equal(report.totalMatched, 1);
    assert.equal(report.entries[0]!.runId, logged.runId);

    // Remove the candidate worktree and verify morning updates status badge to [已清理].
    git(f.repo, ["worktree", "remove", "--force", logged.candidatePath]);
    const cleanedHuman = capture();
    assert.equal(await main(["morning", "--state-root", f.stateRoot], cleanedHuman.io), 0, cleanedHuman.stderr());
    assert.match(cleanedHuman.stdout(), /\[已清理\].*验证基础问候模块健康度/);
    assert.doesNotMatch(cleanedHuman.stdout(), /\[待确认\]/);
  } finally {
    await rm(f.root, { recursive: true, force: true });
  }
});

test("go exercises real HOST_EXEC_WRAPPER and pipe-free applyHint lands new untracked UTF-8 Chinese files cleanly", { timeout: 180_000 }, async () => {
  const f = await createIsolatedProjectFixture({ useWrapperScript: true });
  const newChineseModule = 'module.exports = { phrase: "你好，星火清晨报告！🌅" };\n';
  const updatedGreeting = 'const { phrase } = require("./chinese-phrase.cjs");\nmodule.exports = { greet: () => phrase };\n';

  const provider = await startLoopbackOpenAiProvider({
    modelIds: [LOOPBACK_MODEL],
    scriptedResponse: turn => ({
      toolCalls: turn === 1
        ? [
            { name: "sparkle_write_file", arguments: { path: "src/chinese-phrase.cjs", contents: newChineseModule } },
            { name: "sparkle_write_file", arguments: { path: "src/greeting.cjs", contents: updatedGreeting } }
          ]
        : [{ name: "sparkle_report_task_result", arguments: { verification: "PASSED", summary: "added untracked UTF-8 Chinese module" } }]
    })
  });

  const savedKeys = ["HOME", "USERPROFILE", "PI_PROVIDER", "PI_MODEL", "PI_API_KEY", "PI_THINKING_LEVEL"] as const;
  const savedEnv = new Map(savedKeys.map(key => [key, process.env[key]]));

  try {
    await saveProvidersConfig(f.stateRoot, {
      version: 1,
      enabled: [`loopback/${LOOPBACK_MODEL}`],
      primary: `loopback/${LOOPBACK_MODEL}`,
      fast: `loopback/${LOOPBACK_MODEL}`,
      customProviders: [{
        id: "loopback",
        baseUrl: provider.baseUrl,
        models: [{ id: LOOPBACK_MODEL, contextWindow: 8192, maxTokens: 256, inputCostPerMTok: 1, outputCostPerMTok: 2 }]
      }]
    });

    process.env.HOME = f.home;
    process.env.USERPROFILE = f.home;
    delete process.env.PI_PROVIDER;
    delete process.env.PI_MODEL;
    delete process.env.PI_THINKING_LEVEL;
    process.env.PI_API_KEY = "synthetic-loopback-key";

    const fastOut = capture();
    const code = await main(
      ["go", "新增中文问候子模块", "--project", f.repo, "--state-root", f.stateRoot, "--executor", "pi", "--json"],
      fastOut.io
    );
    assert.equal(code, 0, fastOut.stderr());

    // Source repo remains untouched before applying.
    await assert.rejects(access(path.join(f.repo, "src/chinese-phrase.cjs")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"), 'module.exports = { greet: () => "hello" };\n');
    assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.revision);

    const records = fastOut.stdout().trim().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
    const logged = records.find(r => r.type === "GO_MORNING_LOGGED") as { entry: MorningLogEntry } | undefined;
    assert.ok(logged);
    assert.equal(logged.entry.status, "accepted");
    assert.deepEqual(logged.entry.checks, ["npm test"], "must execute via HOST_EXEC_WRAPPER rather than direct node fast-path");
    assert.equal(logged.entry.modifiedFiles, 2);
    assert.deepEqual(logged.entry.changedPaths, ["src/chinese-phrase.cjs", "src/greeting.cjs"]);
    assert.doesNotMatch(logged.entry.applyHint, /\|/, "applyHint must be pipe-free");
    assert.match(logged.entry.applyHint, /--binary --output/);

    // morning human output surfaces changedPaths on line 2.
    const morningOut = capture();
    assert.equal(await main(["morning", "--state-root", f.stateRoot], morningOut.io), 0, morningOut.stderr());
    assert.match(morningOut.stdout(), /\[src\/chinese-phrase\.cjs, src\/greeting\.cjs\]/);

    // Execute the exact applyHint command chain via system shell (cmd.exe on Windows, sh on POSIX).
    const applyRun = spawnSync(logged.entry.applyHint, {
      cwd: f.root,
      shell: true,
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(applyRun.status, 0, `applyHint failed: ${applyRun.stderr}\n${applyRun.stdout}`);

    // Both the modified tracked file and the brand-new untracked UTF-8 Chinese file must land losslessly!
    assert.equal(await readFile(path.join(f.repo, "src/chinese-phrase.cjs"), "utf8"), newChineseModule);
    assert.equal(await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"), updatedGreeting);
    const verifyApplied = spawnSync(process.execPath, ["test/greeting.test.cjs"], {
      cwd: f.repo,
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(verifyApplied.status, 0, verifyApplied.stderr);
  } finally {
    for (const [key, val] of savedEnv) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await provider.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("non-TTY thorough mode completes without blocking stdin, logs morning entry, and works via symlinked CLI entrypoint", { timeout: 180_000 }, async () => {
  const f = await createIsolatedProjectFixture();
  const updatedSource = 'module.exports = { greet: () => "hello, thorough overnight!" };\n';
  const provider = await startLoopbackOpenAiProvider({
    modelIds: [LOOPBACK_MODEL],
    scriptedResponse: turn => ({
      toolCalls: turn === 1
        ? [{ name: "sparkle_write_file", arguments: { path: "src/greeting.cjs", contents: updatedSource } }]
        : [{ name: "sparkle_report_task_result", arguments: { verification: "PASSED", summary: "overnight thorough edit" } }]
    })
  });

  try {
    await saveProvidersConfig(f.stateRoot, {
      version: 1,
      enabled: [`loopback/${LOOPBACK_MODEL}`],
      primary: `loopback/${LOOPBACK_MODEL}`,
      fast: `loopback/${LOOPBACK_MODEL}`,
      customProviders: [{
        id: "loopback",
        baseUrl: provider.baseUrl,
        models: [{ id: LOOPBACK_MODEL, contextWindow: 8192, maxTokens: 256, inputCostPerMTok: 1, outputCostPerMTok: 2 }]
      }]
    });

    // Attempt a symlink to main.ts to verify realpathSync entrypoint matching at main.ts:2475
    // (falls back to CLI on Windows hosts without symlink privilege).
    let cliEntry = CLI;
    const symlinkCli = path.join(f.root, "sparkle-shim.ts");
    try {
      await symlink(CLI, symlinkCli, "file");
      cliEntry = symlinkCli;
    } catch {
      cliEntry = CLI;
    }

    const env = cleanSubprocessEnv(f.root, f.home);

    // Keep stdin pipe OPEN without writing anything: if thorough blocked on stdin, this would hang and time out!
    const thoroughNonTty = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          "--import", TSX, cliEntry,
          "go", "夜间无人值守深度校验",
          "--mode", "thorough",
          "--review",
          "--project", f.repo,
          "--state-root", f.stateRoot,
          "--executor", "pi"
        ],
        { cwd: f.root, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", reject);
      child.once("close", code => resolve({ code, stdout, stderr }));
    });

    assert.equal(thoroughNonTty.code, 0, thoroughNonTty.stderr);
    assert.match(thoroughNonTty.stdout, /正在执行隔离候选任务 \[thorough\]：夜间无人值守深度校验/);
    assert.match(thoroughNonTty.stdout, /摘要：独立校验通过（候选隔离保留，待你确认）（改动 1 个文件）/);
    assert.doesNotMatch(thoroughNonTty.stdout, /TaskSpec accepted:/);
    assert.doesNotMatch(thoroughNonTty.stderr, /Candidate review:/, "non-TTY must never prompt on stdin");

    // Source remains clean; morning log recorded the accepted entry!
    assert.equal(await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"), 'module.exports = { greet: () => "hello" };\n');
    const morningRes = capture();
    assert.equal(await main(["morning", "--state-root", f.stateRoot, "--json"], morningRes.io), 0, morningRes.stderr());
    const report = JSON.parse(morningRes.stdout()) as { totalMatched: number; entries: MorningLogEntry[] };
    assert.equal(report.totalMatched, 1);
    assert.equal(report.entries[0]!.status, "accepted");
    assert.equal(report.entries[0]!.modifiedFiles, 1);
  } finally {
    await provider.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("interactive review re-prompts on invalid input, defaults empty line to retain, and skips prompt on failed checks", { timeout: 180_000 }, async () => {
  const f = await createIsolatedProjectFixture();
  const updatedSource = 'module.exports = { greet: () => "hello, reviewed!" };\n';
  let shouldBreakTest = false;
  const provider = await startLoopbackOpenAiProvider({
    modelIds: [LOOPBACK_MODEL],
    scriptedResponse: turn => ({
      toolCalls: turn % 2 === 1
        ? [{
            name: "sparkle_write_file",
            arguments: {
              path: "src/greeting.cjs",
              contents: shouldBreakTest ? 'module.exports = { greet: () => "" };\n' : updatedSource
            }
          }]
        : [{ name: "sparkle_report_task_result", arguments: { verification: "PASSED", summary: "done" } }]
    })
  });

  const savedKeys = ["HOME", "USERPROFILE", "PI_PROVIDER", "PI_MODEL", "PI_API_KEY", "PI_THINKING_LEVEL"] as const;
  const savedEnv = new Map(savedKeys.map(key => [key, process.env[key]]));

  try {
    await saveProvidersConfig(f.stateRoot, {
      version: 1,
      enabled: [`loopback/${LOOPBACK_MODEL}`],
      primary: `loopback/${LOOPBACK_MODEL}`,
      fast: `loopback/${LOOPBACK_MODEL}`,
      customProviders: [{
        id: "loopback",
        baseUrl: provider.baseUrl,
        models: [{ id: LOOPBACK_MODEL, contextWindow: 8192, maxTokens: 256, inputCostPerMTok: 1, outputCostPerMTok: 2 }]
      }]
    });

    process.env.HOME = f.home;
    process.env.USERPROFILE = f.home;
    delete process.env.PI_PROVIDER;
    delete process.env.PI_MODEL;
    delete process.env.PI_THINKING_LEVEL;
    process.env.PI_API_KEY = "synthetic-loopback-key";

    const runTtyGo = async (stdinText: string) => {
      const out = capture();
      const code = await goCommand(
        ["交互审阅测试", "--review", "--project", f.repo, "--state-root", f.stateRoot, "--executor", "pi"],
        out.io,
        { stdinIsTTY: true, reviewInput: Readable.from([stdinText]) }
      );
      return { code, stdout: out.stdout(), stderr: out.stderr() };
    };

    // 1. Empty line defaults to retain (exitCode 0, status accepted, source untouched)
    const emptyLineRes = await runTtyGo("\n");
    assert.equal(emptyLineRes.code, 0, emptyLineRes.stderr);
    assert.equal(await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"), 'module.exports = { greet: () => "hello" };\n');

    // 2. Invalid choice "y" re-prompts instead of crashing, then "apply" applies cleanly
    const retryApplyRes = await runTtyGo("y\napply\n");
    assert.equal(retryApplyRes.code, 0, retryApplyRes.stderr);
    assert.match(retryApplyRes.stderr, /Invalid choice; enter apply, discard or retain/);
    assert.equal(await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"), updatedSource);

    // NativeApplySession.apply already committed the verified change, leaving source clean for subcase 3
    assert.equal(git(f.repo, ["status", "--porcelain=v1", "--untracked-files=all"]), "");

    // 3. Failed check (accepted === false) must never prompt Candidate review
    shouldBreakTest = true;
    const failedRes = await runTtyGo("apply\n");
    assert.equal(failedRes.code, 1);
    assert.doesNotMatch(failedRes.stderr, /Candidate review:/);
    assert.equal(await readFile(path.join(f.repo, "src/greeting.cjs"), "utf8"), updatedSource);
  } finally {
    for (const [key, val] of savedEnv) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await provider.close();
    await rm(f.root, { recursive: true, force: true });
  }
});

test("HOST_EXEC_WRAPPER kills child process tree cleanly on timeout without leaving locked directory handles", { timeout: 30_000 }, async () => {
  const root = await mkdtemp(path.join(tmpdir(), "sparkle-wrapper-kill-"));
  const workDir = path.join(root, "locked-worktree");
  await mkdir(workDir, { recursive: true });
  try {
    const sleeperJs = path.join(root, "grandchild-sleeper.cjs");
    await writeFile(
      sleeperJs,
      'const fs = require("node:fs"); const h = fs.openSync("held.lock", "w"); setInterval(() => {}, 1000); void h;\n',
      "utf8"
    );

    let launcher: string;
    if (process.platform === "win32") {
      launcher = path.join(root, "spawn-grandchild.cmd");
      await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${sleeperJs}"\r\n`, "utf8");
    } else {
      launcher = path.join(root, "spawn-grandchild.sh");
      await writeFile(launcher, `#!/bin/sh\n"${process.execPath}" "${sleeperJs}"\n`, "utf8");
      await chmod(launcher, 0o755);
    }

    const payload = JSON.stringify({
      kind: "exec",
      exe: launcher,
      args: [],
      env: minimalHostEnv([launcher, process.execPath]),
      timeoutMs: 400
    });

    const res = spawnSync(process.execPath, ["-e", HOST_EXEC_WRAPPER, payload], {
      cwd: workDir,
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000
    });
    assert.equal(res.status, 124, `expected timeout exit 124, got ${String(res.status)}: ${res.stderr}`);
    assert.match(res.stderr, /check timed out after 400ms/);

    // Removing workDir immediately must succeed without EBUSY/EPERM from an orphaned grandchild holding held.lock.
    await rm(workDir, { recursive: true });
    await assert.rejects(access(workDir), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
