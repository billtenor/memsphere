import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { contextModuleFixture } from "./helpers/module-context.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory } from "../src/memory/ast.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import { textContent, type Artifact, type External, type Review, type Run, type Step } from "../src/context_control/types.js";
import type { ControlPlaneConfig, RunReviewConfiguration } from "../src/control-plane/index.js";
import { selectSnapshot, type SnapshotLocator, type SnapshotTier, type SourceRecords } from "../src/snapshot/select.js";
import { replaySnapshot } from "../src/snapshot/replay.js";
import { ContextControl, type Stores } from "../src/context_control/service.js";
import { MemoryValueStore } from "../src/data/memory-value-store.js";
import { ENTITIES, modelId, storeId } from "../src/context_control/model-assets.js";

const spec = (review?: string[]) => ({ name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" }, ...(review ? { review } : {}) });
const action = (id: string, from: string | string[] = "START", review?: string[]): GraphAction => ({ tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from }], artifact: spec(review) });
const procedure = (actions: GraphAction[]) => parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["snapshot-graph"], defines: ["A graph"], actions }) as GraphProcedureMemory;
const cp: ControlPlaneConfig = { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, acpProviders: {},
  actors: { alice: { kind: "human", name: "Alice", permissions: ["artifact.read", "decision.decide"] }, bob: { kind: "human", name: "Bob", permissions: ["artifact.read", "decision.assess"] } } };
const reviewOn = (id: string): RunReviewConfiguration => ({ reviews: { [`snapshot-graph#actions[${id}]`]: { policy: "artifact_acceptance.unanimous" } }, slots: { "snapshot-graph::approval": { actorIds: ["alice", "bob"] } } });

async function source(t: TestContext) {
  const f = await contextModuleFixture(t); const service = f.reopen();
  return { service, use: <T>(fn: (g: GraphRuntime) => Promise<T>) => service.withGraph(fn) };
}
async function produce(g: GraphRuntime, runId: string, stepId: string, value: string, revisionSummary?: string) {
  await g.enter(runId, stepId); return g.report(runId, stepId, { text: JSON.stringify(value), ...(revisionSummary ? { revisionSummary } : {}) });
}
const pendingOf = (steps: Step[], actionId: string) => steps.filter(s => s.source?.actionId === actionId && s.status !== "done");
const doneOf = (steps: Step[], actionId: string) => steps.filter(s => s.source?.actionId === actionId && s.status === "done");

async function records(service: ContextControl, runId: string): Promise<SourceRecords> {
  const snap = await service.withGraph(g => g.snapshot(runId));
  return { run: snap.run, steps: snap.steps, artifacts: snap.artifacts, externals: snap.externals, reviews: snap.reviews };
}

async function snapshot(src: SourceRecords, locator: SnapshotLocator, tier: SnapshotTier = "full") {
  const plan = selectSnapshot(src, locator, tier);
  const out = await replaySnapshot({ source: src, plan, runId: "run-snapshot-1", name: "copy", createdAt: "2026-11-30T00:00:00.000Z", extra: { purpose: "eval-replay" } });
  // Reopen the produced records with the normal runtime: they must form a readable, continuable Run.
  const stores = Object.fromEntries(ENTITIES.map(e => [e, new MemoryValueStore(storeId(e), modelId(e))])) as unknown as Stores;
  const key = (e: string, id: string) => e === "run" ? id : `run-snapshot-1/${id}`;
  for (const [entity, rows] of [["step", out.steps], ["artifact", out.artifacts], ["external", out.externals], ["review", out.reviews]] as const)
    for (const row of rows as Array<{ id: string }>) await stores[entity].create({}, key(entity, row.id), row);
  await stores.run.create({}, "run-snapshot-1", out.run);
  const service = new ContextControl(stores, async () => { throw new Error("no refs"); });
  return { plan, out, service, snap: await service.withGraph(g => g.snapshot("run-snapshot-1")) };
}

