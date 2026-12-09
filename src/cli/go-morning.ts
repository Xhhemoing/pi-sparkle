import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { assertTaskSpecStateOutside } from "../development/task-preflight.js";
import type { TaskExecutionProjection } from "../development/task-session.js";
import { snapshotDevelopmentTaskSpec, type DevelopmentTaskCheck, type DevelopmentTaskSpec } from "../development/task-spec.js";
import { DomainValidationError } from "../domain/errors.js";
import { physicalDirectoryWithoutLinks } from "../native/physical-directory.js";
import { withExclusiveFileLock } from "../persist/file-lock.js";
import { appendJsonlLine, readJsonlObjects } from "../persist/jsonl.js";
import { CLI_EXIT, cliFail, warnTruncatedJsonl } from "./errors.js";
import { executeTaskSpecRun } from "./task-run.js";

export interface GoMorningIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

export type GoMode = "fast" | "thorough";
export type GoExecutorMode = "pi" | "fake";
export type DetectedEcosystem = "node" | "rust" | "python" | "generic";

export interface GitProbeSummary {
  readonly branch: string;
  readonly revision: string | null;
  readonly clean: boolean;
  readonly dirtyCount: number;
  readonly dirtyPaths: readonly string[];
}

export interface DetectedCheckSummary {
  readonly id: string;
  readonly label: string;
}

export interface AutoTaskPlan {
  readonly objective: string;
  readonly mode: GoMode;
  readonly executor: GoExecutorMode;
  readonly reviewOnFinish: boolean;
  readonly project: string;
  readonly stateRoot: string;
  readonly git: GitProbeSummary;
  readonly ecosystem: DetectedEcosystem;
  readonly detectedChecks: readonly DetectedCheckSummary[];
  readonly taskSpec: DevelopmentTaskSpec;
}

export type MorningTaskStatus = "applied" | "discarded" | "accepted" | "refused" | "failed" | "cancelled";

export interface MorningLogEntry {
  readonly schemaVersion: 1;
  readonly timestamp: string;
  readonly project: string;
  readonly projectName: string;
  readonly objective: string;
  readonly mode: GoMode;
  readonly executor: GoExecutorMode;
  readonly status: MorningTaskStatus;
  readonly verdictSummary: string;
  readonly checks: readonly string[];
  readonly modifiedFiles: number;
  readonly changedPaths: readonly string[];
  readonly runId: string | null;
  readonly candidateId: string | null;
  readonly candidatePath: string | null;
  readonly sourceRevision?: string | null;
  readonly applyHint: string;
  readonly discardHint: string;
  readonly actionHint: string;
}

export const MORNING_LOG_FILENAME = "morning-log.jsonl";
export const MORNING_HTML_FILENAME = "morning-report.html";

export const GO_USAGE = `pi-sparkle go — one-sentence TaskSpec auto-detection and isolated candidate run

Usage:
  pi-sparkle go "<objective>" [--mode fast|thorough] [--review] [--project <dir>] [--executor pi|fake] [--state-root <dir>] [--dry-run] [--json]

Probes the target Git repository, detects verification commands from package.json,
Cargo.toml or pyproject.toml, builds a validated TaskSpec, and runs it inside an
isolated candidate worktree without ever modifying source files automatically.

Options:
  --mode <fast|thorough>  fast (default) runs core checks once; thorough enables
                          richer checks and up to 3 repair attempts. Both retain
                          the isolated candidate by default without blocking stdin.
  --review                Prompt interactively (on a TTY) to apply, discard or
                          retain when independent checks accept the candidate.
  --project <dir>         Target Git repository (defaults to current directory).
  --executor <pi|fake>    pi (default) uses configured model; fake runs offline checks.
  --state-root <dir>      State directory outside project (defaults to ~/.pi-sparkle).
  --dry-run               Print detected checks and generated TaskSpec with zero side effects.
  --json                  Emit structured JSON lines.
`;

export const MORNING_USAGE = `pi-sparkle morning — concise human digest and one-step apply/discard for isolated go tasks

Usage:
  pi-sparkle morning [--state-root <dir>] [--project <dir>] [--limit 10] [--json]
  pi-sparkle morning --html [--html-out <file>] [--state-root <dir>] [--project <dir>] [--limit 10]
  pi-sparkle morning --apply <1..N|candidateId|runId> [--state-root <dir>] [--project <dir>] [--json]
  pi-sparkle morning --discard <1..N|candidateId|runId> [--state-root <dir>] [--project <dir>] [--json]

Reads <state-root>/morning-log.jsonl and prints recent tasks (at most 3 lines per
item: status badge, one-sentence objective, check result and one-step apply/discard
instructions). Source files remain untouched until you explicitly run --apply.
`;

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_ENV_VALUE_LENGTH = 4096;
const MAX_TASK_SPEC_ARG_CHARS = 1800;
const TARGET_CHECK_TIMEOUT_MS: Record<GoMode, number> = {
  fast: 60_000,
  thorough: 120_000
};
// DevelopmentTaskSpec v1 / work-items.ts enforces combined recipe timeoutMs <= 40_000.
const TASK_SPEC_MAX_COMBINED_RECIPE_TIMEOUT_MS = 40_000;
const IGNORED_TOP_ENTRIES = new Set([
  ".git", "node_modules", "dist", "build", "target", "coverage",
  ".venv", "venv", "__pycache__", ".pytest_cache", ".ruff_cache",
  ".next", ".turbo", ".cache", ".agent_workspace", "sparkle.task.json"
]);
const STANDARD_SOURCE_DIRS = [
  "src", "lib", "app", "packages", "extensions", "crates", "cmd", "pkg", "internal"
] as const;

// Fixed host check wrapper: executes a host-detected tool without shell interpolation
// when recipe-check runs under an empty environment (`env: {}, shell: false`), reuses
// deterministic per-project Cargo target caches, and kills Win32 process trees cleanly.
export const HOST_EXEC_WRAPPER = [
  "const f=require('node:fs'),p=require('node:path'),o=require('node:os'),{spawn,spawnSync}=require('node:child_process');",
  "const cfg=JSON.parse(process.argv.slice(1).join(''));let args=[...cfg.args],env={...cfg.env};",
  "if(cfg.kind==='cargo'){const out=cfg.targetDir||p.join(cfg.cacheRoot||p.join(o.tmpdir(),'sparkle-cargo'),cfg.projectHash||'default');f.mkdirSync(out,{recursive:true});args.push('--target-dir',out)}",
  "let exe=cfg.exe,opts={cwd:process.cwd(),env,shell:false,windowsHide:true,stdio:'inherit'};",
  "if(process.platform==='win32'&&/\\.(?:cmd|bat)$/i.test(exe)){const q=s=>/^[A-Za-z0-9_./:@=-]+$/.test(s)?s:'\"'+s.replace(/\"/g,'\"\"')+'\"';",
  "args=['/d','/s','/c','\"\"'+exe+'\"'+(args.length?' '+args.map(q).join(' '):'')+'\"'];exe=env.ComSpec||'C:\\\\Windows\\\\System32\\\\cmd.exe';opts.windowsVerbatimArguments=true}",
  "const c=spawn(exe,args,opts);let timedOut=false,tm;",
  "const killTree=()=>{if(!c.pid||c.exitCode!==null)return;if(process.platform==='win32'){const tk=env.SystemRoot?p.join(env.SystemRoot,'System32','taskkill.exe'):'taskkill';spawnSync(tk,['/pid',String(c.pid),'/T','/F'],{stdio:'ignore',windowsHide:true})}else{try{c.kill('SIGKILL')}catch{}}};",
  "if(cfg.timeoutMs>0){tm=setTimeout(()=>{timedOut=true;console.error('check timed out after '+cfg.timeoutMs+'ms');killTree()},cfg.timeoutMs);tm.unref()}",
  "for(const sig of process.platform==='win32'?['SIGINT','SIGTERM','SIGBREAK']:['SIGINT','SIGTERM']){process.on(sig,()=>{killTree();process.exit(130)})}",
  "c.on('error',e=>{if(tm)clearTimeout(tm);console.error(e.message);process.exitCode=1});",
  "c.on('close',k=>{if(tm)clearTimeout(tm);process.exitCode=timedOut?124:k===0?0:k>0?k:1});"
].join("");

const GIT_CONFLICT_CHECK_SCRIPT = [
  "const f=require('node:fs'),p=require('node:path');",
  "const skip=new Set(['.git','node_modules','target','dist','.venv','venv']);",
  "function walk(d,b){for(const e of f.readdirSync(d,{withFileTypes:true})){if(b.n++>512||skip.has(e.name))continue;const full=p.join(d,e.name);",
  "if(e.isDirectory())walk(full,b);else if(e.isFile()){const s=f.statSync(full);if(s.size<=262144){const t=f.readFileSync(full,'utf8');",
  "if(/^<{7} /m.test(t)){console.error('conflict marker in '+full);process.exit(1)}}}}}",
  "walk(process.cwd(),{n:0});"
].join("");

