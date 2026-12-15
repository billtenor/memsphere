import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runArtifactReviewAgentWorker } from "../src/acp/review-worker.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { openContextControl } from "../src/project/context-control.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import * as reviews from "../src/context_control/review-repository.js";

const fake = fileURLToPath(new URL("./fixtures/fake-acp-reviewer.mjs", import.meta.url));
const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["journey"], defines: ["Journey"], goals: [], actions: [{ tag: "!action", id: "A", description: "Deliver", dependencies: [{ tag: "!dependency", from: "START" }], artifact: { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["approval"] } }] };

// One journey: a graph Run with a review-mode Agent participant, one revision, then acceptance. The Agent keeps one
// session across both rounds, is told what happened to its previous round, and the session goes once the review passes.
// Provider: fake ACP (the real Provider chain is covered by manual acceptance).
test("a review-mode Agent reviews a revision in the same session and its session is cleaned when the review passes", { timeout: 180000 }, async t => {
  const f = await initializedContextFixture(t);
  const service = (await openContextControl(f.root))!;
  const scratch = await mkdtemp(join(tmpdir(), "memsphere-continuity-journey-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const transcript = join(scratch, "transcript.jsonl"), sessions = join(scratch, "sessions.json");
  const actor = { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: { provider: "claude", providerType: "claude" as const, command: process.execPath, args: [fake], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null } };
  const started = await service.withGraph(async g => {
    const start = await g.start({ name: "journey", procedure, controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: actor }, acpProviders: {} },
      reviewConfiguration: { reviews: { "journey#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "journey::approval": { actorIds: ["reviewer"] } }, participants: { reviewer: { contextContinuity: "review" } } } });
    await g.enter(start.run.id, start.steps[0].id); return g.report(start.run.id, start.steps[0].id, { text: "# Candidate" });
  });
  const runId = started.snapshot.run.id, stepId = started.step.id;
  const target = (roundId: string) => ({ runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, stepId), roundId, actorId: "reviewer" });
  const worker = async (roundId: string, mode: string) => {
    const input = target(roundId), initial = await reviews.readArtifactReviewForActor(input);
    await runArtifactReviewAgentWorker({ signal: t.signal, config: join(f.root, "config.json"), review: input.reviewId, round: roundId, assignment: initial.assignment.id!, workspaceRoot: f.root,
      nodeExecutable: process.execPath, cliEntrypoint: fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      providerResolver: () => ({ id: "claude", buildLaunch: ({ workspaceRoot, sessionEnv }) => ({ provider: "fake-test-provider", command: process.execPath, args: [fake, mode], cwd: workspaceRoot,
        env: { ...process.env, MEMSPHERE_HOME: f.home, ...sessionEnv, FAKE_ACP_RESUME: "1", FAKE_ACP_SESSIONS: sessions, FAKE_ACP_TRANSCRIPT: transcript },
        startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null, promptVersion: "artifact-review-v3", runtime: { permissionControl: "unrestricted" } }) }) });
    const done = await reviews.readArtifactReviewForActor(input);
    assert.equal(done.assignment.status, "submitted", JSON.stringify(done.assignment.attempts));
  };
  const oldHome = process.env.MEMSPHERE_HOME; process.env.MEMSPHERE_HOME = f.home;
  try {
    const round1 = started.step.reviewRounds![0].id;
    await worker(round1, "request_changes");
    await reviews.submitArtifactReviewRunnerVote({ ...target(round1), vote: "request_changes", comment: "Revise the candidate" });
    const revised = await service.withGraph(g => g.report(runId, stepId, { text: "# Revised candidate", revisionSummary: "Addressed the review" }));
    const round2 = revised.step.reviewRounds!.at(-1)!.id;
    assert.notEqual(round2, round1);
    await worker(round2, "approve");

    const requests = (await readFile(transcript, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method: string; params: Record<string, any> });
    const created = requests.filter(r => r.method === "session/new"), resumed = requests.filter(r => r.method === "session/resume");
    assert.equal(created.length, 1);
    assert.equal(resumed.length, 1);
    const directory = created[0].params.cwd as string;
    assert.equal(resumed[0].params.cwd, directory);
    // The second round opens with the new-round follow-up: the previous round's outcome, then this round's task.
    const followUp = JSON.stringify(requests.filter(r => r.method === "session/prompt").find(r => /Previous round|上一轮/.test(JSON.stringify(r.params.prompt)))?.params.prompt ?? "");
    assert.match(followUp, /Addressed the review/);
    assert.ok((await stat(directory)).isDirectory());

    await reviews.submitArtifactReviewRunnerVote({ ...target(round2), vote: "approve" });
    await service.withGraph(g => g.advance(runId));
    await assert.rejects(stat(directory), { code: "ENOENT" });
  } finally { if (oldHome === undefined) delete process.env.MEMSPHERE_HOME; else process.env.MEMSPHERE_HOME = oldHome; }
});
