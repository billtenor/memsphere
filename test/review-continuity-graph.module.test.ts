import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { contextModuleFixture } from "./helpers/module-context.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory } from "../src/memory/ast.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import { createGraphRound } from "../src/context_control/graph-review.js";
import type { Run } from "../src/context_control/types.js";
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

test("run start freezes participant continuity: Run override, then Project default, then round", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "continuity", procedure, controlPlane: cp, reviewConfiguration: review({ codex: { contextContinuity: "run" } }) });
    assert.deepEqual(start.run.reviewConfig?.participants, { claude: { contextContinuity: "review" }, codex: { contextContinuity: "run" }, traex: { contextContinuity: "round" } });
    // The Project default stays out of the frozen control plane snapshot.
    assert.equal(Object.hasOwn((start.run.permissionConfig!.actors.claude as { agent: object }).agent, "contextContinuity"), false);
  });
});

test("run start rejects every invalid participant entry before any Run is written", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const error = await g.start({ name: "invalid", procedure, controlPlane: cp, reviewConfiguration: review({
      runner: { contextContinuity: "run" }, human: { contextContinuity: "run" }, missing: { contextContinuity: "run" },
      codex: { contextContinuity: "forever" as never }, traex: { contextContinuity: "review" }
    }) }).then(() => undefined, (cause: Error) => cause);
    assert.ok(error);
    for (const line of ["participants.runner: the Runner", "participants.human: Human Actor", "participants.missing: unknown Actor id", "participants.codex.context_continuity: expected one of", "participants.traex.context_continuity: CONTEXT_CONTINUITY_UNSUPPORTED"])
      assert.match(error.message, new RegExp(line.replace(/[.]/g, "\\.")));
    assert.deepEqual((await f.service.stores.run.list({}, { limit: 10 })).items, []);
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
    assert.equal(Object.hasOwn(round1.reviewConfig.reviewers.codex, "contextContinuity"), false);
    assert.equal(Object.hasOwn(round1.reviewConfig.reviewers.human, "contextContinuity"), false);

    const updated = await g.updateContinuity(runId, "codex", "run");
    assert.deepEqual(updated.participants, { claude: "review", codex: "run", traex: "unsupported" });
    assert.deepEqual(updated.rounds.map(r => r.participants), [{ claude: "review", codex: "round", traex: "unsupported" }]);
    // The same value again is a successful no-op.
    const before = (await g.records.require<Run>("run", runId, runId)).revision;
    await g.updateContinuity(runId, "codex", "run");
    assert.equal((await g.records.require<Run>("run", runId, runId)).revision, before);

    // The next round freezes the adjusted value; the open round keeps its own.
    const next = createGraphRound((await g.records.require<Run>("run", runId, runId)).value, procedure, A, "next")!;
    assert.equal(next.reviewConfig.reviewers.codex.contextContinuity, "run");
    assert.equal(next.reviewConfig.reviewers.claude.contextContinuity, "review");
    const stored = (await g.snapshot(runId)).steps[0].reviewRounds![0];
    assert.equal(Object.hasOwn(stored.reviewConfig.reviewers.codex, "contextContinuity"), false);
  });
});

test("updateContinuity accepts Agent participants only, rejects Traex continuity and writes nothing on failure", async t => {
  const f = await fixture(t);
  await f.use(async g => {
    const start = await g.start({ name: "update", procedure, controlPlane: cp, reviewConfiguration: review() });
    const runId = start.run.id;
    const revision = async () => (await g.records.require<Run>("run", runId, runId)).revision;
    const before = await revision();
    await assert.rejects(g.updateContinuity(runId, "traex", "run"), { code: "CONTEXT_CONTINUITY_UNSUPPORTED" });
    await assert.rejects(g.updateContinuity(runId, "human", "run"), { code: "NOT_FOUND" });
    await assert.rejects(g.updateContinuity(runId, "runner", "run"), { code: "NOT_FOUND" });
    await assert.rejects(g.updateContinuity(runId, "constructor", "run"), { code: "NOT_FOUND" });
    await assert.rejects(g.updateContinuity(runId, "claude", "forever" as never), { code: "INVALID_ARGUMENT" });
    assert.equal(await revision(), before);
    await g.updateContinuity(runId, "traex", "round");
    assert.equal(await revision(), before);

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
    assert.deepEqual(shown.participants, { claude: "round", codex: "round", traex: "unsupported" });
  });
});
