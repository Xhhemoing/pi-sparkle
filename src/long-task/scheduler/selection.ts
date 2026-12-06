import { posix } from "node:path";
import { workItemScopesOverlap } from "../../development/work-items.js";
import type { WorkItem } from "../contracts/index.js";

function scopePath(path: string): string {
  return posix.normalize(path.replaceAll("\\", "/")).replace(/\/$/u, "").toLowerCase();
}

export function selectNextItem(items: readonly WorkItem[]): WorkItem | undefined {
  const integrated = new Set(items.filter((item) => item.status === "integrated").map((item) => item.itemId));
  const active = items.filter((item) => item.status === "running" || item.status === "blocked" || item.status === "paused-needs-human");
  const heldPaths = active.flatMap((item) => item.allowedWritePaths.map(scopePath));
  return items.filter((item) => {
    if (item.status !== "planned" || !item.dependsOn.every((id) => integrated.has(id))) return false;
    if (active.some((other) => other.lineageId === item.lineageId)) return false;
    const paths = item.allowedWritePaths.map(scopePath);
    if (paths.length === 0 || heldPaths.length === 0) return true;
    return !paths.includes(".") && !heldPaths.includes(".") && !workItemScopesOverlap(paths, heldPaths);
  }).sort((a, b) => b.priority - a.priority || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0))[0];
}
