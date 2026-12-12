import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { contextModuleFixture } from "./helpers/module-context.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory } from "../src/memory/ast.js";
import type { ControlPlaneSource, GraphRuntime } from "../src/context_control/graph-runtime.js";
import { textContent, type Review, type Step } from "../src/context_control/types.js";
import type { ControlPlaneConfig, RunReviewConfiguration } from "../src/control-plane/index.js";
import { selectSnapshot, type SnapshotCut, type SnapshotMode, type SourceRecords } from "../src/snapshot/select.js";
import { replaySnapshot, verifyReplay } from "../src/snapshot/replay.js";
import { ContextControl, type Stores } from "../src/context_control/service.js";
import { MemoryValueStore } from "../src/data/memory-value-store.js";
import { ENTITIES, modelId, storeId } from "../src/context_control/model-assets.js";
import { ManualClock } from "./support/manual-clock.js";
import { FakeWorkers } from "./support/fake-workers.js";

const spec = (review?: string[]) => ({ name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" }, ...(review ? { review } : {}) });
const action = (id: string, from: string | string[] = "START", review?: string[]): GraphAction => ({ tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from }], artifact: spec(review) });
const procedure = (actions: GraphAction[]) => parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["snapshot-graph"], defines: ["A graph"], actions }) as GraphProcedureMemory;
const cp: ControlPlaneConfig = { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, acpProviders: {},
  actors: { alice: { kind: "human", name: "Alice", permissions: ["artifact.read", "decision.decide"] } } };
const reviewOn = (...ids: string[]): RunReviewConfiguration => ({ reviews: Object.fromEntries(ids.map(id => [`snapshot-graph#actions[${id}]`, { policy: "artifact_acceptance.unanimous" }])), slots: { "snapshot-graph::approval": { actorIds: ["alice"] } } });
// Replays and reopened copies read time from a fixed clock, never the system clock.
const runtime = { now: new ManualClock(Date.parse("2026-11-30T00:00:00.000Z")).iso, workers: new FakeWorkers() };
const code = (expected: string) => (e: { code?: string }) => e.code === expected;

async function source(t: TestContext) {
  const f = await contextModuleFixture(t); const service = f.reopen();
  return { service, use: <T>(fn: (g: GraphRuntime) => Promise<T>) => service.withGraph(fn) };
}
async function produce(g: GraphRuntime, runId: string, stepId: string, value: string, revisionSummary?: string) {
  await g.enter(runId, stepId); return g.report(runId, stepId, { text: JSON.stringify(value), ...(revisionSummary ? { revisionSummary } : {}) });
}
async function vote(g: GraphRuntime, runId: string, step: Step, value: "approve" | "request_changes") {
  const round = step.reviewRounds!.at(-1)!;
  await g.submitReview(runId, step.id, round.id, "alice", value, value === "approve" ? [] : [{ body: "fix it", severity: "blocking" } as never]);
  if (value === "approve") await g.submitReview(runId, step.id, round.id, "runner", "approve");
  return g.advance(runId);
}
const pendingOf = (steps: Step[], actionId: string) => steps.filter(s => s.source?.actionId === actionId && s.status !== "done");
const doneOf = (steps: Step[], actionId: string) => steps.filter(s => s.source?.actionId === actionId && s.status === "done");
const resultOf = (step: Step) => step.artifact?.mode === "produce" ? step.artifact.id : "";

async function records(service: ContextControl, runId: string): Promise<SourceRecords> {
  const snap = await service.withGraph(g => g.snapshot(runId));
  return { run: snap.run, steps: snap.steps, artifacts: snap.artifacts, externals: snap.externals, reviews: snap.reviews };
}

const origin = { snapshot: { sourceProject: "source", sourceStoreSet: "default", sourceRunId: "run-source", sourceStores: {}, at: "[]", mode: "full" as const, claimExternalId: "external-claim", claimDigest: "", requestDigest: "" } };
/**
 * Select, replay, then reopen the produced records with the normal runtime: they must form a readable, continuable Run.
 * `controlPlane` is the target Project's configuration; by default it is the one the source ran with.
 */
async function snapshot(src: SourceRecords, cuts: SnapshotCut[], mode: SnapshotMode = "full", controlPlane: ControlPlaneSource = async () => cp) {
  const plan = selectSnapshot(src, cuts, mode);
  const out = await replaySnapshot({ source: src, plan, runId: "run-snapshot-1", name: "copy", createdAt: "2026-11-30T00:00:00.000Z", extra: { tags: ["eval"], origin }, runtime, controlPlane });
  verifyReplay(plan, out);
  const stores = Object.fromEntries(ENTITIES.map(e => [e, new MemoryValueStore(storeId(e), modelId(e))])) as unknown as Stores;
  const key = (e: string, id: string) => e === "run" ? id : `run-snapshot-1/${id}`;
  for (const [entity, rows] of [["step", out.steps], ["artifact", out.artifacts], ["external", out.externals], ["review", out.reviews]] as const)
    for (const row of rows as Array<{ id: string }>) await stores[entity].create({}, key(entity, row.id), row);
  await stores.run.create({}, "run-snapshot-1", out.run);
  const service = new ContextControl(stores, async () => { throw new Error("no refs"); }, runtime, undefined, controlPlane);
  return { plan, out, service, snap: await service.withGraph(g => g.snapshot("run-snapshot-1")) };
}

