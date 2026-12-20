import { execFileSync } from "node:child_process";
import { existsSync, type Stats } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DomainValidationError } from "../../domain/errors.js";
import { hash32 } from "../../domain/hash.js";
import type {
  CostObservation,
  RunInput,
  RunReceipt,
  WorkerPodPort
} from "../contracts/index.js";

const DEFAULT_MAX_REPORT_SUMMARY_CHARS = 2_000;
const DEFAULT_MAX_WORKSPACE_FILES = 4_096;
const DEFAULT_MAX_WORKSPACE_BYTES = 64 * 1024 * 1024;
const ABORT_SETTLE_GRACE_MS = 50;

export interface WorkerHandlerContext {
  readonly input: RunInput;
  /** Isolated candidate/sandbox directory (never `input.repoPath`). */
  readonly workspacePath: string;
  /** Combined signal triggered on `input.timeoutMs` or caller `AbortSignal`. */
  readonly signal: AbortSignal;
  /** Optional hook allowing streaming/aborted handlers to record partial or unknown cost. */
  reportCost(cost: CostObservation): void;
}

export interface WorkerHandlerResult {
  readonly outcome?: "completed" | "failed";
  readonly reportSummary: string;
  readonly cost?: CostObservation;
  readonly failureClass?: string;
  readonly effectsSettled?: boolean;
  readonly candidateWriteActionId?: string;
}

export type WorkerHandler = (context: WorkerHandlerContext) => Promise<WorkerHandlerResult>;

export interface IsolatedWorkerPodOptions {
  readonly workspaceRoot?: string;
  readonly maxReportSummaryChars?: number;
  readonly maxWorkspaceFiles?: number;
  readonly maxWorkspaceBytes?: number;
}

export interface CandidateFileDiffEntry {
  readonly kind: "added" | "modified" | "deleted";
  readonly path: string;
  readonly afterBytes?: Uint8Array;
}

interface NormalizedRunPolicy {
  readonly allowedWritePaths: readonly string[];
  readonly protectedPaths: readonly string[];
}

interface WorkspaceSnapshot {
  readonly files: ReadonlyMap<string, Buffer>;
  readonly directories: ReadonlySet<string>;
}

interface PostRunScanResult {
  readonly violation: boolean;
  readonly files: ReadonlyMap<string, Buffer>;
  readonly directories: ReadonlySet<string>;
}

function failValidation(reason: string): never {
  throw new DomainValidationError(`worker pod: ${reason}`);
}

function compareLex(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasUnsafePathChars(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127 || "\\:*?|\ufffd".includes(ch)) {
      return true;
    }
  }
  return false;
}

function normalizeLiteralRelativePath(raw: unknown, label: string, forbidDotGit: boolean): string {
  // Input policies forbid glob syntax. Git tree entries are already concrete names.
  if (typeof raw !== "string" || raw.length > 256 || /[[\]{}]/u.test(raw)) {
    failValidation(`${label} must be a non-empty literal relative slash-separated path`);
  }
  return normalizeRepositoryPath(raw, label, forbidDotGit);
}

function normalizeRepositoryPath(raw: string, label: string, forbidDotGit: boolean): string {
  if (raw.length === 0 || hasUnsafePathChars(raw)) {
    failValidation(`${label} must be a non-empty literal relative slash-separated path`);
  }
  if (raw.startsWith("/") || raw.endsWith("//")) {
    failValidation(`${label} must not be absolute or contain empty path segments`);
  }
  const trimmed = raw.length > 1 && raw.endsWith("/") ? raw.slice(0, -1) : raw;
  const segments = trimmed.split("/");
  if (
    segments.length === 0 ||
    segments.length > 128 ||
    segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")
  ) {
    failValidation(`${label} contains invalid relative segment`);
  }
  if (forbidDotGit && segments.some((seg) => seg.toLowerCase() === ".git")) {
    failValidation(`${label} must not target .git`);
  }
  return trimmed;
}

