import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contextModuleFixture } from "./helpers/module-context.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { currentReviewNode } from "../src/review-nodes.js";
import { graphReviewId } from "../src/context_control/graph-review.js";
import type { PermissionId } from "../src/control-plane/catalog.js";
import * as reviews from "../src/context_control/review-repository.js";
import { reviewReceipt } from "../src/commands/review-output.js";

type Options = { actorIds?: string[]; agent?: boolean; runnerPermissions?: PermissionId[]; asserts?: string[] };
const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["review-graph"], defines: ["Review"], actions: [{ tag: "!action", id: "A", description: "Deliver", dependencies: [{ tag: "!dependency", from: "START" }], artifact: { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["approval"] } }] };
const agentActor = { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: { provider: "test", providerType: "traex" as const, command: process.execPath, args: [fileURLToPath(new URL("./fixtures/fake-acp-reviewer.mjs", import.meta.url)), "approve"], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000 } };
const humanActor = { kind: "human" as const, name: "Human", permissions: ["artifact.read" as const, "decision.decide" as const] };

async function fixture(t: test.TestContext, options: Options = {}) {
  const f = await contextModuleFixture(t);
  const controlPlane = { runner: { permissions: options.runnerPermissions ?? ["artifact.read", "artifact.submit", "decision.decide"] as PermissionId[] },
    actors: { reviewer: options.agent ? agentActor : humanActor }, acpProviders: {} };
  const result = await f.service.withGraph(async g => {
    const reviewed = options.asserts ? { ...procedure, actions: [{ ...procedure.actions[0], asserts: options.asserts }] } as GraphProcedureMemory : procedure;
    const start = await g.start({ name: "review", procedure: reviewed, controlPlane, reviewConfiguration: { reviews: { "review-graph#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "review-graph::approval": { actorIds: options.actorIds ?? ["runner"] } } } });
    await g.enter(start.run.id, start.steps[0].id);
    return g.report(start.run.id, start.steps[0].id, { text: "# Candidate" });
  });
  const runId = result.snapshot.run.id, stepId = result.step.id;
  const target = { service: f.service, runsRoot: join("module-context", "runs"), reviewId: reviews.graphReviewHandle(runId, stepId) };
  return { ...f, runId, stepId, target, roundId: result.step.reviewRounds![0].id };
}
async function reportAll(target: Parameters<typeof reviews.graphSelfCheckView>[0]) {
  let view = await reviews.graphSelfCheckView(target);
  while (view.node) {
    await reviews.mutateGraphSelfCheck(target, { operation: "report", expectedNodeId: (view.node as unknown as { nodeId: string }).nodeId, artifact: { applicable: true } });
    view = await reviews.graphSelfCheckView(target);
  }
  return view;
}

test("a Runner-only binding opens a dispatch-free self-check on the Agent node tree", async t => {
  const f = await fixture(t);
  const located = await reviews.readArtifactReviewForRunner(f.target);
  // Dispatch reads Agent assignments only; a Runner-only round has none.
  assert.deepEqual(located.round.assignments, []);
  assert.equal(located.round.runnerSelfCheck?.status, "running");
  assert.deepEqual(located.round.runnerSelfCheck?.slotIds, ["review-graph::approval"]);
  const snapshot = await f.service.snapshot(f.runId);
  const runner = snapshot.reviews.find(r => r.id === graphReviewId(f.roundId, "runner"))!;
  assert.equal(runner.status, "running");
  assert.equal(runner.reviewer.role, "runner");
  assert.equal(runner.attempts, undefined);
  assert.ok(runner.nodeTree);
  assert.equal(snapshot.steps[0].status, "awaiting_review");
});

test("the self-check vote decides the round and is the only Runner decision entry", async t => {
  const f = await fixture(t);
  await assert.rejects(reviews.submitArtifactReviewRunnerVote({ ...f.target, roundId: f.roundId, vote: "approve" }), (error: { code?: string; details?: { runId?: string; stepId?: string } }) =>
    error.code === "RUNNER_VOTE_IN_SELF_CHECK" && error.details?.runId === f.runId && error.details.stepId === f.stepId);
  await assert.rejects(reviews.submitGraphSelfCheck(f.target, "approve", "done"), /Review nodes|final|node/i);
  const final = await reportAll(f.target);
  assert.equal(final.progress?.phase, "final_review");
  await reviews.submitGraphSelfCheck(f.target, "approve", "All rules satisfied");
  const after = await reviews.readArtifactReviewForRunner(f.target);
  assert.equal(after.round.status, "passed");
  assert.equal(after.round.runnerSelfCheck?.status, "submitted");
  assert.deepEqual(after.round.votes.map(v => [v.subject.kind, v.value]), [["runner", "approve"]]);
  assert.equal((await f.service.snapshot(f.runId)).steps[0].status, "done");
  // The round is decided, yet the refusal still explains that the vote went with the self-check.
  await assert.rejects(reviews.submitArtifactReviewRunnerVote({ ...f.target, roundId: f.roundId, vote: "approve" }), (error: { code?: string }) =>
    error.code === "RUNNER_VOTE_IN_SELF_CHECK");
});

test("a submitted self-check rejects run review vote while the round stays current", async t => {
  const f = await fixture(t, { actorIds: ["runner", "reviewer"] });
  await reportAll(f.target);
  await reviews.submitGraphSelfCheck(f.target, "approve");
  const pending = await reviews.readArtifactReviewForRunner(f.target);
  assert.equal(pending.round.status, "pending");
  await assert.rejects(reviews.submitArtifactReviewRunnerVote({ ...f.target, roundId: f.roundId, vote: "approve" }), (error: { code?: string }) => error.code === "RUNNER_VOTE_IN_SELF_CHECK");
  await assert.rejects(reviews.submitGraphSelfCheck(f.target, "approve"), (error: { code?: string }) => error.code === "REVIEW_CONFLICT");
});

test("request_changes from the self-check sends the Step to revision", async t => {
  const f = await fixture(t);
  await reportAll(f.target);
  await reviews.submitGraphSelfCheck(f.target, "request_changes", "Missing section");
  const after = await reviews.readArtifactReviewForRunner(f.target);
  assert.equal(after.round.status, "changes_requested");
  assert.equal(after.review.status, "awaiting_revision");
});

test("the round summary counts the self-check and its submitted comments", async t => {
  const f = await fixture(t);
  const first = (await reviews.graphSelfCheckView(f.target)).node as unknown as { nodeId: string };
  await reviews.mutateGraphSelfCheck(f.target, { operation: "comment-add", nodeId: first.nodeId, artifact: { body: "Purpose is missing", severity: "blocking" } } as never);
  await reportAll(f.target);
  await reviews.submitGraphSelfCheck(f.target, "request_changes", "Missing purpose");
  const after = await reviews.readArtifactReviewForRunner(f.target);
  const facts = reviewReceipt("run review show", { project: "p", run: after.run, review: after.review, round: after.round }).facts() as { assignmentCount: number; commentCount: number; comments?: { actorId: string }[] };
  assert.equal(facts.assignmentCount, 1);
  assert.equal(facts.commentCount, 1);
  assert.deepEqual(facts.comments?.map(c => c.actorId), ["runner"]);
});

test("node judgments start before Agents finish but submission waits for every Agent opinion", async t => {
  const f = await fixture(t, { actorIds: ["reviewer", "runner"], agent: true });
  const before = await reviews.graphSelfCheckView(f.target);
  assert.equal(before.agentsSubmitted, false);
  const final = await reportAll(f.target);
  assert.equal(final.progress?.phase, "final_review");
  await assert.rejects(reviews.submitGraphSelfCheck(f.target, "approve"), (error: { code?: string }) => error.code === "REVIEW_NOT_READY");
  const { buildArtifactReviewNextActionPromptModel } = await import("../src/prompts/review.js");
  const located = await reviews.readArtifactReviewForRunner(f.target);
  assert.equal(buildArtifactReviewNextActionPromptModel(located.review, located.round, f.runId).kind, "wait");
});

test("the self-check path is refused for a round without a Runner binding", async t => {
  const f = await fixture(t, { actorIds: ["reviewer"] });
  await assert.rejects(reviews.graphSelfCheckView(f.target), (error: { code?: string }) => error.code === "REVIEW_CONFLICT");
  await assert.rejects(reviews.submitGraphSelfCheck(f.target, "approve"), (error: { code?: string }) => error.code === "REVIEW_CONFLICT");
});

test("a Runner without decision authority cannot be bound", async t => {
  await assert.rejects(fixture(t, { runnerPermissions: ["artifact.read", "artifact.submit"] }), /Runner self-check requires artifact\.read and decision\.decide/);
});

test("rebinding to the Runner affects only the next round", async t => {
  const f = await fixture(t, { actorIds: ["reviewer"] });
  await f.service.withGraph(g => g.updateBinding(f.runId, "review-graph::approval", { actorIds: ["runner"] }));
  const current = await reviews.readArtifactReviewForRunner(f.target);
  assert.equal(current.round.runnerSelfCheck, undefined);
  assert.equal(current.round.assignments.map(a => a.actorId).join(), "reviewer");
  await reviews.submitArtifactReviewHumanAssignmentForRunner({ ...f.target, runId: f.runId, roundId: f.roundId, assignmentId: "reviewer", vote: "request_changes", comments: [{ body: "Revise" }], authorizationNote: "Explicit authorization in isolated fixture" });
  await f.service.withGraph(g => g.report(f.runId, f.stepId, { text: "# Revised", revisionSummary: "Revised" }));
  const next = await reviews.readArtifactReviewForRunner(f.target);
  assert.notEqual(next.round.id, f.roundId);
  assert.equal(next.round.runnerSelfCheck?.status, "running");
  assert.deepEqual(next.round.assignments, []);
});

test("rewind cancels an unsubmitted self-check", async t => {
  const f = await fixture(t);
  await f.service.withGraph(g => g.rewind(f.runId, f.stepId, "restart A"));
  const runner = (await f.service.snapshot(f.runId)).reviews.find(r => r.id === graphReviewId(f.roundId, "runner"))!;
  assert.equal(runner.status, "cancelled");
});

test("a decided round derives an unsubmitted self-check as cancelled without storing it", async t => {
  const f = await fixture(t, { actorIds: ["reviewer", "runner"] });
  await reviews.submitArtifactReviewHumanAssignmentForRunner({ ...f.target, runId: f.runId, roundId: f.roundId, assignmentId: "reviewer", vote: "request_changes", comments: [{ body: "Reject" }], authorizationNote: "Explicit authorization in isolated fixture" });
  const located = await reviews.readArtifactReviewForRunner(f.target);
  assert.equal(located.round.status, "changes_requested");
  assert.equal(located.round.runnerSelfCheck?.status, "cancelled");
  const stored = (await f.service.snapshot(f.runId)).reviews.find(r => r.id === graphReviewId(f.roundId, "runner"))!;
  assert.equal(stored.status, "running");
  await assert.rejects(reviews.mutateGraphSelfCheck(f.target, { operation: "report", expectedNodeId: currentReviewNode(stored)!.nodeId, artifact: { applicable: true } }), (error: { code?: string }) => error.code === "REVIEW_CONFLICT");
});

test("the self-check lists its node tree without opening node content", async t => {
  const f = await fixture(t);
  const listed = await reviews.graphSelfCheckView(f.target, { list: true });
  assert.equal(listed.progress?.phase, "reviewing");
  assert.ok(listed.tree, JSON.stringify(listed));
  assert.equal(listed.node, undefined);
});

test("a node reported as not applicable stores a reason without a severity", async t => {
  const f = await fixture(t, { asserts: ["The result names its source"] });
  const view = await reviews.graphSelfCheckView(f.target);
  const nodeId = (view.node as unknown as { nodeId: string }).nodeId;
  await reviews.mutateGraphSelfCheck(f.target, { operation: "report", expectedNodeId: nodeId, artifact: { applicable: false, comments: [{ body: "Outside the Runner's role" }] } });
  const runner = (await f.service.snapshot(f.runId)).reviews.find(r => r.id === graphReviewId(f.roundId, "runner"))!;
  const reason = runner.comments.find(c => c.commentId === runner.nodeStates!.find(s => s.nodeId === nodeId)!.reasonCommentId)!;
  assert.equal(reason.body, "Outside the Runner's role");
  assert.equal("severity" in reason, false);
});