test("a cut carries the versions it actually depended on; downstream work is scheduled again", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "chain", procedure: procedure([action("A"), action("B", "A"), action("C", "B"), action("D", "C")]) });
    for (const id of ["A", "B", "C", "D"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, `${id}-v1`)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const c = doneOf(src.steps, "C")[0];
  for (const stage of ["submitted", "reviewed"] as const) {
    // Without a Review round, both stages mean the version was accepted as submitted.
    const { snap, out, service } = await snapshot(src, [{ artifactId: resultOf(c), stage }], "direct");
    for (const id of ["A", "B", "C"]) assert.deepEqual(doneOf(snap.steps, id).map(s => s.id), doneOf(src.steps, id).map(s => s.id), `${stage} ${id}`);
    assert.deepEqual(snap.artifacts.map(a => a.id).sort(), src.artifacts.filter(a => !doneOf(src.steps, "D").some(d => d.id === a.stepId)).map(a => a.id).sort());
    const d = pendingOf(snap.steps, "D");
    assert.equal(d.length, 1); assert.notEqual(d[0].id, doneOf(src.steps, "D")[0].id, "D is a new task, not the source Step");
    assert.deepEqual(out.run.tags, ["eval"]);
    const done = await service.withGraph(g => produce(g, "run-snapshot-1", d[0].id, "D-new"));
    assert.equal(done.step.status, "done");
  }
});

test("a sibling branch the cuts do not depend on becomes a new pending task; listing both cuts carries both", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "branch", procedure: procedure([action("A"), action("B", "A"), action("C", "A")]) });
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot;
    for (const id of ["B", "C"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, id)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const [b, c] = [doneOf(src.steps, "B")[0], doneOf(src.steps, "C")[0]];
  const one = await snapshot(src, [{ artifactId: resultOf(b), stage: "reviewed" }]);
  assert.equal(pendingOf(one.snap.steps, "C").length, 1);
  assert.ok(!one.snap.artifacts.some(a => a.stepId === c.id));
  const both = await snapshot(src, [{ artifactId: resultOf(b), stage: "reviewed" }, { artifactId: resultOf(c), stage: "reviewed" }]);
  assert.equal(pendingOf(both.snap.steps, "C").length, 0);
  assert.deepEqual(doneOf(both.snap.steps, "C").map(s => s.id), [c.id]);
});

test("stages on a reviewed step: submitted reopens review, reviewed keeps the decision", async t => {
  const f = await source(t);
  const { runId, passed, changed, open } = await f.use(async g => {
    let snap = await g.start({ name: "review", procedure: procedure([action("A", "START", ["approval"]), action("B", "A", ["approval"]), action("C", "B", ["approval"])]), controlPlane: cp, reviewConfiguration: reviewOn("A", "B", "C") });
    const a = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a");
    snap = await vote(g, snap.run.id, a.step, "approve");
    const b = await produce(g, snap.run.id, pendingOf(snap.steps, "B")[0].id, "b-v1");
    snap = await vote(g, snap.run.id, b.step, "request_changes");
    const b2 = await produce(g, snap.run.id, b.step.id, "b-v2", "fixed");
    snap = await vote(g, snap.run.id, b2.step, "approve");
    const c = await produce(g, snap.run.id, pendingOf(snap.steps, "C")[0].id, "c");
    return { runId: snap.run.id, passed: b2.artifact.id, changed: b.artifact.id, open: c.artifact.id };
  });
  const src = await records(f.service, runId);
  const stepOf = (snap: { steps: Step[] }, id: string) => snap.steps.find(s => s.id === src.artifacts.find(a => a.id === id)!.stepId)!;

  // reviewed + passed: accepted with its Round; C is scheduled again.
  const accepted = await snapshot(src, [{ artifactId: passed, stage: "reviewed" }], "direct");
  assert.equal(stepOf(accepted.snap, passed).status, "done");
  assert.ok(!accepted.snap.artifacts.some(a => a.id === changed), "direct carries no earlier version");
  assert.ok(!accepted.snap.reviews.some(r => r.artifactId === changed), "nor its Reviews");
  // A replay that does not hold the selected records as they are is refused before publishing.
  const altered = structuredClone(accepted.out);
  altered.artifacts.find(a => a.id === passed)!.name = "changed";
  assert.throws(() => verifyReplay(accepted.plan, altered), code("INVALID_STATE"));
  assert.throws(() => verifyReplay(accepted.plan, { ...accepted.out, reviews: [] }), code("INVALID_STATE"));
  assert.equal(pendingOf(accepted.snap.steps, "C").length, 1);
  // full also carries the earlier version and its Round.
  const full = await snapshot(src, [{ artifactId: passed, stage: "reviewed" }], "full");
  assert.ok(full.snap.artifacts.some(a => a.id === changed));
  assert.deepEqual(stepOf(full.snap, passed).reviewRounds!.map(r => r.artifactId), [changed, passed]);

  // reviewed + changes requested: open for revision with the requesting Round.
  const revise = await snapshot(src, [{ artifactId: changed, stage: "reviewed" }]);
  const step = stepOf(revise.snap, changed);
  assert.equal(step.status, "running");
  assert.ok(revise.snap.reviews.some(r => r.roundId === step.reviewRounds!.at(-1)!.id && r.comments.some(c => c.body === "fix it")));
  const revised = await revise.service.withGraph(g => g.report("run-snapshot-1", step.id, { text: JSON.stringify("b-v3"), revisionSummary: "again" }));
  assert.equal(revised.step.status, "awaiting_review");

  // submitted: the version awaits a new review under the Run's configuration; its own Round is not carried.
  const reopened = await snapshot(src, [{ artifactId: changed, stage: "submitted" }]);
  const again = stepOf(reopened.snap, changed);
  assert.equal(again.status, "awaiting_review");
  assert.equal(again.reviewRounds!.length, 1);
  assert.notEqual(again.reviewRounds![0].id, src.steps.find(s => s.id === again.id)!.reviewRounds![0].id);
  assert.deepEqual(Object.keys(again.reviewRounds![0].reviewConfig.reviewers), ["alice"]);

  // reviewed while the review is still open is refused.
  assert.throws(() => selectSnapshot(src, [{ artifactId: open, stage: "reviewed" }], "full"), code("SNAPSHOT_CUT_INVALID"));
  assert.equal(stepOf((await snapshot(src, [{ artifactId: open, stage: "submitted" }])).snap, open).status, "awaiting_review");
});

