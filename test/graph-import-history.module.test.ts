import assert from "node:assert/strict";
import test from "node:test";
import { contextModuleFixture } from "./helpers/module-context.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { serializeMemoryYaml } from "../src/memory/serializer.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory, MemoryEntity } from "../src/memory/ast.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import { graphPermissionConfig, graphReviewId, projectGraphRound } from "../src/context_control/graph-review.js";
import { textContent, type Artifact, type Review, type ReviewRound, type Step } from "../src/context_control/types.js";

/**
 * Module contract of the graph import extensions used to rebuild finished history: rejected submissions and
 * their Rounds, unfinished Steps, triggers that created nothing and the terminal import. Imported records keep
 * their historical times, pass the reserved models (the fixture Stores validate every write) and never start
 * execution or Review.
 */

const T = (minute: number) => `2025-05-01T00:${String(minute).padStart(2, "0")}:00.000Z`;
const spec = (review?: string[]) => ({ name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" }, ...(review ? { review } : {}) });
const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["history"], defines: ["History"], actions: [
  { tag: "!action", id: "A", description: "Produce A", dependencies: [{ tag: "!dependency", from: "START" }], artifact: spec(["approval"]) },
  { tag: "!action", id: "B", description: "Produce B", dependencies: [{ tag: "!dependency", from: "A", when: "artifacts.A = \"go\"" }], artifact: spec() }
] as GraphAction[] }) as GraphProcedureMemory;
const memoryRef = "procedures/history";
const memorySnapshot = { memories: { [memoryRef]: { memoryRef, payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure as unknown as MemoryEntity) } } } };
const permissionConfig = graphPermissionConfig({ runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, acpProviders: {},
  actors: { alice: { kind: "human", name: "Alice", permissions: ["artifact.read", "decision.decide"] } } }, "en");
const reviewConfig = { reviewPolicies: { "history#actions[A]": { policy: "artifact_acceptance.unanimous" } }, reviewBindings: { "history::approval": { actorIds: ["alice"] } } };
const round = (id: string, artifactId: string, at: string): ReviewRound => ({ id, artifactId, createdAt: at, reviewConfig: {
  policy: structuredClone(permissionConfig.decisionPolicies["artifact_acceptance.unanimous"]),
  bindings: { "history::approval": { actorIds: ["alice"] } }, reviewers: { alice: { id: "alice", kind: "human", name: "Alice", permissions: ["artifact.read", "decision.decide"] } },
  runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] } } });
const vote = (roundId: string, artifactId: string, value: "approve" | "request_changes", at: string): Review => ({ id: graphReviewId(roundId, "alice"), roundId, artifactId,
  reviewer: { role: "reviewer", actorId: "alice" }, status: "submitted", createdAt: at, endedAt: at, comments: value === "approve" ? [] : [{ commentId: "c1", body: "Fix it", createdAt: at }], vote: { value, ...(value === "approve" ? {} : { summary: "Fix it" }) } });
const runnerVote = (roundId: string, artifactId: string, at: string): Review => ({ id: graphReviewId(roundId, "runner"), roundId, artifactId, reviewer: { role: "runner" }, status: "submitted", createdAt: at, endedAt: at, comments: [], vote: { value: "approve" } });
const body = (id: string, stepId: string, text: string, extra: Partial<Artifact> = {}): Artifact => ({ id, stepId, name: "Result", status: "submitted", tags: ["default"], dependencies: [], content: { ...textContent(JSON.stringify(text), "application/json"), model: spec().model as never }, ...extra });

async function imported(t: Parameters<typeof contextModuleFixture>[0]) {
  const f = await contextModuleFixture(t);
  f.clock.advance(86_400_000 * 400); // Far from every historical time, so a leaked clock read is visible.
  const use = <R>(fn: (g: GraphRuntime) => Promise<R>) => f.service.withGraph(fn);
  await use(g => g.importRun({ id: "run-h", name: "History", language: "en", createdAt: T(0), memoryRef, memorySnapshot, permissionConfig, reviewConfig }));
  const stepA: Step = { id: "step-a", runId: "run-h", status: "pending", createdAt: T(0), source: { memoryRef, actionId: "A" }, inputs: {} };
  await use(g => g.importStep("run-h", { step: stepA, trigger: { id: "trigger-a", actionId: "A", dependencyIndex: 0, arrivals: { START: { kind: "start" } } }, importedStepIds: new Set(), importedTriggerIds: new Set() }));
  return { ...f, use };
}

test("an accepted Step imports its rejected submissions, every Round and their Reviews, keeping historical times", async t => {
  const f = await imported(t);
  const first = body("artifact-a1", "step-a", "draft"), accepted = body("artifact-a2", "step-a", "go", { revisedFrom: "artifact-a1", revisedSummary: "Fixed" });
  const rounds = [round("round-1", "artifact-a1", T(1)), round("round-2", "artifact-a2", T(3))];
  await f.use(g => g.importAccepted("run-h", "step-a", { artifact: accepted, endedAt: T(4), history: { submissions: [first], rounds, reviews: [vote("round-1", "artifact-a1", "request_changes", T(2)), vote("round-2", "artifact-a2", "approve", T(4)), runnerVote("round-2", "artifact-a2", T(4))] } }));
  await f.use(g => g.finishTerminalImport("run-h", { status: "done", endedAt: T(5) }));
  const snap = await f.use(g => g.snapshot("run-h"));
  const step = snap.steps.find(s => s.id === "step-a")!;
  assert.deepEqual([step.status, step.artifact, step.endedAt], ["done", { mode: "produce", id: "artifact-a2" }, T(4)]);
  assert.deepEqual(step.reviewRounds!.map(r => projectGraphRound(snap.run, step, r, snap.reviews).status), ["changes_requested", "passed"]);
  assert.deepEqual(snap.artifacts.map(a => a.id).sort(), ["artifact-a1", "artifact-a2"]);
  assert.deepEqual([snap.run.status, snap.run.endedAt, snap.run.createdAt], ["done", T(5), T(0)]);
  assert.ok(!JSON.stringify(snap).includes(f.clock.iso().slice(0, 10)), "no record carries the import-time clock");
});

