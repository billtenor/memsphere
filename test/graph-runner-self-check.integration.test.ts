import assert from "node:assert/strict";
import test from "node:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { openContextControl } from "../src/project/context-control.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory } from "../src/memory/ast.js";
import { graphReviewId } from "../src/context_control/graph-review.js";
import * as reviews from "../src/context_control/review-repository.js";
import { tryReviewerResource } from "../src/acp/reviewer-resources.js";
import { reviewNodeCommand, type ReviewNodeOptions } from "../src/commands/review-nodes.js";

// The Runner self-check over real Context Control Stores: per-record CAS,
// reopened persistence, and downstream Agent resources reading the decision.
const spec = { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" } };
const action = (id: string, from: string, review: string): GraphAction => ({ tag: "!action", id, description: id, dependencies: [{ tag: "!dependency", from }], artifact: { ...spec, review: [review] } });

async function fixture(t: test.TestContext) {
  const f = await initializedContextFixture(t), service = (await openContextControl(f.root))!;
  const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["self-check"], defines: ["Self-check"], actions: [action("A", "START", "source"), action("C", "A", "test")] };
  const start = await service.withGraph(g => g.start({ name: "Self-check", procedure, controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
    actors: { tester: { kind: "agent", name: "Tester", permissions: ["artifact.read", "decision.assess"], agent: { provider: "test", providerType: "traex", command: "unused", args: [], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: null, maxRuntimeMs: null } } }, acpProviders: {} },
    reviewConfiguration: { reviews: { "self-check#actions[A]": { policy: "artifact_acceptance.unanimous" }, "self-check#actions[C]": { policy: "artifact_acceptance.unanimous" } },
      slots: { "self-check::source": { actorIds: ["runner"] }, "self-check::test": { actorIds: ["tester", "runner"] } } } }));
  const runId = start.run.id;
  const produce = (id: string, text: string) => service.withGraph(async g => {
    const step = (await g.snapshot(runId)).steps.find(s => s.source?.actionId === id)!;
    await g.enter(runId, step.id); return g.report(runId, step.id, { text });
  });
  const a = await produce("A", "fixed requirements");
  const target = { service, runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, a.step.id) };
  return { f, service, runId, a, target, produce };
}
async function reportAll(target: Parameters<typeof reviews.graphSelfCheckView>[0]) {
  for (let view = await reviews.graphSelfCheckView(target); view.node; view = await reviews.graphSelfCheckView(target))
    await reviews.mutateGraphSelfCheck(target, { operation: "report", expectedNodeId: (view.node as unknown as { nodeId: string }).nodeId, artifact: { applicable: true } });
}

test("concurrent self-check writes keep one node judgment and persist across reopen", { timeout: 60000 }, async t => {
  const { f, a, target, runId } = await fixture(t);
  const node = (await reviews.graphSelfCheckView(target)).node as unknown as { nodeId: string };
  const other = { ...target, service: (await openContextControl(f.root))! };
  const results = await Promise.allSettled([target, other].map(input =>
    reviews.mutateGraphSelfCheck(input, { operation: "report", expectedNodeId: node.nodeId, artifact: { applicable: true } })));
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  await reportAll(target);
  await reviews.submitGraphSelfCheck(target, "approve", "Checked every rule");
  const reopened = (await openContextControl(f.root))!;
  const snapshot = await reopened.snapshot(runId);
  const row = snapshot.reviews.find(r => r.id === graphReviewId(a.step.reviewRounds![0].id, "runner"))!;
  assert.equal(row.status, "submitted");
  assert.deepEqual(row.vote, { value: "approve", summary: "Checked every rule" });
  assert.ok(row.nodeStates?.every(state => state.reported || state.applicable === undefined));
  assert.equal(snapshot.steps.find(s => s.id === a.step.id)!.status, "done");
});