test("a snapshot takes permissions from the target Project when it needs them, never from the source", async t => {
  const f = await source(t);
  const { runId, candidate } = await f.use(async g => {
    const snap = await g.start({ name: "target", procedure: procedure([action("A", "START", ["approval"]), action("B")]), controlPlane: cp, reviewConfiguration: reviewOn("A") });
    const a = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a");
    return { runId: snap.run.id, candidate: a.artifact.id };
  });
  const src = await records(f.service, runId);
  const stepId = src.artifacts.find(a => a.id === candidate)!.stepId;

  // The target's own configuration staffs the Round; the source's frozen one is not carried.
  const renamed: ControlPlaneConfig = { ...cp, actors: { alice: { ...cp.actors.alice, name: "Alice in target" } } };
  const same = await snapshot(src, [{ artifactId: candidate, stage: "submitted" }], "full", async () => renamed);
  assert.equal(same.snap.run.permissionConfig!.actors.alice.name, "Alice in target");
  const opened = same.snap.steps.find(s => s.id === stepId)!;
  assert.equal(opened.status, "awaiting_review");
  assert.equal(opened.reviewRounds!.at(-1)!.reviewConfig.reviewers.alice.name, "Alice in target");

  // A target without a control plane still gets the snapshot; the candidate waits and the Round is not open.
  let target: ControlPlaneConfig | undefined;
  const missing = await snapshot(src, [{ artifactId: candidate, stage: "submitted" }], "full", async () => target);
  assert.equal(missing.snap.run.permissionConfig, undefined);
  const waiting = missing.snap.steps.find(s => s.id === stepId)!;
  assert.equal(waiting.status, "running");
  assert.deepEqual([waiting.artifact, waiting.reviewRounds], [{ mode: "produce", id: candidate }, undefined]);
  // Other work continues; entering the waiting Step is where the missing configuration is reported.
  await missing.service.withGraph(async g => {
    const b = (await g.advance("run-snapshot-1")).steps.find(s => s.source?.actionId === "B" && s.status !== "done")!;
    await produce(g, "run-snapshot-1", b.id, "b");
    await assert.rejects(g.enter("run-snapshot-1", stepId), code("PERMISSION_DENIED"));
    await assert.rejects(g.report("run-snapshot-1", stepId, { text: JSON.stringify("other") }), code("STEP_NOT_RUNNING"), "the candidate is not replaced before its review");
  });
  // Once the target Project has a configuration, entering the Step opens the Round under it.
  target = cp;
  const entered = await missing.service.withGraph(async g => { await g.enter("run-snapshot-1", stepId); return g.snapshot("run-snapshot-1"); });
  const now = entered.steps.find(s => s.id === stepId)!;
  assert.equal(now.status, "awaiting_review");
  assert.equal(now.reviewRounds!.length, 1);
  assert.deepEqual(Object.keys(now.reviewRounds![0].reviewConfig.reviewers), ["alice"]);
  assert.ok(entered.reviews.some(r => r.roundId === now.reviewRounds![0].id && r.status === "pending"));
});

