import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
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
const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["continuity"], defines: ["Continuity"], goals: [], actions: [{ tag: "!action", id: "A", description: "Deliver", dependencies: [{ tag: "!dependency", from: "START" }], artifact: { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["approval"] } }] };

// A review-mode participant: the first Attempt's Provider dies mid-review, the retry resumes the same session with
// the retry follow-up, and the session directory goes when the Run ends. Real worker, real Session CLI, fake ACP.
test("a review-mode retry resumes its session, continues from saved progress, and the session is cleaned with the Run", { timeout: 120000 }, async t => {
  const f = await initializedContextFixture(t);
  const service = (await openContextControl(f.root))!;
  const scratch = await mkdtemp(join(tmpdir(), "memsphere-continuity-system-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const transcript = join(scratch, "transcript.jsonl"), sessions = join(scratch, "sessions.json");
  const actor = { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: { provider: "claude", providerType: "claude" as const, command: process.execPath, args: [fake], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null } };
  const result = await service.withGraph(async g => {
    const start = await g.start({ name: "continuity", procedure, controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: actor }, acpProviders: {} },
      reviewConfiguration: { reviews: { "continuity#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "continuity::approval": { actorIds: ["reviewer"] } }, participants: { reviewer: { contextContinuity: "review" } } } });
    await g.enter(start.run.id, start.steps[0].id); return g.report(start.run.id, start.steps[0].id, { text: "# Candidate" });
  });
  const input = { runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(result.snapshot.run.id, result.step.id), roundId: result.step.reviewRounds![0].id, actorId: "reviewer" };
  const worker = async (mode: string) => {
    const initial = await reviews.readArtifactReviewForActor(input);
    await runArtifactReviewAgentWorker({ signal: t.signal, config: join(f.root, "config.json"), review: input.reviewId, round: input.roundId, assignment: initial.assignment.id!, workspaceRoot: f.root,
      nodeExecutable: process.execPath, cliEntrypoint: fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      providerResolver: () => ({ id: "claude", buildLaunch: ({ workspaceRoot, sessionEnv }) => ({ provider: "fake-test-provider", command: process.execPath, args: [fake, mode], cwd: workspaceRoot,
        env: { ...process.env, MEMSPHERE_HOME: f.home, ...sessionEnv, FAKE_ACP_RESUME: "1", FAKE_ACP_SESSIONS: sessions, FAKE_ACP_TRANSCRIPT: transcript },
        startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null, promptVersion: "artifact-review-v3", runtime: { permissionControl: "unrestricted" } }) }) });
  };
  const oldHome = process.env.MEMSPHERE_HOME; process.env.MEMSPHERE_HOME = f.home;
  try {
    await worker("exit-error");
    const failed = await reviews.readArtifactReviewForActor(input);
    assert.equal(failed.assignment.status, "failed");
    await reviews.retryArtifactReviewAgentAssignment(input);
    await worker("approve");
    const done = await reviews.readArtifactReviewForActor(input);
    assert.equal(done.assignment.status, "submitted", JSON.stringify(done.assignment.attempts));

    const requests = (await readFile(transcript, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method: string; params: Record<string, any> });
    const created = requests.filter(r => r.method === "session/new"), resumed = requests.filter(r => r.method === "session/resume");
    assert.equal(created.length, 1);
    assert.equal(resumed.length, 1);
    const prompts = requests.filter(r => r.method === "session/prompt");
    const resumedId = resumed[0].params.sessionId as string;
    assert.ok(prompts.every(p => p.params.sessionId === resumedId));
    assert.equal(resumed[0].params.cwd, created[0].params.cwd);
    // The retry's first message is the short retry follow-up, not the task again.
    const retryText = JSON.stringify(prompts.at(-1)!.params.prompt);
    assert.match(retryText, /interrupted|中断/);
    assert.doesNotMatch(retryText, /## (?:Task and method|任务与方法)/);
    const directory = created[0].params.cwd as string;
    assert.ok((await stat(directory)).isDirectory());

    // The Run ends: its sessions end and their directories and the Run's registry go.
    await service.withGraph(g => g.abandon(result.snapshot.run.id, "done testing"));
    await assert.rejects(stat(directory), { code: "ENOENT" });
    const registry = join(f.root, ".runtime", "review-sessions");
    assert.deepEqual(await readdir(registry).catch(() => []), []);
  } finally { if (oldHome === undefined) delete process.env.MEMSPHERE_HOME; else process.env.MEMSPHERE_HOME = oldHome; }
});
