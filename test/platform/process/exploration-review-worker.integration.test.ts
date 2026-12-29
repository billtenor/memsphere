import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readAgentActivitySnapshot } from "../../../src/acp/activity.js";
import { artifactReviewAssignmentId } from "../../../src/artifact-review.js";
import { dispatchArtifactReviewAgents } from "../../../src/acp/dispatcher.js";
import { ExplorationReviews, explorationReviewHandle } from "../../../src/context_control/exploration-review.js";
import { readRun, waitForArtifactReview } from "../../../src/context_control/review-repository.js";
import { captureProcessIdentity, stopRewindWorker, tracksProcessIdentity } from "../../../src/context_control/review-process.js";
import { textContent } from "../../../src/context_control/types.js";
import { delegatedReviewConfig, explorationFixture, explorationTestCli } from "../../helpers/exploration.js";
import { bounded, processAnswersSignal, sameProcess, untilFixture } from "../../helpers/fixture-process.js";

// POSIX records kernel identities and Provider members. Windows records only the
// PID; there a Worker has finished once it removed its Attempt directory and its
// process exited (a live Worker still holds the Project directory open).
const tracked = tracksProcessIdentity();

test("exploration dispatch recovers the queued Attempt and owns a fresh native Worker on retry", { timeout: 60000 }, async t => {
  const f = await explorationFixture(t);
  const run = await f.service.start("Native dispatch recovery");
  const { artifact, step } = await f.service.report(run.id, { name: "Candidate", content: textContent("Body") });
  await f.service.configureExplorationStep(run.id, step.id, { asserts: ["statements/fact"], reviewer: "project:reader" });
  const launches = join(f.directory, "provider-sessions");
  // Returning without a vote keeps the Provider alive until the Worker captures and stops it.
  const config = delegatedReviewConfig(f.config, { FAKE_ACP_ARCHIVE: "active", EXPLORATION_TEST_LAUNCHES: launches }, "no-submit");
  const repository = new ExplorationReviews(f.service);
  const value = await repository.start(config, run.id, artifact.id);
  const reviewId = explorationReviewHandle(run.id, value.id);
  const attempts = async () => (await repository.locate(run.id, value.id)).row.value.attempts ?? [];
  const projected = await readRun(config.runsRoot, run.id);
  const dispatch = (loadRun?: typeof readRun) => dispatchArtifactReviewAgents({
    config, run: projected, workspaceRoot: f.cwd,
    runtime: { nodeExecutable: process.execPath, cliEntrypoint: explorationTestCli }
  }, { readRun: loadRun });

  const release = Promise.withResolvers<void>();
  let requests: Promise<number>[] = [];
  f.beforeCleanup(async () => {
    release.resolve();
    await Promise.allSettled(requests);
    for (const attempt of await attempts()) {
      const identity = attempt.workerIdentity;
      if (!identity) {
        // Windows: the Worker stops itself; wait before the Project directory is removed.
        const pid = attempt.workerPid;
        if (pid) await untilFixture(async () => !processAnswersSignal(pid), "Windows exploration Worker exit before cleanup");
        continue;
      }
      if (!sameProcess(identity, await captureProcessIdentity(identity.pid))) continue;
      await stopRewindWorker({ reviewId, attemptId: attempt.id, pid: identity.pid, identity, members: attempt.workerMembers });
      await untilFixture(async () => !sameProcess(identity, await captureProcessIdentity(identity.pid)), "owned exploration Worker exit");
    }
  });
  const untilWorkerFinished = (identity: Parameters<typeof sameProcess>[0] | undefined, workerPid: number | undefined, description: string) => untilFixture(async () => {
    t.signal.throwIfAborted();
    if (identity) return !sameProcess(identity, await captureProcessIdentity(identity.pid));
    return (await readdir(join(f.root, "tmp")).catch(() => [])).length === 0 && !(workerPid && processAnswersSignal(workerPid));
  }, description);
  const previousHome = process.env.MEMSPHERE_HOME;
  process.env.MEMSPHERE_HOME = f.home;
  try {
    const runtimeDir = join(config.scopeRoot, ".runtime");
    await mkdir(runtimeDir, { recursive: true });
    const blocked = join(runtimeDir, "review-dispatch");
    await writeFile(blocked, "injected failure before launching a worker");
    try { await assert.rejects(dispatch(), /EEXIST|ENOTDIR/); }
    finally { await rm(blocked); }
    assert.equal((await repository.start(config, run.id, artifact.id)).id, value.id);
    assert.deepEqual(await attempts(), value.attempts);

    let snapshots = 0;
    const concurrentRead: typeof readRun = async (...args) => {
      const current = await readRun(...args);
      if (++snapshots <= 2) {
        if (snapshots === 2) release.resolve();
        await release.promise;
      }
      return current;
    };
    requests = [dispatch(concurrentRead), dispatch(concurrentRead)];
    try { await bounded(Promise.all(requests), "concurrent dispatch requests", 20000); }
    finally { release.resolve(); }

    const receipt = await waitForArtifactReview({ runsRoot: config.runsRoot, reviewId, signal: t.signal, pollIntervalMs: 150 });
    assert.equal(receipt.round.assignments[0].status, "failed");
    const workerAttempts = await attempts();
    assert.equal(workerAttempts.length, 1);
    const [attempt] = workerAttempts;
    const identity = attempt.workerIdentity;
    assert.ok(attempt.workerPid && attempt.workerPid !== process.pid);
    if (tracked) {
      assert.ok(identity?.started);
      assert.equal(attempt.workerPid, identity.pid);
      assert.ok(attempt.workerMembers?.some(member => member.pid !== identity.pid), "Provider process ownership was recorded");
    } else {
      assert.equal(identity, undefined);
      assert.equal(attempt.workerMembers, undefined);
    }
    const firstSession = (await readFile(launches, "utf8")).trim();
    assert.match(firstSession, /^fake-[a-f0-9-]+$/, "Provider started exactly once");
    await untilWorkerFinished(identity, attempt.workerPid, "original exploration Worker exit");
    // The injected Actor is absent from current Project configuration. Never use it to alter history.
    const activity = await readAgentActivitySnapshot({ runsRoot: config.runsRoot, runId: run.id, reviewId, roundId: value.roundId!,
      assignmentId: artifactReviewAssignmentId(receipt.round.assignments[0]), attemptId: attempt.id });
    assert.deepEqual(activity.events.filter(e => e.status === "session_archive").map(e => e.title),
      [tracked ? "Reviewer session archive: configuration changed" : "Reviewer session archive: shutdown unconfirmed"]);

    // The production retry command must replace the exited Worker. This
    // Provider performs the real ACP handshake without per-node CLI launches.
    const retry = await f.call("run", "review", "retry", "--review", reviewId);
    const result = await waitForArtifactReview({ runsRoot: config.runsRoot, reviewId, signal: t.signal, pollIntervalMs: 150 });
    assert.equal(result.round.assignments[0].attempts?.at(-1)?.failure?.code, "agent_submission_missing");
    const retryAttempts = await attempts();
    assert.equal(retryAttempts.length, 2);
    const [original, retried] = retryAttempts;
    assert.deepEqual(original, attempt);
    assert.equal(retry.roundId, value.roundId);
    assert.equal(retry.attempt, undefined);
    assert.notEqual(retried.id, original.id);
    const retriedWorker = retried.workerIdentity;
    assert.ok(retried.workerPid && retried.workerPid !== process.pid);
    if (tracked) {
      assert.ok(identity && retriedWorker?.started);
      assert.equal(retried.workerPid, retriedWorker.pid);
      assert.equal(sameProcess(identity, retriedWorker), false);
      assert.ok(retried.workerMembers?.some(member => member.pid !== retriedWorker.pid), "Retried Provider process ownership was recorded");
    } else {
      assert.equal(retriedWorker, undefined);
      assert.equal(retried.workerMembers, undefined);
    }
    const sessions = (await readFile(launches, "utf8")).trim().split("\n");
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0], firstSession);
    assert.equal(sessions[1], retried.session?.id);
    assert.notEqual(sessions[1], firstSession);
    await untilWorkerFinished(retriedWorker, retried.workerPid, "retried exploration Worker exit");
    assert.deepEqual(await readdir(join(f.root, "tmp")), []);
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
  }
});