test("cut list errors: unknown, draft, already a dependency, two current versions of one task", async t => {
  const f = await source(t);
  const { runId, a1, a2, b } = await f.use(async g => {
    let snap = await g.start({ name: "errors", procedure: procedure([action("A", "START", ["approval"]), action("B", "A")]), controlPlane: cp, reviewConfiguration: reviewOn("A") });
    const first = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a-v1");
    snap = await vote(g, snap.run.id, first.step, "request_changes");
    const second = await produce(g, snap.run.id, first.step.id, "a-v2", "fixed");
    snap = await vote(g, snap.run.id, second.step, "approve");
    const out = await produce(g, snap.run.id, pendingOf(snap.steps, "B")[0].id, "b");
    return { runId: snap.run.id, a1: first.artifact.id, a2: second.artifact.id, b: out.artifact.id };
  });
  const src = await records(f.service, runId);
  const refuse = (cuts: SnapshotCut[], why: RegExp) => assert.throws(() => selectSnapshot(src, cuts, "full"), (e: { code?: string; message: string }) => e.code === "SNAPSHOT_CUT_INVALID" && why.test(e.message), why.source);
  refuse([{ artifactId: "artifact-missing", stage: "reviewed" }], /not in the source Run/);
  const draft = { ...src, artifacts: src.artifacts.map(a => a.id === b ? { ...a, status: "draft" as const } : a) };
  assert.throws(() => selectSnapshot(draft, [{ artifactId: b, stage: "reviewed" }], "full"), code("SNAPSHOT_CUT_INVALID"));
  refuse([{ artifactId: b, stage: "reviewed" }, { artifactId: a2, stage: "reviewed" }], /already a dependency/);
  refuse([{ artifactId: b, stage: "reviewed" }, { artifactId: a1, stage: "reviewed" }], /two current versions/);
  refuse([{ artifactId: a2, stage: "reviewed" }, { artifactId: a1, stage: "reviewed" }], /two current versions/);
});

test("a business-writing cut is allowed only at reviewed after acceptance", async t => {
  const f = await source(t);
  const { runId, accepted, changed } = await f.use(async g => {
    let snap = await g.start({ name: "business", procedure: procedure([action("A", "START", ["approval"])]), controlPlane: cp, reviewConfiguration: reviewOn("A") });
    const first = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a-v1");
    snap = await vote(g, snap.run.id, first.step, "request_changes");
    const second = await produce(g, snap.run.id, first.step.id, "a-v2", "fixed");
    await vote(g, snap.run.id, second.step, "approve");
    return { runId: snap.run.id, accepted: second.artifact.id, changed: first.artifact.id };
  });
  const src = await records(f.service, runId);
  const business = { ...src, artifacts: src.artifacts.map(a => ({ ...a, business: { destination: {} as never, valueJson: "\"a\"", sha256: "x" } })) };
  assert.equal(selectSnapshot(business, [{ artifactId: accepted, stage: "reviewed" }], "direct").plans[src.artifacts.find(a => a.id === accepted)!.stepId].kind, "accepted");
  for (const cut of [{ artifactId: accepted, stage: "submitted" as const }, { artifactId: changed, stage: "reviewed" as const }, { artifactId: changed, stage: "submitted" as const }])
    assert.throws(() => selectSnapshot(business, [cut], "direct"), code("SNAPSHOT_CUT_INVALID"), JSON.stringify(cut));
});

test("an accepted business-writing step keeps the receipt of its source write", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    const snap = await g.start({ name: "receipt", procedure: procedure([action("A"), action("B", "A")]) });
    return (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot.run.id;
  });
  const src = await records(f.service, runId);
  const a = doneOf(src.steps, "A")[0], receipt = { committedAt: "2026-11-29T00:00:00.000Z", revision: "r-7", artifactId: resultOf(a) };
  const business = { ...src, artifacts: src.artifacts.map(x => x.id === resultOf(a) ? { ...x, business: { destination: {} as never, valueJson: "\"a\"", sha256: "x" } } : x),
    steps: src.steps.map(s => s.id === a.id ? { ...s, businessReceipt: receipt } : s) };
  const { snap } = await snapshot(business, [{ artifactId: resultOf(a), stage: "reviewed" }], "direct");
  assert.deepEqual(doneOf(snap.steps, "A")[0].businessReceipt, receipt);
});

test("parallel steps keep their source completion order, so a later join consumes the same version", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "order", procedure: procedure([action("A"), action("B"), action("C", ["A", "B"])]) });
    // B is created after A but finishes first.
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "B")[0].id, "b")).snapshot;
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const [a, b] = [doneOf(src.steps, "A")[0], doneOf(src.steps, "B")[0]];
  assert.ok(b.completionSequence! < a.completionSequence!);
  const { snap } = await snapshot(src, [{ artifactId: resultOf(a), stage: "reviewed" }, { artifactId: resultOf(b), stage: "reviewed" }]);
  const [na, nb] = [doneOf(snap.steps, "A")[0], doneOf(snap.steps, "B")[0]];
  assert.ok(nb.completionSequence! < na.completionSequence!, "B still completes before A");
  const join = pendingOf(snap.steps, "C"), sourceJoin = pendingOf(src.steps, "C");
  assert.equal(join.length, 1);
  assert.deepEqual(join[0].inputs, sourceJoin[0].inputs);
});

