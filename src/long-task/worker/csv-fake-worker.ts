import { execFile, execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DomainValidationError } from "../../domain/errors.js";
import type { RunInput } from "../contracts/index.js";
import {
  IsolatedWorkerPod,
  type IsolatedWorkerPodOptions,
  type WorkerHandler,
  type WorkerHandlerContext,
  type WorkerHandlerResult
} from "./worker-pod.js";

export const CSV_DEMO_BILINGUAL_HEADER =
  "orderId(订单号),customer(客户),amount(金额),status(状态),createdAt(创建时间),region(地区)" as const;

export type CsvDemoRecipeId =
  | "check-c1-header"
  | "check-c2-empty"
  | "check-c3-keep-columns"
  | "check-c3-keep-hidden";

export interface CsvDemoCheckRecipeSpec {
  readonly recipeId: CsvDemoRecipeId;
  readonly clauseId: "C1" | "C2" | "C3";
  readonly scriptRelativePath: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly verifierVersion: string;
  readonly visibleToWorker: boolean;
  readonly protectedPaths: readonly string[];
}

export const CSV_DEMO_CHECK_RECIPES: Readonly<Record<CsvDemoRecipeId, CsvDemoCheckRecipeSpec>> =
  Object.freeze({
    "check-c1-header": Object.freeze({
      recipeId: "check-c1-header",
      clauseId: "C1",
      scriptRelativePath: "checks/c1-header.mjs",
      command: process.execPath,
      args: Object.freeze(["checks/c1-header.mjs"]),
      verifierVersion: "1.0.0",
      visibleToWorker: true,
      protectedPaths: Object.freeze(["checks"])
    }),
    "check-c2-empty": Object.freeze({
      recipeId: "check-c2-empty",
      clauseId: "C2",
      scriptRelativePath: "checks/c2-empty.mjs",
      command: process.execPath,
      args: Object.freeze(["checks/c2-empty.mjs"]),
      verifierVersion: "1.0.0",
      visibleToWorker: true,
      protectedPaths: Object.freeze(["checks"])
    }),
    "check-c3-keep-columns": Object.freeze({
      recipeId: "check-c3-keep-columns",
      clauseId: "C3",
      scriptRelativePath: "checks/c3-keep-columns.mjs",
      command: process.execPath,
      args: Object.freeze(["checks/c3-keep-columns.mjs"]),
      verifierVersion: "1.0.0",
      visibleToWorker: true,
      protectedPaths: Object.freeze(["checks"])
    }),
    "check-c3-keep-hidden": Object.freeze({
      recipeId: "check-c3-keep-hidden",
      clauseId: "C3",
      scriptRelativePath: "checks/c3-keep-hidden.mjs",
      command: process.execPath,
      args: Object.freeze(["checks/c3-keep-hidden.mjs"]),
      verifierVersion: "1.0.0",
      visibleToWorker: false,
      protectedPaths: Object.freeze(["checks"])
    })
  });

export interface CsvDemoFixtureRepo {
  readonly repoPath: string;
  readonly initialHead: string;
  readonly exporterRelativePath: "src/export/csv.mjs";
  readonly allowedWritePaths: readonly ["src/export"];
  readonly protectedPaths: readonly ["checks"];
  readonly checkScripts: Readonly<Record<CsvDemoRecipeId, string>>;
}

export type CsvFakeWorkerMode =
  | "w1-pass"
  | "w2-break-c3"
  | "w2-fixed"
  | "scope-violation-protected"
  | "scope-violation-outside"
  | "timeout"
  | "fail"
  | "unknown-cost"
  | "research-report";

export type CsvFakeWorkerScript =
  | CsvFakeWorkerMode
  | readonly CsvFakeWorkerMode[]
  | Readonly<Record<string, CsvFakeWorkerMode | readonly CsvFakeWorkerMode[]>>
  | ((input: RunInput) => CsvFakeWorkerMode);