test("a Round that reviews no submission of the Step is refused before anything is written", async t => {
  const f = await imported(t);
  const accepted = body("artifact-a2", "step-a", "go");
  await assert.rejects(f.use(g => g.importAccepted("run-h", "step-a", { artifact: accepted, endedAt: T(4), history: { submissions: [], rounds: [round("round-1", "artifact-missing", T(1))], reviews: [] } })), /reviews no submission/);
  await assert.rejects(f.use(g => g.importAccepted("run-h", "step-a", { artifact: accepted, endedAt: T(4), history: { submissions: [], rounds: [round("round-1", "artifact-a2", T(1))], reviews: [{ ...vote("round-1", "artifact-a2", "approve", T(2)), id: "review-forged" }] } })), /does not match its Round/);
  const snap = await f.use(g => g.snapshot("run-h"));
  assert.deepEqual([snap.artifacts.length, snap.reviews.length, snap.steps[0].status], [0, 0, "pending"]);
});

test("an abandoned Run keeps a Step awaiting review as it stood: no new Round, Review or Step is created", async t => {
  const f = await imported(t);
  const candidate = body("artifact-a1", "step-a", "draft");
  const pending: Review = { id: graphReviewId("round-1", "alice"), roundId: "round-1", artifactId: "artifact-a1", reviewer: { role: "reviewer", actorId: "alice" }, status: "cancelled", createdAt: T(1), endedAt: T(2), comments: [] };
  await f.use(g => g.importUnfinished("run-h", "step-a", { state: "awaiting_review", artifact: candidate, history: { submissions: [], rounds: [round("round-1", "artifact-a1", T(1))], reviews: [pending] } }));
  const snap = await f.use(g => g.finishTerminalImport("run-h", { status: "abandoned", endedAt: T(2), abandonment: { source: "cli", reason: "stop" } }));
  const step = snap.steps[0];
  assert.deepEqual([step.status, step.reviewRounds!.length, snap.reviews.length, snap.steps.length], ["awaiting_review", 1, 1, 1]);
  assert.equal(projectGraphRound(snap.run, step, step.reviewRounds![0], snap.reviews).result, undefined, "the interrupted Round has no conclusion");
  assert.deepEqual([snap.run.status, snap.run.abandonment], ["abandoned", { source: "cli", reason: "stop" }]);
  assert.deepEqual([f.workers.stopped.length, f.workers.terminated.length], [0, 0], "no Reviewer worker was touched");
  // The imported terminal Run rejects further production.
  await assert.rejects(f.use(g => g.enter("run-h", "step-a")), /RUN_FINISHED|abandoned/);
});

test("a Step waiting for resubmission keeps its rejected submission and the changes_requested Round", async t => {
  const f = await imported(t);
  const candidate = body("artifact-a1", "step-a", "draft");
  await f.use(g => g.importUnfinished("run-h", "step-a", { state: "revise", artifact: candidate, history: { submissions: [], rounds: [round("round-1", "artifact-a1", T(1))], reviews: [vote("round-1", "artifact-a1", "request_changes", T(2))] } }));
  const snap = await f.use(g => g.finishTerminalImport("run-h", { status: "abandoned", endedAt: T(3), abandonment: { source: "view" } }));
  const step = snap.steps[0];
  assert.deepEqual([step.status, step.artifact], ["running", { mode: "produce", id: "artifact-a1" }]);
  assert.equal(projectGraphRound(snap.run, step, step.reviewRounds![0], snap.reviews).status, "changes_requested");
});

test("a trigger whose condition was false is imported without a Step, and the terminal import dispatches nothing", async t => {
  const f = await imported(t);
  await f.use(g => g.importAccepted("run-h", "step-a", { artifact: body("artifact-a1", "step-a", "stop"), endedAt: T(1) }));
  await f.use(g => g.importStep("run-h", { trigger: { id: "trigger-b", actionId: "B", dependencyIndex: 0, arrivals: { A: { kind: "artifact", id: "artifact-a1", stepId: "step-a" } }, inputs: { A: [{ kind: "artifact", id: "artifact-a1" }] } }, importedStepIds: new Set(["step-a"]), importedTriggerIds: new Set() }));
  const snap = await f.use(g => g.finishTerminalImport("run-h", { status: "done", endedAt: T(2) }));
  const frame = snap.run.frames![0].graphFrame;
  assert.deepEqual(frame.triggers.map(t => [t.id, t.stepId ?? null]), [["trigger-a", "step-a"], ["trigger-b", null]]);
  assert.deepEqual([frame.processedStepIds, frame.joins, frame.pendingSteps, snap.steps.length], [["step-a"], [], [], 1]);
});

test("a done Run cannot be imported while a Step is unfinished", async t => {
  const f = await imported(t);
  await f.use(g => g.importUnfinished("run-h", "step-a", { state: "running" }));
  await assert.rejects(f.use(g => g.finishTerminalImport("run-h", { status: "done", endedAt: T(1) })), /unfinished/);
});
