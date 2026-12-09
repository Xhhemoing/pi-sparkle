import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs, types } from "node:util";
import { loadProvidersConfig } from "../config/providers-config.js";
import { TaskSpecSession, type TaskApplyProjection, type TaskDiscardProjection, type TaskExecutionProjection } from "../development/task-session.js";
import type { DevelopmentTaskSpec } from "../development/task-spec.js";
import { DomainValidationError } from "../domain/errors.js";
import { ApplyPreconditionRefusal } from "../native/apply.js";
import type { NativeWriteExecutorFactory } from "../native/write-session.js";
import { developmentPiTools } from "../pi-adapter/development-tools.js";
import { createConfiguredPiExecutor } from "../pi-adapter/runtime.js";
import { createInvocationSink } from "../telemetry/invocation-log.js";
import { ProtocolChildExecutor } from "../testing/fake-executor.js";
import { CLI_EXIT, cliFail } from "./errors.js";
import { resolveCliPiExecutorOptions } from "./executor-factory.js";
import { readTaskSpecFile } from "./task-spec.js";
import { parseTaskModelSelection, parseTaskModelSelectionAuthority, resolveTaskModelSelectionOptions,
  type TaskModelSelection, type TaskModelSelectionAuthority } from "./task-model-selection.js";

interface Io { stdout(text: string): void; stderr(text: string): void; }
const USAGE = `Usage: pi-sparkle task run <task.json|yaml> --project <repo> --executor pi [--state-root <dir>] [--review] [--json]

Run a reviewed TaskSpec with the configured CLI model, credentials and thinking
level. The worker receives fresh task context and candidate-scoped tools. CLI
configuration does not reproduce a parent Pi session's prompt, skills or hooks.
Provider calls may incur charges. budget.usd limits observed reference usage;
it is not a provider bill ceiling. State defaults to ~/.pi-sparkle, outside source.

Candidates are retained by default. --review reads one explicit apply, discard
or retain decision from stdin in this same process; EOF retains. Apply requires
independent acceptance and fresh verification. JSON mode prints safe JSON lines,
including a later action if selected. Private checker output stays in artifacts.
Cancellation waits for owned execution settlement; unknown effects are retained.

TaskSpec execution cannot resume across processes: the live verifier and remaining
budget pools cannot be recovered from JSON. Existing top-level resume continues
supervised/flowchart runs; ordinary runs only rebuild their checkpoint.
`;
function required(value: string | undefined, name: string): string {
  if (value === undefined || value.trim() === "" || value.includes("\0")) throw new DomainValidationError(`${name} is required`);
  return value;
}
async function decision(io: Io, signal: AbortSignal, input: NodeJS.ReadableStream = process.stdin): Promise<"apply" | "discard" | "retain"> {
  signal.throwIfAborted();
  io.stderr("Candidate review: enter apply, discard or retain (empty line or EOF retains): ");
  const reader = createInterface({ input, terminal: false, signal });
  try {
    for await (const line of reader) {
      signal.throwIfAborted();
      const selected = line.trim().toLowerCase();
      if (selected === "" || selected === "retain") return "retain";
      if (selected === "apply" || selected === "discard") return selected;
      io.stderr("Invalid choice; enter apply, discard or retain (empty line or EOF retains): ");
    }
    signal.throwIfAborted();
    return "retain";
  } finally { reader.close(); }
}

export interface ExecuteTaskSpecRunInput {
  readonly commandName: string;
  readonly spec: DevelopmentTaskSpec;
  readonly sourceRepo: string;
  readonly stateRoot: string;
  readonly executorMode: "pi" | "fake";
  readonly review: boolean;
  readonly json: boolean;
  readonly quietHuman?: boolean;
  readonly reviewInput?: NodeJS.ReadableStream;
  readonly io: Io;
  readonly signal?: AbortSignal;
  /** Trusted per-call host authority; never a public CLI or TaskSpec setting. */
  readonly modelSelection?: { readonly selection: TaskModelSelection; readonly authority: TaskModelSelectionAuthority };
  /** Bind materialized resources to the exact candidate revision before constructing Pi. */
  readonly expectedSourceRevision?: string;
  /** Observe the retained candidate immediately after run settlement, before --review disposal. */
  readonly onExecutionObserved?: (execution: TaskExecutionProjection) => void | Promise<void>;
}

export interface ExecuteTaskSpecRunOutcome {
  readonly exitCode: number;
  readonly execution?: TaskExecutionProjection;
  readonly reviewDecision?: "apply" | "discard" | "retain";
  readonly reviewAction?: TaskApplyProjection | TaskDiscardProjection;
  readonly failureMessage?: string;
}