test("full needs every earlier version; a source that lacks one (a direct snapshot) only supports direct", async t => {
  const f = await source(t);
  const { runId, a1, a2 } = await f.use(async g => {
    let snap = await g.start({ name: "ancestor", procedure: procedure([action("A", "START", ["approval"])]), controlPlane: cp, reviewConfiguration: reviewOn("A") });
    const first = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a-v1");
    snap = await vote(g, snap.run.id, first.step, "request_changes");
    const second = await produce(g, snap.run.id, first.step.id, "a-v2", "fixed");
    await vote(g, snap.run.id, second.step, "approve");
    return { runId: snap.run.id, a1: first.artifact.id, a2: second.artifact.id };
  });
  const src = await records(f.service, runId);
  const trimmed = { ...src, artifacts: src.artifacts.filter(a => a.id !== a1) };
  assert.throws(() => selectSnapshot(trimmed, [{ artifactId: a2, stage: "reviewed" }], "full"), (e: { code?: string; message: string }) => e.code === "SNAPSHOT_CUT_INVALID" && /direct/.test(e.message));
  const direct = selectSnapshot(trimmed, [{ artifactId: a2, stage: "reviewed" }], "direct");
  assert.equal(direct.artifacts.find(a => a.id === a2)?.revisedFrom, a1, "a dangling earlier-version reference is kept as it is");
});

test("without review, a submitted cut completes in its source order like a reviewed one", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "mixed stages", procedure: procedure([action("A"), action("B"), action("C", ["A", "B"])]) });
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "B")[0].id, "b")).snapshot;
    snap = (await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a")).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const [a, b] = [doneOf(src.steps, "A")[0], doneOf(src.steps, "B")[0]];
  // B finished first; it is cut at "submitted", A at "reviewed". Without review both mean accepted as submitted.
  const { snap } = await snapshot(src, [{ artifactId: resultOf(a), stage: "reviewed" }, { artifactId: resultOf(b), stage: "submitted" }]);
  const [na, nb] = [doneOf(snap.steps, "A")[0], doneOf(snap.steps, "B")[0]];
  assert.ok(nb.completionSequence! < na.completionSequence!, "B still completes before A");
});

test("a rewind is carried only with both its ends; the replacement's actual input is used", async t => {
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
  const direct = await snapshot(src, [{ artifactId: newA, stage: "reviewed" }], "direct");
  assert.ok(!direct.snap.artifacts.some(a => a.id === oldA));
  assert.equal(direct.snap.run.frames![0].graphFrame.rewinds?.length ?? 0, 0);
  assert.equal(pendingOf(direct.snap.steps, "B").length, 1);
  const full = await snapshot(src, [{ artifactId: newA, stage: "reviewed" }], "full");
  assert.ok(full.snap.artifacts.some(a => a.id === oldA), "the earlier version across the rewind is carried");
  const rewinds = full.snap.run.frames![0].graphFrame.rewinds!;
  assert.equal(rewinds.length, 1);
  assert.deepEqual(rewinds[0].affectedStepIds, [src.artifacts.find(a => a.id === oldA)!.stepId], "only carried Steps stay in the rewind");
  // The superseded instance's result is not delivered again: one B, fed by the replacement.
  const b = pendingOf(full.snap.steps, "B");
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].inputs?.A, [{ kind: "artifact", id: newA }]);
});

test("a cut taken before a rewind keeps the state at that point: the later rewind is not carried", async t => {
  const f = await source(t);
  const { runId, oldA, oldStep } = await f.use(async g => {
    let snap = await g.start({ name: "before rewind", procedure: procedure([action("A"), action("B", "A")]) });
    const a1 = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a-v1");
    snap = (await produce(g, snap.run.id, pendingOf(a1.snapshot.steps, "B")[0].id, "b-v1")).snapshot;
    const rewound = await g.rewind(snap.run.id, a1.step.id, "redo A");
    await produce(g, snap.run.id, rewound.replacementStepId, "a-v2");
    return { runId: snap.run.id, oldA: a1.artifact.id, oldStep: a1.step.id };
  });
  const src = await records(f.service, runId);
  const { snap } = await snapshot(src, [{ artifactId: oldA, stage: "reviewed" }], "full");
  assert.equal(snap.run.frames![0].graphFrame.rewinds?.length ?? 0, 0);
  assert.deepEqual(doneOf(snap.steps, "A").map(s => s.id), [oldStep], "the cut's instance is the effective A; the replacement is not carried");
  const b = pendingOf(snap.steps, "B");
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].inputs?.A, [{ kind: "artifact", id: oldA }]);
});

