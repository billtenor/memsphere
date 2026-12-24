import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { contextModuleFixture } from "./helpers/module-context.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory } from "../src/memory/ast.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import { createGraphRound, graphReviewId, projectGraphRound, roundSessionWaits } from "../src/context_control/graph-review.js";
import type { Review, Run, Step } from "../src/context_control/types.js";
import { ContextControl } from "../src/context_control/service.js";
import { contextRunDetailPayload } from "../src/context_control/view.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../src/memory/schema-model.js";
import { participantUsesDefault } from "../src/context_control/review-continuity.js";
import type { ReviewSessionSweepState } from "../src/context_control/runtime.js";
import type { ControlPlaneActor, ControlPlaneConfig, RunReviewConfiguration } from "../src/control-plane/index.js";

const A: GraphAction = { tag: "!action", id: "A", description: "Produce A", dependencies: [{ tag: "!dependency", from: "START" }],
  artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" }, review: ["approval"] } };
const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["continuity-graph"], defines: ["A graph"], actions: [A] }) as GraphProcedureMemory;

const agent = (providerType: string, contextContinuity?: "round" | "review" | "run"): ControlPlaneActor => ({
  kind: "agent", name: providerType, permissions: ["artifact.read", "decision.assess"],
  agent: { provider: providerType, providerType, command: providerType, args: [], env: {}, startupTimeoutMs: 1000, idleTimeoutMs: null, maxRuntimeMs: null, ...(contextContinuity ? { contextContinuity } : {}) }
});
const cp: ControlPlaneConfig = {
  runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, acpProviders: {},
  actors: { claude: agent("claude", "review"), codex: agent("codex"), traex: agent("traex"), human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } }
};
const review = (participants?: RunReviewConfiguration["participants"]): RunReviewConfiguration => ({
  reviews: { "continuity-graph#actions[A]": { policy: "artifact_acceptance.unanimous" } },
  slots: { "continuity-graph::approval": { actorIds: ["claude", "codex", "traex", "human"] } },
  ...(participants ? { participants } : {})
});

async function fixture(t: TestContext) {
  const f = await contextModuleFixture(t); const service = f.reopen();
  return { service, use: <T>(fn: (g: GraphRuntime) => Promise<T>) => service.withGraph(fn) };
}

test("a sealed Schema draft keeps the pending round private until the Step submission recovers", async t => {
  const f = await fixture(t);
  const schema = structuredClone(procedure);
  schema.actions[0].artifact!.model = { definedBy: MEMSPHERE_SCHEMA_MODEL,
    definition: `!schema\nsyntax: ${graphMemorySyntax}\ntype: object\nfields: [summary]\n` };
  await f.use(async g => {
    const start = await g.start({ name: "sealed", procedure: schema, reviewConfiguration: review(),
      controlPlane: { ...cp, runner: { permissions: [...cp.runner.permissions, "artifact.write"] } } });
    const id = start.run.id, step = start.steps[0].id;
    await g.enter(id, step);
    const draft = await g.enterSchema(id, step);
    const text = '{"summary":"done"}';
    await g.schemaWrite(id, step, "report", draft.position!, text);
    const store = f.service.stores.step;
    const update = store.update.bind(store);
    store.update = async (...args) => {
      if ((args[2] as Step).frames?.length) {
        store.update = update;
        throw Error("step interrupted");
      }
      return update(...args);
    };
    await assert.rejects(g.report(id, step, { text }), /step interrupted/);
    const pending = await g.snapshot(id);
    const round = pending.artifacts[0].writing!.submission!.frame.round!;
    assert.equal(round.reviewConfig.reviewers.traex.contextContinuityDefaulted, true);
    const body = JSON.stringify(await contextRunDetailPayload(pending));
    assert.equal(body.includes('"contextContinuityDefaulted"'), false);
    assert.equal(JSON.parse(body).context.graph.work[0].schemaWriting.phase, "submitting");
    assert.deepEqual(await g.snapshot(id), pending);
    assert.deepEqual((await g.advance(id)).steps[0].reviewRounds, [round]);
  });
});

