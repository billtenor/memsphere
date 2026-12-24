import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { enqueueTicket, ReviewSessionRegistry, reviewSessionKey } from "../../../src/acp/review-session-registry.js";
import { enterReviewSession, leaveReviewSession, recordSessionEntry } from "../../../src/acp/review-session-entry.js";
import { captureProcessIdentity } from "../../../src/context_control/review-process.js";
import type { ReviewSessionSweepState } from "../../../src/context_control/runtime.js";

const state: ReviewSessionSweepState = { runRunning: true, openStepIds: ["s1"], attemptEndedAt: {} };
const readState = async () => state;

test("a ticket left by a worker process that is gone no longer blocks the queue", { timeout: 30_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-review-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const registry = new ReviewSessionRegistry(root);
  const key = reviewSessionKey({ runId: "run-1", actorId: "agent", stepId: "s1" }, "run");
  const child = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  // Registered at once, so a failure anywhere below still stops the child.
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  await once(child, "message");
  const pid = child.pid!;
  const identity = await captureProcessIdentity(pid);
  await registry.update(key, record => enqueueTicket(record, {
    reviewHandle: "graph-review-run-1__s1", stepId: "s1", roundId: "r1", attemptId: "dead", pid, ...(identity ? { identity } : {}), enqueuedAt: new Date().toISOString()
  }), { create: true });
  const exit = once(child, "exit");
  child.kill();
  await exit;

  const entered = await enterReviewSession({
    registry, mode: "run", runId: "run-1", stepId: "s1", roundId: "r2", actorId: "agent", attemptId: "live", reviewHandle: "graph-review-run-1__s1",
    provider: "claude", callerDirectory: root, otherAttempts: [], signal: AbortSignal.timeout(20_000), onWait: async () => undefined, readState, pollMs: 20
  });
  assert.equal(entered.resume, undefined);
  assert.deepEqual((await registry.read(key))!.queue.map(ticket => ticket.attemptId), ["live"]);
  await leaveReviewSession(registry, key, "live", readState);
});

test("a session directory that cannot be removed stays pending and is retried by the next clean-up", {
  skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs POSIX permissions enforced for this user" : false
}, async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-review-sessions-"));
  const releases: string[] = [];
  const registry = new ReviewSessionRegistry(root, undefined, async (_, session) => { releases.push(session.sessionId!); });
  const entered = await enterReviewSession({
    registry, mode: "run", runId: "run-1", stepId: "s1", roundId: "r1", actorId: "agent", attemptId: "a1", reviewHandle: "graph-review-run-1__s1",
    provider: "claude", callerDirectory: root, otherAttempts: [], signal: new AbortController().signal, onWait: async () => undefined, readState
  });
  await recordSessionEntry(registry, entered, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  await leaveReviewSession(registry, entered.key, "a1", readState);
  const parent = dirname(entered.session.directory);
  await chmod(parent, 0o555);
  t.after(async () => { await chmod(parent, 0o755); await rm(root, { recursive: true, force: true }); });
  await registry.endSession(entered.key, "mode_changed");
  assert.equal((await registry.read(entered.key))!.sessions[0].cleanup?.state, "pending");
  assert.deepEqual(releases, ["acp-1"]);
  await chmod(parent, 0o755);
  await registry.sweep("run-1", readState);
  assert.equal((await registry.read(entered.key))!.sessions[0].cleanup?.state, "done");
  assert.deepEqual(releases, ["acp-1"]);
  await assert.rejects(stat(entered.session.directory), { code: "ENOENT" });
});
