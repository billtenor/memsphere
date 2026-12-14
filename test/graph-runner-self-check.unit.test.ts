import assert from "node:assert/strict";
import test from "node:test";
import { createControlPlaneSnapshot } from "../src/control-plane/index.js";
import type { ControlPlaneConfig } from "../src/control-plane/model.js";
import type { PermissionId } from "../src/control-plane/catalog.js";
import { createGraphRound, graphPermissionConfig, graphScope, pendingGraphReviews, roundRunnerSelfCheck } from "../src/context_control/graph-review.js";
import type { Run } from "../src/context_control/types.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { buildRunReviewPreflight, validateRunReviewConfiguration, type RunProcedureTemplate } from "../src/run/store.js";
import { buildArtifactReviewNextActionPromptModel } from "../src/prompts/review.js";
import { selectReceipt } from "../src/prompts/contracts/dispatch.js";
import { acceptsPublicError } from "../src/prompts/contracts/errors.js";
import { publicCommandError } from "../src/commands/cli-errors.js";
import { renderPrompt } from "../src/prompts/renderer.js";

const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["review-graph"], defines: ["Review"], actions: [{ tag: "!action", id: "A", description: "Deliver", dependencies: [{ tag: "!dependency", from: "START" }], artifact: { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["approval", "risk"] } }] };
const human = { kind: "human" as const, name: "Human", permissions: ["artifact.read", "decision.decide"] as PermissionId[] };
const config = (runner: PermissionId[] = ["artifact.read", "artifact.submit", "decision.decide"]): ControlPlaneConfig =>
  ({ runner: { permissions: runner }, actors: { reviewer: human }, acpProviders: {} });
function run(bindings: Record<string, { actorIds: string[] } | { skip: true }>, runner?: PermissionId[]): Run {
  return { permissionConfig: graphPermissionConfig(config(runner), "zh-CN"),
    reviewConfig: { reviewPolicies: { [graphScope("review-graph", "A")]: { policy: "artifact_acceptance.unanimous" } }, reviewBindings: bindings } } as unknown as Run;
}
const slot = (name: string) => `review-graph::${name}`;

test("createGraphRound keeps the Runner in bindings, never as a dispatched reviewer", () => {
  const only = createGraphRound(run({ [slot("approval")]: { actorIds: ["runner"] }, [slot("risk")]: { skip: true } }), procedure, procedure.actions[0], "artifact-1")!;
  assert.deepEqual(only.reviewConfig.reviewers, {});
  assert.equal(roundRunnerSelfCheck(only), true);
  const mixed = createGraphRound(run({ [slot("approval")]: { actorIds: ["runner", "reviewer"] }, [slot("risk")]: { actorIds: ["runner"] } }), procedure, procedure.actions[0], "artifact-1")!;
  assert.deepEqual(Object.keys(mixed.reviewConfig.reviewers), ["reviewer"]);
  // One Runner row however many Slots bind it.
  const rows = pendingGraphReviews(mixed);
  assert.deepEqual(rows.map(r => r.reviewer.role), ["reviewer", "runner"]);
  assert.equal(rows.find(r => r.reviewer.role === "runner")!.status, "running");
  assert.equal(rows.find(r => r.reviewer.role === "runner")!.attempts, undefined);
  const actorOnly = createGraphRound(run({ [slot("approval")]: { actorIds: ["reviewer"] }, [slot("risk")]: { skip: true } }), procedure, procedure.actions[0], "artifact-1")!;
  assert.equal(roundRunnerSelfCheck(actorOnly), false);
  assert.equal(pendingGraphReviews(actorOnly).some(r => r.reviewer.role === "runner"), false);
  assert.equal(createGraphRound(run({ [slot("approval")]: { skip: true }, [slot("risk")]: { skip: true } }), procedure, procedure.actions[0], "artifact-1"), undefined);
  assert.throws(() => createGraphRound(run({ [slot("approval")]: { actorIds: ["runner"] }, [slot("risk")]: { skip: true } }, ["artifact.read", "artifact.submit"]), procedure, procedure.actions[0], "artifact-1"),
    (error: { code?: string; message: string }) => error.code === "PERMISSION_DENIED" && /Runner self-check/.test(error.message));
});