function validateNonEmptyString(value: unknown, label: string, maxLen = 4096): void {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > maxLen || value.includes("\0")) {
    failValidation(`invalid ${label}`);
  }
}

export function validateRunInput(input: RunInput): NormalizedRunPolicy {
  validateNonEmptyString(input.attemptId, "attemptId", 128);
  validateNonEmptyString(input.idempotencyKey, "idempotencyKey", 256);
  validateNonEmptyString(input.goalId, "goalId", 128);
  validateNonEmptyString(input.itemId, "itemId", 128);
  validateNonEmptyString(input.lineageId, "lineageId", 128);
  validateNonEmptyString(input.baseHead, "baseHead", 128);
  validateNonEmptyString(input.repoPath, "repoPath", 1024);

  if (typeof input.instruction !== "string" || input.instruction.includes("\0")) {
    failValidation("invalid instruction");
  }
  if (!Number.isSafeInteger(input.goalVersion) || input.goalVersion < 1) {
    failValidation("goalVersion must be a positive integer");
  }
  if (input.attemptOrdinal !== 1 && input.attemptOrdinal !== 2) {
    failValidation("attemptOrdinal must be 1 or 2");
  }
  if (input.kind !== "research" && input.kind !== "experiment" && input.kind !== "change") {
    failValidation("invalid work item kind");
  }
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    failValidation("timeoutMs must be greater than 0");
  }
  if (!Number.isSafeInteger(input.maxCostMicros) || input.maxCostMicros <= 0) {
    failValidation("maxCostMicros must be a positive integer");
  }
  if (!Array.isArray(input.allowedWritePaths) || !Array.isArray(input.protectedPaths) || !Array.isArray(input.contextFiles)) {
    failValidation("path lists must be arrays");
  }
  if (input.kind === "research" && input.allowedWritePaths.length !== 0) {
    failValidation("research work items must have empty allowedWritePaths");
  }

  for (const contextFile of input.contextFiles) {
    normalizeLiteralRelativePath(contextFile, "contextFiles entry", true);
  }

  const allowedWritePaths = input.allowedWritePaths.map((entry) =>
    normalizeLiteralRelativePath(entry, "allowedWritePaths entry", true)
  );
  const protectedPaths = input.protectedPaths.map((entry) =>
    normalizeLiteralRelativePath(entry, "protectedPaths entry", false)
  );

  return {
    allowedWritePaths,
    protectedPaths
  };
}

function matchesLiteralPrefix(relPath: string, prefix: string): boolean {
  return relPath === prefix || relPath.startsWith(`${prefix}/`);
}

function matchesProtectedPrefix(relPath: string, prefix: string): boolean {
  if (matchesLiteralPrefix(relPath, prefix)) {
    return true;
  }
  const relLower = relPath.toLowerCase();
  const prefixLower = prefix.toLowerCase();
  return relLower === prefixLower || relLower.startsWith(`${prefixLower}/`);
}

function hasDotGitSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.toLowerCase() === ".git");
}

function isPathStrictlyOrEqualInside(targetPath: string, rootPath: string): boolean {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  return cleaned.length > 0 ? cleaned : "run";
}

function boundedSummary(raw: string, fallback: string, maxChars: number): string {
  const cleaned = raw.replaceAll("\0", "").trim();
  const effective = cleaned.length > 0 ? cleaned : fallback;
  if (effective.length <= maxChars) {
    return effective;
  }
  if (maxChars <= 3) {
    return effective.slice(0, maxChars);
  }
  return `${effective.slice(0, maxChars - 3)}...`;
}

