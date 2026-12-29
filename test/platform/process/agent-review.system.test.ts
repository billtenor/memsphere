import assert from "node:assert/strict";

import { once } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { artifactReviewAssignmentId } from "../../../src/artifact-review.js";
import { readConfig } from "../../../src/config.js";
import * as reviews from "../../../src/context_control/review-repository.js";
import { openContextControl } from "../../../src/project/context-control.js";
import { graphMemorySyntax } from "../../../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../../../src/memory/ast.js";
import { initializedContextFixture } from "../../helpers/initialized-context.js";
import { runArtifactReviewAgentWorker } from "../../../src/acp/review-worker.js";
import { type AgentReviewProvider } from "../../../src/acp/provider.js";

import { agentActivityRawPath, readAgentActivitySnapshot } from "../../../src/acp/activity.js";
import { createViewServer } from "../../../src/commands/view.js";

const testDirectory = fileURLToPath(new URL("../../", import.meta.url));
const fakeReviewer = join(testDirectory, "fixtures", "fake-acp-reviewer.mjs");
const fakeCli = join(testDirectory, "fixtures", "fake-review-cli.mjs");

/** Keep fake launchers independent of the ACP Session running this test suite. */
function launcherEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("MEMSPHERE_")) delete env[name];
  return { ...env, ...overrides };
}

