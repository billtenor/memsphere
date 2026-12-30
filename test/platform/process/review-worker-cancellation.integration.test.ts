import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bounded, cleanupFixtureResources, createFixtureProcesses, stopFixtureChild, untilFixture } from "../../helpers/fixture-process.js";
import { initializedContextFixture } from "../../helpers/initialized-context.js";
import { processGates } from "../../fixtures/process-gates.mjs";
import { openContextControl } from "../../../src/project/context-control.js";
import { readAgentActivitySnapshot } from "../../../src/acp/activity.js";
import { graphReviewId } from "../../../src/context_control/graph-review.js";
import * as reviews from "../../../src/context_control/review-repository.js";
import type { GraphProcedureMemory } from "../../../src/memory/ast.js";

// The Worker, not a later CLI process, owns its Provider. After a rewind cancels
// its attempt, it must stop the Provider and exit by itself on every platform;
// external process-group stopping is disabled here to isolate that path.
test("a running Reviewer worker stops its Provider and exits after its attempt is cancelled", { timeout: 120_000 }, async t => {
  const gates = await processGates(t.signal);
  const f = await initializedContextFixture(t);
  const service = (await openContextControl(f.root))!;
  const spec = { name: "body", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/plain" } };
  const actor = { kind: "agent" as const, name: "reviewer", permissions: ["artifact.read" as const, "decision.assess" as const], agent: {
    provider: "test", providerType: "traex" as const, command: process.execPath,
    args: [fileURLToPath(new URL("../../fixtures/fake-acp-reviewer.mjs", import.meta.url)), "rewind-gated"],
    env: { REVIEW_TEST_GATES: String(gates.endpoint), REVIEW_TEST_SETUP_API: "yes", REVIEW_TEST_READY_PREFIX: f.directory },
    startupTimeoutMs: 10_000, idleTimeoutMs: null } };
  const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: "memsphere-20261027-stable", mode: "graph", names: ["worker-cancel"], defines: ["worker cancellation"], actions: [
    { tag: "!action", id: "A", description: "product", dependencies: [{ tag: "!dependency", from: "START" }], artifact: spec },
    { tag: "!action", id: "T", description: "technical", dependencies: [{ tag: "!dependency", from: "A" }], artifact: { ...spec, review: ["check"] } }] };
  const start = await service.withGraph(g => g.start({ name: "worker cancellation", procedure,
    controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: actor } },
    reviewConfiguration: { participants: { reviewer: { contextContinuity: "round" } }, reviews: { "worker-cancel#actions[T]": { policy: "artifact_acceptance.unanimous" } }, slots: { "worker-cancel::check": { actorIds: ["reviewer"] } } } }));
  const runId = start.run.id;
  const product = await service.withGraph(async g => { const a = start.steps.find(s => s.source?.actionId === "A")!; await g.enter(runId, a.id); return g.report(runId, a.id, { text: "A1" }); });
  const candidate = await service.withGraph(async g => { const s = product.snapshot.steps.find(s => s.source?.actionId === "T")!; await g.enter(runId, s.id); return g.report(runId, s.id, { text: "T1" }); });

  const ready = join(f.directory, "ready.json"), input = join(f.directory, "worker.json");
  const reviewId = reviews.graphReviewHandle(runId, candidate.step.id);
  await writeFile(input, JSON.stringify({ config: join(f.root, "config.json"), review: reviewId, round: candidate.step.reviewRounds![0].id, assignment: "reviewer",
    cliEntrypoint: fileURLToPath(new URL("../../../dist/cli.js", import.meta.url)), workspaceRoot: f.cwd, ready, gates: gates.endpoint, setupApi: true, archive: true, cancellationCheckMs: 50 }));
  const worker = spawn(process.execPath, [fileURLToPath(new URL("../../fixtures/graph-review-worker.mjs", import.meta.url)), input],
    { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, MEMSPHERE_HOME: f.home } });
  let errors = ""; worker.stderr!.on("data", chunk => { errors += chunk; });
  const exited = once(worker, "exit");
  const observed = await createFixtureProcesses(t.signal);
  t.after(() => cleanupFixtureResources([
    () => gates.publish(`cleanup-child:${ready}`),
    () => stopFixtureChild(worker),
    () => observed.close(),
    () => gates.close()
  ]));

  const lifetime = new AbortController();
  worker.once("exit", () => lifetime.abort(new Error(errors || "Worker exited before its Provider was ready")));
  const info = await Promise.race([gates.wait(ready), new Promise<never>((_, reject) => lifetime.signal.addEventListener("abort", () => reject(lifetime.signal.reason), { once: true }))]) as { providerPid: number; childPid: number };
  await observed.remember(info.providerPid, info.childPid);

  await service.withGraph(g => {
    g.stopReviewer = async () => {};
    return g.rewind(runId, product.step.id, "product needs revision");
  });

  const [code] = await bounded(exited, "Worker self-stop after cancellation", 60_000);
  assert.equal(code, 0, `the Worker exits without reporting a failure: ${errors}`);
  await untilFixture(async () => !(await observed.alive(info.providerPid))[0], "Provider exit after cancellation");
  if (process.platform === "win32") await untilFixture(async () => !(await observed.alive(info.childPid))[0], "Provider descendant exit (process tree)");
  const attempt = (await service.snapshot(runId)).reviews.find(review => review.artifactId === candidate.artifact.id)!.attempts!.at(-1)!;
  assert.equal(attempt.completion?.kind, "cancelled");
  assert.ok(attempt.session?.id);
  const roundId = candidate.step.reviewRounds![0].id;
  const activity = await readAgentActivitySnapshot({ runsRoot: join(f.root, "runs"), runId, reviewId, roundId,
    assignmentId: graphReviewId(roundId, "reviewer"), attemptId: attempt.id });
  assert.deepEqual(activity.events.filter(e => e.status === "session_archive").map(e => e.title),
    ["Reviewer session archive: shutdown unconfirmed"]);
  assert.equal(attempt.completion?.failure, undefined, "a cancelled attempt records no Worker failure");
  assert.deepEqual(await readdir(join(f.cwd, "tmp")).catch(() => []), [], "the Worker removed its Attempt directory");
});