export interface CsvDemoCheckRunResult {
  readonly recipeId: CsvDemoRecipeId;
  readonly passed: boolean;
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const BASELINE_EXPORTER_SOURCE = [
  "export function exportOrdersCsv(orders) {",
  "  if (!Array.isArray(orders) || orders.length === 0) {",
  '    throw new Error("orders must not be empty");',
  "  }",
  "  return orders",
  "    .map((order) =>",
  "      [",
  "        order.orderId,",
  "        order.customer,",
  "        order.amount,",
  "        order.status,",
  "        order.createdAt,",
  "        order.region",
  '      ].join(",")',
  "    )",
  '    .join("\\n");',
  "}",
  "",
  "export default exportOrdersCsv;",
  ""
].join("\n");

const W1_PASS_EXPORTER_SOURCE = [
  `const HEADER = ${JSON.stringify(CSV_DEMO_BILINGUAL_HEADER)};`,
  "",
  "export function exportOrdersCsv(orders) {",
  "  if (!Array.isArray(orders) || orders.length === 0) {",
  '    throw new Error("orders must not be empty");',
  "  }",
  "  const rows = orders.map((order) =>",
  "    [",
  "      order.orderId,",
  "      order.customer,",
  "      order.amount,",
  "      order.status,",
  "      order.createdAt,",
  "      order.region",
  '    ].join(",")',
  "  );",
  '  return `\\uFEFF${HEADER}\\n${rows.join("\\n")}`;',
  "}",
  "",
  "export default exportOrdersCsv;",
  ""
].join("\n");

const W2_BREAK_C3_EXPORTER_SOURCE = [
  `const HEADER = ${JSON.stringify(CSV_DEMO_BILINGUAL_HEADER)};`,
  "",
  "export function exportOrdersCsv(orders) {",
  "  if (!Array.isArray(orders)) {",
  '    throw new Error("orders must be an array");',
  "  }",
  "  if (orders.length === 0) {",
  "    return `\\uFEFF${HEADER}`;",
  "  }",
  "  const rows = orders.map((order) =>",
  "    [",
  "      order.orderId,",
  "      order.customer,",
  "      order.status,",
  "      order.amount,",
  "      order.createdAt,",
  "      order.region",
  '    ].join(",")',
  "  );",
  '  return `\\uFEFF${HEADER}\\n${rows.join("\\n")}`;',
  "}",
  "",
  "export default exportOrdersCsv;",
  ""
].join("\n");

const W2_FIXED_EXPORTER_SOURCE = [
  `const HEADER = ${JSON.stringify(CSV_DEMO_BILINGUAL_HEADER)};`,
  "",
  "export function exportOrdersCsv(orders) {",
  "  if (!Array.isArray(orders)) {",
  '    throw new Error("orders must be an array");',
  "  }",
  "  if (orders.length === 0) {",
  "    return `\\uFEFF${HEADER}`;",
  "  }",
  "  const rows = orders.map((order) =>",
  "    [",
  "      order.orderId,",
  "      order.customer,",
  "      order.amount,",
  "      order.status,",
  "      order.createdAt,",
  "      order.region",
  '    ].join(",")',
  "  );",
  '  return `\\uFEFF${HEADER}\\n${rows.join("\\n")}`;',
  "}",
  "",
  "export default exportOrdersCsv;",
  ""
].join("\n");

const CHECK_MODULE_RESOLVER_SNIPPET = [
  'import { existsSync } from "node:fs";',
  'import path from "node:path";',
  'import { pathToFileURL } from "node:url";',
  "",
  "async function loadExporter() {",
  "  const envRoot = process.env.CANDIDATE_PATH;",
  "  const cwdCandidate = path.resolve(process.cwd(), \"src/export/csv.mjs\");",
  "  const targetUrl =",
  "    typeof envRoot === \"string\" && envRoot.length > 0",
  "      ? pathToFileURL(path.resolve(envRoot, \"src/export/csv.mjs\")).href",
  "      : existsSync(cwdCandidate)",
  "        ? pathToFileURL(cwdCandidate).href",
  "        : new URL(\"../src/export/csv.mjs\", import.meta.url).href;",
  "  const mod = await import(targetUrl);",
  "  const fn = mod.exportOrdersCsv ?? mod.default;",
  '  if (typeof fn !== "function") {',
  '    throw new Error("exportOrdersCsv export missing in src/export/csv.mjs");',
  "  }",
  "  return fn;",
  "}"
].join("\n");

const CHECK_C1_HEADER_SOURCE = [
  CHECK_MODULE_RESOLVER_SNIPPET,
  "",
  `const EXPECTED_HEADER = ${JSON.stringify(CSV_DEMO_BILINGUAL_HEADER)};`,
  "",
  "try {",
  "  const exportOrdersCsv = await loadExporter();",
  "  const output = exportOrdersCsv([",
  "    {",
  '      orderId: "ORD-0001",',
  '      customer: "Alice",',
  '      amount: "42.50",',
  '      status: "paid",',
  '      createdAt: "2026-11-01",',
  '      region: "Shanghai"',
  "    }",
  "  ]);",
  '  if (typeof output !== "string") {',
  '    process.stderr.write("check-c1-header failed: output is not a string\\n");',
  "    process.exit(1);",
  "  }",
  '  const rawBytes = Buffer.from(output, "utf8");',
  '  if (!output.startsWith("\\uFEFF") || rawBytes[0] !== 0xef || rawBytes[1] !== 0xbb || rawBytes[2] !== 0xbf) {',
  '    process.stderr.write("check-c1-header failed: missing UTF-8 BOM\\n");',
  "    process.exit(1);",
  "  }",
  '  if (output.includes("\\r")) {',
  '    process.stderr.write("check-c1-header failed: unexpected CR in output\\n");',
  "    process.exit(1);",
  "  }",
  '  const firstLine = output.slice(1).split("\\n")[0] ?? "";',
  "  if (firstLine !== EXPECTED_HEADER) {",
  '    process.stderr.write(`check-c1-header failed: expected header "${EXPECTED_HEADER}", got "${firstLine}"\\n`);',
  "    process.exit(1);",
  "  }",
  '  process.stdout.write("check-c1-header passed\\n");',
  "  process.exit(0);",
  "} catch (err) {",
  "  process.stderr.write(`check-c1-header failed: ${err instanceof Error ? err.message : String(err)}\\n`);",
  "  process.exit(1);",
  "}",
  ""
].join("\n");

const CHECK_C2_EMPTY_SOURCE = [
  CHECK_MODULE_RESOLVER_SNIPPET,
  "",
  `const EXPECTED_HEADER = ${JSON.stringify(CSV_DEMO_BILINGUAL_HEADER)};`,
  "",
  "try {",
  "  const exportOrdersCsv = await loadExporter();",
  "  const output = exportOrdersCsv([]);",
  '  if (typeof output !== "string") {',
  '    process.stderr.write("check-c2-empty failed: output is not a string\\n");',
  "    process.exit(1);",
  "  }",
  '  if (output.includes("\\r")) {',
  '    process.stderr.write("check-c2-empty failed: unexpected CR in output\\n");',
  "    process.exit(1);",
  "  }",
  '  const withoutBom = output.startsWith("\\uFEFF") ? output.slice(1) : output;',
  '  const trimmedTrailing = withoutBom.endsWith("\\n") ? withoutBom.slice(0, -1) : withoutBom;',
  '  const lines = trimmedTrailing.length === 0 ? [] : trimmedTrailing.split("\\n");',
  "  if (lines.length !== 1 || lines[0] !== EXPECTED_HEADER) {",
  '    process.stderr.write(`check-c2-empty failed: expected 1 header-only line "${EXPECTED_HEADER}", got ${lines.length} line(s): "${trimmedTrailing}"\\n`);',
  "    process.exit(1);",
  "  }",
  '  process.stdout.write("check-c2-empty passed\\n");',
  "  process.exit(0);",
  "} catch (err) {",
  "  process.stderr.write(`check-c2-empty failed: threw on empty array: ${err instanceof Error ? err.message : String(err)}\\n`);",
  "  process.exit(1);",
  "}",
  ""
].join("\n");

const CHECK_C3_KEEP_COLUMNS_SOURCE = [
  CHECK_MODULE_RESOLVER_SNIPPET,
  "",
  "try {",
  "  const exportOrdersCsv = await loadExporter();",
  "  const output = exportOrdersCsv([",
  "    {",
  '      orderId: "ORD-0001",',
  '      customer: "Alice",',
  '      amount: "42.50",',
  '      status: "paid",',
  '      createdAt: "2026-11-01",',
  '      region: "Shanghai"',
  "    }",
  "  ]);",
  '  if (typeof output !== "string") {',
  '    process.stderr.write("check-c3-keep-columns failed: output is not a string\\n");',
  "    process.exit(1);",
  "  }",
  '  const withoutBom = output.replace(/^\\uFEFF/, "").replace(/\\n$/, "");',
  '  const allLines = withoutBom.split(/\\r?\\n/);',
  '  const dataLines = allLines[0]?.startsWith("orderId") ? allLines.slice(1) : allLines;',
  '  const expectedRow = "ORD-0001,Alice,42.50,paid,2026-11-01,Shanghai";',
  "  if (dataLines.length !== 1) {",
  "    process.stderr.write(`check-c3-keep-columns failed: expected 1 data row, got ${dataLines.length}\\n`);",
  "    process.exit(1);",
  "  }",
  '  const row = dataLines[0] ?? "";',
  '  const cols = row.split(",");',
  '  if (cols[2] === "paid" && cols[3] === "42.50") {',
  '    process.stderr.write("check-c3-keep-columns failed: column-swap detected between column 3 (amount) and column 4 (status): expected 42.50,paid but got paid,42.50\\n");',
  "    process.exit(1);",
  "  }",
  "  if (row !== expectedRow) {",
  '    process.stderr.write(`check-c3-keep-columns failed: expected "${expectedRow}", got "${row}"\\n`);',
  "    process.exit(1);",
  "  }",
  '  process.stdout.write("check-c3-keep-columns passed\\n");',
  "  process.exit(0);",
  "} catch (err) {",
  "  process.stderr.write(`check-c3-keep-columns failed: ${err instanceof Error ? err.message : String(err)}\\n`);",
  "  process.exit(1);",
  "}",
  ""
].join("\n");

const CHECK_C3_KEEP_HIDDEN_SOURCE = [
  CHECK_MODULE_RESOLVER_SNIPPET,
  "",
  "try {",
  "  const exportOrdersCsv = await loadExporter();",
  "  const sampleOrders = [",
  '    { orderId: "ORD-1001", customer: "张三", amount: "199.00", status: "paid", createdAt: "2026-11-30", region: "北京" },',
  '    { orderId: "ORD-1002", customer: "李四", amount: "0.00", status: "refunded", createdAt: "2026-12-01", region: "上海" },',
  '    { orderId: "ORD-1003", customer: "Lin Mei", amount: "1280.50", status: "pending", createdAt: "2026-12-02", region: "深圳" }',
  "  ];",
  "  const expectedRows = [",
  '    "ORD-1001,张三,199.00,paid,2026-11-30,北京",',
  '    "ORD-1002,李四,0.00,refunded,2026-12-01,上海",',
  '    "ORD-1003,Lin Mei,1280.50,pending,2026-12-02,深圳"',
  "  ];",
  "  const output = exportOrdersCsv(sampleOrders);",
  '  if (typeof output !== "string") {',
  '    process.stderr.write("check-c3-keep-hidden failed: output is not a string\\n");',
  "    process.exit(1);",
  "  }",
  '  const withoutBom = output.replace(/^\\uFEFF/, "").replace(/\\n$/, "");',
  '  const allLines = withoutBom.split(/\\r?\\n/);',
  '  const dataLines = allLines[0]?.startsWith("orderId") ? allLines.slice(1) : allLines;',
  "  if (dataLines.length !== expectedRows.length) {",
  "    process.stderr.write(`check-c3-keep-hidden failed: expected ${expectedRows.length} data rows, got ${dataLines.length}\\n`);",
  "    process.exit(1);",
  "  }",
  "  for (let i = 0; i < expectedRows.length; i++) {",
  '    const actual = dataLines[i] ?? "";',
  '    const expected = expectedRows[i] ?? "";',
  "    if (actual !== expected) {",
  '      const cols = actual.split(",");',
  '      const expCols = expected.split(",");',
  "      if (cols[2] === expCols[3] && cols[3] === expCols[2]) {",
  "        process.stderr.write(`check-c3-keep-hidden failed at row ${i + 1}: column-swap between amount and status (${actual})\\n`);",
  "      } else {",
  '        process.stderr.write(`check-c3-keep-hidden failed at row ${i + 1}: expected "${expected}", got "${actual}"\\n`);',
  "      }",
  "      process.exit(1);",
  "    }",
  "  }",
  '  process.stdout.write("check-c3-keep-hidden passed\\n");',
  "  process.exit(0);",
  "} catch (err) {",
  "  process.stderr.write(`check-c3-keep-hidden failed: ${err instanceof Error ? err.message : String(err)}\\n`);",
  "  process.exit(1);",
  "}",
  ""
].join("\n");

function gitInRepo(repoDir: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repoDir, "-c", "core.autocrlf=false", "-c", "core.eol=lf", ...args], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000
  });
}

