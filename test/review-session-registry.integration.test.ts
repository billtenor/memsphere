import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import { REVIEW_SESSION_DIRECTORY_PREFIX, ReviewSessionRegistry, reviewSessionKey, reviewSessionRuntime, type ReviewSessionKey, type SessionKeyRecord } from "../src/acp/review-session-registry.js";
import { directoryIdentity } from "../src/acp/review-directory.js";
import { providerIdentity } from "../src/acp/review-archive.js";
import { codex } from "../src/acp/providers/codex.js";
import { isDeepStrictEqual } from "node:util";
import { readAgentActivitySnapshot } from "../src/acp/activity.js";
import { graphReviewId } from "../src/context_control/graph-review.js";
import { endOverlappingSessions, enterReviewSession, leaveReviewSession, recordSessionEntry, type ContinuityAttempt, type SessionEntryInput } from "../src/acp/review-session-entry.js";
import type { ReviewSessionSweepState } from "../src/context_control/runtime.js";

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-review-sessions-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let state: ReviewSessionSweepState = { runRunning: true, openStepIds: ["s1", "s2"], attemptEndedAt: {} };
  const registry = new ReviewSessionRegistry(root);
  const enter = (attemptId: string, extra: Partial<SessionEntryInput> = {}) => enterReviewSession({
    registry, mode: "review", runId: "run-1", stepId: "s1", roundId: "r1", actorId: "agent", attemptId, reviewHandle: "graph-review-run-1__s1",
    provider: "claude", callerDirectory: root, otherAttempts: [], signal: new AbortController().signal,
    onWait: async () => undefined, readState: async () => state, pollMs: 10, ...extra
  });
  return { root, registry, enter, setState: (next: Partial<ReviewSessionSweepState>) => { state = { ...state, ...next }; }, readState: async () => state };
}

const exists = (path: string) => stat(path).then(() => true, () => false);

/** Polls the key's queue until it holds exactly these Attempts, in order; fails after the timeout. */
async function queued(registry: ReviewSessionRegistry, key: ReviewSessionKey, attemptIds: string[], timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let current: string[] = [];
  while (Date.now() < deadline) {
    current = (await registry.read(key))?.queue.map(ticket => ticket.attemptId) ?? [];
    if (isDeepStrictEqual(current, attemptIds)) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`queue did not reach ${JSON.stringify(attemptIds)}; last read ${JSON.stringify(current)}`);
}

test("a review session is created once, queues later entries in order and resumes for them", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  assert.equal(first.resume, undefined);
  assert.ok(basename(first.session.directory).startsWith(REVIEW_SESSION_DIRECTORY_PREFIX));
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });

  const holders: Array<string | undefined> = [];
  const second = f.enter("a2", { roundId: "r2", onWait: async holder => { holders.push(holder?.roundId); } });
  await queued(f.registry, first.key, ["a1", "a2"]);
  const third = f.enter("a3", { roundId: "r3" });
  await queued(f.registry, first.key, ["a1", "a2", "a3"]);
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  const entered2 = await second;
  assert.equal(entered2.resume, "acp-1");
  assert.equal(entered2.session.directory, first.session.directory);
  assert.deepEqual(entered2.entries.map(e => e.roundId), ["r1"]);
  assert.deepEqual(holders, ["r1", undefined]);
  await leaveReviewSession(f.registry, first.key, "a2", f.readState);
  assert.equal((await third).resume, "acp-1");
  await leaveReviewSession(f.registry, first.key, "a3", f.readState);
  assert.equal(await exists(first.session.directory), true);

  // The review passes: the session ends and its directory goes; the Run's registry goes when the Run ends.
  f.setState({ openStepIds: ["s2"] });
  await f.registry.sweep("run-1", f.readState);
  assert.equal(await exists(first.session.directory), false);
  assert.equal(await exists(f.registry.runDirectory("run-1")), true);
  f.setState({ runRunning: false });
  await f.registry.sweep("run-1", f.readState);
  assert.equal(await exists(f.registry.runDirectory("run-1")), false);
});

test("an entry cancelled while queued leaves the queue without entering", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  const controller = new AbortController();
  const waiting = f.enter("a2", { signal: controller.signal });
  await queued(f.registry, first.key, ["a1", "a2"]);
  controller.abort(new Error("cancelled"));
  await assert.rejects(waiting, (error: Error) => error.name === "AbortError");
  await leaveReviewSession(f.registry, first.key, "a2", f.readState);
  assert.deepEqual((await f.registry.read(first.key))!.queue.map(t => t.attemptId), ["a1"]);
});

