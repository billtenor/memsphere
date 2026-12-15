import assert from "node:assert/strict";
import test from "node:test";
import type { ControlPlaneActor } from "../src/control-plane/index.js";
import type { ReviewRound, Run } from "../src/context_control/types.js";
import {
  effectiveContinuity, followUpKind, freezeParticipants, frozenRoundContinuity, participantContinuity, participantUsesDefault, reviewSessionEnded, roundContinuity
} from "../src/context_control/review-continuity.js";

const agent = (contextContinuity?: "round" | "review" | "run"): ControlPlaneActor => ({
  kind: "agent", name: "Agent", permissions: ["artifact.read"],
  agent: { provider: "claude", providerType: "claude", command: "x", args: [], env: {}, startupTimeoutMs: 1, idleTimeoutMs: null, maxRuntimeMs: null, ...(contextContinuity ? { contextContinuity } : {}) }
});
const human: ControlPlaneActor = { kind: "human", name: "Human", permissions: ["artifact.read"] };

function run(participants?: Record<string, { contextContinuity: "round" | "review" | "run" }>): Pick<Run, "reviewConfig" | "permissionConfig"> {
  return {
    permissionConfig: { revision: "r", permissionDescriptions: {}, decisionPolicies: {}, runner: { permissions: [] }, actors: { a: agent(), h: human } },
    reviewConfig: { reviewPolicies: {}, reviewBindings: {}, ...(participants ? { participants } : {}) }
  };
}
function round(reviewers: ReviewRound["reviewConfig"]["reviewers"]): Pick<ReviewRound, "reviewConfig"> {
  return { reviewConfig: { policy: { id: "p", kind: "artifact_acceptance", completion: "all_assigned", resolution: "unanimous" }, bindings: {}, reviewers, runner: { permissions: [] } } };
}

test("Runs without participants read as round, and so do Runner, Human and unknown participants", () => {
  assert.equal(participantContinuity(run(), "a"), "round");
  assert.equal(participantContinuity({}, "a"), "round");
  assert.equal(participantContinuity(run({ a: { contextContinuity: "review" } }), "a"), "review");
  assert.equal(participantContinuity(run({ h: { contextContinuity: "run" } }), "h"), "round");
  assert.equal(participantContinuity(run({ x: { contextContinuity: "run" } }), "x"), "round");
  assert.equal(participantContinuity(run({ a: { contextContinuity: "bogus" as never } }), "a"), "review");
  assert.equal(roundContinuity(round({ a: { id: "a", kind: "agent", name: "A", permissions: [] } }), "a"), "round");
  assert.equal(roundContinuity(round({ a: { id: "a", kind: "agent", name: "A", permissions: [], contextContinuity: "run" } }), "a"), "run");
  assert.equal(roundContinuity(round({ h: { id: "h", kind: "human", name: "H", permissions: [], contextContinuity: "run" } }), "h"), "round");
  assert.equal(roundContinuity(round({}), "runner"), "round");
});

test("start freezes the Run override first, then the Project value, and leaves out Agent participants without one", () => {
  const frozen = freezeParticipants({ a: agent("review"), b: agent(), c: agent("run"), d: agent(), h: human }, { c: { contextContinuity: "round" }, b: { contextContinuity: "run" } });
  assert.deepEqual(frozen, { a: { contextContinuity: "review" }, b: { contextContinuity: "run" }, c: { contextContinuity: "round" } });
  assert.deepEqual(frozenRoundContinuity(run({ a: { contextContinuity: "run" } }), "a"), { contextContinuity: "run" });
  assert.deepEqual(frozenRoundContinuity(run({ a: { contextContinuity: "round" } }), "a"), {});
});

test("a participant without a frozen value uses the default: review, or round for a Provider without session resume", () => {
  const traex: ControlPlaneActor = { ...agent(), agent: { ...(agent() as Extract<ControlPlaneActor, { kind: "agent" }>).agent, provider: "traex", providerType: "traex" } };
  const started = { ...run({}), permissionConfig: { ...run().permissionConfig!, actors: { a: agent(), t: traex, h: human } } };
  assert.equal(participantContinuity(started, "a"), "review");
  assert.equal(participantContinuity(started, "t"), "round");
  // Only a default may fall back to round; an explicit value, an old Run or a non-Agent never does.
  assert.equal(participantUsesDefault(started, "a"), true);
  assert.equal(participantUsesDefault(run({ a: { contextContinuity: "review" } }), "a"), false);
  assert.equal(participantUsesDefault(run(), "a"), false);
  assert.equal(participantUsesDefault(started, "h"), false);
});