function fail(message: string): never {
  throw new DomainValidationError(message);
}

function rejectDuplicates(tokens: readonly { readonly kind: string; readonly name?: string }[]): void {
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind === "option" && token.name !== undefined) {
      if (seen.has(token.name)) fail(`duplicate flag --${token.name}`);
      seen.add(token.name);
    }
  }
}

function requiredPath(value: string | undefined, flag: string): string {
  if (value === undefined || value.trim() === "" || value.includes("\0")) {
    fail(`${flag} must be a non-empty path`);
  }
  return value;
}

function samePath(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function normalizeProjectFilterPath(rawPath: string): string {
  try {
    return physicalDirectoryWithoutLinks(rawPath);
  } catch {
    let ancestor = path.resolve(rawPath);
    const missing: string[] = [];
    for (;;) {
      try {
        return path.resolve(realpathSync.native(ancestor), ...missing.reverse());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") return path.resolve(rawPath);
        const parent = path.dirname(ancestor);
        if (parent === ancestor) return path.resolve(rawPath);
        missing.push(path.basename(ancestor));
        ancestor = parent;
      }
    }
  }
}

export function hashProjectCacheKey(projectRoot: string): string {
  const canonical = process.platform === "win32"
    ? path.resolve(projectRoot).toLowerCase()
    : path.resolve(projectRoot);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function chunkPayloadArgs(serialized: string): string[] {
  if (serialized.length <= MAX_TASK_SPEC_ARG_CHARS) return [serialized];
  const chunks: string[] = [];
  for (let offset = 0; offset < serialized.length; offset += MAX_TASK_SPEC_ARG_CHARS) {
    chunks.push(serialized.slice(offset, offset + MAX_TASK_SPEC_ARG_CHARS));
  }
  return chunks;
}

export function morningLogPath(stateRoot: string): string {
  return path.join(path.resolve(stateRoot), MORNING_LOG_FILENAME);
}

async function safeLstat(target: string) {
  try {
    return await lstat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function isRegularNonlinkedFile(root: string, relative: string, maxBytes?: number): Promise<boolean> {
  const info = await safeLstat(path.join(root, relative));
  if (info === undefined || info.isSymbolicLink() || !info.isFile()) return false;
  return maxBytes === undefined || info.size <= maxBytes;
}

function directoryHasNoSymlinks(directory: string, budget = { remaining: 512 }): boolean {
  try {
    const info = lstatSync(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) return false;
    for (const name of readdirSync(directory)) {
      if (--budget.remaining < 0) return true;
      const child = path.join(directory, name);
      const childInfo = lstatSync(child);
      if (childInfo.isSymbolicLink()) return false;
      if (childInfo.isDirectory() && !directoryHasNoSymlinks(child, budget)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function isCleanPhysicalDir(root: string, relative: string): Promise<boolean> {
  const full = path.join(root, relative);
  const info = await safeLstat(full);
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return false;
  return directoryHasNoSymlinks(full);
}

async function readBoundedUtf8(file: string): Promise<string> {
  const info = await safeLstat(file);
  if (info === undefined || !info.isFile() || info.isSymbolicLink() || info.size > MAX_MANIFEST_BYTES) {
    fail(`expected a regular nonlinked manifest file (<= ${MAX_MANIFEST_BYTES} bytes): ${file}`);
  }
  return await readFile(file, "utf8");
}

function isWindowsAppsAlias(candidate: string): boolean {
  return /(?:^|\/)microsoft\/windowsapps(?:\/|$)/i.test(candidate.replaceAll("\\", "/"));
}

function resolveHostExecutable(names: readonly string[], options: { skipWindowsApps?: boolean } = {}): string | undefined {
  const pathDirs = (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter).filter(Boolean);
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const name of names) {
    for (const rawDir of pathDirs) {
      const dir = rawDir.replace(/^"|"$/g, "");
      if (!path.isAbsolute(dir)) continue;
      for (const ext of extensions) {
        const fileName = ext !== "" && name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
        const candidate = path.join(dir, fileName);
        if (options.skipWindowsApps === true && isWindowsAppsAlias(candidate)) continue;
        try {
          if (!statSync(candidate).isFile()) continue;
          accessSync(candidate, constants.X_OK);
          return candidate;
        } catch {
          // Continue scanning host PATH entries without spawning anything.
        }
      }
    }
  }
  return undefined;
}

export function minimalHostEnv(
  executables: readonly string[],
  extra: Record<string, string> = {},
  sourceEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const dirs = new Set<string>([path.dirname(process.execPath)]);
  for (const exe of executables) {
    if (path.isAbsolute(exe)) dirs.add(path.dirname(exe));
  }
  const env: Record<string, string> = {};
  if (process.platform === "win32") {
    const sysRoot = sourceEnv.SystemRoot ?? sourceEnv.SYSTEMROOT ?? "C:\\Windows";
    dirs.add(path.join(sysRoot, "System32"));
    dirs.add(sysRoot);
    env.SystemRoot = sysRoot;
    env.WINDIR = sourceEnv.WINDIR ?? sysRoot;
    env.ComSpec = sourceEnv.ComSpec ?? path.join(sysRoot, "System32", "cmd.exe");
    env.PATHEXT = ".COM;.EXE;.BAT;.CMD";
    const sysDrive = sourceEnv.SystemDrive ?? sourceEnv.SYSTEMDRIVE ?? (/^[A-Za-z]:/.test(sysRoot) ? sysRoot.slice(0, 2) : undefined);
    if (sysDrive !== undefined && sysDrive.length > 0 && sysDrive.length <= MAX_ENV_VALUE_LENGTH) {
      env.SystemDrive = sysDrive;
    }
    const winKeys = [
      "ProgramFiles",
      "ProgramFiles(x86)",
      "TEMP",
      "TMP",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA"
    ] as const;
    for (const key of winKeys) {
      const val = sourceEnv[key];
      if (val !== undefined && val.length > 0 && val.length <= MAX_ENV_VALUE_LENGTH) env[key] = val;
    }
    for (const [key, val] of Object.entries(sourceEnv)) {
      if (/^VSCMD_/i.test(key) && typeof val === "string" && val.length > 0 && val.length <= MAX_ENV_VALUE_LENGTH) {
        env[key] = val;
      }
    }
  } else {
    for (const stdDir of ["/usr/local/bin", "/usr/bin", "/bin"]) dirs.add(stdDir);
    for (const key of ["HOME", "TMPDIR"] as const) {
      const val = sourceEnv[key];
      if (val !== undefined && val.length > 0 && val.length <= MAX_ENV_VALUE_LENGTH) env[key] = val;
    }
  }
  env.PATH = [...dirs].join(path.delimiter);
  for (const [k, v] of Object.entries(extra)) {
    if (v.length > 0 && v.length <= MAX_ENV_VALUE_LENGTH) env[k] = v;
  }
  return env;
}

export function inspectGitRepository(projectRoot: string): GitProbeSummary {
  const inside = spawnSync("git", ["-C", projectRoot, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  if (inside.error !== undefined || inside.status !== 0 || inside.stdout.trim() !== "true") {
    fail(`--project is not a Git working tree: ${projectRoot}`);
  }
  const branchRes = spawnSync("git", ["-C", projectRoot, "symbolic-ref", "--quiet", "--short", "HEAD"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  const branch = branchRes.status === 0 && branchRes.stdout.trim() !== "" ? branchRes.stdout.trim() : "HEAD (detached)";
  const revRes = spawnSync("git", ["-C", projectRoot, "rev-parse", "--verify", "HEAD"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  const revision = revRes.status === 0 && /^[0-9a-f]{40}$/i.test(revRes.stdout.trim()) ? revRes.stdout.trim().toLowerCase() : null;
  const statusRes = spawnSync("git", ["-C", projectRoot, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  if (statusRes.error !== undefined || statusRes.status !== 0) {
    fail(`unable to inspect Git status in ${projectRoot}`);
  }
  const tokens = statusRes.stdout.split("\0").filter(Boolean);
  const dirtyPaths: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const entry = tokens[index]!;
    const statusCode = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath !== "") dirtyPaths.push(filePath);
    // In -z porcelain v1, rename/copy carries the source path in the next NUL token.
    if (statusCode.includes("R") || statusCode.includes("C")) index++;
  }
  return Object.freeze({
    branch,
    revision,
    clean: dirtyPaths.length === 0,
    dirtyCount: dirtyPaths.length,
    dirtyPaths: Object.freeze(dirtyPaths.slice(0, 32))
  });
}

function safeScopePath(relative: string): boolean {
  if (relative === "" || relative.length > 256 || /[:\\*?[\]\0]/.test(relative)) return false;
  const parts = relative.split("/");
  return parts[0] !== ".git" && !parts.some(part => part === "" || part === "." || part === "..");
}

function safeCheckId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned === "" ? "check" : cleaned.slice(0, 48);
}

interface WrapperPayload {
  readonly kind: "exec" | "cargo";
  readonly exe: string;
  readonly args: readonly string[];
  readonly env: Record<string, string>;
  readonly cacheRoot?: string;
  readonly projectHash?: string;
  readonly targetDir?: string;
}

interface RawCheckCandidate {
  readonly id: string;
  readonly label: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly wrapperPayload?: WrapperPayload;
  readonly extraProtected: readonly string[];
}

async function detectPackageManager(projectRoot: string, manifest: Record<string, unknown>): Promise<"pnpm" | "yarn" | "bun" | "npm"> {
  if (typeof manifest.packageManager === "string") {
    const prefix = manifest.packageManager.split("@")[0]?.trim();
    if (prefix === "pnpm" || prefix === "yarn" || prefix === "bun" || prefix === "npm") return prefix;
  }
  if (await safeLstat(path.join(projectRoot, "pnpm-lock.yaml"))) return "pnpm";
  if (await safeLstat(path.join(projectRoot, "yarn.lock"))) return "yarn";
  if (await safeLstat(path.join(projectRoot, "bun.lock")) || await safeLstat(path.join(projectRoot, "bun.lockb"))) return "bun";
  return "npm";
}

async function discoverNodeTestFiles(projectRoot: string): Promise<string[]> {
  const found: string[] = [];
  for (const dir of ["test", "tests"]) {
    if (!await isCleanPhysicalDir(projectRoot, dir)) continue;
    for (const entry of (await readdir(path.join(projectRoot, dir), { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= 8) break;
      if (!entry.isFile()) continue;
      if (!/\.(?:test|spec)\.(?:cjs|mjs|js|cts|mts|ts)$/.test(entry.name)) continue;
      if (/\.(?:cts|mts|ts)$/.test(entry.name) && !process.features.typescript) continue;
      const rel = `${dir}/${entry.name}`;
      if (await isRegularNonlinkedFile(projectRoot, rel)) found.push(rel);
    }
  }
  return found;
}

async function detectNodeChecks(projectRoot: string, mode: GoMode): Promise<{
  checks: RawCheckCandidate[];
  contextCandidates: string[];
  protectCandidates: string[];
}> {
  const rawText = await readBoundedUtf8(path.join(projectRoot, "package.json"));
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    fail(`invalid package.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("package.json must contain a JSON object");
  }
  const manifest = parsed as Record<string, unknown>;
  const pm = await detectPackageManager(projectRoot, manifest);
  const scriptsObj = manifest.scripts !== null && typeof manifest.scripts === "object" && !Array.isArray(manifest.scripts)
    ? (manifest.scripts as Record<string, unknown>)
    : {};

  const preferredOrder = mode === "thorough"
    ? ["typecheck", "lint", "check", "test"]
    : ["typecheck", "test"];
  const fallbackOrder = ["check", "lint", "build"];
  const maxScripts = mode === "thorough" ? 3 : 2;

  const selectedKeys: string[] = [];
  for (const key of preferredOrder) {
    if (selectedKeys.length >= maxScripts) break;
    const val = scriptsObj[key];
    if (typeof val === "string" && val.trim() !== "" && !/\bno test specified\b/i.test(val)) {
      selectedKeys.push(key);
    }
  }
  if (selectedKeys.length === 0) {
    for (const key of fallbackOrder) {
      const val = scriptsObj[key];
      if (typeof val === "string" && val.trim() !== "" && !/\bno test specified\b/i.test(val)) {
        selectedKeys.push(key);
        break;
      }
    }
  }

  const checks: RawCheckCandidate[] = [];
  for (const key of selectedKeys) {
    const body = String(scriptsObj[key]).trim();
    // Simple direct `node ...` script without shell syntax runs process.execPath directly.
    if (/^node[ \t]+[A-Za-z0-9_./:=,@+\- \t]+$/.test(body)) {
      const tokens = body.split(/[ \t]+/).filter(Boolean).slice(1);
      if (tokens.length > 0 && tokens.length <= 32) {
        const extraProtected: string[] = [];
        for (const token of tokens) {
          if (!token.startsWith("-") && safeScopePath(token) && await isRegularNonlinkedFile(projectRoot, token)) {
            extraProtected.push(token);
          }
        }
        checks.push({
          id: safeCheckId(`pkg-${key}`),
          label: body,
          command: process.execPath,
          args: tokens,
          extraProtected
        });
        continue;
      }
    }
    const subArgs = key === "test" && pm !== "bun" ? ["test"] : ["run", key];
    const resolvedPm = resolveHostExecutable([pm]) ?? pm;
    checks.push({
      id: safeCheckId(`pkg-${key}`),
      label: `${pm} ${subArgs.join(" ")}`,
      command: process.execPath,
      wrapperPayload: {
        kind: "exec",
        exe: resolvedPm,
        args: subArgs,
        env: minimalHostEnv([resolvedPm], { CI: "true" })
      },
      extraProtected: []
    });
  }

  if (checks.length === 0) {
    const discoveredTests = await discoverNodeTestFiles(projectRoot);
    if (discoveredTests.length > 0) {
      checks.push({
        id: "node-tests",
        label: `node --test ${discoveredTests.join(" ")}`,
        command: process.execPath,
        args: ["--test", ...discoveredTests],
        extraProtected: discoveredTests
      });
    }
  }

  return {
    checks,
    contextCandidates: ["package.json", "tsconfig.json"],
    protectCandidates: ["package.json", "tsconfig.json", "test", "tests", "__tests__"]
  };
}

async function detectRustChecks(projectRoot: string, stateRoot: string, mode: GoMode): Promise<{
  checks: RawCheckCandidate[];
  contextCandidates: string[];
  protectCandidates: string[];
}> {
  await readBoundedUtf8(path.join(projectRoot, "Cargo.toml"));
  const resolvedCargo = resolveHostExecutable(["cargo"]) ?? "cargo";
  const extraEnv: Record<string, string> = {};
  for (const key of ["CARGO_HOME", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN"] as const) {
    const val = process.env[key];
    if (val !== undefined && val.trim() !== "") extraEnv[key] = val;
  }
  const env = minimalHostEnv([resolvedCargo], extraEnv);
  const cacheRoot = path.join(stateRoot, "go-cache", "cargo");
  const projectHash = hashProjectCacheKey(projectRoot);
  const targetDir = path.join(cacheRoot, projectHash);
  const steps: Array<{ id: string; sub: string[]; label: string }> = mode === "thorough"
    ? [
        { id: "cargo-check", sub: ["check"], label: "cargo check" },
        { id: "cargo-test", sub: ["test"], label: "cargo test" }
      ]
    : [{ id: "cargo-test", sub: ["test"], label: "cargo test" }];

  const checks: RawCheckCandidate[] = steps.map(step => ({
    id: step.id,
    label: step.label,
    command: process.execPath,
    wrapperPayload: { kind: "cargo", exe: resolvedCargo, args: step.sub, cacheRoot, projectHash, targetDir, env },
    extraProtected: []
  }));

  return {
    checks,
    contextCandidates: ["Cargo.toml"],
    protectCandidates: ["Cargo.toml", "Cargo.lock", "tests"]
  };
}

async function resolvePythonBinary(projectRoot: string): Promise<string> {
  for (const rel of [".venv/Scripts/python.exe", ".venv/bin/python"]) {
    const full = path.join(projectRoot, rel);
    const info = await safeLstat(full);
    if (info !== undefined && info.isFile() && !info.isSymbolicLink()) return full;
  }
  return resolveHostExecutable(["python3", "python"], { skipWindowsApps: true }) ?? "python3";
}

async function detectPythonChecks(projectRoot: string, mode: GoMode): Promise<{
  checks: RawCheckCandidate[];
  contextCandidates: string[];
  protectCandidates: string[];
}> {
  const pyprojectText = await readBoundedUtf8(path.join(projectRoot, "pyproject.toml"));
  const pythonExe = await resolvePythonBinary(projectRoot);
  const env = minimalHostEnv([pythonExe], { PYTHONDONTWRITEBYTECODE: "1" });
  const usesPytest = /\bpytest\b/i.test(pyprojectText);
  const hasRuff = /\[tool\.ruff\b/i.test(pyprojectText);

  const checks: RawCheckCandidate[] = [];
  if (usesPytest) {
    checks.push({
      id: "py-pytest",
      label: "pytest -q",
      command: process.execPath,
      wrapperPayload: {
        kind: "exec",
        exe: pythonExe,
        args: ["-B", "-m", "pytest", "-q", "-p", "no:cacheprovider"],
        env
      },
      extraProtected: []
    });
  } else {
    const hasTestsDir = await isCleanPhysicalDir(projectRoot, "tests");
    const subArgs = hasTestsDir
      ? ["-B", "-m", "unittest", "discover", "-s", "tests"]
      : ["-B", "-m", "unittest", "discover"];
    checks.push({
      id: "py-unittest",
      label: hasTestsDir ? "python -m unittest discover -s tests" : "python -m unittest discover",
      command: process.execPath,
      wrapperPayload: { kind: "exec", exe: pythonExe, args: subArgs, env },
      extraProtected: []
    });
  }

  if (mode === "thorough" && hasRuff) {
    checks.push({
      id: "py-ruff",
      label: "ruff check .",
      command: process.execPath,
      wrapperPayload: {
        kind: "exec",
        exe: pythonExe,
        args: ["-B", "-m", "ruff", "check", "--no-cache", "."],
        env
      },
      extraProtected: []
    });
  }

  return {
    checks,
    contextCandidates: ["pyproject.toml"],
    protectCandidates: ["pyproject.toml", "tests", "test", "conftest.py"]
  };
}

export async function buildAutoTaskPlan(input: {
  readonly objective: string;
  readonly mode: GoMode;
  readonly executor: GoExecutorMode;
  readonly project: string;
  readonly stateRoot: string;
  readonly review?: boolean;
  readonly stdinIsTTY?: boolean;
}): Promise<AutoTaskPlan> {
  const project = physicalDirectoryWithoutLinks(input.project);
  const stateRoot = path.resolve(input.stateRoot);
  assertTaskSpecStateOutside(project, stateRoot);
  const git = inspectGitRepository(project);

  let ecosystem: DetectedEcosystem = "generic";
  let rawChecks: RawCheckCandidate[] = [];
  let contextCandidates: string[] = [];
  let protectCandidates: string[] = ["test", "tests"];

  if (await isRegularNonlinkedFile(project, "package.json")) {
    ecosystem = "node";
    const detected = await detectNodeChecks(project, input.mode);
    rawChecks = detected.checks;
    contextCandidates = detected.contextCandidates;
    protectCandidates = detected.protectCandidates;
  } else if (await isRegularNonlinkedFile(project, "Cargo.toml")) {
    ecosystem = "rust";
    const detected = await detectRustChecks(project, stateRoot, input.mode);
    rawChecks = detected.checks;
    contextCandidates = detected.contextCandidates;
    protectCandidates = detected.protectCandidates;
  } else if (await isRegularNonlinkedFile(project, "pyproject.toml")) {
    ecosystem = "python";
    const detected = await detectPythonChecks(project, input.mode);
    rawChecks = detected.checks;
    contextCandidates = detected.contextCandidates;
    protectCandidates = detected.protectCandidates;
  }

  if (rawChecks.length === 0) {
    rawChecks = [{
      id: "git-conflict-check",
      label: "git conflict-marker check",
      command: process.execPath,
      args: ["-e", GIT_CONFLICT_CHECK_SCRIPT],
      extraProtected: []
    }];
    if (contextCandidates.length === 0) contextCandidates = ["README.md"];
  }

  const protectSet = new Set<string>();
  for (const candidate of [...protectCandidates, ...rawChecks.flatMap(check => check.extraProtected)]) {
    if (protectSet.size >= 16) break;
    if (!safeScopePath(candidate)) continue;
    if (await isRegularNonlinkedFile(project, candidate) || await isCleanPhysicalDir(project, candidate)) {
      protectSet.add(candidate);
    }
  }
  const protect = [...protectSet];

  const context: string[] = [];
  for (const candidate of contextCandidates) {
    if (context.length >= 8) break;
    if (safeScopePath(candidate) && await isRegularNonlinkedFile(project, candidate, 24 * 1024)) {
      context.push(candidate);
    }
  }

  const isProtectedOrChild = (rel: string): boolean =>
    protect.some(p => rel === p || rel.startsWith(`${p}/`) || p.startsWith(`${rel}/`));

  const allow: string[] = [];
  for (const dir of STANDARD_SOURCE_DIRS) {
    if (allow.length >= 16) break;
    if (!protect.includes(dir) && await isCleanPhysicalDir(project, dir)) {
      allow.push(dir);
    }
  }
  if (allow.length === 0) {
    for (const entry of (await readdir(project, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (allow.length >= 16) break;
      if (IGNORED_TOP_ENTRIES.has(entry.name) || !safeScopePath(entry.name) || isProtectedOrChild(entry.name)) continue;
      if (await isRegularNonlinkedFile(project, entry.name) || await isCleanPhysicalDir(project, entry.name)) {
        allow.push(entry.name);
      }
    }
  }
  if (allow.length === 0) {
    allow.push("src");
  }

  const thorough = input.mode === "thorough";
  const targetPerCheckTimeoutMs = TARGET_CHECK_TIMEOUT_MS[input.mode];
  // Clamped to DevelopmentTaskSpec v1's frozen combined recipe ceiling (40_000 ms in work-items.ts),
  // while budget.checkSeconds aligns to the 60s (fast) / 120s (thorough) check phase window.
  const perCheckTimeoutMs = Math.min(
    targetPerCheckTimeoutMs,
    Math.floor(TASK_SPEC_MAX_COMBINED_RECIPE_TIMEOUT_MS / rawChecks.length)
  );
  const wrapperTimeoutMs = perCheckTimeoutMs >= 3_000 ? perCheckTimeoutMs - 1_500 : perCheckTimeoutMs;
  const checkSeconds = Math.min(1800, Math.ceil((targetPerCheckTimeoutMs * rawChecks.length) / 1000));

  const checks: DevelopmentTaskCheck[] = rawChecks.map(check => {
    const resolvedArgs = check.wrapperPayload !== undefined
      ? ["-e", HOST_EXEC_WRAPPER, ...chunkPayloadArgs(JSON.stringify({ ...check.wrapperPayload, timeoutMs: wrapperTimeoutMs }))]
      : [...(check.args ?? [])];
    return {
      id: check.id,
      command: check.command,
      args: resolvedArgs,
      verifierVersion: "go-auto-v1",
      ...(protect.length === 0 ? {} : { protectedPaths: protect }),
      timeoutMs: perCheckTimeoutMs,
      visibleToWorker: true,
      expect: { baseline: "pass" as const }
    };
  });

  const taskSpec = snapshotDevelopmentTaskSpec({
    version: 1,
    objective: input.objective,
    context,
    write: { allow, protect },
    prepare: [],
    checks,
    budget: thorough
      ? { totalSeconds: Math.min(1800, Math.max(900, 780 + checkSeconds)), prepareSeconds: 300, checkSeconds, workerSeconds: 480 }
      : { totalSeconds: Math.min(1800, Math.max(600, 480 + checkSeconds)), prepareSeconds: 180, checkSeconds, workerSeconds: 300 },
    worker: { model: "inherit", maxAttempts: thorough ? 3 : 1 }
  });

  const reviewOnFinish = input.review === true && (input.stdinIsTTY ?? Boolean(process.stdin.isTTY));

  return Object.freeze({
    objective: input.objective,
    mode: input.mode,
    executor: input.executor,
    reviewOnFinish,
    project,
    stateRoot,
    git,
    ecosystem,
    detectedChecks: Object.freeze(rawChecks.map(c => Object.freeze({ id: c.id, label: c.label }))),
    taskSpec
  });
}

function ecosystemDisplayName(ecosystem: DetectedEcosystem): string {
  switch (ecosystem) {
    case "node": return "Node / TypeScript (package.json)";
    case "rust": return "Rust (Cargo.toml)";
    case "python": return "Python (pyproject.toml)";
    case "generic": return "Git 通用仓库";
  }
}

function singleLineText(text: string, maxChars = 120): string {
  const compact = text.replace(/\s+/g, " ").trim();
  return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

function safeQuotedObjective(objective: string, maxChars = 160): string {
  const escaped = singleLineText(objective, maxChars)
    .replaceAll("\\", "\\\\")
    .replaceAll('"', '\\"')
    .replaceAll("`", "\\`")
    .replaceAll("$", "\\$");
  return `"${escaped}"`;
}

function renderDryRunHuman(plan: AutoTaskPlan): string {
  const gitSummary = plan.git.clean
    ? `分支 ${plan.git.branch}，工作区干净`
    : `分支 ${plan.git.branch}，有 ${plan.git.dirtyCount} 处未提交改动（正式执行前需保持干净工作区）`;
  const checkList = plan.detectedChecks.map(c => c.label).join(" && ");
  const protectSummary = plan.taskSpec.write.protect.length === 0 ? "(无)" : plan.taskSpec.write.protect.join(", ");
  return [
    "[预演模式 --dry-run] 零副作用（未改动源码、未写入状态、未调用模型）",
    `  需求：${singleLineText(plan.objective, 240)}`,
    `  项目：${plan.project}（${gitSummary}）`,
    `  生态：${ecosystemDisplayName(plan.ecosystem)}`,
    `  校验：${checkList}`,
    `  范围：可写 [${plan.taskSpec.write.allow.join(", ")}] ｜ 保护 [${protectSummary}]`,
    `  策略：mode=${plan.mode}（最多 ${plan.taskSpec.worker.maxAttempts ?? 1} 轮，${plan.reviewOnFinish ? "完成后进入显式 apply/discard 确认" : "完成后隔离保留候选，绝不自动改源码"}），executor=${plan.executor}`,
    ""
  ].join("\n");
}

function observeCandidateChanges(candidatePath: string, sourceRevision: string): readonly string[] {
  const changed = new Set<string>();
  const status = spawnSync("git", ["-C", candidatePath, "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  if (status.status === 0) {
    const tokens = status.stdout.split("\0").filter(Boolean);
    for (let index = 0; index < tokens.length; index++) {
      const entry = tokens[index]!;
      const code = entry.slice(0, 2);
      const rel = entry.slice(3);
      if (rel !== "") changed.add(rel);
      if (code.includes("R") || code.includes("C")) index++;
    }
  }
  const committed = spawnSync("git", ["-C", candidatePath, "diff", "--name-only", "-z", sourceRevision, "HEAD", "--"], {
    encoding: "utf8", windowsHide: true, timeout: 10_000
  });
  if (committed.status === 0) {
    for (const rel of committed.stdout.split("\0").filter(Boolean)) changed.add(rel);
  }
  return [...changed].sort();
}

export function buildMorningEntry(input: {
  readonly plan: AutoTaskPlan;
  readonly status: MorningTaskStatus;
  readonly execution?: TaskExecutionProjection;
  readonly changedPaths: readonly string[];
}): MorningLogEntry {
  const { plan, status, execution, changedPaths } = input;
  const candidatePath = status === "discarded" ? null : (execution?.candidatePath ?? null);
  const candidateId = execution?.candidatePath !== undefined ? path.basename(execution.candidatePath) : null;
  const modifiedFiles = changedPaths.length;
  const quotedObjective = safeQuotedObjective(plan.objective);
  const sourceRevision = execution?.sourceRevision ?? plan.git.revision ?? "HEAD";
  const patchPath = path.join(plan.stateRoot, `${execution?.runId ?? candidateId ?? "candidate"}.patch`);

  let verdictSummary: string;
  let applyHint: string;
  let discardHint: string;
  let actionHint: string;

  switch (status) {
    case "applied":
      verdictSummary = "独立校验通过，已人工确认应用";
      applyHint = "已应用到项目源码";
      discardHint = candidatePath !== null
        ? `git -C "${plan.project}" worktree remove --force "${candidatePath}"`
        : "候选目录已清理";
      actionHint = "改动已写入项目源码，无需重复 apply";
      break;
    case "discarded":
      verdictSummary = "候选改动已显式丢弃（源码未变）";
      applyHint = "候选已丢弃，不可 apply";
      discardHint = "候选目录已清理";
      actionHint = `候选已丢弃；如需重跑可执行 pi-sparkle go ${quotedObjective}`;
      break;
    case "accepted":
      verdictSummary = "独立校验通过（候选隔离保留，待你确认）";
      applyHint = modifiedFiles > 0 && candidatePath !== null
        ? `git -C "${candidatePath}" add -N . && git -C "${candidatePath}" diff ${sourceRevision} --binary --output "${patchPath}" && git -C "${plan.project}" apply --check "${patchPath}" && git -C "${plan.project}" apply "${patchPath}"`
        : `pi-sparkle go ${quotedObjective} --mode thorough --review`;
      discardHint = candidatePath !== null
        ? `git -C "${plan.project}" worktree remove --force "${candidatePath}"`
        : "无需清理";
      actionHint = modifiedFiles > 0 && candidatePath !== null
        ? `apply: ${applyHint} ｜ discard: ${discardHint}`
        : candidatePath !== null
          ? `0 文件改动（无需 apply）｜ discard: ${discardHint}`
          : `交互确认: ${applyHint}`;
      break;
    case "cancelled":
      verdictSummary = "执行已取消（源码未改动）";
      applyHint = "未完成校验，不可 apply";
      discardHint = candidatePath !== null
        ? `git -C "${plan.project}" worktree remove --force "${candidatePath}"`
        : "无残留候选";
      actionHint = candidatePath !== null ? `清理候选: ${discardHint}` : `重新预演: pi-sparkle go ${quotedObjective} --dry-run`;
      break;
    case "refused":
    case "failed":
      verdictSummary = "校验未通过或前置拒绝（源码未改动）";
      applyHint = "未通过校验，禁止 apply";
      discardHint = candidatePath !== null
        ? `git -C "${plan.project}" worktree remove --force "${candidatePath}"`
        : "未生成可应用候选";
      actionHint = candidatePath !== null
        ? `禁止 apply ｜ discard: ${discardHint}`
        : `先预演检查环境: pi-sparkle go ${quotedObjective} --dry-run`;
      break;
  }

  return Object.freeze({
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    project: plan.project,
    projectName: path.basename(plan.project) || plan.project,
    objective: plan.objective,
    mode: plan.mode,
    executor: plan.executor,
    status,
    verdictSummary,
    checks: Object.freeze(plan.detectedChecks.map(c => c.label)),
    modifiedFiles,
    changedPaths: Object.freeze(changedPaths.slice(0, 16)),
    runId: execution?.runId ?? null,
    candidateId,
    candidatePath,
    sourceRevision,
    applyHint,
    discardHint,
    actionHint
  });
}

export async function appendMorningLogEntry(stateRoot: string, entry: MorningLogEntry): Promise<string> {
  const file = morningLogPath(stateRoot);
  await withExclusiveFileLock(`${file}.lock`, async () => {
    await appendJsonlLine(file, JSON.stringify(entry), true);
  });
  return file;
}

class MorningLogLineCorruptError extends DomainValidationError {
  constructor(readonly lineNumber: number) {
    super(`morning-log.jsonl is corrupt at line ${lineNumber}`);
  }
}

export async function readMorningLogEntries(
  stateRoot: string,
  io: Pick<GoMorningIo, "stderr"> = { stderr: text => { process.stderr.write(text); } }
): Promise<MorningLogEntry[]> {
  const file = morningLogPath(stateRoot);
  let values: unknown[];
  try {
    const read = await readJsonlObjects(
      file,
      lineNumber => new MorningLogLineCorruptError(lineNumber)
    );
    warnTruncatedJsonl(io, read.recovery, MORNING_LOG_FILENAME);
    values = read.values;
  } catch (error) {
    if (!(error instanceof MorningLogLineCorruptError)) throw error;
    // Also tolerate a crash-truncated final non-empty line that ended with a newline;
    // fail closed if any earlier line in the middle of the file is corrupt.
    const rawText = await readFile(file, "utf8");
    const rawLines = rawText.split("\n").map(segment => (segment.endsWith("\r") ? segment.slice(0, -1) : segment));
    let lastNonEmpty = -1;
    for (let i = rawLines.length - 1; i >= 0; i--) {
      if (rawLines[i] !== "") {
        lastNonEmpty = i;
        break;
      }
    }
    if (lastNonEmpty < 0 || error.lineNumber !== lastNonEmpty + 1) throw error;
    values = [];
    for (let i = 0; i < lastNonEmpty; i++) {
      const line = rawLines[i]!;
      if (line === "") continue;
      try {
        values.push(JSON.parse(line) as unknown);
      } catch {
        throw new DomainValidationError(`morning-log.jsonl is corrupt at line ${i + 1}`);
      }
    }
    warnTruncatedJsonl(io, { incompleteLine: rawLines[lastNonEmpty]!, lineNumber: lastNonEmpty + 1 }, MORNING_LOG_FILENAME);
  }

  const entries: MorningLogEntry[] = [];
  for (const raw of values) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Partial<MorningLogEntry>;
    if (typeof row.objective === "string" && typeof row.project === "string" && typeof row.status === "string") {
      entries.push(row as MorningLogEntry);
    }
  }
  return entries;
}

export async function goCommand(
  args: string[],
  io: GoMorningIo,
  runtime: { readonly signal?: AbortSignal; readonly stdinIsTTY?: boolean; readonly reviewInput?: NodeJS.ReadableStream } = {}
): Promise<number> {
  let stage = "parse-args";
  try {
    const { values, positionals, tokens } = parseArgs({
      args,
      strict: true,
      allowPositionals: true,
      tokens: true,
      options: {
        mode: { type: "string" },
        review: { type: "boolean" },
        project: { type: "string" },
        executor: { type: "string" },
        "state-root": { type: "string" },
        "dry-run": { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    });
    rejectDuplicates(tokens);
    if (values.help || (positionals.length === 1 && positionals[0] === "help" && args.length === 1)) {
      io.stdout(GO_USAGE);
      return CLI_EXIT.ok;
    }
    if (positionals.length !== 1) {
      fail('go requires exactly one "<objective>" argument (e.g. pi-sparkle go "修复登录超时")');
    }
    const objective = positionals[0]!.trim();
    if (objective === "" || objective.includes("\0") || objective.length > 4096) {
      fail("objective must be a non-empty string of at most 4096 characters");
    }
    const modeRaw = values.mode ?? "fast";
    if (modeRaw !== "fast" && modeRaw !== "thorough") {
      fail('--mode must be "fast" or "thorough"');
    }
    const executorRaw = values.executor ?? "pi";
    if (executorRaw !== "pi" && executorRaw !== "fake") {
      fail('--executor must be "pi" or "fake"');
    }
    const rawProject = requiredPath(values.project ?? ".", "--project");
    const stateRoot = path.resolve(
      values["state-root"] === undefined
        ? path.join(homedir(), ".pi-sparkle")
        : requiredPath(values["state-root"], "--state-root")
    );

    stage = "validation";
    runtime.signal?.throwIfAborted();
    const project = physicalDirectoryWithoutLinks(rawProject);
    const plan = await buildAutoTaskPlan({
      objective,
      mode: modeRaw,
      executor: executorRaw,
      project,
      stateRoot,
      review: values.review === true,
      ...(runtime.stdinIsTTY === undefined ? {} : { stdinIsTTY: runtime.stdinIsTTY })
    });

    if (values["dry-run"] === true) {
      if (values.json === true) {
        io.stdout(`${JSON.stringify({
          type: "GO_DRY_RUN",
          dryRun: true,
          objective: plan.objective,
          mode: plan.mode,
          executor: plan.executor,
          reviewOnFinish: plan.reviewOnFinish,
          project: plan.project,
          stateRoot: plan.stateRoot,
          git: plan.git,
          ecosystem: plan.ecosystem,
          detectedChecks: plan.detectedChecks,
          taskSpec: plan.taskSpec
        })}\n`);
      } else {
        io.stdout(renderDryRunHuman(plan));
      }
      return CLI_EXIT.ok;
    }

    if (!plan.git.clean || plan.git.revision === null) {
      const sample = plan.git.dirtyPaths.slice(0, 3).map(p => singleLineText(p, 48)).join(", ");
      const detail = sample === "" ? "" : `（${sample}${plan.git.dirtyCount > 3 ? " 等" : ""}）`;
      fail(
        plan.git.revision === null
          ? "目标仓库尚无初始提交（HEAD 不存在），请先完成首次 git commit 后再运行 go"
          : `目标仓库存在 ${plan.git.dirtyCount} 处未提交改动${detail}；请先 git commit 或 git stash 保持干净工作区（仅预览请加 --dry-run）`
      );
    }

    stage = "execute";
    if (values.json !== true) {
      const checkList = plan.detectedChecks.map(c => c.label).join(" && ");
      io.stdout(`正在执行隔离候选任务 [${plan.mode}]：${singleLineText(plan.objective, 80)}（校验: ${checkList}）\n`);
    }

    let observedChangedPaths: readonly string[] = [];
    const outcome = await executeTaskSpecRun({
      commandName: "go",
      spec: plan.taskSpec,
      sourceRepo: plan.project,
      stateRoot: plan.stateRoot,
      executorMode: plan.executor,
      review: plan.reviewOnFinish,
      json: values.json === true,
      quietHuman: true,
      ...(runtime.reviewInput === undefined ? {} : { reviewInput: runtime.reviewInput }),
      io,
      ...(runtime.signal === undefined ? {} : { signal: runtime.signal }),
      onExecutionObserved: execution => {
        observedChangedPaths = observeCandidateChanges(execution.candidatePath, execution.sourceRevision);
        if (plan.reviewOnFinish && execution.accepted && values.json !== true) {
          const filesPreview = observedChangedPaths.length > 0
            ? `：${observedChangedPaths.slice(0, 5).map(p => singleLineText(p, 48)).join(", ")}${observedChangedPaths.length > 5 ? ` 等+${observedChangedPaths.length - 5}` : ""}`
            : "";
          io.stderr(`校验已通过（改动 ${observedChangedPaths.length} 个文件${filesPreview}）\n`);
        }
      }
    });

    const status: MorningTaskStatus = outcome.reviewAction?.type === "TASKSPEC_APPLICATION"
      ? "applied"
      : outcome.reviewAction?.type === "TASKSPEC_DISPOSAL"
        ? "discarded"
        : outcome.execution?.status === "CANCELLED"
          ? "cancelled"
          : outcome.execution?.accepted === true
            ? "accepted"
            : outcome.execution !== undefined
              ? "refused"
              : "failed";

    if (status === "accepted" && outcome.execution !== undefined && existsSync(outcome.execution.candidatePath)) {
      spawnSync("git", ["-C", outcome.execution.candidatePath, "add", "-N", "."], {
        windowsHide: true,
        timeout: 10_000
      });
    }

    const entry = buildMorningEntry({
      plan,
      status,
      ...(outcome.execution === undefined ? {} : { execution: outcome.execution }),
      changedPaths: observedChangedPaths
    });
    const logFile = await appendMorningLogEntry(plan.stateRoot, entry);

    if (values.json === true) {
      io.stdout(`${JSON.stringify({ type: "GO_MORNING_LOGGED", logPath: logFile, entry })}\n`);
    } else {
      io.stdout(`摘要：${entry.verdictSummary}（改动 ${entry.modifiedFiles} 个文件）\n下一步：${singleLineText(entry.actionHint, 1024)}\n`);
    }
    return outcome.exitCode;
  } catch (error) {
    return cliFail(io, {
      command: "go",
      stage,
      message: error instanceof Error ? error.message : String(error),
      next: 'run pi-sparkle go --help or preview with pi-sparkle go "<objective>" --dry-run'
    });
  }
}

function statusBadge(status: MorningTaskStatus): string {
  switch (status) {
    case "applied": return "[已应用]";
    case "accepted": return "[待确认]";
    case "discarded": return "[已丢弃]";
    case "cancelled": return "[已取消]";
    case "refused":
    case "failed": return "[未通过]";
  }
}

function formatShortTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return singleLineText(iso, 32);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(parsed.getMonth() + 1)}-${pad(parsed.getDate())} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

export function renderMorningEntryLines(entry: MorningLogEntry): string {
  const candidateCleaned = entry.status === "accepted" && entry.candidatePath !== null && !existsSync(entry.candidatePath);
  const badge = candidateCleaned ? "[已清理]" : statusBadge(entry.status);
  const paths = Array.isArray(entry.changedPaths)
    ? entry.changedPaths.filter(p => typeof p === "string" && p.trim() !== "")
    : [];
  const topPaths = paths.slice(0, 3).map(p => singleLineText(p, 48));
  const remainingCount = Math.max(0, Math.max(entry.modifiedFiles, paths.length) - topPaths.length);
  const pathsDetail = topPaths.length > 0
    ? ` [${topPaths.join(", ")}${remainingCount > 0 ? ` 等+${remainingCount}` : ""}]`
    : "";
  const checkNote = entry.checks.length > 0
    ? `（校验: ${entry.checks.map(c => singleLineText(c, 48)).join(" && ")}）`
    : "";
  const summaryText = candidateCleaned
    ? "独立校验通过（候选目录已清理）"
    : singleLineText(entry.verdictSummary, 80);
  const actionText = candidateCleaned
    ? "候选目录已清理，无需操作"
    : singleLineText(entry.actionHint, 1024);

  const line1 = `${badge} ${formatShortTime(entry.timestamp)} · ${singleLineText(entry.projectName, 40)} — ${singleLineText(entry.objective)}`;
  const line2 = `  结果：${summaryText}，改动 ${entry.modifiedFiles} 个文件${pathsDetail}${checkNote}`;
  const line3 = `  操作：${actionText}`;
  return `${line1}\n${line2}\n${line3}\n`;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isSettledForCandidate(entries: readonly MorningLogEntry[], target: MorningLogEntry): boolean {
  if (target.candidateId === null && target.runId === null) return false;
  const idx = entries.indexOf(target);
  for (let i = idx + 1; i < entries.length; i++) {
    const newer = entries[i]!;
    const sameCandidate = target.candidateId !== null && newer.candidateId === target.candidateId;
    const sameRun = target.runId !== null && newer.runId === target.runId;
    if ((sameCandidate || sameRun) && (newer.status === "applied" || newer.status === "discarded")) {
      return true;
    }
  }
  return false;
}

function selectMorningEntry(recent: readonly MorningLogEntry[], selector: string): MorningLogEntry {
  const trimmed = selector.trim();
  if (trimmed === "") fail("selector must be a 1-based index, candidateId, or runId");
  if (/^\d+$/.test(trimmed)) {
    const index = Number(trimmed);
    if (!Number.isSafeInteger(index) || index < 1 || index > recent.length) {
      fail(`index ${trimmed} out of range (1..${recent.length})`);
    }
    return recent[index - 1]!;
  }
  const matched = recent.find(entry => entry.candidateId === trimmed || entry.runId === trimmed);
  if (matched === undefined) {
    fail(`no matching morning entry found for "${singleLineText(trimmed, 80)}"`);
  }
  return matched;
}

function extractBaseRevision(entry: MorningLogEntry): string {
  if (typeof entry.sourceRevision === "string" && /^[0-9a-f]{7,64}$/i.test(entry.sourceRevision)) {
    return entry.sourceRevision;
  }
  const match = /\bdiff\s+([0-9a-f]{7,64}|HEAD)\s+--binary\b/i.exec(entry.applyHint);
  return match?.[1] ?? "HEAD";
}

function removeWorktreeIfPresent(project: string, candidatePath: string | null): boolean {
  if (candidatePath === null || !existsSync(candidatePath)) return false;
  const rmRes = spawnSync("git", ["-C", project, "worktree", "remove", "--force", candidatePath], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20_000
  });
  return rmRes.status === 0;
}

export function renderMorningHtml(entries: readonly MorningLogEntry[], options: { readonly generatedAt?: string } = {}): string {
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const counts = { total: entries.length, pending: 0, applied: 0, failed: 0 };
  for (const entry of entries) {
    const cleaned = entry.status === "accepted" && entry.candidatePath !== null && !existsSync(entry.candidatePath);
    if (entry.status === "accepted" && !cleaned) counts.pending++;
    else if (entry.status === "applied") counts.applied++;
    else if (entry.status === "refused" || entry.status === "failed") counts.failed++;
  }

  const cards = entries.length === 0
    ? '<div class="empty">暂无任务记录。运行 <code>pi-sparkle go "修复登录超时并补单测"</code> 即可生成隔离候选任务。</div>'
    : entries.map((entry, idx) => {
        const cleaned = entry.status === "accepted" && entry.candidatePath !== null && !existsSync(entry.candidatePath);
        const badge = cleaned ? "[已清理]" : statusBadge(entry.status);
        const tone = cleaned
          ? "muted"
          : entry.status === "accepted"
            ? "warn"
            : entry.status === "applied"
              ? "ok"
              : entry.status === "refused" || entry.status === "failed"
                ? "err"
                : "muted";
        const selector = entry.candidateId ?? entry.runId ?? String(idx + 1);
        const filesHtml = (entry.changedPaths ?? []).slice(0, 6)
          .map(p => `<span class="chip">${escapeHtml(p)}</span>`)
          .join("");
        const checksHtml = (entry.checks ?? [])
          .map(c => `<span class="chip mono">${escapeHtml(c)}</span>`)
          .join("");
        const actionsHtml = entry.status === "accepted" && !cleaned && entry.modifiedFiles > 0
          ? `<div class="cmd-row"><code>pi-sparkle morning --apply ${escapeHtml(selector)}</code><code>pi-sparkle morning --discard ${escapeHtml(selector)}</code></div>`
          : `<div class="hint">${escapeHtml(cleaned ? "候选目录已清理，无需操作" : entry.actionHint)}</div>`;
        return [
          `<article class="card">`,
          `  <div class="card-head"><span class="badge ${tone}">${escapeHtml(badge)}</span><span class="meta">#${idx + 1} · ${escapeHtml(formatShortTime(entry.timestamp))} · ${escapeHtml(entry.projectName)}</span></div>`,
          `  <h2>${escapeHtml(singleLineText(entry.objective, 180))}</h2>`,
          `  <p class="summary">${escapeHtml(cleaned ? "独立校验通过（候选目录已清理）" : entry.verdictSummary)} · 改动 <strong>${entry.modifiedFiles}</strong> 个文件</p>`,
          filesHtml === "" ? "" : `  <div class="chips">${filesHtml}</div>`,
          checksHtml === "" ? "" : `  <div class="chips">${checksHtml}</div>`,
          `  ${actionsHtml}`,
          `</article>`
        ].filter(Boolean).join("\n");
      }).join("\n");

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>pi-sparkle 晨报卡</title>
<style>
  :root { color-scheme: light dark; --bg: #faf8f5; --card: #ffffff; --fg: #1b1917; --muted: #6b655e; --border: #e5e0d8; --ok: #15803d; --warn: #b45309; --err: #b91c1c; --code: #f3efe8; }
  @media (prefers-color-scheme: dark) { :root { --bg: #141312; --card: #1d1b19; --fg: #f3efe8; --muted: #a8a095; --border: #2e2a26; --ok: #4ade80; --warn: #fbbf24; --err: #f87171; --code: #262320; } }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: system-ui, -apple-system, sans-serif; background: var(--bg); color: var(--fg); padding: 24px 16px; line-height: 1.5; }
  .wrap { max-width: 820px; margin: 0 auto; display: flex; flex-direction: column; gap: 14px; }
  header { display: flex; justify-content: space-between; align-items: baseline; flex-wrap: wrap; gap: 8px; }
  h1 { font-size: 18px; }
  .stamp { font-size: 12px; color: var(--muted); }
  .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
  .kpi { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
  .kpi-l { font-size: 11px; color: var(--muted); }
  .kpi-v { font-size: 22px; font-weight: 700; margin-top: 2px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
  .card-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .badge { font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 999px; border: 1px solid currentColor; }
  .badge.ok { color: var(--ok); } .badge.warn { color: var(--warn); } .badge.err { color: var(--err); } .badge.muted { color: var(--muted); }
  .meta { font-size: 12px; color: var(--muted); }
  h2 { font-size: 14px; font-weight: 600; }
  .summary { font-size: 12.5px; color: var(--muted); }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: var(--code); border: 1px solid var(--border); }
  .mono { font-family: ui-monospace, SFMono-Regular, monospace; }
  .cmd-row { display: flex; flex-wrap: wrap; gap: 8px; }
  code { font-family: ui-monospace, SFMono-Regular, monospace; font-size: 11.5px; background: var(--code); padding: 4px 8px; border-radius: 6px; }
  .hint { font-size: 11.5px; color: var(--muted); word-break: break-all; }
  .empty { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 20px; font-size: 13px; color: var(--muted); }
  @media (max-width: 560px) { .kpis { grid-template-columns: repeat(2, 1fr); } }
</style>
</head>
<body>
<div class="wrap">
  <header><h1>pi-sparkle 晨报卡</h1><span class="stamp">生成于 ${escapeHtml(formatShortTime(generatedAt))}</span></header>
  <section class="kpis">
    <div class="kpi"><div class="kpi-l">展示任务</div><div class="kpi-v">${counts.total}</div></div>
    <div class="kpi"><div class="kpi-l">待确认应用</div><div class="kpi-v" style="color:var(--warn)">${counts.pending}</div></div>
    <div class="kpi"><div class="kpi-l">已应用</div><div class="kpi-v" style="color:var(--ok)">${counts.applied}</div></div>
    <div class="kpi"><div class="kpi-l">未通过</div><div class="kpi-v" style="color:var(--err)">${counts.failed}</div></div>
  </section>
  ${cards}
</div>
</body>
</html>
`;
}

export async function morningCommand(args: string[], io: GoMorningIo): Promise<number> {
  let stage = "parse-args";
  try {
    const { values, tokens } = parseArgs({
      args,
      strict: true,
      allowPositionals: false,
      tokens: true,
      options: {
        "state-root": { type: "string" },
        project: { type: "string" },
        limit: { type: "string" },
        apply: { type: "string" },
        discard: { type: "string" },
        html: { type: "boolean" },
        "html-out": { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" }
      }
    });
    rejectDuplicates(tokens);
    if (values.help) {
      io.stdout(MORNING_USAGE);
      return CLI_EXIT.ok;
    }
    if (values.apply !== undefined && values.discard !== undefined) {
      fail("--apply and --discard cannot be used together");
    }
    const stateRoot = path.resolve(
      values["state-root"] === undefined
        ? path.join(homedir(), ".pi-sparkle")
        : requiredPath(values["state-root"], "--state-root")
    );
    const projectFilter = values.project === undefined
      ? undefined
      : normalizeProjectFilterPath(requiredPath(values.project, "--project"));
    let limit = 10;
    if (values.limit !== undefined) {
      const parsed = /^\d+$/.test(values.limit) ? Number(values.limit) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 500) {
        fail("--limit must be an integer from 1 to 500");
      }
      limit = parsed;
    }

    stage = "read";
    const allEntries = await readMorningLogEntries(stateRoot, io);
    const filtered = projectFilter === undefined
      ? allEntries
      : allEntries.filter(entry => samePath(normalizeProjectFilterPath(entry.project), projectFilter));
    const recent = filtered.slice(-limit).reverse();
    const logPath = morningLogPath(stateRoot);

    if (values.apply !== undefined) {
      stage = "apply";
      const target = selectMorningEntry(recent, values.apply);
      if (target.status !== "accepted") {
        fail(`entry "${target.candidateId ?? target.objective}" has status "${target.status}" and cannot be applied`);
      }
      if (isSettledForCandidate(allEntries, target)) {
        fail(`candidate "${target.candidateId ?? target.runId}" has already been applied or discarded`);
      }
      if (target.modifiedFiles <= 0) {
        fail("candidate has 0 modified files; nothing to apply");
      }
      if (target.candidatePath === null || !existsSync(target.candidatePath)) {
        fail("candidate worktree directory no longer exists");
      }
      const candidateDir = physicalDirectoryWithoutLinks(target.candidatePath);
      const projectDir = physicalDirectoryWithoutLinks(target.project);
      const dirtyCheck = spawnSync("git", ["-C", projectDir, "status", "--porcelain=v1", "--untracked-files=all"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000
      });
      if (dirtyCheck.status !== 0) {
        fail(`failed to inspect target repository: ${dirtyCheck.stderr.trim() || "git status failed"}`);
      }
      if (dirtyCheck.stdout.trim() !== "") {
        fail("target repository has uncommitted changes; commit or stash them before running morning --apply");
      }

      const baseRev = extractBaseRevision(target);
      const patchFile = path.join(stateRoot, `${target.runId ?? target.candidateId ?? "candidate"}.apply.patch`);
      await mkdir(stateRoot, { recursive: true });
      try {
        const addIntent = spawnSync("git", ["-C", candidateDir, "add", "-N", "."], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 15_000
        });
        if (addIntent.status !== 0) {
          fail(`git add -N failed in candidate: ${addIntent.stderr.trim()}`);
        }
        const diffRes = spawnSync("git", ["-C", candidateDir, "diff", baseRev, "--binary", "--output", patchFile], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000
        });
        if (diffRes.status !== 0) {
          fail(`git diff failed in candidate: ${diffRes.stderr.trim()}`);
        }
        const checkRes = spawnSync("git", ["-C", projectDir, "apply", "--check", patchFile], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000
        });
        if (checkRes.status !== 0) {
          fail(`patch check failed cleanly (source untouched): ${checkRes.stderr.trim()}`);
        }
        const applyRes = spawnSync("git", ["-C", projectDir, "apply", patchFile], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000
        });
        if (applyRes.status !== 0) {
          fail(`git apply failed: ${applyRes.stderr.trim()}`);
        }
      } finally {
        await unlink(patchFile).catch(() => {});
      }

      const removedWorktree = removeWorktreeIfPresent(projectDir, candidateDir);
      const settledEntry: MorningLogEntry = Object.freeze({
        ...target,
        timestamp: new Date().toISOString(),
        status: "applied",
        verdictSummary: "独立校验通过，已通过 morning --apply 一键应用",
        candidatePath: removedWorktree ? null : target.candidatePath,
        applyHint: "已应用到项目源码",
        discardHint: removedWorktree ? "候选目录已清理" : target.discardHint,
        actionHint: "改动已写入项目源码，无需重复 apply"
      });
      await appendMorningLogEntry(stateRoot, settledEntry);

      if (values.json === true) {
        io.stdout(`${JSON.stringify({
          type: "MORNING_APPLIED",
          project: projectDir,
          candidateId: target.candidateId,
          runId: target.runId,
          modifiedFiles: target.modifiedFiles,
          changedPaths: target.changedPaths,
          removedWorktree,
          entry: settledEntry
        })}\n`);
      } else {
        io.stdout(`[已应用] ${target.projectName} — ${singleLineText(target.objective, 120)}（写入 ${target.modifiedFiles} 个文件${removedWorktree ? "，候选目录已清理" : ""}）\n`);
      }
      return CLI_EXIT.ok;
    }

    if (values.discard !== undefined) {
      stage = "discard";
      const target = selectMorningEntry(recent, values.discard);
      if (target.status === "applied" || target.status === "discarded" || isSettledForCandidate(allEntries, target)) {
        fail(`candidate "${target.candidateId ?? target.runId ?? target.objective}" is already settled`);
      }
      const removedWorktree = removeWorktreeIfPresent(target.project, target.candidatePath);
      const settledEntry: MorningLogEntry = Object.freeze({
        ...target,
        timestamp: new Date().toISOString(),
        status: "discarded",
        verdictSummary: "候选改动已通过 morning --discard 显式丢弃（源码未变）",
        candidatePath: null,
        applyHint: "候选已丢弃，不可 apply",
        discardHint: "候选目录已清理",
        actionHint: `候选已丢弃；如需重跑可执行 pi-sparkle go ${safeQuotedObjective(target.objective)}`
      });
      await appendMorningLogEntry(stateRoot, settledEntry);

      if (values.json === true) {
        io.stdout(`${JSON.stringify({
          type: "MORNING_DISCARDED",
          project: target.project,
          candidateId: target.candidateId,
          runId: target.runId,
          removedWorktree,
          entry: settledEntry
        })}\n`);
      } else {
        io.stdout(`[已丢弃] ${target.projectName} — ${singleLineText(target.objective, 120)}（源码未变${removedWorktree ? "，候选目录已清理" : ""}）\n`);
      }
      return CLI_EXIT.ok;
    }

    const wantHtml = values.html === true || values["html-out"] !== undefined;
    let htmlPath: string | undefined;
    if (wantHtml) {
      stage = "render-html";
      htmlPath = path.resolve(
        values["html-out"] !== undefined
          ? requiredPath(values["html-out"], "--html-out")
          : path.join(stateRoot, MORNING_HTML_FILENAME)
      );
      await mkdir(path.dirname(htmlPath), { recursive: true });
      await writeFile(htmlPath, renderMorningHtml(recent), "utf8");
    }

    if (values.json === true) {
      io.stdout(`${JSON.stringify({
        type: "MORNING_REPORT",
        stateRoot,
        logPath,
        ...(htmlPath === undefined ? {} : { htmlPath }),
        totalMatched: filtered.length,
        limit,
        entries: recent,
        ...(recent.length === 0 ? { exampleCommand: 'pi-sparkle go "修复登录超时并补单测"' } : {})
      })}\n`);
      return CLI_EXIT.ok;
    }

    if (htmlPath !== undefined) {
      io.stdout(`晨报 HTML 已生成：${htmlPath}（共 ${recent.length} 条记录）\n`);
      return CLI_EXIT.ok;
    }

    if (recent.length === 0) {
      io.stdout([
        "暂无任务记录。你可以用一句话发起隔离候选任务（源码不会被自动改动）：",
        '  pi-sparkle go "修复登录超时并补单测" --dry-run',
        '  pi-sparkle go "修复登录超时并补单测"',
        ""
      ].join("\n"));
      return CLI_EXIT.ok;
    }

    for (const entry of recent) {
      io.stdout(renderMorningEntryLines(entry));
    }
    return CLI_EXIT.ok;
  } catch (error) {
    return cliFail(io, {
      command: "morning",
      stage,
      message: error instanceof Error ? error.message : String(error),
      next: "run pi-sparkle morning --help"
    });
  }
}