test("a clean-up racing a release removes the ended session's directory exactly once", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  f.setState({ openStepIds: [] });
  // The review ended while the holder still runs: the sweep must keep the directory.
  await f.registry.sweep("run-1", f.readState);
  assert.equal(await exists(first.session.directory), true);
  await Promise.all([leaveReviewSession(f.registry, first.key, "a1", f.readState), f.registry.sweep("run-1", f.readState)]);
  assert.equal(await exists(first.session.directory), false);
  assert.equal((await f.registry.read(first.key))!.sessions[0].cleanup?.state, "done");
});

test("only registered session directories are removed", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  const foreign = join(f.root, "tmp", "keep-me");
  await mkdir(foreign, { recursive: true });
  await f.registry.update(first.key, record => { record.sessions[0].directory = foreign; });
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  await f.registry.endSession(first.key, "mode_changed");
  assert.equal(await exists(foreign), true);
  assert.match((await f.registry.read(first.key))!.sessions[0].cleanup?.error ?? "", /refused/);
});

test("switching run -> round -> run starts a new session; a session missing on this machine fails the resume", async t => {
  const f = await fixture(t);
  const key = { mode: "run" as const, stepId: "s1" };
  const first = await f.enter("a1", key);
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  const earlier: ContinuityAttempt[] = [{ stepId: "s1", roundId: "r1", attemptId: "a1", createdAt: "2026-01-01T00:00:00.000Z", continuity: "run", sessionId: "acp-1" }];
  // A round-mode Attempt ends the run session.
  await endOverlappingSessions(f.registry, { runId: "run-1", stepId: "s2", actorId: "agent" }, "round");
  assert.equal(await exists(first.session.directory), false);
  // Back to run: the tombstone says acp-1 ended here, so a new session starts.
  const again = await f.enter("a2", { ...key, roundId: "r2", otherAttempts: earlier });
  assert.equal(again.resume, undefined);
  assert.notEqual(again.session.localId, first.session.localId);
  await leaveReviewSession(f.registry, again.key, "a2", f.readState);

  // Another participant key with no local record of its session: a moved machine or a lost registry.
  await assert.rejects(f.enter("b2", { ...key, actorId: "other", roundId: "r2", otherAttempts: earlier }), /^Error: agent_session_resume_failed: session acp-1 is not on this machine/);
  await leaveReviewSession(f.registry, reviewSessionKey({ runId: "run-1", actorId: "other", stepId: "s1" }, "run"), "b2", f.readState);
  // An earlier Attempt that never got a session (failed before session/new) does not count.
  const fresh = await f.enter("c2", { ...key, actorId: "third", otherAttempts: [{ ...earlier[0], sessionId: undefined }] });
  assert.equal(fresh.resume, undefined);
});

test("a session whose directory disappeared cannot be resumed", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  await rm(first.session.directory, { recursive: true });
  await assert.rejects(f.enter("a2", { roundId: "r2" }), /agent_session_resume_failed: the session directory no longer exists/);
});

test("the registry ignores Runs without local sessions", async t => {
  const f = await fixture(t);
  let read = false;
  assert.deepEqual(await f.registry.sweep("run-none", async () => { read = true; return { runRunning: false, openStepIds: [], attemptEndedAt: {} }; }), []);
  assert.equal(read, false);
  assert.deepEqual(await f.registry.endSession(reviewSessionKey({ runId: "run-none", actorId: "a", stepId: "s" }, "run"), "mode_changed"), []);
  assert.deepEqual(await readdir(f.root), []);
});

test("a directory the clean-up entry cannot remove is recorded as cleanup_failed in the last review's Activity", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  const retained = join(f.root, "not-a-session-directory");
  await mkdir(retained);
  await f.registry.update(first.key, record => { record.sessions[0].directory = retained; });
  f.setState({ runRunning: false, openStepIds: [] });
  const runsRoot = join(f.root, "runs");
  await reviewSessionRuntime(f.root, runsRoot).sweep("run-1", f.readState);

  assert.equal((await f.registry.read(first.key))!.sessions[0].cleanup?.state, "pending");
  assert.ok(await exists(retained));
  const snapshot = await readAgentActivitySnapshot({
    runsRoot, runId: "run-1", reviewId: "graph-review-run-1__s1", roundId: "r1", assignmentId: graphReviewId("r1", "agent"), attemptId: "a1"
  });
  assert.ok(JSON.stringify(snapshot.events).includes("cleanup_failed"));
  assert.ok(JSON.stringify(snapshot.events).includes("directory unverified"));
  assert.ok(JSON.stringify(snapshot.events).includes(JSON.stringify(`Review session directory retained: ${retained}`).slice(1, -1)));
});