test("a first-execution start keeps only the actual dependency closure and leaves the target pending", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "chain", procedure: procedure([action("A"), action("B", "A"), action("C", "B"), action("D", "C")]) });
    for (const id of ["A", "B", "C"]) { const step = pendingOf(snap.steps, id)[0]; snap = (await produce(g, snap.run.id, step.id, `${id}-v1`)).snapshot; }
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const target = doneOf(src.steps, "C")[0];
  const { snap, out, service } = await snapshot(src, { kind: "step", stepId: target.id, attempt: "first" });
  assert.deepEqual(doneOf(snap.steps, "A").map(s => s.id), doneOf(src.steps, "A").map(s => s.id));
  assert.deepEqual(doneOf(snap.steps, "B").map(s => s.id), doneOf(src.steps, "B").map(s => s.id));
  assert.equal(snap.steps.find(s => s.id === target.id)?.status, "pending");
  assert.equal(snap.steps.filter(s => s.source?.actionId === "D").length, 0, "downstream of the target is not imported");
  assert.deepEqual(snap.artifacts.map(a => a.id).sort(), src.artifacts.filter(a => ["A", "B"].includes(src.steps.find(s => s.id === a.stepId)!.source!.actionId)).map(a => a.id).sort());
  assert.equal(out.run.purpose, "eval-replay");
  // The target runs through the normal entry and its result schedules the downstream Step.
  const done = await service.withGraph(g => produce(g, "run-snapshot-1", target.id, "C-new"));
  assert.equal(done.step.status, "done");
  assert.equal(pendingOf(done.snapshot.steps, "D").length, 1);
});

test("structure tier imports no Artifact and stops at the first Step without a result", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "chain", procedure: procedure([action("A"), action("B", "A"), action("C", "B")]) });
    for (const id of ["A", "B"]) { const step = pendingOf(snap.steps, id)[0]; snap = (await produce(g, snap.run.id, step.id, `${id}-v1`)).snapshot; }
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const target = pendingOf(src.steps, "C")[0];
  const { snap, plan } = await snapshot(src, { kind: "step", stepId: target.id, attempt: "first" }, "structure");
  assert.equal(snap.artifacts.length, 0);
  assert.deepEqual(snap.steps.map(s => [s.source?.actionId, s.status]), [["A", "pending"]]);
  assert.ok(plan.items.filter(i => i.kind === "artifact").every(i => i.status === "trimmed"));
  assert.equal(plan.completeness.result, "trimmed_only");
});

test("a sibling branch outside the closure is scheduled as a new pending task without source content", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "branch", procedure: procedure([action("A"), action("B", "A"), action("C", "A")]) });
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot;
    for (const id of ["B", "C"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, id)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const { snap } = await snapshot(src, { kind: "step", stepId: doneOf(src.steps, "B")[0].id, attempt: "first" });
  assert.equal(pendingOf(snap.steps, "B").length, 1);
  const c = snap.steps.filter(s => s.source?.actionId === "C");
  assert.equal(c.length, 1); assert.equal(c[0].status, "pending");
  assert.notEqual(c[0].id, doneOf(src.steps, "C")[0].id, "the sibling is a new task, not the source Step");
  assert.ok(!snap.artifacts.some(a => a.stepId === doneOf(src.steps, "C")[0].id));
});

test("a Reviewer start reopens review on the fixed candidate for the located Actor only", async t => {
  const f = await source(t);
  const { runId, reviewId } = await f.use(async g => {
    let snap = await g.start({ name: "review", procedure: procedure([action("A"), action("B", "A", ["approval"])]), controlPlane: cp, reviewConfiguration: reviewOn("B") });
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot;
    const b = pendingOf(snap.steps, "B")[0];
    const reported = await produce(g, snap.run.id, b.id, "b-v1");
    const round = reported.step.reviewRounds!.at(-1)!;
    const review = reported.snapshot.reviews.find(r => r.roundId === round.id && r.reviewer.actorId === "bob")!;
    return { runId: snap.run.id, reviewId: review.id };
  });
  const src = await records(f.service, runId);
  const { snap } = await snapshot(src, { kind: "review", reviewId });
  const b = snap.steps.find(s => s.source?.actionId === "B")!;
  assert.equal(b.status, "awaiting_review");
  const round = b.reviewRounds!.at(-1)!;
  // Bob can only assess and the Runner can decide, so only Bob is assigned.
  assert.deepEqual(Object.keys(round.reviewConfig.reviewers), ["bob"]);
  assert.ok(snap.reviews.some(r => r.roundId === round.id && r.reviewer.actorId === "bob"));
  assert.ok(snap.reviews.filter(r => r.roundId !== round.id).every(r => !r.attempts && ["submitted", "cancelled"].includes(r.status)));
});