test("an Attempt runs in the frozen mode, except a retry while the Run's current value is round", () => {
  assert.equal(effectiveContinuity({ frozen: "review", current: "round", earlierAttempt: false }), "review");
  assert.equal(effectiveContinuity({ frozen: "review", current: "round", earlierAttempt: true }), "round");
  assert.equal(effectiveContinuity({ frozen: "review", current: "run", earlierAttempt: true }), "review");
  assert.equal(effectiveContinuity({ frozen: "round", current: "run", earlierAttempt: true }), "round");
});

test("a session ends when its Run stops, or when its review passes or is superseded", () => {
  const open = new Set(["s1"]);
  assert.equal(reviewSessionEnded({ mode: "review", stepId: "s1" }, { runRunning: true, openStepIds: open }), false);
  assert.equal(reviewSessionEnded({ mode: "review", stepId: "s2" }, { runRunning: true, openStepIds: open }), true);
  assert.equal(reviewSessionEnded({ mode: "run" }, { runRunning: true, openStepIds: new Set() }), false);
  assert.equal(reviewSessionEnded({ mode: "run" }, { runRunning: false, openStepIds: open }), true);
  assert.equal(reviewSessionEnded({ mode: "review", stepId: "s1" }, { runRunning: false, openStepIds: open }), true);
});

test("the next message is chosen from the reviews the session has handled", () => {
  assert.deepEqual(followUpKind([], { stepId: "s1", roundId: "r1" }), { kind: "initial" });
  const entries = [{ stepId: "s1", roundId: "r1", attemptId: "a1" }, { stepId: "s2", roundId: "r9", attemptId: "a2" }];
  assert.deepEqual(followUpKind(entries, { stepId: "s1", roundId: "r1" }), { kind: "retry" });
  assert.deepEqual(followUpKind(entries, { stepId: "s1", roundId: "r2" }), { kind: "round", previousRoundId: "r1" });
  assert.deepEqual(followUpKind(entries, { stepId: "s3", roundId: "r5" }), { kind: "step" });
  // In run mode, coming back to a Step this session reviewed before is a new round of that review.
  const back = [...entries, { stepId: "s1", roundId: "r2", attemptId: "a3" }, { stepId: "s2", roundId: "r10", attemptId: "a4" }];
  assert.deepEqual(followUpKind(back, { stepId: "s1", roundId: "r3" }), { kind: "round", previousRoundId: "r2" });
});

test("review-config participants parse into the Run-level override and flow Runs reject them", async () => {
  const { parseRunReviewConfiguration } = await import("../src/commands/run.js");
  const { buildRunReviewPreflight, validateRunReviewConfiguration } = await import("../src/control-plane/review-preflight.js");
  const { createControlPlaneSnapshot } = await import("../src/control-plane/index.js");
  const base = { reviews: {}, slots: {} };
  assert.deepEqual(parseRunReviewConfiguration(base), { reviews: {}, slots: {} });
  assert.deepEqual(parseRunReviewConfiguration({ ...base, participants: { a: { context_continuity: "review" } } }).participants, { a: { contextContinuity: "review" } });
  assert.throws(() => parseRunReviewConfiguration({ ...base, participants: [] }), /participants must be an object/);
  assert.throws(() => parseRunReviewConfiguration({ ...base, participants: { a: {} } }), /participants\.a\.context_continuity is required/);

  const config = { runner: { permissions: ["artifact.read" as const, "decision.decide" as const] }, acpProviders: {}, actors: { a: agent() } };
  const snapshot = createControlPlaneSnapshot(config);
  const template = { memoryName: "p", steps: [{ id: "s", instruction: "x", artifact: "Result", reviewSlots: ["approval"] }] };
  const configuration = { reviews: { "p#s": { policy: "artifact_acceptance.unanimous" } }, slots: { "p::approval": { actorIds: ["a"] } }, participants: { a: { contextContinuity: "run" as const } } };
  assert.throws(() => validateRunReviewConfiguration(buildRunReviewPreflight({ p: template }, snapshot), configuration, snapshot), /participants: participant context continuity requires a graph Run/);
  const graph = { runnerBinding: true, participants: { actors: config.actors } };
  assert.deepEqual(validateRunReviewConfiguration(buildRunReviewPreflight({ p: template }, snapshot, graph), configuration, snapshot, undefined, graph)?.participants, configuration.participants);
  // The graph preflight shows each Agent participant's Project default; an unset one defaults to review.
  assert.deepEqual(buildRunReviewPreflight({ p: template }, snapshot, graph).actors.map(actor => actor.contextContinuity), ["review", undefined]);
  assert.equal(buildRunReviewPreflight({ p: template }, snapshot).actors[0].contextContinuity, undefined);
});