test("graph preflight lists and accepts the Runner while flow keeps Actor-only bindings", () => {
  const template: RunProcedureTemplate = { memoryName: "review-graph", steps: [{ id: "actions[A]", instruction: "Deliver", artifact: "Result", reviewSlots: ["approval"] }] };
  const snapshot = createControlPlaneSnapshot(config());
  const configuration = { reviews: { "review-graph#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { [slot("approval")]: { actorIds: ["runner"] } } };
  const flow = buildRunReviewPreflight({ "review-graph": template }, snapshot);
  assert.equal(flow.actors.some(a => a.id === "runner"), false);
  assert.throws(() => validateRunReviewConfiguration(flow, configuration, snapshot), /unknown Actor id runner/);
  const graph = buildRunReviewPreflight({ "review-graph": template }, snapshot, { runnerBinding: true });
  assert.deepEqual(graph.actors.find(a => a.id === "runner"), { id: "runner", name: "Runner", kind: "runner", permissions: ["artifact.read", "artifact.submit", "decision.decide"] });
  assert.deepEqual(graph.example.slots[slot("approval")], { actors: ["reviewer"] });
  assert.deepEqual(validateRunReviewConfiguration(graph, configuration, snapshot, undefined, { runnerBinding: true }), configuration);
  const noActors = createControlPlaneSnapshot({ ...config(), actors: {} });
  assert.deepEqual(buildRunReviewPreflight({ "review-graph": template }, noActors, { runnerBinding: true }).example.slots[slot("approval")], { actors: ["runner"] });
  const limited = createControlPlaneSnapshot(config(["artifact.read", "artifact.submit"]));
  assert.equal(buildRunReviewPreflight({ "review-graph": template }, limited, { runnerBinding: true }).actors.some(a => a.id === "runner"), false);
  assert.throws(() => validateRunReviewConfiguration(graph, configuration, limited, undefined, { runnerBinding: true }), /Runner self-check requires artifact\.read and decision\.decide/);
});

test("next action enters the self-check before waiting, and waits only for final review", () => {
  const review = (status = "pending") => ({ id: "graph-review-r__s", status }) as never;
  const agent = (status: string) => ({ actorId: "agent", actorKind: "agent", status });
  const round = (assignments: unknown[], phase: string, status = "running") => ({ id: "round-1", assignments, votes: [],
    runnerSelfCheck: { id: "x", slotIds: [], status, reviewProgress: { phase, processed: 0, total: 1 } } }) as never;
  const kind = (r: never, rv = review()) => buildArtifactReviewNextActionPromptModel(rv, r, "r").kind;
  assert.equal(kind(round([agent("running")], "reviewing"), review("passed")), "none");
  assert.equal(kind(round([agent("failed")], "reviewing")), "none");
  assert.equal(kind(round([agent("running")], "reviewing")), "runner_self_check");
  assert.equal(kind(round([agent("running")], "final_review")), "wait");
  assert.equal(kind(round([agent("submitted")], "final_review")), "runner_self_check");
  assert.equal(kind(round([], "final_review"), review("awaiting_runner_vote")), "runner_self_check");
  assert.deepEqual(buildArtifactReviewNextActionPromptModel(review(), round([], "reviewing"), "r"),
    { kind: "runner_self_check", runId: "r", reviewId: "graph-review-r__s", roundId: "round-1" });
});

test("self-check submission and rejected votes have their own public contracts", () => {
  const scope = { role: "native" as const, route: "run review submit", options: {}, args: [] };
  const submitted = { runId: "r", stepId: "s", reviewId: "graph-review-r__s", roundId: "round-1", candidateId: "a", scope: "decision", status: "passed",
    roundStatus: "passed", assignmentCount: 1, commentCount: 0, vote: "approve", progress: { phase: "submitted", processed: 1, total: 1 }, decisionVote: "included", outcome: "passed" };
  assert.equal(selectReceipt(scope, submitted).id, "cli-run-review-submit-2");
  assert.equal(selectReceipt(scope, { status: "submitted", progress: { phase: "submitted", processed: 1, total: 1 }, vote: "approve" }).id, "cli-run-review-submit-1");
  assert.throws(() => selectReceipt(scope, { ...submitted, decisionVote: "pending" }), /contract mismatch/);
  assert.equal(selectReceipt({ role: "runnerContinue", route: "continue review submit", options: {}, args: [], binding: { runId: "r", stepId: "s" } }, submitted).id, "runner-continue-review-submit-2");

  const error = publicCommandError(Object.assign(new Error("x"), { code: "RUNNER_VOTE_IN_SELF_CHECK", details: { runId: "r", stepId: "s" } }), "p");
  assert.deepEqual(error, { code: "RUNNER_VOTE_IN_SELF_CHECK", details: { runId: "r", stepId: "s" },
    nextAction: { kind: "command", launcher: "memsphere", args: ["--project", "p", "run", "review", "show", "--run", "r", "--review", "graph-review-r__s"] } });
  assert.equal(acceptsPublicError(error as never), true);
  const vote = { kind: "command", launcher: "memsphere", args: ["run", "review", "vote", "--review", "graph-review-r__s", "--round", "round-1", "--vote", "approve"] };
  assert.equal(acceptsPublicError({ ...error, nextAction: vote }), false);
});

test("self-check prompts and error guidance exist in both languages", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    const next = renderPrompt("run.review-next-action", locale, { kind: "runner_self_check", runId: "r", reviewId: "graph-review-r__s", roundId: "round-1" });
    assert.match(next, /memsphere run review show --run r --review graph-review-r__s/);
    assert.doesNotMatch(next, /run review vote/);
    const guidance = renderPrompt("run.runner-self-check-guidance", locale, {});
    assert.match(guidance, /run review vote/);
    // Delegation is strongly advised and the reason (Runner context) is stated, not left optional.
    assert.match(guidance, locale === "en" ? /strongly advised to hand the node-by-node checks to a sub-agent/ : /强烈建议把逐节点检查交给宿主提供的子 Agent/);
    assert.match(guidance, locale === "en" ? /Runner's context/ : /Runner 的上下文/);
    assert.doesNotMatch(guidance, locale === "en" ? /\bmay\b|many review nodes/ : /可自行决定|较多/);
    for (const code of ["RUNNER_VOTE_IN_SELF_CHECK", "REVIEW_NOT_READY"]) {
      const rendered = renderPrompt("cli.error", locale, { code, facts: [] });
      assert.ok(rendered.split("\n").filter(Boolean).length > 1, `${locale} ${code}`);
    }
  }
});

test("a report on a Step that is not running points to step enter and to the continue review commands", () => {
  for (const locale of ["zh-CN", "en"] as const) {
    const rendered = renderPrompt("cli.error", locale, { code: "STEP_NOT_RUNNING", facts: [] });
    assert.match(rendered, /run step enter/);
    assert.match(rendered, /continue review show/);
  }
});