test("full carries an instance replaced while under review as the source left it", async t => {
  const f = await source(t);
  const { runId, oldStep, oldA, newA } = await f.use(async g => {
    const snap = await g.start({ name: "rewind in review", procedure: procedure([action("A", "START", ["approval"]), action("B", "A")]), controlPlane: cp, reviewConfiguration: reviewOn("A") });
    const a1 = await produce(g, snap.run.id, pendingOf(snap.steps, "A")[0].id, "a-v1");
    assert.equal(a1.step.status, "awaiting_review");
    const rewound = await g.rewind(snap.run.id, a1.step.id, "redo A");
    const a2 = await produce(g, snap.run.id, rewound.replacementStepId, "a-v2");
    await vote(g, snap.run.id, a2.step, "approve");
    return { runId: snap.run.id, oldStep: a1.step.id, oldA: a1.artifact.id, newA: a2.artifact.id };
  });
  const src = await records(f.service, runId);
  assert.equal(src.artifacts.find(a => a.id === newA)!.revisedFrom, oldA);
  const { snap } = await snapshot(src, [{ artifactId: newA, stage: "reviewed" }], "full");
  const old = snap.steps.find(s => s.id === oldStep)!;
  assert.equal(old.status, "awaiting_review", "kept as the source left it");
  assert.ok(snap.artifacts.some(a => a.id === oldA));
  assert.equal(snap.run.frames![0].graphFrame.rewinds?.length, 1, "the rewind keeps it out of scheduling");
  const b = pendingOf(snap.steps, "B");
  assert.equal(b.length, 1);
  assert.deepEqual(b[0].inputs?.A, [{ kind: "artifact", id: newA }]);
});

test("in a loop, an output a later one replaced in its join is not delivered again", async t => {
  const f = await source(t);
  // C loops through R until it says stop; S joins the last C with O, which finishes after the loop.
  const loop = procedure([action("P"), action("O", "P"), { ...action("C"), dependencies: [{ tag: "!dependency", from: "P" }, { tag: "!dependency", from: "R" }] } as GraphAction,
    { ...action("R"), dependencies: [{ tag: "!dependency", from: "C", when: "artifacts.C = \"again\"" }] } as GraphAction,
    { ...action("S"), dependencies: [{ tag: "!dependency", from: ["C", "O"], when: "artifacts.C = \"stop\"" }] } as GraphAction]);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "loop", procedure: loop });
    for (const [id, value] of [["P", "p"], ["C", "again"], ["R", "r"], ["C", "stop"], ["O", "o"], ["S", "s"]] as const)
      snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, value)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const s = doneOf(src.steps, "S")[0];
  const { snap } = await snapshot(src, [{ artifactId: resultOf(s), stage: "reviewed" }]);
  assert.deepEqual(snap.steps.filter(x => x.status !== "done").map(x => x.source?.actionId), []);
  assert.deepEqual(snap.run.frames![0].graphFrame.joins.filter(j => Object.keys(j.arrivals).length), [], "no join is left holding the first C");
});

test("triggers written without arrivals (older runtimes) are rebuilt from the recorded inputs", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    let snap = await g.start({ name: "older", procedure: procedure([action("A"), action("B", "A"), action("C", "B"), action("D", "C")]) });
    for (const id of ["A", "B", "C", "D"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, id)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const older = structuredClone(src);
  for (const trigger of older.run.frames![0].graphFrame.triggers) delete trigger.arrivals;
  const c = doneOf(src.steps, "C")[0];
  for (const input of [src, older]) {
    const { snap } = await snapshot(input, [{ artifactId: resultOf(c), stage: "reviewed" }]);
    assert.deepEqual(snap.steps.filter(x => x.status !== "done").map(x => x.source?.actionId), ["D"], "only the work after the cut is scheduled again");
  }
});

test("a collect on the dependency path keeps its membership; a member trigger without a Step is carried too", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    const conditional: GraphAction = { ...action("B", "X"), dependencies: [{ tag: "!dependency", from: "X", when: "false" } as GraphAction["dependencies"][number]] };
    const gather: GraphAction = { tag: "!action", id: "gather", description: "Gather", dependencies: [{ tag: "!dependency", from: "stop" }], collect: ["B", "A"] };
    let snap = await g.start({ name: "collect", procedure: procedure([action("X"), action("A", "X"), conditional, action("stop", "A"), gather, action("summary", "gather")]) });
    for (const id of ["X", "A", "stop", "summary"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, id)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const summary = doneOf(src.steps, "summary")[0];
  const { snap, plan } = await snapshot(src, [{ artifactId: resultOf(summary), stage: "reviewed" }], "direct");
  const gather = snap.steps.find(s => s.source?.actionId === "gather")!;
  assert.equal(gather.status, "done");
  assert.deepEqual(gather.artifact, src.steps.find(s => s.source?.actionId === "gather")!.artifact);
  assert.ok(plan.triggers.some(t => !t.stepId), "the false-condition member trigger is carried");
  assert.equal(snap.steps.filter(s => s.status !== "done").length, 0, "nothing is scheduled again");
});