test("a rework start keeps the original draft and the requesting Round, and accepts a revision", async t => {
  const f = await source(t);
  const { runId, stepId, roundId } = await f.use(async g => {
    let snap = await g.start({ name: "rework", procedure: procedure([action("A", "START", ["approval"])]), controlPlane: { ...cp, actors: { alice: cp.actors.alice } }, reviewConfiguration: { reviews: reviewOn("A").reviews, slots: { "snapshot-graph::approval": { actorIds: ["alice"] } } } });
    const a = pendingOf(snap.steps, "A")[0];
    const reported = await produce(g, snap.run.id, a.id, "a-v1");
    const round = reported.step.reviewRounds!.at(-1)!;
    await g.submitReview(snap.run.id, a.id, round.id, "alice", "request_changes", [{ body: "fix it", severity: "blocking" } as never]);
    await g.advance(snap.run.id);
    return { runId: snap.run.id, stepId: a.id, roundId: round.id };
  });
  const src = await records(f.service, runId);
  for (const tier of ["full", "no-review"] as const) {
    const { snap, service } = await snapshot(src, { kind: "step", stepId, attempt: { rework: roundId } }, tier);
    const step = snap.steps.find(s => s.id === stepId)!;
    assert.equal(step.status, "running", tier);
    assert.equal(step.reviewRounds!.at(-1)!.id, roundId, tier);
    assert.ok(snap.reviews.some(r => r.roundId === roundId && r.comments.some(c => c.body === "fix it")), tier);
    const revised = await service.withGraph(g => g.report("run-snapshot-1", stepId, { text: JSON.stringify("a-v2"), revisionSummary: "fixed" }));
    assert.equal(revised.step.status, "awaiting_review", tier);
  }
});

void ({} as Artifact & External & Review & Run);

test("a rerun after rewind uses the replacement's actual input, not the superseded version", async t => {
  const f = await source(t);
  const { runId, oldA, newA } = await f.use(async g => {
    let snap = await g.start({ name: "rewind", procedure: procedure([action("A"), action("B", "A")]) });
    const a1 = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a-v1");
    snap = (await produce(g, snap.run.id, pendingOf(a1.snapshot.steps, "B")[0].id, "b-v1")).snapshot;
    const rewound = await g.rewind(snap.run.id, a1.step.id, "redo A");
    const a2 = await produce(g, snap.run.id, rewound.replacementStepId, "a-v2");
    return { runId: snap.run.id, oldA: a1.artifact.id, newA: a2.artifact.id };
  });
  const src = await records(f.service, runId);
  const rerun = src.steps.find(s => s.source?.actionId === "B" && s.status !== "done")!;
  const { snap } = await snapshot(src, { kind: "step", stepId: rerun.id, attempt: "first" });
  assert.ok(snap.artifacts.some(a => a.id === newA));
  assert.ok(!snap.artifacts.some(a => a.id === oldA), "the superseded version is not an input of the rerun");
  assert.equal(snap.steps.find(s => s.id === rerun.id)?.status, "pending");
});

test("a collect on the dependency path is imported with its membership", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    const gather: GraphAction = { tag: "!action", id: "gather", description: "Collect", dependencies: [{ tag: "!dependency", from: "A" }], collect: ["A"] };
    let snap = await g.start({ name: "collect", procedure: procedure([action("A"), gather, action("D", "gather")]) });
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const d = pendingOf(src.steps, "D")[0];
  const { snap } = await snapshot(src, { kind: "step", stepId: d.id, attempt: "first" });
  const gather = snap.steps.find(s => s.source?.actionId === "gather")!;
  assert.equal(gather.status, "done");
  assert.deepEqual(gather.artifact, src.steps.find(s => s.source?.actionId === "gather")!.artifact);
  assert.equal(snap.steps.find(s => s.id === d.id)?.status, "pending");
});

test("a free exploration source exports the dependency closure with source IDs and no frozen Memory", async t => {
  const f = await source(t);
  const run = await f.service.start("explore");
  const x = await f.service.report(run.id, { name: "notes", content: textContent("x") });
  const y = await f.service.report(run.id, { name: "draft", content: textContent("y"), dependencies: [{ kind: "artifact", id: x.artifact.id }] });
  await f.service.report(run.id, { name: "unrelated", content: textContent("z") });
  const snap = await f.service.snapshot(run.id);
  const src: SourceRecords = { run: snap.run, steps: snap.steps, artifacts: snap.artifacts, externals: snap.externals, reviews: snap.reviews };
  const plan = selectSnapshot(src, { kind: "artifact", artifactId: y.artifact.id }, "full");
  const out = await replaySnapshot({ source: src, plan, runId: "run-snapshot-x", name: "copy", createdAt: "2026-11-30T00:00:00.000Z", extra: {} });
  assert.deepEqual(out.artifacts.map(a => a.id).sort(), [x.artifact.id, y.artifact.id].sort());
  assert.ok(out.steps.every(s => s.runId === "run-snapshot-x"));
  assert.equal(plan.items.find(i => i.kind === "memory")?.status, "not_frozen_by_source");
  assert.equal(plan.completeness.result, "incomplete");
});
