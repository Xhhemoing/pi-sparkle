import { createHash } from "node:crypto";
import { lstat, open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { projectDelivery, projectGoalPreview } from "./delivery-evidence.js";
import { fields } from "./delivery-fields.js";
import { projectHandoff } from "./delivery-handoff.js";
import { projectHistory } from "./delivery-history.js";
import { renderDelivery, renderProgress } from "./delivery-ui.js";

const help = `只读验收台（本地联调）
  pi-sparkle delivery --handoff <D 联调包根目录>
  pnpm exec tsx src/long-task/cli/standalone.ts --evidence <导出.json> [--ledger <账本导出.json>] [--trial <真人答复.json>]
  --goal <任务单.json>  预览 A 的 v1.1 GoalCard、起草结果、待回答问题或手工样例
  --progress <导出.json> [--ledger <账本导出.json>]  仅显示一行调度和工地进度
  --handoff <D 联调包根目录>  核对 SHA256SUMS 和 data 下的六份 CSV 联调材料
  --evidence  D 的单次 W2 / Day7 记录，或宿主导出的目标与工作项快照
  --ledger    同一次尝试的 B actions 导出，仅按原键读取工地动作
  --trial     绑定目标、版本、预合并树、checkRunId 和 sample.csv 文件指纹的真人答复归档
  --history <lookup-before.json 或 lookup-after.json>  单独读取 B 历史查回和同目录的 6 份关联 JSON
  退出码 0 表示展示成功，1 表示读取失败，2 表示参数错误。`;

async function readBytes(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error("Invalid input file");
  const handle = await open(path, "r");
  try {
    const bytes = Buffer.alloc(stat.size + 1);
    let read = 0;
    while (read < bytes.length) {
      const part = await handle.read(bytes, read, bytes.length - read, read);
      if (!part.bytesRead) break;
      read += part.bytesRead;
    }
    if (read !== stat.size) throw new Error("File changed");
    return bytes.subarray(0, read);
  } finally { await handle.close(); }
}

async function readJson(path: string): Promise<unknown> {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBytes(path)));
}

export async function readTrialSample(path: string) {
  try {
    const bytes = await readBytes(path);
    return { byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  } catch { return undefined; }
}

export async function readHistory(path: string) {
  const sibling = (name: string) => readJson(join(dirname(path), `${name}.json`));
  return projectHistory({ lookup: await readJson(path), request: await sibling("lookup-request"),
    snapshot: await sibling("b-snapshot"), dispatch: await sibling("dispatch"), review: await sibling("review"),
    status: await sibling("status"), handoff: await sibling("handoff") });
}

/** Only read fixed data paths, never execute the bundle or follow paths supplied in the manifest. */
export async function readHandoff(root: string) {
  const dir = join(root, "data");
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid handoff directory");
  const decode = (b: Buffer) => new TextDecoder("utf-8", { fatal: true }).decode(b);
  const sums = decode(await readBytes(join(root, "SHA256SUMS"))).split(/\r?\n/);
  async function verified(name: string) {
    const bytes = await readBytes(join(dir, name));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const matches = sums.filter(line => line.endsWith(`  data/${name}`));
    if (matches.length !== 1 || matches[0] !== `${hash}  data/${name}`) throw new Error("Handoff checksum mismatch");
    return { bytes, hash };
  }
  const json = async (name: string): Promise<unknown> => JSON.parse(decode((await verified(`${name}.json`)).bytes));
  const [journey, ledger, preMerge, refused, unknown, sample] = await Promise.all([
    json("journey"), json("ledger"), json("pre-merge"), json("refused"), json("unknown"), verified("sample.csv")
  ]);
  return projectHandoff({ journey, ledger, preMerge, refused, unknown,
    sample: { byteLength: sample.bytes.length, sha256: sample.hash } });
}

export interface DeliveryIO {
  stdout(text: string): void;
  stderr(text: string): void;
}

/** Pass only the arguments following the host's route. Zero means rendered, never approved or merged. */
export async function deliveryCommand(args: readonly string[], io: DeliveryIO): Promise<0 | 1 | 2> {
  if (args.length === 1 && args[0] === "--help") { io.stdout(help); return 0; }
  if (args.length === 2 && args[0] === "--handoff" && args[1]?.trim() && !args[1].startsWith("--")) {
    try { io.stdout(renderDelivery(await readHandoff(resolve(args[1])))); return 0; }
    catch { io.stderr("无法核对 D 联调包，请检查根目录、SHA256SUMS 和 data 下的六份材料。结果未知，待核对"); return 1; }
  }
  if (args.length === 2 && args[1]?.trim() && !args[1].startsWith("--") && args[0] === "--goal") {
    try { io.stdout(renderDelivery(projectGoalPreview(await readJson(resolve(args[1]))))); return 0; }
    catch { io.stderr("无法预览任务单，请检查起草结果、整卡指纹、版本、条款、预算、截止时间和工地分支。结果未知，待核对"); return 1; }
  }
  if (args.length === 2 && args[0] === "--history" && args[1]?.trim() && !args[1].startsWith("--")) {
    try { io.stdout(renderDelivery(await readHistory(resolve(args[1])))); return 0; }
    catch { io.stderr("无法读取 B 历史查回，请检查同目录的关联 JSON。结果未知，待核对"); return 1; }
  }
  const paths = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!;
    const path = args[i + 1];
    if (!["--evidence", "--progress", "--ledger", "--trial"].includes(key) || paths.has(key) || !path?.trim() || path.startsWith("--")) {
      io.stderr(help); return 2;
    }
    paths.set(key, resolve(path));
  }
  const progress = paths.has("--progress");
  const path = paths.get(progress ? "--progress" : "--evidence");
  if (!path || (progress && (paths.has("--evidence") || paths.has("--trial")))) { io.stderr(help); return 2; }
  const label = progress ? "进度" : "验收材料";
  let input = label;
  try {
    const data = await readJson(path);
    const ledger = paths.get("--ledger");
    const trial = paths.get("--trial");
    const sample = !progress && fields(data).snapshot ? await readTrialSample(join(dirname(path), "sample.csv")) : undefined;
    input = "试用记录";
    const response = trial ? await readJson(trial) : undefined;
    input = "账本导出";
    const actions = ledger ? await readJson(ledger) : undefined;
    input = label;
    const view = projectDelivery(data, { ...(sample ? { sample } : {}), trial: response, ledger: actions });
    io.stdout(progress ? renderProgress(view) : renderDelivery(view));
    return 0;
  } catch {
    io.stderr(`无法读取${input}，请检查文件、JSON 格式及目标版本。结果未知，待核对`);
    return 1;
  }
}
