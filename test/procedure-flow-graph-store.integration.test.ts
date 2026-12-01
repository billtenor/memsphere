// @integration-platform: native — uses the real project context, file Stores and native locks.
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { openContextControl } from "../src/project/context-control.js";
import { openBusinessStore } from "../src/project/business-stores.js";
import { convertFlowProcedureToGraph } from "../src/migration/procedure-flow-graph.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { parseMemoryYaml } from "../src/memory/yaml.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import type { ControlPlaneConfig, RunReviewConfiguration } from "../src/control-plane/index.js";

/**
 * A flow Artifact bound to a business ValueStore, converted and executed on a real project with file Stores.
 * Covers the Human-confirmed decisions: upsert only, default record ID <runId>--<stepId>, no model-identity check.
 */

function converted(artifact: string): GraphProcedureMemory {
  const result = convertFlowProcedureToGraph(`!procedure
syntax: memsphere-20261027-stable
names: [store-flow]
defines: [Write a business record]
flow:
  - !action
    action: Produce the record
    artifact: !artifact ${artifact}
`);
  assert.equal(result.status, "ready", JSON.stringify(result.issues));
  if (result.status !== "ready") throw new Error("not ready");
  assert.equal(result.syntax, "memsphere-20261118-stable");
  return parseMemoryEntity("procedures", parseMemoryYaml(result.outputText)) as GraphProcedureMemory;
}

async function project(t: TestContext, models: Record<string, unknown>, stores: [string, string][]) {
  const f = await initializedContextFixture(t, models);
  for (const [id, model] of stores) await f.createStore(id, model, "value");
  return { f, service: (await openContextControl(f.root))! };
}

async function records(root: string, storeId: string) {
  const { store } = await openBusinessStore({}, root, storeId);
  return (await store.list({}, {})).items;
}

const controlPlane: ControlPlaneConfig = { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, acpProviders: {}, actors: { human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } } };
const review: RunReviewConfiguration = { reviews: { "store-flow#actions[step_1]": { policy: "artifact_acceptance.unanimous" } }, slots: { "store-flow::qa": { actorIds: ["human"] } } };

test("a reviewed number record is written once, as a number, only after acceptance", async t => {
  const { f, service } = await project(t, { "count.json": { type: "number" } }, [["counts", "count.json"]]);
  const procedure = converted("{ name: count, type: number, store: counts, review: [qa] }");
  const start = await service.withGraph(g => g.start({ name: "count", procedure, controlPlane, reviewConfiguration: review }));
  const runId = start.run.id, stepId = start.steps[0].id;
  await service.withGraph(g => g.enter(runId, stepId));
  const first = await service.withGraph(g => g.report(runId, stepId, { text: "42" }));
  assert.deepEqual(await records(f.root, "counts"), [], "awaiting review");
  await service.withGraph(g => g.submitReview(runId, stepId, first.step.reviewRounds![0].id, "human", "request_changes", [{ body: "Recheck the count.", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() }], "Recheck the count"));
  assert.deepEqual(await records(f.root, "counts"), [], "changes requested");

  const second = await service.withGraph(g => g.report(runId, stepId, { text: "42", revisionSummary: "Rechecked" }));
  const round = second.step.reviewRounds!.at(-1)!.id;
  await service.withGraph(g => g.submitReview(runId, stepId, round, "runner", "approve"));
  assert.deepEqual(await records(f.root, "counts"), [], "Runner approved, Human pending");
  await service.withGraph(g => g.submitReview(runId, stepId, round, "human", "approve"));
  const done = await service.withGraph(async g => (await g.snapshot(runId)).steps.find(step => step.id === stepId)!);
  assert.equal(done.status, "done");
  const { store } = await openBusinessStore({}, f.root, "counts");
  const items = await records(f.root, "counts");
  assert.deepEqual(items.map(item => item.id), [`${runId}--${stepId}`]);
  const row = await store.get({}, `${runId}--${stepId}`);
  assert.ok(row);
  assert.strictEqual(row.value, 42);
  // The filesystem JSON ValueStore counts writes per record (public decimal revision): "1" proves exactly one write.
  assert.equal(row.revision, "1");
  assert.equal(done.businessReceipt?.revision, row.revision);
});

test("an explicit data_id replaces the existing record with a single new revision", async t => {
  const { f, service } = await project(t, { "count.json": { type: "number" } }, [["counts", "count.json"]]);
  const { store } = await openBusinessStore({}, f.root, "counts");
  const before = await store.create({}, "fixed", 1);
  const procedure = converted("{ name: count, type: number, store: counts }");
  const start = await service.withGraph(g => g.start({ name: "fixed", procedure }));
  await service.withGraph(g => g.enter(start.run.id, start.steps[0].id));
  const done = await service.withGraph(g => g.report(start.run.id, start.steps[0].id, { text: "7", writeOptions: { data_id: "fixed" } }));
  const row = await store.get({}, "fixed");
  assert.ok(row);
  assert.strictEqual(row.value, 7);
  // One upsert over the existing record advances its write counter by exactly one.
  assert.equal(Number(row.revision), Number(before.revision) + 1);
  assert.equal(done.step.businessReceipt?.revision, row.revision);
  assert.deepEqual((await records(f.root, "counts")).map(item => item.id), ["fixed"]);
});

