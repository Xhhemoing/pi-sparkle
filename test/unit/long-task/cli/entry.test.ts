import assert from "node:assert/strict";
import { test } from "node:test";
import { deliveryCommand, projectDelivery, renderDelivery, renderProgress } from "../../../../src/long-task/cli/index.js";

test("the owner can call the E reader without registering a command or exiting the host", async () => {
  const stdout: string[] = [], stderr: string[] = [];
  const io = { stdout: (text: string) => stdout.push(text), stderr: (text: string) => stderr.push(text) };
  const previous = process.exitCode;
  assert.equal(await deliveryCommand(["--help"], io), 0);
  assert.match(stdout[0]!, /src\/long-task\/cli\/standalone\.ts/);
  assert.equal(await deliveryCommand(["--accept-merge"], io), 2);
  assert.equal(await deliveryCommand(["--evidence", "missing-export.json"], io), 1);
  assert.equal(stdout.length, 1);
  assert.equal(stderr.length, 2);
  assert.match(stderr[1]!, /结果未知，待核对/);
  assert.equal(process.exitCode, previous);
  const view = projectDelivery({ goalId: "example", goalVersion: 1, runResult: { status: "budget-exhausted" } });
  assert.equal(renderProgress(view), "example v1 · 可用预算不足");
  assert.match(renderDelivery(view), /收货已禁用/);
});
