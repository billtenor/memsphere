import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { createViewServer } from "../src/commands/view.js";
import { readProjectConfig } from "../src/config.js";
import { invokeCliModule } from "./helpers/cli-module.js";
import { legacyFlowProject, PROJECT, TARGET } from "./helpers/legacy-flow-project.js";
import { reviewFor } from "./helpers/legacy-flow-runs.js";

/**
 * Flow Runs exported into another Project, read through that Project's View API by their new Run ids: the Run detail, the graph canvas data and every
 * review Round — the rejected submission, comments, the Runner's delegated vote, the revision summary, and a Round
 * left without a result when its Run was abandoned.
 */

type Json = Record<string, any>;

test("the target Project's View reads an exported Run's detail, graph and review history under its new Run id", async t => {
  const { f, p, publishGraph } = await legacyFlowProject(t);
  const procedure = `!procedure
name: reviewed
defines: [Reviewed delivery]
flow:
  - !action { action: Write the brief, artifact: !artifact { name: brief } }
  - !action
    action: Write the report
    artifact: !artifact
      name: report
      format: markdown
      review: [approver, advisor]
`;
  await p.write("procedures", "reviewed", procedure);
  await publishGraph("reviewed", procedure);
  const review = reviewFor("reviewed", ["flow[2]"], { approver: ["alice"], advisor: ["bob"] });
  const done = await p.start("reviewed", { name: "Reviewed in flow", review });
  await p.report(done.id, "the brief");
  await p.report(done.id, "# Draft\n");
  await p.vote(done.id, "bob", "approve");
  await p.vote(done.id, "alice", "request_changes", "Add a summary");
  await p.report(done.id, "# Report\n\nSummary.\n", "Added the summary");
  await p.vote(done.id, "bob", "approve");
  await p.delegatedVote(done.id, "alice", "approve", "Alice approved in chat");
  await p.runnerVote(done.id, "approve");
  const abandoned = await p.start("reviewed", { name: "Abandoned in flow", review });
  await p.report(abandoned.id, "another brief");
  await p.report(abandoned.id, "# Pending\n");
  await p.vote(abandoned.id, "bob", "approve");
  await p.abandon(abandoned.id, "Not needed");

  const migrated = await invokeCliModule(["--project", PROJECT, "migrate", "run-flow-graph", "--write", "--to-project", TARGET, "--output", "json"], f.cwd, { ...process.env, MEMSPHERE_HOME: f.home }, "memsphere");
  const runs = JSON.parse(migrated.stdout).runs as Json[];
  assert.deepEqual(runs.map(r => r.status), ["converted", "converted"]);
  const newId = (legacyId: string) => runs.find(r => r.runId === legacyId)!.targetRunId as string;
  const doneId = newId(done.id), abandonedId = newId(abandoned.id);

  const server = createViewServer(await readProjectConfig(TARGET, f.home));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/${TARGET}`;
  const get = async (path: string) => {
    const response = await fetch(`${api}${path}`);
    const text = await response.text();
    assert.equal(response.status, 200, `${path}: ${text}`);
    return JSON.parse(text) as Json;
  };

  // The target lists exactly the two exported Runs.
  const listed = (await get("/runs?representation=summary")).runs as Json[];
  assert.deepEqual(listed.map(run => [run.id, run.status]).sort(), [[doneId, "done"], [abandonedId, "abandoned"]].sort());

  // Run detail and graph canvas data.
  const detail = (await get(`/runs/${encodeURIComponent(doneId)}`)).run as Json;
  assert.deepEqual([detail.id, detail.name, detail.status, detail.representation, detail.procedureName], [doneId, "Reviewed in flow", "done", "context-control", "reviewed"]);
  const graph = detail.context.graph as Json;
  assert.deepEqual((graph.procedure.actions as Json[]).map(action => [action.id, action.dependencies.map((d: Json) => d.from)]),
    [["step_1", ["START"]], ["step_2", ["step_1"]]]);
  assert.deepEqual((graph.work as Json[]).map(step => [step.source.actionId, step.status, step.action?.id]), [["step_1", "done", "step_1"], ["step_2", "done", "step_2"]]);
  const overview = (await get(`/runs/${encodeURIComponent(doneId)}?representation=overview`)).run as Json;
  assert.deepEqual((overview.context.graph.procedure.actions as Json[]).map(action => action.id), ["step_1", "step_2"]);

  // Review history: two Rounds, the rejected submission, comments, the delegated vote and the revision summary.
  const reviewed = (graph.work as Json[]).find(step => step.source.actionId === "step_2")!;
  const rounds = reviewed.reviewRounds as Json[];
  assert.equal(rounds.length, 2);
  const artifacts = detail.context.artifacts as Json[];
  const [rejected, accepted] = rounds.map(round => artifacts.find(artifact => artifact.id === round.artifactId)!);
  assert.deepEqual([rejected.content.payload.content, accepted.content.payload.content], ["# Draft\n", "# Report\n\nSummary.\n"]);
  assert.deepEqual([accepted.revisedFrom, accepted.revisedSummary], [rejected.id, "Added the summary"]);
  const reviews = detail.context.reviews as Json[];
  const vote = (roundId: string, actorId: string) => reviews.find(r => r.roundId === roundId && r.reviewer.actorId === actorId)!;
  assert.deepEqual([vote(rounds[0].id, "alice").vote.value, vote(rounds[0].id, "alice").comments.map((c: Json) => c.body)], ["request_changes", ["Add a summary"]]);
  assert.deepEqual(vote(rounds[1].id, "alice").vote, { value: "approve", delegationNote: "Alice approved in chat" });
  assert.deepEqual(vote(rounds[1].id, "bob").vote, { value: "approve" });
  assert.deepEqual((detail.artifactReviewSummaries as Json[]).map(summary => [summary.stepId, summary.currentRoundId, summary.status]), [[reviewed.id, rounds[1].id, "passed"]]);
  const roundPath = (runId: string, step: Json, roundId: string) => `/runs/${encodeURIComponent(runId)}/artifact-reviews/${encodeURIComponent(step.reviewHandle)}/rounds/${encodeURIComponent(roundId)}`;
  const firstRound = JSON.stringify(await get(roundPath(doneId, reviewed, rounds[0].id)));
  assert.match(firstRound, /Add a summary/);
  assert.match(firstRound, /changes_requested/);
  const secondRound = JSON.stringify(await get(roundPath(doneId, reviewed, rounds[1].id)));
  assert.match(secondRound, /Alice approved in chat/);
  assert.match(secondRound, /passed/);
  const content = await get(`/runs/${encodeURIComponent(doneId)}/artifacts/${encodeURIComponent(rejected.id)}/content`);
  assert.equal(content.content, "# Draft\n");

  // An abandoned Run keeps its Round without a result and its submitted vote.
  const stopped = (await get(`/runs/${encodeURIComponent(abandonedId)}`)).run as Json;
  assert.deepEqual([stopped.status, stopped.abandonment?.reason], ["abandoned", "Not needed"]);
  const pending = (stopped.context.graph.work as Json[]).find(step => step.source.actionId === "step_2")!;
  assert.equal(pending.status, "awaiting_review");
  const [summary] = stopped.artifactReviewSummaries as Json[];
  assert.ok(!["passed", "awaiting_revision"].includes(summary.status), summary.status);
  assert.deepEqual((stopped.context.reviews as Json[]).map(r => [r.reviewer.actorId, r.status, r.vote?.value]).sort(),
    [["alice", "cancelled", undefined], ["bob", "submitted", "approve"]]);
  const openRound = JSON.stringify(await get(roundPath(abandonedId, pending, pending.reviewRounds[0].id)));
  assert.doesNotMatch(openRound, /"status":"passed"|"status":"changes_requested"/);
});