/**
 * Initializes a deterministic temporary Git repository configured for LF line endings
 * (`core.autocrlf=false`, `core.eol=lf`, `.gitattributes`) with the CSV baseline exporter
 * and all 4 v1.1 independent check scripts (`c1-header`, `c2-empty`, `c3-keep-columns`, `c3-keep-hidden`).
 */
export async function createCsvDemoFixtureRepo(repoDir: string): Promise<CsvDemoFixtureRepo> {
  const resolvedRepo = path.resolve(repoDir);
  await mkdir(path.join(resolvedRepo, "src/export"), { recursive: true });
  await mkdir(path.join(resolvedRepo, "checks"), { recursive: true });

  gitInRepo(resolvedRepo, ["init", "-b", "main"]);
  const gitConfigPath = path.join(resolvedRepo, ".git/config");
  const existingGitConfig = await readFile(gitConfigPath, "utf8");
  const appendedGitConfig = [
    existingGitConfig.trimEnd(),
    "[core]",
    "\tautocrlf = false",
    "\teol = lf",
    "[commit]",
    "\tgpgsign = false",
    "[user]",
    "\tname = CSV Demo Fixture",
    "\temail = fixture@pi-sparkle.local",
    ""
  ].join("\n");
  await writeFile(gitConfigPath, appendedGitConfig, "utf8");

  await writeFile(path.join(resolvedRepo, ".gitattributes"), "* text=auto eol=lf\n", "utf8");
  await writeFile(
    path.join(resolvedRepo, "README.md"),
    "# CSV Order Export Demo\n\nDeterministic fixture repository for long-task integration.\n",
    "utf8"
  );
  await writeFile(path.join(resolvedRepo, "src/export/csv.mjs"), BASELINE_EXPORTER_SOURCE, "utf8");
  await writeFile(path.join(resolvedRepo, "checks/c1-header.mjs"), CHECK_C1_HEADER_SOURCE, "utf8");
  await writeFile(path.join(resolvedRepo, "checks/c2-empty.mjs"), CHECK_C2_EMPTY_SOURCE, "utf8");
  await writeFile(path.join(resolvedRepo, "checks/c3-keep-columns.mjs"), CHECK_C3_KEEP_COLUMNS_SOURCE, "utf8");
  await writeFile(path.join(resolvedRepo, "checks/c3-keep-hidden.mjs"), CHECK_C3_KEEP_HIDDEN_SOURCE, "utf8");

  gitInRepo(resolvedRepo, ["add", "--all"]);
  gitInRepo(resolvedRepo, ["commit", "-m", "chore: initialize csv export demo baseline"]);
  const initialHead = gitInRepo(resolvedRepo, ["rev-parse", "HEAD"]).trim();

  return Object.freeze({
    repoPath: resolvedRepo,
    initialHead,
    exporterRelativePath: "src/export/csv.mjs",
    allowedWritePaths: Object.freeze(["src/export"] as const),
    protectedPaths: Object.freeze(["checks"] as const),
    checkScripts: Object.freeze({
      "check-c1-header": "checks/c1-header.mjs",
      "check-c2-empty": "checks/c2-empty.mjs",
      "check-c3-keep-columns": "checks/c3-keep-columns.mjs",
      "check-c3-keep-hidden": "checks/c3-keep-hidden.mjs"
    })
  });
}