function normalizeCostObservation(cost: CostObservation | undefined, maxCostMicros: number): CostObservation {
  if (cost === undefined) {
    return { state: "unknown", reservedMicros: maxCostMicros };
  }
  if (cost.state === "known") {
    if (!Number.isFinite(cost.micros) || cost.micros < 0) {
      return { state: "unknown", reservedMicros: maxCostMicros };
    }
    return { state: "known", micros: Math.round(cost.micros) };
  }
  const reserved =
    Number.isFinite(cost.reservedMicros) && cost.reservedMicros > 0
      ? Math.round(cost.reservedMicros)
      : maxCostMicros;
  if (cost.observedMicros !== undefined && Number.isFinite(cost.observedMicros) && cost.observedMicros >= 0) {
    return {
      state: "unknown",
      observedMicros: Math.round(cost.observedMicros),
      reservedMicros: reserved
    };
  }
  return {
    state: "unknown",
    reservedMicros: reserved
  };
}

/**
 * Computes a deterministic non-cryptographic signature over sorted changed paths
 * and exact file bytes using `hash32`.
 */
export function computeCandidateSignature(entries: readonly CandidateFileDiffEntry[]): string {
  const sorted = [...entries].sort((a, b) => compareLex(a.path, b.path));
  const records: string[] = [];
  let totalBytes = 0;

  for (const entry of sorted) {
    if (entry.kind === "deleted") {
      records.push(`D\0${entry.path}`);
    } else {
      const buf = Buffer.from(entry.afterBytes ?? new Uint8Array(0));
      totalBytes += buf.byteLength;
      const tag = entry.kind === "added" ? "A" : "M";
      records.push(`${tag}\0${entry.path}\0${buf.byteLength}\0${buf.toString("base64")}`);
    }
  }

  const canonical = records.join("\n");
  const primary = hash32(canonical);
  const secondary = hash32(`v1:${sorted.length}:${totalBytes}:${canonical}`);
  return `cand_${primary}_${secondary}`;
}