test("run start freezes participant continuity: Run override, then the Project value; others use the default", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "continuity", procedure, controlPlane: cp, reviewConfiguration: review({ codex: { contextContinuity: "run" } }) });
    assert.deepEqual(start.run.reviewConfig?.participants, { claude: { contextContinuity: "review" }, codex: { contextContinuity: "run" } });
    // The Project default stays out of the frozen control plane snapshot.
    assert.equal(Object.hasOwn((start.run.permissionConfig!.actors.claude as { agent: object }).agent, "contextContinuity"), false);
  });
});

test("run start rejects every invalid participant entry before any Run is written", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const error = await g.start({ name: "invalid", procedure, controlPlane: cp, reviewConfiguration: review({
      runner: { contextContinuity: "run" }, human: { contextContinuity: "run" }, missing: { contextContinuity: "run" },
      codex: { contextContinuity: "forever" as never }, traex: { contextContinuity: "bad" as never }
    }) }).then(() => undefined, (cause: Error) => cause);
    assert.ok(error);
    for (const line of ["participants.runner: the Runner", "participants.human: Human Actor", "participants.missing: unknown Actor id", "participants.codex.context_continuity: expected one of", "participants.traex.context_continuity: expected one of"])
      assert.match(error.message, new RegExp(line.replace(/[.]/g, "\\.")));
    assert.equal((error as Error & { code?: string }).code, "INVALID_ARGUMENT");
    assert.deepEqual((await f.service.stores.run.list({}, { limit: 10 })).items, []);
  });
});

test("changing the binding keeps the current round's fallback eligibility and freezes the new source next round", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "source", procedure, controlPlane: cp, reviewConfiguration: review() });
    const id = start.run.id, stepId = start.steps[0].id;
    await g.enter(id, stepId);
    const round = (await g.report(id, stepId, { text: '"first"' })).step.reviewRounds![0];
    const changed = await g.updateContinuity(id, "traex", "run");
    assert.deepEqual(changed.defaultParticipants, ["codex"]);
    const facts = await g.reviewContinuityFacts(id, stepId, round.id, "traex", "retry");
    assert.deepEqual([facts.frozen, facts.current, facts.defaulted], ["review", "run", true]);
    assert.equal((await g.reviewContinuityFacts(id, stepId, round.id, "claude", "first")).defaulted, false);
    const next = createGraphRound((await g.snapshot(id)).run, procedure, A, "next")!.reviewConfig.reviewers.traex;
    assert.deepEqual([next.contextContinuity, next.contextContinuityDefaulted], ["run", false]);
  });
});

test("rounds freeze the participant value so an adjustment applies from the next round", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "rounds", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    const first = await g.report(runId, stepId, { text: '"first"' });
    const round1 = first.step.reviewRounds![0];
    assert.equal(round1.reviewConfig.reviewers.claude.contextContinuity, "review");
    // codex sets nothing in the Project: a Provider that can resume sessions defaults to review.
    assert.equal(round1.reviewConfig.reviewers.codex.contextContinuity, "review");
    assert.equal(Object.hasOwn(round1.reviewConfig.reviewers.human, "contextContinuity"), false);

    const updated = await g.updateContinuity(runId, "codex", "run");
    assert.deepEqual(updated.participants, { claude: "review", codex: "run", traex: "review" });
    assert.deepEqual(updated.rounds.map(r => r.participants), [{ claude: "review", codex: "review", traex: "review" }]);
    // The same value again is a successful no-op.
    const before = (await g.records.require<Run>("run", runId, runId)).revision;
    await g.updateContinuity(runId, "codex", "run");
    assert.equal((await g.records.require<Run>("run", runId, runId)).revision, before);

    // The next round freezes the adjusted value; the open round keeps its own.
    const next = createGraphRound((await g.records.require<Run>("run", runId, runId)).value, procedure, A, "next")!;
    assert.equal(next.reviewConfig.reviewers.codex.contextContinuity, "run");
    assert.equal(next.reviewConfig.reviewers.claude.contextContinuity, "review");
    const stored = (await g.snapshot(runId)).steps[0].reviewRounds![0];
    assert.equal(stored.reviewConfig.reviewers.codex.contextContinuity, "review");
  });
});