/** Shared single-process TaskSpec execution for `task run` and `go` (candidates remain isolated unless explicitly applied in review). */
export async function executeTaskSpecRun(input: ExecuteTaskSpecRunInput): Promise<ExecuteTaskSpecRunOutcome> {
  let stage = "configuration";
  let session: TaskSpecSession | undefined;
  let result: TaskExecutionProjection | undefined;
  let reviewDecision: "apply" | "discard" | "retain" | undefined;
  let reviewAction: TaskApplyProjection | TaskDiscardProjection | undefined;
  const { io, sourceRepo, stateRoot, spec } = input;
  const pendingWrites = new Set<Promise<void>>();
  const interrupted = new AbortController();
  const signal = input.signal === undefined ? interrupted.signal : AbortSignal.any([interrupted.signal, input.signal]);
  const stop = () => interrupted.abort(new Error("host interrupted TaskSpec execution"));
  process.on("SIGINT", stop); process.on("SIGTERM", stop);
  try {
    const expectedSourceRevision = input.expectedSourceRevision;
    if (expectedSourceRevision !== undefined && (typeof expectedSourceRevision !== "string" || !/^[0-9a-f]{40}$/.test(expectedSourceRevision))) {
      throw new DomainValidationError("expected source revision must be an exact lowercase Git revision");
    }
    const binding = input.modelSelection;
    let modelSelection: { selection: TaskModelSelection; authority: TaskModelSelectionAuthority } | undefined;
    if (binding !== undefined) {
      if (binding === null || typeof binding !== "object" || types.isProxy(binding) || Array.isArray(binding) ||
          (Object.getPrototypeOf(binding) !== Object.prototype && Object.getPrototypeOf(binding) !== null) ||
          Reflect.ownKeys(binding).length !== 2 || Reflect.ownKeys(binding).some(key => key !== "selection" && key !== "authority")) {
        throw new DomainValidationError("task model selection requires only a host selection and authority");
      }
      const selection = Object.getOwnPropertyDescriptor(binding, "selection"), authority = Object.getOwnPropertyDescriptor(binding, "authority");
      if (selection === undefined || authority === undefined || !("value" in selection) || !("value" in authority)) {
        throw new DomainValidationError("task model selection requires own data fields");
      }
      modelSelection = { selection: parseTaskModelSelection(selection.value), authority: parseTaskModelSelectionAuthority(authority.value) };
    }
    let executorFactory: NativeWriteExecutorFactory;
    if (input.executorMode === "fake") {
      if (modelSelection !== undefined) throw new DomainValidationError("task model selection requires --executor pi");
      executorFactory = async context => {
        if (expectedSourceRevision !== undefined && context.sourceRevision !== expectedSourceRevision) {
          throw new DomainValidationError("task source revision does not match the host resource binding");
        }
        return new ProtocolChildExecutor();
      };
    } else {
      const config = await loadProvidersConfig(stateRoot);
      const options = modelSelection === undefined ? resolveCliPiExecutorOptions({ stateRoot, config, env: process.env })
        : resolveTaskModelSelectionOptions({ stateRoot, config, env: process.env, ...modelSelection });
      const sink = createInvocationSink(stateRoot, { onDrop: () => io.stderr("warning: model invocation telemetry unavailable; inspect private task evidence\n") });
      executorFactory = async context => {
        const cost = context.executionCostBudget;
        if (expectedSourceRevision !== undefined && context.sourceRevision !== expectedSourceRevision) {
          throw new DomainValidationError("task source revision does not match the host resource binding");
        }
        const executor = await createConfiguredPiExecutor({ ...options, tools: developmentPiTools(context.tools), stopAfterTaskResult: true,
          onInvocation: invocation => { context.onInvocation(invocation); pendingWrites.add(sink(invocation)); },
          ...(cost === undefined ? {} : { strictReferenceBudget: true as const, onExecutionCost: cost.onExecutionCost,
            referenceBudgetAdmission: cost.assertDispatchAllowed }) });
        cost?.bindExecutor(executor);
        return executor;
      };
    }
    session = new TaskSpecSession({ stateRoot });
    stage = "execute";
    result = await session.run({ sourceRepo, spec, signal, executorFactory });
    if (input.onExecutionObserved !== undefined) {
      await input.onExecutionObserved(result);
    }
    if (input.json) io.stdout(`${JSON.stringify(result)}\n`);
    else if (!input.quietHuman) io.stdout(`TaskSpec ${result.accepted ? "accepted" : "refused"}: ${result.runId}\nHost evidence: ${result.artifactPath}\nCandidate retained: ${result.candidatePath}\nEffects settled: ${result.effectsSettled}\n`);
    signal.throwIfAborted();
    if (input.review && result.accepted) {
      stage = "review";
      reviewDecision = await decision(io, signal, input.reviewInput);
      if (reviewDecision !== "retain") {
        stage = reviewDecision;
        reviewAction = reviewDecision === "apply" ? await session.apply(result.runId, signal) : await session.discard(result.runId, signal);
        if (input.json) io.stdout(`${JSON.stringify(reviewAction)}\n`);
        else if (!input.quietHuman) io.stdout(`TaskSpec ${reviewAction.status}: ${reviewAction.runId}\nCandidate: ${reviewAction.candidatePath}\n`);
      } else if (!input.json && !input.quietHuman) io.stdout("Candidate retained.\n");
    }
    if (!result.accepted) {
      const failureMessage = result.refusal?.message ?? "TaskSpec execution unavailable or refused; private diagnostics remain in host evidence";
      const exitCode = cliFail(io, { command: input.commandName, stage: "execute", message: failureMessage,
        runId: result.runId, next: result.refusal?.next ?? `inspect private evidence at ${result.artifactPath}; do not retry unresolved effects` });
      return { exitCode, execution: result, ...(reviewDecision === undefined ? {} : { reviewDecision }),
        ...(reviewAction === undefined ? {} : { reviewAction }), failureMessage };
    }
    return { exitCode: CLI_EXIT.ok, execution: result, ...(reviewDecision === undefined ? {} : { reviewDecision }),
      ...(reviewAction === undefined ? {} : { reviewAction }) };
  } catch (error) {
    // Exceptions after execution begins may carry raw trusted checker output;
    // apply precondition refusals precede any checker run.
    const privateStage = (stage === "execute" || stage === "apply" || stage === "discard") && !(error instanceof ApplyPreconditionRefusal);
    const failureMessage = privateStage ? "TaskSpec operation refused or interrupted; candidate and private evidence require inspection" : error instanceof Error ? error.message : String(error);
    const exitCode = cliFail(io, { command: input.commandName, stage,
      message: failureMessage,
      ...(result === undefined ? {} : { runId: result.runId }),
      next: result === undefined ? "review the TaskSpec and private state; reconcile any unsettled effects before retrying"
        : `inspect private evidence at ${result.artifactPath}; candidate ${result.candidatePath}; do not replay unresolved effects` });
    return { exitCode, ...(result === undefined ? {} : { execution: result }),
      ...(reviewDecision === undefined ? {} : { reviewDecision }),
      ...(reviewAction === undefined ? {} : { reviewAction }), failureMessage };
  } finally {
    try { await session?.shutdown(); }
    finally { await Promise.allSettled([...pendingWrites]); process.removeListener("SIGINT", stop); process.removeListener("SIGTERM", stop); }
  }
}