test("an older-format collect source is the collect whose members match the recorded inputs, never a guess", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    const gather: GraphAction = { tag: "!action", id: "gather", description: "Gather", dependencies: [{ tag: "!dependency", from: "B" }], collect: ["A", "B"] };
    let snap = await g.start({ name: "older collect", procedure: procedure([action("A"), action("B", "A"), gather, action("summary", "gather")]) });
    for (const id of ["A", "B", "summary"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, id)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const older = structuredClone(src);
  for (const trigger of older.run.frames![0].graphFrame.triggers) delete trigger.arrivals;
  const real = older.steps.find(s => s.source?.actionId === "gather")!;
  const summary = doneOf(src.steps, "summary")[0];
  const cut = [{ artifactId: resultOf(summary), stage: "reviewed" as const }];
  // Another finished collect with other members, finished at the same moment and later in sequence.
  const other = { ...structuredClone(real), id: "step-other-collect", completionSequence: 99, artifact: { mode: "collect" as const, items: { A: [], B: [] } } };
  const plan = selectSnapshot({ ...older, steps: [...older.steps, other] }, cut, "direct");
  const arrival = plan.triggers.find(t => t.actionId === "summary")!.arrivals!.gather;
  assert.equal(arrival.kind === "collect" && arrival.stepId, real.id);
  // A collect with the same members cannot be told apart: refused, not guessed.
  const twin = { ...structuredClone(real), id: "step-twin-collect", completionSequence: 99 };
  assert.throws(() => selectSnapshot({ ...older, steps: [...older.steps, twin] }, cut, "direct"), code("SNAPSHOT_SOURCE_CORRUPT"));
  // ...but only when the snapshot needs that trigger: a cut that does not reach it is unaffected.
  const a = doneOf(src.steps, "A")[0];
  assert.equal(selectSnapshot({ ...older, steps: [...older.steps, twin] }, [{ artifactId: resultOf(a), stage: "reviewed" }], "direct").plans[a.id].kind, "accepted");
});

test("a single-source dependency fires once per output: an earlier output whose task is not carried is scheduled again", async t => {
  const f = await source(t);
  const loop = procedure([action("P"), { ...action("C"), dependencies: [{ tag: "!dependency", from: "P" }, { tag: "!dependency", from: "R" }] } as GraphAction,
    { ...action("R"), dependencies: [{ tag: "!dependency", from: "C", when: "artifacts.C = \"again\"" }] } as GraphAction, action("D", "C")]);
  const { runId, c1 } = await f.use(async g => {
    let snap = await g.start({ name: "single source", procedure: loop });
    let c1 = "";
    for (const [id, value] of [["P", "p"], ["C", "again"], ["D", "d1"], ["R", "r"], ["C", "stop"], ["D", "d2"]] as const) {
      const out = await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, value);
      if (id === "C" && !c1) c1 = out.artifact.id;
      snap = out.snapshot;
    }
    return { runId: snap.run.id, c1 };
  });
  const src = await records(f.service, runId);
  const d2 = doneOf(src.steps, "D").find(s => src.artifacts.find(a => a.id === resultOf(s))!.content!.payload.content === JSON.stringify("d2"))!;
  const { snap } = await snapshot(src, [{ artifactId: resultOf(d2), stage: "reviewed" }]);
  const d = pendingOf(snap.steps, "D");
  assert.equal(d.length, 1, "the D that consumed the first C is scheduled again");
  assert.deepEqual(d[0].inputs?.C, [{ kind: "artifact", id: c1 }]);
});

test("a collect member reached only through control keeps its producer's Artifact", async t => {
  const f = await source(t);
  const runId = await f.use(async g => {
    // B reads X but its condition is false; A starts on its own. gather collects A and B.
    const conditional: GraphAction = { ...action("B", "X"), dependencies: [{ tag: "!dependency", from: "X", when: "false" } as GraphAction["dependencies"][number]] };
    const gather: GraphAction = { tag: "!action", id: "gather", description: "Gather", dependencies: [{ tag: "!dependency", from: "stop" }], collect: ["B", "A"] };
    let snap = await g.start({ name: "control only", procedure: procedure([action("X"), action("A"), conditional, action("stop", "A"), gather, action("summary", "gather")]) });
    for (const id of ["X", "A", "stop", "summary"]) snap = (await produce(g, snap.run.id, pendingOf(snap.steps, id)[0].id, id)).snapshot;
    return snap.run.id;
  });
  const src = await records(f.service, runId);
  const summary = doneOf(src.steps, "summary")[0], x = doneOf(src.steps, "X")[0];
  for (const mode of ["direct", "full"] as const) {
    const { snap } = await snapshot(src, [{ artifactId: resultOf(summary), stage: "reviewed" }], mode);
    assert.ok(snap.artifacts.some(a => a.id === resultOf(x)), `${mode}: X's result is carried`);
    assert.equal(snap.steps.filter(s => s.status !== "done").length, 0, `${mode}: nothing is scheduled again`);
  }
});