test("only the first committed release archives, outside the key lock, even across overlapping sweeps", async t => {
  const f = await fixture(t);
  const reached = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const released: string[] = [];
  const registry = new ReviewSessionRegistry(f.root, undefined, async (key, session) => {
    const cleanup = await registry.update(key, r => r.sessions[0].cleanup?.state);
    released.push(session.sessionId + ":" + cleanup);
    reached.resolve();
    if (released.length === 1) await resume.promise;
    throw new Error("management failure");
  });
  const first = await f.enter("a1");
  await recordSessionEntry(registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  const waiting = f.enter("a2");
  await queued(registry, first.key, ["a1", "a2"]);
  await registry.endSession(first.key, "mode_changed");
  await leaveReviewSession(registry, first.key, "a1", f.readState);
  await waiting;
  assert.deepEqual(released, []);
  const leaving = leaveReviewSession(registry, first.key, "a2", f.readState);
  try {
    await Promise.race([reached.promise, leaving.then(() => assert.fail("release skipped"))]);
    await registry.sweep("run-1", f.readState);
    assert.deepEqual(released, ["acp-1:done"]);
  } finally {
    resume.resolve();
    await leaving;
  }
  assert.deepEqual(released, ["acp-1:done"]);
});

for (const pending of [false, true]) test(`a replacement survives ${pending ? "pending cleanup" : "first release"}`, async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  const { directory } = first.session;
  const id = await providerIdentity({ provider: "codex", command: process.execPath, args: [], cwd: directory,
    env: { HOME: f.root, CODEX_HOME: f.root }, startupTimeoutMs: 5000, idleTimeoutMs: null, maxRuntimeMs: null, runtime: codex
  });
  assert.ok(id);
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" }, id);
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  if (pending) await f.registry.update(first.key, record => {
    record.sessions[0].ended = { reason: "mode_changed", at: new Date().toISOString() };
    record.sessions[0].cleanup = { state: "pending", error: "EBUSY" };
  });
  await rename(directory, directory + "-original");
  await mkdir(directory);
  await writeFile(join(directory, "keep"), "other owner");
  f.setState({ openStepIds: [] });
  const runsRoot = join(f.root, "runs");
  await reviewSessionRuntime(f.root, runsRoot).sweep("run-1", f.readState);
  assert.equal(await readFile(join(directory, "keep"), "utf8"), "other owner");
  const session = (await f.registry.read(first.key))!.sessions[0];
  assert.deepEqual(session.cleanup, { state: "pending", error: "directory unverified" });
  const snapshot = await readAgentActivitySnapshot({ runsRoot, runId: "run-1", reviewId: "graph-review-run-1__s1",
    roundId: "r1", assignmentId: graphReviewId("r1", "agent"), attemptId: "a1" });
  assert.deepEqual(snapshot.events.filter(e => e.status === "session_archive").map(e => e.title),
    pending ? [] : ["Reviewer session archive: directory unverified"]);
});

test("a failed registry transaction never dispatches its in-memory release", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  const releases: string[] = [];
  class InterruptedRegistry extends ReviewSessionRegistry {
    override update<T>(key: ReviewSessionKey, change: (record: SessionKeyRecord) => Promise<T> | T) {
      return super.update<T>(key, async record => {
        await change(record);
        throw new Error("interrupted before atomic write");
      });
    }
  }
  const interrupted = new InterruptedRegistry(f.root, undefined, async (_, session) => { releases.push(session.localId); });
  await assert.rejects(interrupted.endSession(first.key, "mode_changed"), /interrupted/);
  assert.equal((await f.registry.read(first.key))?.sessions[0].ended, undefined);
  // A failed commit cannot authorize a restarted worker to adopt a replacement.
  await mkdir(first.session.directory, { recursive: true });
  await assert.rejects(f.enter("a2"), /session directory was replaced/);
  assert.deepEqual(releases, []);
});