test("updateContinuity accepts Agent participants only and writes nothing on failure", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "update", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id;
    const revision = async () => (await g.records.require<Run>("run", runId, runId)).revision;
    const before = await revision();
    await assert.rejects(g.updateContinuity(runId, "traex", "bad" as never), { code: "INVALID_ARGUMENT" });
    await assert.rejects(g.updateContinuity(runId, "human", "run"), { code: "NOT_FOUND" });
    await assert.rejects(g.updateContinuity(runId, "runner", "run"), { code: "NOT_FOUND" });
    await assert.rejects(g.updateContinuity(runId, "constructor", "run"), { code: "NOT_FOUND" });
    await assert.rejects(g.updateContinuity(runId, "claude", "forever" as never), { code: "INVALID_ARGUMENT" });
    assert.equal(await revision(), before);
    assert.equal((await g.updateContinuity(runId, "traex", "round")).participants.traex, "round");
    assert.notEqual(await revision(), before);

    await g.abandon(runId, "stop");
    await assert.rejects(g.updateContinuity(runId, "claude", "run"));
  });
});

test("Runs without participant records read as round everywhere", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "legacy", procedure, controlPlane: cp, reviewConfiguration: review() });
    const row = await g.records.require<Run>("run", start.run.id, start.run.id);
    const legacy = structuredClone(row.value); delete legacy.reviewConfig!.participants;
    await g.records.update("run", start.run.id, row, legacy);
    const shown = await g.bindingSnapshot(start.run.id);
    assert.deepEqual(shown.participants, { claude: "round", codex: "round", traex: "round" });
    // Adjusting one participant of such a Run keeps the others at round instead of the newer default.
    const adjusted = await g.updateContinuity(start.run.id, "claude", "run");
    assert.deepEqual(adjusted.participants, { claude: "run", codex: "round", traex: "round" });
  });
});

test("an adjustment to the default value is still explicit, so it no longer falls back", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "explicit", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id;
    const read = async () => (await g.records.require<Run>("run", runId, runId)).value;
    assert.equal(participantUsesDefault(await read(), "codex"), true);
    await g.updateContinuity(runId, "codex", "review");
    assert.equal(participantUsesDefault(await read(), "codex"), false);
    assert.deepEqual((await read()).reviewConfig?.participants?.codex, { contextContinuity: "review" });
  });
});