test("a string record keeps plain text, and a boolean record accepts only JSON literals", async t => {
  const { f, service } = await project(t, { "label.json": { type: "string" }, "flag.json": { type: "boolean" } }, [["labels", "label.json"], ["flags", "flag.json"]]);
  const write = async (artifact: string, ...texts: string[]) => {
    const start = await service.withGraph(g => g.start({ name: "scalar", procedure: converted(artifact) }));
    const runId = start.run.id, stepId = start.steps[0].id;
    await service.withGraph(g => g.enter(runId, stepId));
    const outcomes: boolean[] = [];
    for (const text of texts) outcomes.push(await service.withGraph(g => g.report(runId, stepId, { text })).then(() => true, () => false));
    return { runId, stepId, outcomes };
  };
  const label = await write("{ name: label, store: labels }", "hello");
  assert.deepEqual(label.outcomes, [true]);
  const labelRow = await (await openBusinessStore({}, f.root, "labels")).store.get({}, `${label.runId}--${label.stepId}`);
  assert.ok(labelRow);
  assert.strictEqual(labelRow.value, "hello");

  const flag = await write("{ name: flag, type: boolean, store: flags }", "yes", "true");
  assert.deepEqual(flag.outcomes, [false, true]);
  const flagRow = await (await openBusinessStore({}, f.root, "flags")).store.get({}, `${flag.runId}--${flag.stepId}`);
  assert.ok(flagRow);
  assert.strictEqual(flagRow.value, true);
});

test("a root-type mismatch between the Artifact and the Store fails when the Run starts", async t => {
  const { service } = await project(t, { "label.json": { type: "string" } }, [["labels", "label.json"]]);
  await assert.rejects(service.withGraph(g => g.start({ name: "mismatch", procedure: converted("{ name: count, type: number, store: labels }") })), /STORE_MODEL_MISMATCH|type/);
});

test("graph does not check model identity: a same-type Store model with stricter rules starts and rejects bad values", async t => {
  const { f, service } = await project(t, { "big-count.json": { type: "number", minimum: 10 } }, [["counts", "big-count.json"]]);
  // The flow source asserted another model; the converter removed that assertion and reported it.
  const procedure = converted("{ name: count, type: number, store: counts, model: small-count.json }");
  const start = await service.withGraph(g => g.start({ name: "identity", procedure }));
  const runId = start.run.id, stepId = start.steps[0].id;
  await service.withGraph(g => g.enter(runId, stepId));
  await assert.rejects(service.withGraph(g => g.report(runId, stepId, { text: "5" })));
  assert.deepEqual(await records(f.root, "counts"), []);
  assert.equal((await service.snapshot(runId)).steps[0].status, "running");
  await service.withGraph(g => g.report(runId, stepId, { text: "15" }));
  assert.equal((await records(f.root, "counts")).length, 1);
});

test("the Store-bound array guidance works: convert with a typed item, add the Store back, and the record is written", async t => {
  const { f, service } = await project(t, { "rows.json": { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string" } } } } }, [["rows", "rows.json"]]);
  const blocked = convertFlowProcedureToGraph(`!procedure
syntax: memsphere-20261027-stable
names: [store-flow]
defines: [Write a business record]
flow:
  - !action { action: Rows, artifact: !artifact { name: rows, type: array, format: json, store: rows } }
`);
  assert.equal(blocked.status, "blocked");
  assert.deepEqual(blocked.issues.map(issue => issue.code), ["contract_unmappable"]);
  // The receipt itself must carry every step the user follows below.
  const guidance = blocked.issues[0].detail ?? "";
  for (const step of ["Remove store", "schema with item", "store: {store_id, operation: upsert}", "syntax: memsphere-20261118-stable"]) assert.ok(guidance.includes(step), step);
  // Step 1-2 of the guidance: remove store, add a schema with item, convert again.
  const fixed = convertFlowProcedureToGraph(`!procedure
syntax: memsphere-20261027-stable
names: [store-flow]
defines: [Write a business record]
flow:
  - !action
    action: Rows
    artifact: !artifact
      name: rows
      type: array
      format: json
      schema: !schema { type: array, item: !schema { type: object, fields: [name] } }
`);
  assert.equal(fixed.status, "ready", JSON.stringify(fixed.issues));
  if (fixed.status !== "ready") return;
  const graphProcedure = parseMemoryEntity("procedures", parseMemoryYaml(fixed.outputText)) as GraphProcedureMemory;
  // Step 3: add the Store binding back in the graph file under the Store syntax.
  const withStore = parseMemoryEntity("procedures", {
    ...graphProcedure, syntax: "memsphere-20261118-stable",
    actions: graphProcedure.actions.map(action => ({ ...action, artifact: { ...action.artifact!, store: { store_id: "rows", operation: "upsert" } } }))
  }) as GraphProcedureMemory;
  const start = await service.withGraph(g => g.start({ name: "rows", procedure: withStore }));
  await service.withGraph(g => g.enter(start.run.id, start.steps[0].id));
  await service.withGraph(g => g.report(start.run.id, start.steps[0].id, { text: '[{"name":"a"}]' }));
  const row = await (await openBusinessStore({}, f.root, "rows")).store.get({}, `${start.run.id}--${start.steps[0].id}`);
  assert.ok(row);
  assert.deepEqual(row.value, [{ name: "a" }]);
});