function resolveGitCommit(repoRoot: string, baseHead: string): string | null {
  if (!existsSync(path.join(repoRoot, ".git"))) return null;
  // HEAD can have local edits. Only a non-Git source may use the working files.
  try {
    return execFileSync("git", ["-C", repoRoot, "rev-parse", "--verify", "--end-of-options", `${baseHead}^{commit}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      timeout: 5_000
    }).trim();
  } catch {
    throw new DomainValidationError("worker pod: baseHead must resolve to a valid git commit");
  }
}

async function materializeFromGitCommit(
  repoRoot: string,
  commitSha: string,
  workspacePath: string,
  maxFiles: number,
  maxBytes: number
): Promise<WorkspaceSnapshot> {
  const lsTreeOut = execFileSync("git", ["-C", repoRoot, "ls-tree", "-r", "-z", commitSha], {
    maxBuffer: Math.max(maxBytes, 16 * 1024 * 1024),
    windowsHide: true,
    timeout: 10_000
  });

  const records = lsTreeOut.toString("utf8").split("\0").filter((item) => item.length > 0);
  const blobItems: { readonly mode: string; readonly sha: string; readonly relPath: string }[] = [];

  for (const rec of records) {
    const tabIdx = rec.indexOf("\t");
    if (tabIdx < 0) continue;
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const mode = meta[0];
    const objType = meta[1];
    const sha = meta[2];
    const relPath = rec.slice(tabIdx + 1);
    if (mode === undefined || objType === undefined || sha === undefined) continue;
    // Skip symlinks (120000), gitlinks (160000), and .git paths.
    if (mode === "120000" || mode === "160000" || objType !== "blob") continue;
    if (hasDotGitSegment(relPath)) continue;
    const normalizedRel = normalizeRepositoryPath(relPath, "git tree path", true);
    blobItems.push({ mode, sha, relPath: normalizedRel });
  }

  if (blobItems.length > maxFiles) {
    throw new DomainValidationError(`worker pod: repository exceeds maxWorkspaceFiles (${maxFiles})`);
  }

  const files = new Map<string, Buffer>();
  const directories = new Set<string>();

  if (blobItems.length === 0) {
    return { files, directories };
  }

  const batchInput = `${blobItems.map((b) => b.sha).join("\n")}\n`;
  const batchBuffer = execFileSync("git", ["-C", repoRoot, "cat-file", "--batch"], {
    input: batchInput,
    maxBuffer: maxBytes + 8 * 1024 * 1024,
    windowsHide: true,
    timeout: 15_000
  });

  let offset = 0;
  let totalBytes = 0;
  for (const item of blobItems) {
    const newlineIdx = batchBuffer.indexOf(0x0a, offset);
    if (newlineIdx < 0) {
      throw new Error(`unexpected git cat-file --batch EOF reading ${item.relPath}`);
    }
    const header = batchBuffer.subarray(offset, newlineIdx).toString("utf8");
    const headerParts = header.trim().split(" ");
    const sizeText = headerParts[2];
    const byteSize = sizeText !== undefined ? Number.parseInt(sizeText, 10) : Number.NaN;
    if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
      throw new Error(`invalid git blob header for ${item.relPath}: ${header}`);
    }
    const contentStart = newlineIdx + 1;
    const contentEnd = contentStart + byteSize;
    if (contentEnd > batchBuffer.byteLength) {
      throw new Error(`truncated git blob payload for ${item.relPath}`);
    }
    totalBytes += byteSize;
    if (totalBytes > maxBytes) {
      throw new DomainValidationError(`worker pod: repository exceeds maxWorkspaceBytes (${maxBytes})`);
    }
    const content = Buffer.from(batchBuffer.subarray(contentStart, contentEnd));
    offset = contentEnd + 1; // trailing LF after blob payload

    const parts = item.relPath.split("/");
    for (let i = 1; i < parts.length; i++) {
      directories.add(parts.slice(0, i).join("/"));
    }

    const destPath = path.join(workspacePath, ...parts);
    await mkdir(path.dirname(destPath), { recursive: true });
    const fileMode = item.mode === "100755" ? 0o755 : 0o644;
    await writeFile(destPath, content, { mode: fileMode });
    files.set(item.relPath, content);
  }

  return { files, directories };
}

async function copySourceTreeSkippingGitAndSymlinks(
  sourceRoot: string,
  workspacePath: string,
  maxFiles: number,
  maxBytes: number
): Promise<WorkspaceSnapshot> {
  const files = new Map<string, Buffer>();
  const directories = new Set<string>();
  let fileCount = 0;
  let totalBytes = 0;

  async function walk(currentSrc: string, currentDst: string, relPrefix: string): Promise<void> {
    const entries = await readdir(currentSrc, { withFileTypes: true });
    entries.sort((a, b) => compareLex(a.name, b.name));

    for (const entry of entries) {
      if (entry.name.toLowerCase() === ".git") {
        continue;
      }
      const srcPath = path.join(currentSrc, entry.name);
      const st = await lstat(srcPath);
      if (st.isSymbolicLink()) {
        continue;
      }
      const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      const dstPath = path.join(currentDst, entry.name);

      if (st.isDirectory()) {
        directories.add(relPath);
        await mkdir(dstPath, { recursive: true });
        await walk(srcPath, dstPath, relPath);
      } else if (st.isFile()) {
        fileCount += 1;
        if (fileCount > maxFiles) {
          throw new DomainValidationError(`worker pod: repository exceeds maxWorkspaceFiles (${maxFiles})`);
        }
        const bytes = await readFile(srcPath);
        totalBytes += bytes.byteLength;
        if (totalBytes > maxBytes) {
          throw new DomainValidationError(`worker pod: repository exceeds maxWorkspaceBytes (${maxBytes})`);
        }
        await writeFile(dstPath, bytes, { mode: st.mode & 0o777 });
        files.set(relPath, bytes);
      }
    }
  }

  await walk(sourceRoot, workspacePath, "");
  return { files, directories };
}

// Do not let a file that grows after lstat turn a bounded scan into an unbounded read.
async function readScannedFile(fullPath: string, expected: Stats, signal: AbortSignal): Promise<Buffer | undefined> {
  const handle = await open(fullPath, "r");
  try {
    const matches = (st: Stats): boolean => st.isFile() && st.dev === expected.dev && st.ino === expected.ino &&
      st.size === expected.size && st.mtimeMs === expected.mtimeMs;
    if (!matches(await handle.stat())) return undefined;
    signal.throwIfAborted();
    const bytes = Buffer.allocUnsafe(expected.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) return undefined;
      offset += bytesRead;
    }
    return matches(await handle.stat()) ? bytes : undefined;
  } finally {
    await handle.close();
  }
}

async function scanWorkspaceAfterRun(
  workspacePath: string, maxFiles: number, maxBytes: number, signal: AbortSignal
): Promise<PostRunScanResult> {
  const files = new Map<string, Buffer>();
  const directories = new Set<string>();
  let remainingBytes = maxBytes;

  let rootStat;
  try {
    rootStat = await lstat(workspacePath);
  } catch {
    return { violation: true, files, directories };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { violation: true, files, directories };
  }

  const canonicalRoot = await realpath(workspacePath);
  let violation = false;

  async function walk(currentDir: string, relPrefix: string): Promise<void> {
    signal.throwIfAborted();
    const entries = await readdir(currentDir, { withFileTypes: true });
    entries.sort((a, b) => compareLex(a.name, b.name));

    for (const entry of entries) {
      signal.throwIfAborted();
      if (entry.name.toLowerCase() === ".git") {
        violation = true;
        return;
      }
      const fullPath = path.join(currentDir, entry.name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink()) {
        violation = true;
        return;
      }
      const realEntry = await realpath(fullPath);
      if (!isPathStrictlyOrEqualInside(realEntry, canonicalRoot)) {
        violation = true;
        return;
      }

      const relPath = relPrefix.length === 0 ? entry.name : `${relPrefix}/${entry.name}`;
      if (st.isDirectory()) {
        directories.add(relPath);
        await walk(fullPath, relPath);
        if (violation) return;
      } else if (st.isFile()) {
        if (files.size >= maxFiles || st.size > remainingBytes) {
          violation = true;
          return;
        }
        signal.throwIfAborted();
        const bytes = await readScannedFile(fullPath, st, signal);
        if (bytes === undefined) {
          violation = true;
          return;
        }
        remainingBytes -= bytes.length;
        files.set(relPath, bytes);
      } else {
        violation = true;
        return;
      }
    }
  }

  await walk(workspacePath, "");
  return { violation, files, directories };
}

function diffSnapshots(
  beforeFiles: ReadonlyMap<string, Buffer>,
  afterFiles: ReadonlyMap<string, Buffer>
): readonly CandidateFileDiffEntry[] {
  const allPaths = new Set<string>([...beforeFiles.keys(), ...afterFiles.keys()]);
  const sortedPaths = [...allPaths].sort(compareLex);
  const diffs: CandidateFileDiffEntry[] = [];

  for (const relPath of sortedPaths) {
    const before = beforeFiles.get(relPath);
    const after = afterFiles.get(relPath);
    if (before === undefined && after !== undefined) {
      diffs.push({ kind: "added", path: relPath, afterBytes: after });
    } else if (before !== undefined && after === undefined) {
      diffs.push({ kind: "deleted", path: relPath });
    } else if (before !== undefined && after !== undefined && !before.equals(after)) {
      diffs.push({ kind: "modified", path: relPath, afterBytes: after });
    }
  }

  return diffs;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

async function safeRemoveWorkspace(workspacePath: string): Promise<boolean> {
  try {
    await rm(workspacePath, { recursive: true, force: true });
    return !existsSync(workspacePath);
  } catch {
    return false;
  }
}

function sleepBrief(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class IsolatedWorkerPod implements WorkerPodPort {
  public readonly handler: WorkerHandler;
  private readonly options: IsolatedWorkerPodOptions;

  constructor(handler: WorkerHandler, options: IsolatedWorkerPodOptions = {}) {
    this.handler = handler;
    this.options = options;
  }

  async runWorker(input: RunInput, signal?: AbortSignal): Promise<RunReceipt> {
    const policy = validateRunInput(input);
    const maxSummary = this.options.maxReportSummaryChars ?? DEFAULT_MAX_REPORT_SUMMARY_CHARS;
    const maxFiles = this.options.maxWorkspaceFiles ?? DEFAULT_MAX_WORKSPACE_FILES;
    const maxBytes = this.options.maxWorkspaceBytes ?? DEFAULT_MAX_WORKSPACE_BYTES;

    // Verify source repo exists and is a directory before doing anything.
    const resolvedRepoPath = path.resolve(input.repoPath);
    let repoStats;
    try {
      repoStats = await stat(resolvedRepoPath);
    } catch {
      throw new DomainValidationError(`worker pod: repoPath does not exist: ${resolvedRepoPath}`);
    }
    if (!repoStats.isDirectory()) {
      throw new DomainValidationError(`worker pod: repoPath is not a directory: ${resolvedRepoPath}`);
    }

    if (signal?.aborted === true) {
      return {
        attemptId: input.attemptId,
        kind: input.kind,
        status: "cancelled",
        candidatePath: null,
        candidateSignature: null,
        reportSummary: boundedSummary("", "Worker cancelled before execution.", maxSummary),
        cost: { state: "known", micros: 0 },
        effectsSettled: true,
        failureClass: "cancelled"
      };
    }

    const baseWorkspaceParent = this.options.workspaceRoot
      ? path.resolve(this.options.workspaceRoot)
      : os.tmpdir();
    await mkdir(baseWorkspaceParent, { recursive: true });
    const prefix = this.options.workspaceRoot
      ? path.join(baseWorkspaceParent, `cand-${sanitizeSegment(input.attemptId)}-`)
      : path.join(baseWorkspaceParent, `pi-sparkle-worker-${sanitizeSegment(input.attemptId)}-`);
    const workspacePath = await mkdtemp(prefix);

    let baseline: WorkspaceSnapshot;
    try {
      const commitSha = resolveGitCommit(resolvedRepoPath, input.baseHead);
      baseline =
        commitSha !== null
          ? await materializeFromGitCommit(resolvedRepoPath, commitSha, workspacePath, maxFiles, maxBytes)
          : await copySourceTreeSkippingGitAndSymlinks(resolvedRepoPath, workspacePath, maxFiles, maxBytes);
    } catch (error) {
      await safeRemoveWorkspace(workspacePath);
      throw error;
    }

    let recordedCost: CostObservation | undefined;
    let timedOut = false;
    let externallyAborted = false;
    const controller = new AbortController();

    let abortReject: (() => void) | undefined;
    const abortSignalPromise = new Promise<never>((_, reject) => {
      abortReject = () => reject(new Error(timedOut ? "worker-timeout" : "worker-cancelled"));
    });
    void abortSignalPromise.catch(() => undefined);

    const onExternalAbort = (): void => {
      if (!timedOut && !externallyAborted) {
        externallyAborted = true;
        controller.abort(signal?.reason ?? new Error("cancelled"));
        abortReject?.();
      }
    };

    if (signal !== undefined) {
      if (signal.aborted) {
        onExternalAbort();
      } else {
        signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    const timeoutHandle = setTimeout(() => {
      if (!externallyAborted && !timedOut) {
        timedOut = true;
        controller.abort(new Error("timeout"));
        abortReject?.();
      }
    }, input.timeoutMs);

    const handlerPromise = Promise.resolve().then<WorkerHandlerResult>(() => {
      if (controller.signal.aborted) {
        return { reportSummary: "Worker cancelled before execution.", cost: { state: "known", micros: 0 } };
      }
      return this.handler({
        input,
        workspacePath,
        signal: controller.signal,
        reportCost(cost: CostObservation): void {
          recordedCost = cost;
        }
      });
    });
    const safeSettledPromise = handlerPromise.then(
      (res) => {
        if (res.cost !== undefined) recordedCost = res.cost;
        return res.effectsSettled ?? true;
      },
      () => true
    );

    let handlerResult: WorkerHandlerResult | undefined;
    let handlerError: unknown;
    let scan: PostRunScanResult | undefined;

    try {
      handlerResult = await Promise.race([handlerPromise, abortSignalPromise]);
      // Keep both cancellation sources active until the scan has closed its file handles.
      if (handlerResult && handlerResult.outcome !== "failed" && !controller.signal.aborted) {
        scan = await scanWorkspaceAfterRun(workspacePath, maxFiles, maxBytes, controller.signal)
          .catch((): PostRunScanResult => ({ violation: true, files: new Map(), directories: new Set() }));
      }
    } catch (err) {
      handlerError = err;
    } finally {
      clearTimeout(timeoutHandle);
      if (signal !== undefined) {
        signal.removeEventListener("abort", onExternalAbort);
      }
    }

    if (timedOut || externallyAborted) {
      const settled = await Promise.race([safeSettledPromise, sleepBrief(ABORT_SETTLE_GRACE_MS)]);
      const cost = normalizeCostObservation(handlerResult?.cost ?? recordedCost, input.maxCostMicros);
      const cleanupOk = await safeRemoveWorkspace(workspacePath);
      void safeSettledPromise.then(async () => {
        await safeRemoveWorkspace(workspacePath);
      });

      const failureClass = timedOut ? "timeout" : "cancelled";
      const defaultMsg = timedOut
        ? `Worker timed out after ${input.timeoutMs}ms.`
        : "Worker execution cancelled by AbortSignal.";
      return {
        attemptId: input.attemptId,
        kind: input.kind,
        status: "cancelled",
        candidatePath: null,
        candidateSignature: null,
        reportSummary: boundedSummary(handlerResult?.reportSummary ?? "", defaultMsg, maxSummary),
        // A still-running handler can only report a partial cost.
        cost: settled === undefined && cost.state === "known"
          ? { state: "unknown", observedMicros: cost.micros, reservedMicros: input.maxCostMicros }
          : cost,
        effectsSettled: settled === true && cleanupOk,
        failureClass
      };
    }

    if (handlerError !== undefined || handlerResult === undefined || handlerResult.outcome === "failed" || scan === undefined) {
      const cleanupOk = await safeRemoveWorkspace(workspacePath);
      const errText =
        handlerResult?.reportSummary ??
        (handlerError instanceof Error ? handlerError.message : "Worker execution failed.");
      const failureClass = handlerResult?.failureClass ?? "worker-error";
      const cost = normalizeCostObservation(handlerResult?.cost ?? recordedCost, input.maxCostMicros);
      const effectsSettled = cleanupOk && (handlerResult?.effectsSettled ?? true);

      return {
        attemptId: input.attemptId,
        kind: input.kind,
        status: "failed",
        candidatePath: null,
        candidateSignature: null,
        reportSummary: boundedSummary(errText, "Worker execution failed.", maxSummary),
        cost,
        effectsSettled,
        failureClass,
        ...(handlerResult?.candidateWriteActionId !== undefined
          ? { candidateWriteActionId: handlerResult.candidateWriteActionId }
          : {})
      };
    }

    const cost = normalizeCostObservation(handlerResult.cost ?? recordedCost, input.maxCostMicros);
    const diffs = scan.violation ? [] : diffSnapshots(baseline.files, scan.files);
    const changedPaths = diffs.map((d) => d.path);

    if (input.kind === "research") {
      const hasDirectoryMutation = !sameStringSet(baseline.directories, scan.directories);
      const cleanupOk = await safeRemoveWorkspace(workspacePath);
      if (scan.violation || diffs.length > 0 || hasDirectoryMutation) {
        return {
          attemptId: input.attemptId,
          kind: input.kind,
          status: "failed",
          candidatePath: null,
          candidateSignature: null,
          reportSummary: boundedSummary(
            handlerResult.reportSummary,
            "Research worker violated read-only scope.",
            maxSummary
          ),
          cost,
          effectsSettled: cleanupOk && (handlerResult.effectsSettled ?? true),
          failureClass: "scope-violation",
          changedPaths
        };
      }

      return {
        attemptId: input.attemptId,
        kind: input.kind,
        status: "done",
        candidatePath: null,
        candidateSignature: null,
        reportSummary: boundedSummary(handlerResult.reportSummary, "Research completed.", maxSummary),
        cost,
        effectsSettled: cleanupOk && (handlerResult.effectsSettled ?? true),
        changedPaths: []
      };
    }

    if (input.kind === "experiment") {
      const cleanupOk = await safeRemoveWorkspace(workspacePath);
      if (scan.violation) {
        return {
          attemptId: input.attemptId,
          kind: input.kind,
          status: "failed",
          candidatePath: null,
          candidateSignature: null,
          reportSummary: boundedSummary(
            handlerResult.reportSummary,
            "Experiment violated sandbox symlink/path boundary.",
            maxSummary
          ),
          cost,
          effectsSettled: cleanupOk && (handlerResult.effectsSettled ?? true),
          failureClass: "scope-violation"
        };
      }

      return {
        attemptId: input.attemptId,
        kind: input.kind,
        status: "done",
        candidatePath: null,
        candidateSignature: null,
        reportSummary: boundedSummary(handlerResult.reportSummary, "Experiment completed.", maxSummary),
        cost,
        effectsSettled: cleanupOk && (handlerResult.effectsSettled ?? true),
        changedPaths
      };
    }

    // input.kind === "change"
    const hasAddedProtectedOrOutOfScopeDir = [...scan.directories].some(
      (dir) =>
        !baseline.directories.has(dir) &&
        (hasDotGitSegment(dir) ||
          policy.protectedPaths.some((prot) => matchesProtectedPrefix(dir, prot)))
    );

    const hasPathScopeViolation =
      scan.violation ||
      hasAddedProtectedOrOutOfScopeDir ||
      changedPaths.some(
        (relPath) =>
          hasDotGitSegment(relPath) ||
          !policy.allowedWritePaths.some((allowed) => matchesLiteralPrefix(relPath, allowed)) ||
          policy.protectedPaths.some((prot) => matchesProtectedPrefix(relPath, prot))
      );

    if (hasPathScopeViolation) {
      const cleanupOk = await safeRemoveWorkspace(workspacePath);
      return {
        attemptId: input.attemptId,
        kind: input.kind,
        status: "failed",
        candidatePath: null,
        candidateSignature: null,
        reportSummary: boundedSummary(
          handlerResult.reportSummary,
          "Candidate modified paths outside allowedWritePaths or inside protectedPaths.",
          maxSummary
        ),
        cost,
        effectsSettled: cleanupOk && (handlerResult.effectsSettled ?? true),
        failureClass: "scope-violation",
        changedPaths
      };
    }

    const candidateSignature = computeCandidateSignature(diffs);
    return {
      attemptId: input.attemptId,
      kind: input.kind,
      status: "candidate",
      candidatePath: workspacePath,
      candidateSignature,
      reportSummary: boundedSummary(handlerResult.reportSummary, "Candidate ready for verification.", maxSummary),
      cost,
      effectsSettled: handlerResult.effectsSettled ?? true,
      changedPaths,
      ...(handlerResult.candidateWriteActionId !== undefined
        ? { candidateWriteActionId: handlerResult.candidateWriteActionId }
        : {})
    };
  }
}
