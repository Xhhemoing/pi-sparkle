import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { renderDelivery, renderProgress } from "./delivery-ui.js";

type PanelContext = Pick<ExtensionContext, "hasUI"> & { ui: Pick<ExtensionUIContext, "select"> & {
  setWidget(key: string, content: string[] | undefined): void;
} };
const key = "sparkle-delivery";
const pageSize = 9; // Pi 1.4 caps string widgets at ten lines including the page label.

/** One panel per host session. Call close() at session end. Navigation never submits a decision. */
export function createDeliveryPanel(ctx: PanelContext) {
  let active: { text: string; controller: AbortController } | undefined;

  function close() {
    if (!active) return;
    active.controller.abort();
    active = undefined;
    ctx.ui.setWidget(key, undefined);
  }

  function progress(view: Parameters<typeof renderProgress>[0]) {
    if (!ctx.hasUI) return;
    const text = renderProgress(view);
    if (text === active?.text) return;
    active?.controller.abort();
    active = { text, controller: new AbortController() };
    ctx.ui.setWidget(key, [text]);
  }

  async function show(view: Parameters<typeof renderDelivery>[0]) {
    if (!ctx.hasUI) return;
    const text = renderDelivery(view);
    if (text === active?.text) return;
    active?.controller.abort();
    const controller = new AbortController();
    active = { text, controller };
    const lines = text.split("\n");
    const pages = Math.ceil(lines.length / pageSize);
    let page = 0;
    try {
      while (!controller.signal.aborted) {
        const start = page * pageSize;
        ctx.ui.setWidget(key, [`只读 · ${page + 1}/${pages}`, ...lines.slice(start, start + pageSize)]);
        if (pages === 1) return;
        const choices = ["结束浏览"];
        if (page > 0) choices.unshift("上一页");
        if (page + 1 < pages) choices.unshift("下一页");
        const choice = await ctx.ui.select("验收台 · 翻页", choices, { signal: controller.signal });
        if (choice === "下一页" && page + 1 < pages) page++;
        else if (choice === "上一页" && page > 0) page--;
        else return;
      }
    } catch (error) {
      if (!controller.signal.aborted) { close(); throw error; }
    }
  }
  return { show, progress, close };
}