test("the local session clean-up runs after the Run changes, with the state read after the change", async t => {
  const f = await contextModuleFixture(t);
  const calls: Array<{ runId: string; state: ReviewSessionSweepState }> = [];
  const service = new ContextControl(f.stores, async () => { throw new Error("No external content fixture"); }, { now: f.clock.iso, workers: f.workers,
    reviewSessions: { sweep: async (runId, state) => { calls.push({ runId, state: await state() }); return []; } } });
  await service.withGraph(async g => {
    const start = await g.start({ name: "sweep", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    await g.report(runId, stepId, { text: '"first"' });
    await g.advance(runId);
    assert.deepEqual(calls.at(-1), { runId, state: { runRunning: true, openStepIds: [stepId], attemptEndedAt: {} } });
    await g.abandon(runId, "stop");
    assert.equal(calls.at(-1)!.state.runRunning, false);
  });
  // A failing clean-up never fails the Run operation that triggered it.
  const failing = new ContextControl(f.stores, async () => { throw new Error("unused"); }, { now: f.clock.iso, workers: f.workers,
    reviewSessions: { sweep: async () => { throw new Error("disk full"); } } });
  await failing.withGraph(async g => {
    const start = await g.start({ name: "failing", procedure, controlPlane: cp, reviewConfiguration: review() });
    await g.abandon(start.run.id, "stop");
  });
});

test("a queued Attempt shows the review holding its session only while it runs", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "queue", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    const round = (await g.report(runId, stepId, { text: '"first"' })).step.reviewRounds![0];
    const row = await g.records.require<Review>("review", runId, graphReviewId(round.id, "claude"));
    const waiting = structuredClone(row.value);
    waiting.status = "running";
    waiting.attempts![0] = { ...waiting.attempts![0], startedAt: "2026-01-01T00:00:01.000Z", sessionWait: { since: "2026-01-01T00:00:02.000Z", holder: { stepId: "other", roundId: "round-x" } } };
    const run = (await g.records.require<Run>("run", runId, runId)).value, step = (await g.records.require<Step>("step", runId, stepId)).value;
    const holder = { stepId: "other", reviewHandle: `graph-review-${runId}__other`, roundId: "round-x" };
    const projected = projectGraphRound(run, step, round, [waiting]);
    assert.deepEqual(projected.assignments.find(a => a.actorId === "claude")!.attempts![0].waitingForSession, { holder, since: "2026-01-01T00:00:02.000Z" });
    assert.deepEqual(roundSessionWaits(runId, [waiting]), [{ actorId: "claude", holder, since: "2026-01-01T00:00:02.000Z" }]);
    const ended = structuredClone(waiting);
    ended.attempts![0].completion = { kind: "cancelled", at: "2026-01-01T00:00:03.000Z" } as never;
    assert.equal(projectGraphRound(run, step, round, [ended]).assignments.find(a => a.actorId === "claude")!.attempts![0].waitingForSession, undefined);
    assert.equal(roundSessionWaits(runId, [ended]), undefined);
    // The holder is named on read from the Run's Steps (Artifact name, else Action description, and the round's
    // position); the stored wait keeps only its IDs, and a Step the Run does not have stays IDs only.
    const own = structuredClone(waiting);
    own.attempts![0].sessionWait!.holder = { stepId, roundId: round.id };
    await g.records.update("review", runId, row, own);
    const stored = (await g.records.require<Review>("review", runId, own.id)).value;
    assert.deepEqual(stored.attempts![0].sessionWait!.holder, { stepId, roundId: round.id });
    const names = g.sessionHolderNames(run, (await g.snapshot(runId)).steps);
    const named = { stepId, reviewHandle: `graph-review-${runId}__${stepId}`, roundId: round.id, stepName: "Result", roundNumber: 1 };
    assert.deepEqual(projectGraphRound(run, step, round, [stored], undefined, undefined, undefined, names).assignments.find(a => a.actorId === "claude")!.attempts![0].waitingForSession!.holder, named);
    assert.deepEqual(roundSessionWaits(runId, [stored], names)![0].holder, named);
    assert.deepEqual(roundSessionWaits(runId, [waiting], names)![0].holder, holder);
    // Without the Run's Steps the view keeps the IDs.
    assert.deepEqual(roundSessionWaits(runId, [stored])![0].holder, { stepId, reviewHandle: named.reviewHandle, roundId: round.id });
  });
});

test("a Reviewer reads only its own earlier rounds of the same review", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "earlier", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    const round1 = (await g.report(runId, stepId, { text: '"first"' })).step.reviewRounds![0];
    // A second round of the same review, as a revision would create it.
    const row = await g.records.require<Step>("step", runId, stepId);
    const round2 = { ...createGraphRound((await g.records.require<Run>("run", runId, runId)).value, procedure, A, round1.artifactId)!, id: "round-2" };
    await g.records.update("step", runId, row, { ...row.value, reviewRounds: [...row.value.reviewRounds!, round2] });

    const earlier = await g.ownEarlierRound(runId, stepId, round1.id, "claude", "round-2");
    assert.equal(earlier.roundId, round1.id);
    assert.equal(earlier.sequence, 1);
    assert.deepEqual(earlier.current, { sequence: 2, version: 1 });
    assert.deepEqual(earlier.comments, []);
    for (const denied of [
      () => g.ownEarlierRound(runId, stepId, "round-2", "claude", "round-2"),
      () => g.ownEarlierRound(runId, stepId, round1.id, "claude", round1.id),
      () => g.ownEarlierRound(runId, stepId, round1.id, "not-a-reviewer", "round-2"),
      () => g.ownEarlierRound(runId, stepId, "round-elsewhere", "claude", "round-2")
    ]) await assert.rejects(denied(), { code: "REVIEW_RESOURCE_DENIED" });
  });
});