test("the local UUID and tickets stay stable through failed launch, first ACP binding and Resume", async t => {
  const f = await fixture(t);
  const empty = await f.enter("a1");
  await leaveReviewSession(f.registry, empty.key, "a1", f.readState);
  const creating = await f.enter("a2");
  const queuedEntry = f.enter("a3");
  await queued(f.registry, creating.key, ["a2", "a3"]);
  const entry = { stepId: "s1", roundId: "r1", attemptId: "a2" };
  const { localId, directoryIdentity: original } = empty.session;
  assert.match(localId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(original, await directoryIdentity(creating.session.directory));
  assert.equal(creating.session.localId, localId);
  assert.equal(creating.session.providerIdentity, undefined);
  const before = (await f.registry.read(creating.key))!.queue;
  assert.deepEqual(before.map(ticket => ticket.session), [localId, localId]);
  await recordSessionEntry(f.registry, creating, "acp-2", entry, "provider-a");
  assert.deepEqual((await f.registry.read(creating.key))!.queue, before);
  await leaveReviewSession(f.registry, creating.key, "a2", f.readState);
  const resumed = await queuedEntry;
  assert.equal(resumed.resume, "acp-2");
  assert.equal(resumed.session.localId, localId);
  await recordSessionEntry(f.registry, resumed, "acp-2", { ...entry, attemptId: "a3" }, "ignored-on-resume");
  const record = await f.registry.read(creating.key);
  assert.equal(record!.sessions[0].localId, localId);
  assert.equal(record!.sessions[0].directoryIdentity, original);
  assert.equal(record!.sessions[0].providerIdentity, "provider-a");
  assert.equal(record!.sessions[0].createdByAttemptId, "a2");
  assert.equal(record!.queue[0].session, localId);
});

test("a legacy session remains resumable but cannot authorize directory removal", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" });
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  await f.registry.update(first.key, record => {
    delete record.sessions[0].directoryIdentity;
    delete record.sessions[0].providerIdentity;
  });
  const resumed = await f.enter("a2", { roundId: "r2" });
  assert.equal(resumed.resume, "acp-1");
  await recordSessionEntry(f.registry, resumed, "acp-1", { stepId: "s1", roundId: "r2", attemptId: "a2" }, "new-origin");
  const old = (await f.registry.read(first.key))!.sessions[0];
  assert.equal(old.localId, first.session.localId);
  assert.equal(old.directoryIdentity, undefined);
  assert.equal(old.providerIdentity, undefined);
  await leaveReviewSession(f.registry, first.key, "a2", f.readState);
  const [retained] = await f.registry.endSession(first.key, "mode_changed");
  assert.equal(retained.cleanup?.error, "directory unverified");
  assert.ok(await exists(first.session.directory));
});

test("losing Provider ownership keeps the directory and queued UUID binding intact across Resume", async t => {
  const f = await fixture(t);
  const first = await f.enter("a1");
  const { localId, directoryIdentity: original } = first.session;
  await recordSessionEntry(f.registry, first, "acp-1", { stepId: "s1", roundId: "r1", attemptId: "a1" }, "provider-a");
  await leaveReviewSession(f.registry, first.key, "a1", f.readState);
  // Simulate a holder without a verifiable process identity departing before onSession.
  await f.enter("a2", { roundId: "r2", platform: "win32" });
  const next = f.enter("a3", { roundId: "r3" });
  await queued(f.registry, first.key, ["a2", "a3"]);
  await leaveReviewSession(f.registry, first.key, "a2", f.readState);
  const resumed = await next;
  assert.equal(resumed.resume, "acp-1");
  await recordSessionEntry(f.registry, resumed, "acp-1", { stepId: "s1", roundId: "r3", attemptId: "a3" }, "provider-b");
  const record = (await f.registry.read(first.key))!;
  assert.equal(record.sessions[0].localId, localId);
  assert.equal(record.queue[0].session, localId);
  assert.equal(record.sessions[0].directoryIdentity, original);
  assert.equal(record.sessions[0].providerIdentity, undefined);
  await leaveReviewSession(f.registry, first.key, "a3", f.readState);
  await f.registry.endSession(first.key, "mode_changed");
  assert.equal(await exists(first.session.directory), false);
});
