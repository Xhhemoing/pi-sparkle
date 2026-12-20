/**
 * Module E: import this entry from the coordinator-owned route, never standalone.ts.
 * Pass the route's remaining argv to `await deliveryCommand(args, { stdout, stderr })`.
 * Each callback gets one string without a trailing newline. The host owns output and exit:
 * 0 rendered (including failures/unknown), 1 unreadable input, 2 invalid arguments.
 *
 * --goal <card.json> | --history <lookup.json>
 * --handoff <D export root> reads the six manifest-bound data files, without trial overrides.
 * --progress <export.json> [--ledger <actions.json>]
 * --evidence <export.json> [--ledger <actions.json>] [--trial <archive.json>]
 * The export identifies goalId/goalVersion. For a write include itemId, attemptId,
 * checkReceipt, applyReceipt and the matching goal or sourceRepo. Ledger is { actions };
 * supply a single export, embedded as ledger or via --ledger. Conflicts stay unknown.
 * For pre-merge include snapshot and checkReceipt; sample.csv is beside the export.
 *
 * For in-memory exports, use projectDelivery(exportData, sources) and pass the view
 * to renderDelivery or a session's createDeliveryPanel(ctx).show(view). The host
 * supplies snapshots. No command registration, approval, retry or submission here.
 */
export { deliveryCommand, readHandoff, type DeliveryIO } from "./command.js";
export { projectHandoff, type HandoffFiles, type HandoffView } from "./delivery-handoff.js";
export { projectDelivery, projectGoalPreview, type DeliverySources, type DeliveryView, type GoalPreview } from "./delivery-evidence.js";
export { projectHistory, type HistoryFiles, type HistoryView } from "./delivery-history.js";
export { renderDelivery, renderProgress } from "./delivery-ui.js";
export { createDeliveryPanel } from "./delivery-pi.js";