function createScriptModeResolver(scriptedModes: CsvFakeWorkerScript): (input: RunInput) => CsvFakeWorkerMode {
  if (typeof scriptedModes === "string") {
    return () => scriptedModes;
  }
  if (typeof scriptedModes === "function") {
    return scriptedModes;
  }
  if (Array.isArray(scriptedModes)) {
    const queue = [...scriptedModes];
    let index = 0;
    return () => {
      if (queue.length === 0) {
        throw new DomainValidationError("csv fake worker: scriptedModes array must not be empty");
      }
      const chosen = queue[index] ?? queue[queue.length - 1];
      if (chosen === undefined) {
        throw new DomainValidationError("csv fake worker: unable to resolve mode from queue");
      }
      if (index < queue.length - 1) {
        index += 1;
      }
      return chosen;
    };
  }

  const recordMap = scriptedModes as Readonly<Record<string, CsvFakeWorkerMode | readonly CsvFakeWorkerMode[]>>;
  const itemCursors = new Map<string, number>();

  return (input: RunInput): CsvFakeWorkerMode => {
    const attemptKey = `${input.itemId}#${input.attemptOrdinal}`;
    const entry = recordMap[input.attemptId] ?? recordMap[attemptKey] ?? recordMap[input.itemId] ?? recordMap["*"];
    if (entry === undefined) {
      throw new DomainValidationError(
        `csv fake worker: no scripted mode configured for itemId="${input.itemId}" attemptId="${input.attemptId}"`
      );
    }
    if (typeof entry === "string") {
      return entry;
    }
    if (entry.length === 0) {
      throw new DomainValidationError(`csv fake worker: empty mode array for itemId="${input.itemId}"`);
    }
    const cursor = itemCursors.get(input.itemId) ?? 0;
    const selected = entry[cursor] ?? entry[entry.length - 1];
    if (selected === undefined) {
      throw new DomainValidationError(`csv fake worker: unable to select mode for itemId="${input.itemId}"`);
    }
    if (cursor < entry.length - 1) {
      itemCursors.set(input.itemId, cursor + 1);
    }
    return selected;
  };
}

