import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { businessFixture } from "./helpers/business-data.js";
const cli = resolve("dist/cli.js");

test("task registration deduplicates active waits while preserving terminal history", async t => {
  const f = await businessFixture(t, {});
  const { registerTask, listTasks, updateTask } = await import("../src/daemon/tasks.js");
  const input = { input: { project: "p", runId: "r", reviewId: "v", roundId: "one", configPath: "/config", cwd: "/work" }, recipient: { agentType: "codex" as const, sessionId: "one", agentCommand: "/codex" } };
  let previous = await registerTask(input, f.home);
  for (const status of ["failed", "cancelled", "completed"] as const) {
    const row = (await listTasks(f.home)).find(r => r.id === previous.id)!;
    await updateTask(row, { status, error: status === "failed" ? { stage: "send", code: "queue_failed", message: "Failed" } : status === "cancelled" ? { stage: "cancel", code: "round_changed", message: "Changed" } : undefined }, f.home);
    const results = await Promise.all([registerTask(input, f.home), registerTask(input, f.home)]);
    assert.equal(results[0].id, results[1].id);
    assert.notEqual(results[0].id, previous.id);
    assert.equal((await listTasks(f.home)).find(r => r.id === previous.id)!.value.status, status);
    previous = results[0];
  }
  assert.equal((await listTasks(f.home)).length, 4);
  assert.equal((await listTasks(f.home)).filter(r => ["queued", "running"].includes(r.value.status)).length, 1);
});

test("explicit task retry and fresh registration share the active-task deduplication lock", async t => {
  const f = await businessFixture(t, {});
  const { registerTask, retryFailedTask, listTasks, updateTask } = await import("../src/daemon/tasks.js");
  const input = { input: { project: "p", runId: "r", reviewId: "v", roundId: "one", configPath: "/config", cwd: "/work" }, recipient: { agentType: "codex" as const, sessionId: "one", agentCommand: "/codex" } };
  const first = await registerTask(input, f.home);
  await updateTask((await listTasks(f.home))[0], { status: "failed", error: { stage: "send", code: "fixture", message: "Failed" } }, f.home);
  const [retry, registration] = await Promise.all([retryFailedTask(first.id, f.home), registerTask(input, f.home)]);
  assert.equal(retry.id, registration.id);
  assert.equal((await listTasks(f.home)).filter(r => ["queued", "running"].includes(r.value.status)).length, 1);
});