/** User-only single-process execution. Serialized results never restore lifecycle authority. */
export async function taskRunCommand(args: string[], io: Io, runtime: {
  readonly signal?: AbortSignal;
  /** Trusted per-call host authority; never a public CLI or TaskSpec setting. */
  readonly modelSelection?: { readonly selection: TaskModelSelection; readonly authority: TaskModelSelectionAuthority };
  /** Bind materialized resources to the exact candidate revision before constructing Pi. */
  readonly expectedSourceRevision?: string;
} = {}): Promise<number> {
  if (args[0] === "resume") {
    if (args.includes("--help")) { io.stdout(USAGE); return CLI_EXIT.ok; }
    return cliFail(io, { command: "task resume", stage: "authority", message: "TaskSpec resume requires the original live verifier/session and remaining budget pools; persisted JSON cannot restore them",
      next: "retain private evidence for reconciliation; top-level resume supports existing supervised/flowchart runs and ordinary checkpoint rebuilding only" });
  }
  let stage = "parse-args";
  try {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, strict: true,
      options: { project: { type: "string" }, "state-root": { type: "string" }, executor: { type: "string" },
        review: { type: "boolean" }, json: { type: "boolean" }, help: { type: "boolean" } } });
    if (values.help) { io.stdout(USAGE); return CLI_EXIT.ok; }
    if (args[0] !== "run" || positionals.length !== 1) throw new DomainValidationError("expected task run <task.json|yaml>");
    if (values.executor !== "pi") throw new DomainValidationError("task run requires --executor pi");
    const file = path.resolve(required(positionals[0], "TaskSpec file"));
    const sourceRepo = path.resolve(required(values.project, "--project"));
    const stateRoot = path.resolve(values["state-root"] === undefined ? path.join(homedir(), ".pi-sparkle") : required(values["state-root"], "--state-root"));
    stage = "validation"; runtime.signal?.throwIfAborted();
    const spec = await readTaskSpecFile(file);
    const outcome = await executeTaskSpecRun({
      commandName: "task run",
      spec,
      sourceRepo,
      stateRoot,
      executorMode: "pi",
      review: values.review === true,
      json: values.json === true,
      io,
      ...(runtime.signal === undefined ? {} : { signal: runtime.signal }),
      ...(runtime.modelSelection === undefined ? {} : { modelSelection: runtime.modelSelection }),
      ...(runtime.expectedSourceRevision === undefined ? {} : { expectedSourceRevision: runtime.expectedSourceRevision })
    });
    return outcome.exitCode;
  } catch (error) {
    return cliFail(io, { command: "task run", stage,
      message: error instanceof Error ? error.message : String(error),
      next: "review the TaskSpec and private state; reconcile any unsettled effects before retrying" });
  }
}