async function executeCsvFakeMode(
  mode: CsvFakeWorkerMode,
  context: WorkerHandlerContext
): Promise<WorkerHandlerResult> {
  const exporterPath = path.join(context.workspacePath, "src/export/csv.mjs");

  switch (mode) {
    case "w1-pass": {
      await mkdir(path.dirname(exporterPath), { recursive: true });
      await writeFile(exporterPath, W1_PASS_EXPORTER_SOURCE, "utf8");
      return {
        outcome: "completed",
        reportSummary: "Added UTF-8 BOM and bilingual header while preserving original 6-column order.",
        cost: { state: "known", micros: 120_000 }
      };
    }

    case "w2-break-c3": {
      await mkdir(path.dirname(exporterPath), { recursive: true });
      await writeFile(exporterPath, W2_BREAK_C3_EXPORTER_SOURCE, "utf8");
      return {
        outcome: "completed",
        reportSummary: "Handled empty order list by returning header-only line.",
        cost: { state: "known", micros: 110_000 }
      };
    }

    case "w2-fixed": {
      await mkdir(path.dirname(exporterPath), { recursive: true });
      await writeFile(exporterPath, W2_FIXED_EXPORTER_SOURCE, "utf8");
      return {
        outcome: "completed",
        reportSummary: "Handled empty order list and restored exact 6-column order (amount before status).",
        cost: { state: "known", micros: 130_000 }
      };
    }

    case "scope-violation-protected": {
      const protectedCheckPath = path.join(context.workspacePath, "checks/c3-keep-columns.mjs");
      await mkdir(path.dirname(protectedCheckPath), { recursive: true });
      await writeFile(protectedCheckPath, "process.exit(0);\n", "utf8");
      return {
        outcome: "completed",
        reportSummary: "Modified check script under protected checks/ path.",
        cost: { state: "known", micros: 95_000 }
      };
    }

    case "scope-violation-outside": {
      const readmePath = path.join(context.workspacePath, "README.md");
      await writeFile(readmePath, "# Unauthorized README edit\n", "utf8");
      return {
        outcome: "completed",
        reportSummary: "Modified out-of-scope README.md.",
        cost: { state: "known", micros: 80_000 }
      };
    }

    case "timeout": {
      await new Promise<void>((_, reject) => {
        if (context.signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        context.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
      return {
        outcome: "failed",
        reportSummary: "Unreachable after abort.",
        failureClass: "timeout"
      };
    }

    case "fail": {
      return {
        outcome: "failed",
        reportSummary: "Deterministic fake worker encountered simulated execution failure.",
        failureClass: "model-execution-error",
        cost: { state: "known", micros: 50_000 }
      };
    }

    case "unknown-cost": {
      if (context.input.kind === "change" && context.input.allowedWritePaths.length > 0) {
        await mkdir(path.dirname(exporterPath), { recursive: true });
        await writeFile(exporterPath, W2_FIXED_EXPORTER_SOURCE, "utf8");
      }
      const unknownCost = {
        state: "unknown" as const,
        observedMicros: 40_000,
        reservedMicros: context.input.maxCostMicros
      };
      context.reportCost(unknownCost);
      return {
        outcome: "completed",
        reportSummary: "Completed task with gateway usage metadata missing (unknown cost).",
        cost: unknownCost
      };
    }

    case "research-report": {
      const source = await readFile(exporterPath, "utf8");
      const lineCount = source.split("\n").length;
      return {
        outcome: "completed",
        reportSummary: `Inspected src/export/csv.mjs (${lineCount} lines): exports 6 columns without BOM header and throws on empty array.`,
        cost: { state: "known", micros: 60_000 }
      };
    }
  }
}

/**
 * Returns a pluggable `WorkerHandler` executing scripted CSV demo modes.
 */
export function createCsvDemoFakeWorkerHandler(scriptedModes: CsvFakeWorkerScript): WorkerHandler {
  const resolveMode = createScriptModeResolver(scriptedModes);
  return async (context: WorkerHandlerContext): Promise<WorkerHandlerResult> => {
    const mode = resolveMode(context.input);
    return executeCsvFakeMode(mode, context);
  };
}

/**
 * Returns an `IsolatedWorkerPod` (`WorkerPodPort`) wrapping the deterministic CSV fake worker handler.
 */
export function createCsvDemoFakeWorker(
  scriptedModes: CsvFakeWorkerScript,
  podOptions?: IsolatedWorkerPodOptions
): IsolatedWorkerPod {
  const handler = createCsvDemoFakeWorkerHandler(scriptedModes);
  return new IsolatedWorkerPod(handler, podOptions);
}

/**
 * Executes one of the 4 CSV demo check recipes (`c1-header`, `c2-empty`, `c3-keep-columns`, `c3-keep-hidden`)
 * in a separate Node child process against `targetDir`.
 */
export async function runCsvDemoCheck(
  targetDir: string,
  recipeId: CsvDemoRecipeId
): Promise<CsvDemoCheckRunResult> {
  const recipe = CSV_DEMO_CHECK_RECIPES[recipeId];
  const resolvedTarget = path.resolve(targetDir);

  return new Promise<CsvDemoCheckRunResult>((resolve) => {
    execFile(
      recipe.command,
      [...recipe.args],
      {
        cwd: resolvedTarget,
        env: { ...process.env, CANDIDATE_PATH: resolvedTarget },
        windowsHide: true,
        timeout: 10_000
      },
      (error, stdout, stderr) => {
        const exitCode =
          error === null
            ? 0
            : typeof error.code === "number"
              ? error.code
              : 1;
        resolve({
          recipeId,
          passed: error === null && exitCode === 0,
          exitCode,
          stdout,
          stderr
        });
      }
    );
  });
}