test("a downstream Agent reads the submitted Runner self-check as the upstream acceptance", { timeout: 60000 }, async t => {
  const { f, service, runId, a, target, produce } = await fixture(t);
  await reportAll(target);
  await reviews.submitGraphSelfCheck(target, "approve");
  const c = await produce("C", "candidate");
  const input = { service, runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, c.step.id), roundId: c.step.reviewRounds![0].id, actorId: "tester" };
  const claim = (await reviews.claimArtifactReviewAgentAssignment(input))!;
  const attempt = join(f.directory, "attempt"); await mkdir(attempt);
  const previous = { cwd: process.cwd(), env: { ...process.env } };
  for (const key of Object.keys(process.env)) if (key.startsWith("MEMSPHERE_")) delete process.env[key];
  Object.assign(process.env, { MEMSPHERE_HOME: f.home, MEMSPHERE_CONFIG_PATH: join(f.root, "config.json"), MEMSPHERE_PROJECT: "test-project", MEMSPHERE_REVIEW_RUN_ID: runId,
    MEMSPHERE_REVIEW_MEMORY_RUN_ID: runId, MEMSPHERE_REVIEW_ASSIGNMENT_ID: claim.assignment.id!, MEMSPHERE_REVIEW_ATTEMPT_ID: claim.attempt.id,
    MEMSPHERE_WORKSPACE_ROOT: attempt, MEMSPHERE_REVIEW_SOURCE_WORKSPACE: f.cwd });
  process.chdir(attempt);
  try {
    const result = await tryReviewerResource("review-list", { artifact: a.artifact.id });
    assert.ok(result);
    const items = (result.facts() as { items: Array<{ id: string }> }).items;
    assert.deepEqual(items.map(item => item.id), [graphReviewId(a.step.reviewRounds![0].id, "runner")]);
  } finally {
    process.chdir(previous.cwd);
    for (const key of Object.keys(process.env)) if (!(key in previous.env)) delete process.env[key];
    Object.assign(process.env, previous.env);
  }
});

test("an Agent reviewer is told how to vote only when it reaches final review", { timeout: 60000 }, async t => {
  const { f, service, runId, a, target, produce } = await fixture(t);
  await reportAll(target);
  await reviews.submitGraphSelfCheck(target, "approve");
  const c = await produce("C", "candidate");
  const input = { service, runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, c.step.id), roundId: c.step.reviewRounds![0].id, actorId: "tester" };
  const claim = (await reviews.claimArtifactReviewAgentAssignment(input))!;
  const attempt = join(f.directory, "attempt"); await mkdir(attempt);
  const previous = { cwd: process.cwd(), env: { ...process.env } };
  for (const key of Object.keys(process.env)) if (key.startsWith("MEMSPHERE_")) delete process.env[key];
  Object.assign(process.env, { MEMSPHERE_HOME: f.home, MEMSPHERE_CONFIG_PATH: join(f.root, "config.json"), MEMSPHERE_PROJECT: "test-project", MEMSPHERE_REVIEW_RUN_ID: runId,
    MEMSPHERE_REVIEW_MEMORY_RUN_ID: runId, MEMSPHERE_REVIEW_ASSIGNMENT_ID: claim.assignment.id!, MEMSPHERE_REVIEW_ATTEMPT_ID: claim.attempt.id,
    MEMSPHERE_WORKSPACE_ROOT: attempt, MEMSPHERE_REVIEW_SOURCE_WORKSPACE: f.cwd });
  process.chdir(attempt);
  type Facts = { progress?: { phase: string }; guidance?: string };
  const facts = async (operation: string, options: ReviewNodeOptions = {}) =>
    (await reviewNodeCommand(operation, { ...options, ...(operation === "report" ? { artifact: JSON.stringify({ applicable: true, comments: [] }) } : {}) })).facts() as Facts;
  try {
    const votes = /request_changes[\s\S]*approve[\s\S]*abstain[\s\S]*continue submit --artifact .{"vote":"approve","summary":/;
    let receipt = await facts("show");
    assert.equal(receipt.guidance, undefined);
    while (receipt.progress?.phase === "reviewing") {
      receipt = await facts("report");
      if (receipt.progress?.phase === "reviewing") assert.equal(receipt.guidance, undefined);
    }
    assert.equal(receipt.progress?.phase, "final_review");
    assert.match(receipt.guidance!, votes);
    assert.match((await facts("show")).guidance!, votes);
    assert.equal((await facts("show", { all: true })).guidance, undefined);
  } finally {
    process.chdir(previous.cwd);
    for (const key of Object.keys(process.env)) if (!(key in previous.env)) delete process.env[key];
    Object.assign(process.env, previous.env);
  }
});