test("Externals in the closure are carried; a body kept outside the Store is refused", async t => {
  const f = await source(t);
  const { runId, externalId, a } = await f.use(async g => {
    const snap = await g.start({ name: "external", procedure: procedure([action("A")]) });
    const external = await f.service.addExternal(snap.run.id, "user", { content: textContent("captured fact", "text/plain") });
    const step = pendingOf(snap.steps, "A")[0];
    await g.enter(snap.run.id, step.id);
    const out = await g.report(snap.run.id, step.id, { text: JSON.stringify("a"), dependencies: [{ kind: "external", id: external.id }] });
    return { runId: snap.run.id, externalId: external.id, a: out.artifact.id };
  });
  const src = await records(f.service, runId);
  const { snap } = await snapshot(src, [{ artifactId: a, stage: "reviewed" }]);
  assert.deepEqual(snap.externals.map(e => [e.id, e.content?.payload.content]), [[externalId, "captured fact"]]);
  const ref = { ...src, externals: src.externals.map(e => ({ id: e.id, runId: e.runId, source: e.source, capturedAt: e.capturedAt, contentRef: { storeId: "s", dataId: "d", sha256: "x" } })) };
  assert.throws(() => selectSnapshot(ref, [{ artifactId: a, stage: "reviewed" }], "full"), code("SNAPSHOT_CONTENT_REF_UNSUPPORTED"));
});

async function explorationSource(t: TestContext) {
  const f = await source(t);
  const run = await f.service.start("explore");
  const x = await f.service.report(run.id, { name: "notes", content: textContent("x") });
  const y = await f.service.report(run.id, { name: "draft", content: textContent("y"), dependencies: [{ kind: "artifact", id: x.artifact.id }] });
  await f.service.report(run.id, { name: "unrelated", content: textContent("z") });
  const evidence = await f.service.addExternal(run.id, "user", { content: textContent("review-only evidence", "text/plain") });
  const snap = await f.service.snapshot(run.id);
  const review = (id: string, status: Review["status"], materials: Array<{ kind: "artifact" | "external"; id: string }>) => ({
    id, artifactId: y.artifact.id, reviewer: { role: "reviewer", actorId: id }, status, comments: [], createdAt: "2026-11-01T00:00:00.000Z", endedAt: "2026-11-01T00:00:00.000Z",
    exploration: { runId: run.id, stepId: y.artifact.stepId, materials } }) as unknown as Review;
  const src: SourceRecords = { run: snap.run, steps: snap.steps, artifacts: snap.artifacts, externals: snap.externals, reviews: [review("review-1", "submitted", [{ kind: "external", id: evidence.id }])] };
  return { src, x: x.artifact.id, y: y.artifact.id, evidence: evidence.id, review };
}

test("a free exploration source carries the dependency closure and the cut's Reviews by stage", async t => {
  const { src, x, y, evidence } = await explorationSource(t);
  const reviewed = selectSnapshot(src, [{ artifactId: y, stage: "reviewed" }], "direct");
  assert.deepEqual(reviewed.artifacts.map(a => a.id).sort(), [x, y].sort());
  assert.deepEqual([reviewed.reviews.map(r => r.id), reviewed.externals.map(e => e.id)], [["review-1"], [evidence]]);
  const submitted = selectSnapshot(src, [{ artifactId: y, stage: "submitted" }], "direct");
  assert.deepEqual([submitted.reviews.length, submitted.externals.length], [0, 0]);
  const out = await replaySnapshot({ source: src, plan: reviewed, runId: "run-snapshot-x", name: "copy", createdAt: "2026-11-30T00:00:00.000Z", extra: { origin }, runtime });
  verifyReplay(reviewed, out);
  assert.ok(out.steps.every(s => s.runId === "run-snapshot-x"));
});

test("a free exploration snapshot keeps an unfinished Review on a carried upstream Artifact as cancelled history", async t => {
  const { src, x, y, review } = await explorationSource(t);
  const upstream = { ...review("review-up", "running", []), artifactId: x, endedAt: undefined } as unknown as Review;
  const withUpstream = { ...src, reviews: [...src.reviews, upstream] };
  const plan = selectSnapshot(withUpstream, [{ artifactId: y, stage: "reviewed" }], "direct");
  assert.deepEqual(plan.reviews.map(r => r.id).sort(), ["review-1", "review-up"]);
  const out = await replaySnapshot({ source: withUpstream, plan, runId: "run-snapshot-up", name: "copy", createdAt: "2026-11-30T00:00:00.000Z", extra: { origin }, runtime });
  const carried = out.reviews.find(r => r.id === "review-up")!;
  assert.deepEqual([carried.status, carried.endedAt], ["cancelled", upstream.createdAt]);
  assert.equal(out.reviews.find(r => r.id === "review-1")!.status, "submitted");
});

test("a free exploration cut at reviewed is refused while the cut Artifact's Review is unfinished", async t => {
  const { src, y, review } = await explorationSource(t);
  const open = { ...src, reviews: [review("review-2", "running", [])] };
  assert.throws(() => selectSnapshot(open, [{ artifactId: y, stage: "reviewed" }], "full"), code("SNAPSHOT_CUT_INVALID"));
});

test("a free exploration cut is refused when its Review cites material outside the dependency closure", async t => {
  const { src, y, review } = await explorationSource(t);
  const outside = { ...src, reviews: [review("review-3", "submitted", [{ kind: "artifact", id: "artifact-elsewhere" }])] };
  assert.throws(() => selectSnapshot(outside, [{ artifactId: y, stage: "reviewed" }], "full"), code("SNAPSHOT_CUT_INVALID"));
});