test("ACP Agent Reviewer completes its bound Assignment through the Session CLI", async t => {
  await withAgentReviewFixture(t, "approve", async ({ configPath, runsRoot, runId, reviewId }) => {
    const review = await currentReview(runsRoot, reviewId);
    const round = review.rounds[0];
    const assignment = round.assignments[0];
    assert.equal(assignment.actorKind, "agent");
    assert.equal(assignment.status, "queued");

    let callerDirectory = dirname(configPath);
    if (process.platform !== "win32") {
      const alias = join(callerDirectory, "caller-alias");
      await symlink(callerDirectory, alias, "dir");
      callerDirectory = alias;
    }
    let attemptDirectory: string | undefined;
    await runArtifactReviewAgentWorker({
      config: configPath,
      review: review.id,
      round: round.id,
      assignment: artifactReviewAssignmentId(assignment),
      nodeExecutable: process.execPath,
      cliEntrypoint: fakeCli,
      workspaceRoot: callerDirectory,
      providerResolver: () => ({ id: "traex", buildLaunch(input) {
        attemptDirectory = input.workspaceRoot;
        return fakeAgentReviewProvider.buildLaunch(input);
      } })
    });
    assert.ok(attemptDirectory);
    await assert.rejects(readdir(attemptDirectory), { code: "ENOENT" });

    const completed = await currentReview(runsRoot, reviewId);
    const completedAssignment = completed.rounds[0].assignments[0];
    assert.equal(
      completedAssignment.status,
      "submitted",
      JSON.stringify(completedAssignment.attempts?.[0]?.failure)
    );
    assert.equal(completedAssignment.submitted?.vote, "approve");
    assert.equal(completedAssignment.submitted?.summary, "Fake ACP review completed");
    assert.equal(completedAssignment.attempts?.[0]?.status, "submitted");
    assert.match(completedAssignment.attempts?.[0]?.sessionId ?? "", /^fake-/);
    assert.equal(completedAssignment.attempts?.[0]?.protocolVersion, 1);
    assert(completedAssignment.attempts?.[0]?.cliReadyAt);
    assert.equal(completedAssignment.attempts?.[0]?.stopReason, "end_turn");
    assert.equal(completed.rounds[0].status, "awaiting_runner_vote");
    const activityLocation = {
      runsRoot,
      runId,
      reviewId: review.id,
      roundId: round.id,
      assignmentId: artifactReviewAssignmentId(assignment),
      attemptId: completedAssignment.attempts?.[0]?.id ?? ""
    };
    const activity = await readAgentActivitySnapshot(activityLocation);
    assert.equal(activity.events.some((event) => event.kind === "message"), true);
    assert.equal(activity.events.find((event) => event.kind === "tool")?.status, "completed");
    assert.equal(activity.events.some((event) => event.kind === "plan"), true);
    assert.doesNotMatch(JSON.stringify(activity), /rawInput|rawOutput|"private"\s*:/);
    const rawRecords = (await readFile(agentActivityRawPath(activityLocation), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { prompt?: { kind: string; text: string } });
    assert.deepEqual(rawRecords.filter((record) => record.prompt).map((record) => record.prompt?.kind), ["initial"]);
    assert.match(rawRecords.find((record) => record.prompt)?.prompt?.text ?? "", /# Memsphere progressive Artifact review/);
    assert.doesNotMatch(JSON.stringify(activity), /# Memsphere progressive Artifact review/);

    const config = await readConfig(configPath);
    const server = createViewServer(config);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert(address && typeof address === "object");
      const activityUrl = `http://127.0.0.1:${address.port}/api/artifact-reviews/${review.id}`
        + `/rounds/${round.id}/assignments/${assignment.actorId}/attempts/1/activity`;
      const response = await fetch(`${activityUrl}?cursor=0&limit=500`);
      assert.equal(response.status, 200);
      const payload = await response.json() as { events: Array<{ kind: string }>; summary?: { text: string } };
      assert.equal(payload.events.some((event) => event.kind === "tool"), true);
      assert(payload.summary?.text);
      assert.equal((await fetch(activityUrl.replace("/attempts/1/", "/attempts/99/"))).status, 404);
      assert.equal((await fetch(`${activityUrl}?cursor=-1`)).status, 400);
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});

test("Reviewer Attempts use fresh caller-local temporary directories, including retries", async t => {
  await withAgentReviewFixture(t, "no-submit", async ({ configPath, runsRoot, reviewId }) => {
    const caller = await mkdtemp(join(tmpdir(), "memsphere-caller-"));
    const nestedCaller = join(caller, "nested");
    if (process.platform === "win32") {
      await mkdir(nestedCaller);
    } else {
      const actualCaller = join(caller, "actual");
      await mkdir(actualCaller);
      await symlink(actualCaller, nestedCaller, "dir");
    }
    const expectedParent = await realpath(nestedCaller);
    const directories: string[] = [];
    try {
      for (let index = 0; index < 2; index++) {
        const review = await currentReview(runsRoot, reviewId);
        const round = review.rounds.find(r => r.id === review.currentRoundId)!;
        const assignment = round.assignments[0];
        if (index) await reviews.retryArtifactReviewAgentAssignment({ runsRoot, reviewId: review.id, roundId: round.id, actorId: assignment.actorId });
        await runArtifactReviewAgentWorker({
          config: configPath, review: review.id, round: round.id,
          assignment: artifactReviewAssignmentId(assignment), nodeExecutable: process.execPath,
          cliEntrypoint: fakeCli, workspaceRoot: nestedCaller,
          providerResolver: () => ({ id: "traex", buildLaunch(input) {
            directories.push(input.workspaceRoot);
            assert.equal(dirname(input.workspaceRoot), join(expectedParent, "tmp"));
            for (const name of ["TMPDIR", "TMP", "TEMP"]) assert.equal(input.sessionEnv[name], input.workspaceRoot);
            return fakeAgentReviewProvider.buildLaunch(input);
          } })
        });
        const after = await currentReview(runsRoot, reviewId);
        assert.equal(after.rounds.at(-1)!.assignments[0].attempts?.at(-1)?.failure?.code, "agent_submission_missing");
        assert.deepEqual(await readdir(join(nestedCaller, "tmp")), []);
      }
      assert.equal(directories.length, 2);
      assert.notEqual(directories[0], directories[1]);
    } finally { await rm(caller, { recursive: true, force: true }); }
  });
});

/** The current Review of the fixture's graph Run, as the Runner reads it. */
async function currentReview(runsRoot: string, reviewId: string) {
  return (await reviews.readArtifactReviewForRunner({ runsRoot, reviewId })).review;
}

/** A graph Run whose second Action waits for one Agent Reviewer, in an initialized Project. */
async function withAgentReviewFixture(
  t: test.TestContext,
  mode: "approve" | "no-submit",
  run: (fixture: { configPath: string; runsRoot: string; runId: string; reviewId: string }) => Promise<void>
): Promise<void> {
  const f = await initializedContextFixture(t);
  const previousHome = process.env.MEMSPHERE_HOME;
  try {
    process.env.MEMSPHERE_HOME = f.home;
    const configPath = join(f.root, "config.json");
    const runsRoot = join(f.root, "runs");
    const service = (await openContextControl(f.root))!;
    const model = { definedBy: "raw.json", definition: "{}" };
    const procedure: GraphProcedureMemory = {
      tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["agent-review-fixture"], defines: ["Agent review fixture"],
      asserts: ["Keep the review evidence traceable."], goals: [],
      actions: [
        { tag: "!action", id: "context", description: "Produce prior context.", dependencies: [{ tag: "!dependency", from: "START" }],
          artifact: { name: "prior context", model, payload: { contentType: "text/markdown" } } },
        { tag: "!action", id: "reviewed", description: "Produce a reviewed Artifact.", dependencies: [{ tag: "!dependency", from: "context" }],
          asserts: ["The candidate must be concrete."], suggests: ["Prefer a concise candidate."],
          artifact: { name: "reviewed result", model, payload: { contentType: "text/markdown" }, review: ["reviewer"] } }
      ]
    };
    const reviewer = {
      kind: "agent" as const, name: "Fake Reviewer", permissions: ["artifact.read" as const, "decision.decide" as const],
      systemPrompt: "Check the candidate independently.",
      agent: { provider: "traex", providerType: "traex" as const, command: process.execPath, args: [fakeReviewer, mode], env: {},
        // The directory tests exercise per-attempt cleanup, including retries.
        contextContinuity: "round" as const,
        startupTimeoutMs: 10_000, idleTimeoutMs: 10_000, maxRuntimeMs: null }
    };
    const result = await service.withGraph(async g => {
      const start = await g.start({
        name: "Test run", language: "en", procedure,
        controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { "reviewer-agent": reviewer }, acpProviders: {} },
        reviewConfiguration: { reviews: { "agent-review-fixture#actions[reviewed]": { policy: "artifact_acceptance.unanimous" } }, slots: { "agent-review-fixture::reviewer": { actorIds: ["reviewer-agent"] } } }
      });
      await g.enter(start.run.id, start.steps[0].id);
      await g.report(start.run.id, start.steps[0].id, { text: "# Prior context\nRelevant background." });
      const next = (await g.snapshot(start.run.id)).steps.find(step => step.source?.actionId === "reviewed")!;
      await g.enter(start.run.id, next.id);
      return g.report(start.run.id, next.id, { text: "# Candidate\n\nSummary: Candidate" });
    });
    const runId = result.snapshot.run.id;
    await run({ configPath, runsRoot, runId, reviewId: reviews.graphReviewHandle(runId, result.step.id) });
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
  }
}

const fakeAgentReviewProvider: AgentReviewProvider = {
  id: "traex",
  buildLaunch({ actor, workspaceRoot, sessionEnv }) {
    return {
      provider: "fake-test-provider",
      command: actor.agent.command,
      args: [...actor.agent.args],
      cwd: workspaceRoot,
      env: launcherEnv({ MEMSPHERE_HOME: process.env.MEMSPHERE_HOME, ...sessionEnv }),
      startupTimeoutMs: actor.agent.startupTimeoutMs,
      idleTimeoutMs: actor.agent.idleTimeoutMs,
      maxRuntimeMs: actor.agent.maxRuntimeMs,
      runtime: { permissionControl: "unrestricted" },
      model: actor.agent.model
    };
  }
};

function resolveFakeProvider(provider: string | undefined): AgentReviewProvider {
  assert.equal(provider, "traex");
  return fakeAgentReviewProvider;
}

test("Attempt directory cleanup failure retains the original Reviewer failure and a queryable cleanup diagnostic",{skip:process.platform==="win32"||process.getuid?.()===0},async t=>{
 await withAgentReviewFixture(t,"no-submit",async({configPath,runsRoot,runId,reviewId})=>{
  const review=await currentReview(runsRoot,reviewId);
  const round=review.rounds[0],assignment=round.assignments[0];let directory="";
  try{
   await runArtifactReviewAgentWorker({config:configPath,review:review.id,round:round.id,assignment:artifactReviewAssignmentId(assignment),nodeExecutable:process.execPath,cliEntrypoint:fakeCli,providerResolver:resolveFakeProvider,
    runSession:async input=>{directory=input.workspaceRoot;const blocked=join(directory,"blocked");await mkdir(blocked);await writeFile(join(blocked,"entry"),"held");await chmod(blocked,0o555);throw Error("agent_connection_closed: controlled primary transport failure");}});
   const failed=(await currentReview(runsRoot,reviewId)).rounds[0].assignments[0];
   assert.equal(failed.status,"failed");assert.match(failed.attempts![0].failure!.message,/controlled primary transport failure/);
   assert.ok((await readdir(directory)).includes("blocked"));
   const activity=await readAgentActivitySnapshot({runsRoot,runId,reviewId:review.id,roundId:round.id,assignmentId:artifactReviewAssignmentId(assignment),attemptId:failed.attempts![0].id});
   assert.ok(activity.events.some(e=>e.status==="cleanup_failed"&&e.title.includes(directory)));
  }finally{if(directory)await chmod(join(directory,"blocked"),0o755).catch(()=>undefined);}
 });
});

test("round cleanup leaves a replacement at the Attempt path untouched", async t => {
  await withAgentReviewFixture(t, "no-submit", async ({ configPath, runsRoot, runId, reviewId }) => {
    const review = await currentReview(runsRoot, reviewId);
    const round = review.rounds[0], assignmentId = artifactReviewAssignmentId(round.assignments[0]);
    let keep = "";
    await runArtifactReviewAgentWorker({ config: configPath, workspaceRoot: dirname(configPath), review: review.id, round: round.id, assignment: assignmentId,
      nodeExecutable: process.execPath, cliEntrypoint: fakeCli, providerResolver: resolveFakeProvider,
      runSession: async ({ workspaceRoot }) => {
        await rename(workspaceRoot, workspaceRoot + "-original");
        await mkdir(workspaceRoot);
        keep = join(workspaceRoot, "keep");
        await writeFile(keep, "other owner");
        throw Error("agent_connection_closed: controlled failure");
      } });
    assert.equal(await readFile(keep, "utf8"), "other owner");
    const failed = (await currentReview(runsRoot, reviewId)).rounds[0].assignments[0];
    const activity = await readAgentActivitySnapshot({ runsRoot, runId, reviewId, roundId: round.id,
      assignmentId, attemptId: failed.attempts![0].id });
    assert.ok(activity.events.some(e => e.status === "cleanup_failed" && e.title.includes("directory unverified")));
  });
});
