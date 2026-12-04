import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { cp, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { businessFixture } from "./helpers/business-data.js";
import { openContextControl } from "../src/project/context-control.js";
import { createBusinessStore } from "../src/project/business-stores.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { ENTITIES, modelId, storeId } from "../src/context_control/model-assets.js";
import { createSnapshot, exportSnapshot, openSnapshot, snapshotContent, verifyPackage } from "../src/snapshot/service.js";
import type { StoreGroup } from "../src/snapshot/stores.js";
import { initialDigest } from "../src/snapshot/publish.js";
import type { Step } from "../src/context_control/types.js";

const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["snap"], defines: ["g"], actions: ["A", "B", "C"].map((id, i) => ({
  tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from: i ? ["A", "B"][i - 1] : "START" }],
  artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } } })) }) as GraphProcedureMemory;

const sourceGroup = Object.fromEntries(ENTITIES.map(e => [e, storeId(e)])) as StoreGroup;
const group = (prefix: string) => Object.fromEntries(ENTITIES.map(e => [e, `${prefix}/${e}`])) as StoreGroup;

async function registerGroup(root: string, prefix: string, directory: (entity: string) => string) {
  for (const entity of ENTITIES) await createBusinessStore({}, root, `${prefix}/${entity}`, { kind: "value", factory: "memsphere/filesystem-json", model: modelId(entity), config: { directory: directory(entity) } });
}

async function project(t: TestContext) {
  const f = await businessFixture(t, {});
  const service = (await openContextControl(f.root, true))!;
  return { root: f.root, service };
}

async function graphSource(t: TestContext) {
  const p = await project(t);
  const runId = await p.service.withGraph(async g => {
    let snap = await g.start({ name: "source", procedure });
    for (const id of ["A", "B"]) {
      const step = snap.steps.find(s => s.source?.actionId === id && s.status !== "done")!;
      await g.enter(snap.run.id, step.id); snap = (await g.report(snap.run.id, step.id, { text: JSON.stringify(`${id}-body`) })).snapshot;
    }
    return snap.run.id;
  });
  await registerGroup(p.root, "snap", e => `data/snap/${e}`);
  const steps = (await p.service.withGraph(g => g.snapshot(runId))).steps;
  const target = steps.find(s => s.source?.actionId === "C")!;
  return { ...p, runId, target, steps };
}

const base = (s: Awaited<ReturnType<typeof graphSource>>, extra: Partial<Parameters<typeof createSnapshot>[0]> = {}) => ({
  root: s.root, now: "2026-11-30T00:00:00.000Z", sourceStores: sourceGroup, targetStores: group("snap"), sourceRunId: s.runId,
  locator: { kind: "step", stepId: s.target.id, attempt: "first" }, tier: "full", requestId: "req-1", purpose: "eval-replay", ...extra
});

test("a snapshot is published to the target Stores and opens through its reference without the source", async t => {
  const s = await graphSource(t);
  const created = await createSnapshot(base(s));
  assert.equal(created.reused, false);
  const { run, claim } = await openSnapshot(s.root, created.ref);
  assert.equal(run.purpose, "eval-replay");
  assert.equal(run.origin?.snapshot?.sourceRunId, s.runId);
  assert.equal(claim.manifest.completeness.result, "complete");
  // The target is an ordinary Run: reopen the target Stores as a Run service and continue it.
  const steps = claim.records.steps as Step[];
  assert.equal(steps.find(x => x.id === s.target.id)?.status, "pending");
  assert.equal(steps.filter(x => x.status === "done").length, 2);
});

test("retrying the same request returns the same Run, and changed parameters conflict", async t => {
  const s = await graphSource(t);
  const first = await createSnapshot(base(s));
  const again = await createSnapshot(base(s));
  assert.equal(again.runId, first.runId); assert.equal(again.reused, true);
  await assert.rejects(createSnapshot(base(s, { tier: "structure" })), (e: { code?: string }) => e.code === "SNAPSHOT_REQUEST_CONFLICT");
  await assert.rejects(createSnapshot(base(s, { name: "renamed copy" })), (e: { code?: string }) => e.code === "SNAPSHOT_REQUEST_CONFLICT", "the effective name is part of the request");
  const other = await createSnapshot(base(s, { requestId: "req-2" }));
  assert.notEqual(other.runId, first.runId);
});

test("an interruption before the Run record leaves nothing visible, and the same request completes it", async t => {
  const s = await graphSource(t);
  await assert.rejects(createSnapshot(base(s, { beforePublish: async () => { throw Object.assign(new Error("crash"), { code: "INVALID_ARGUMENT" }); } })), /crash/);
  const stores = (await import("../src/snapshot/stores.js")).openStoreGroups;
  const { groups: [target] } = await stores(s.root, [group("snap")]);
  assert.equal((await target.stores.run.list({}, { limit: 10 })).items.length, 0, "no Run record is published");
  // The source moves on; the retry uses the claimed content, not the new source state.
  await s.service.withGraph(async g => { await g.enter(s.runId, s.target.id); await g.report(s.runId, s.target.id, { text: JSON.stringify("C-late") }); });
  const done = await createSnapshot(base(s));
  assert.equal(done.reused, false);
  const { claim } = await openSnapshot(s.root, done.ref);
  assert.equal(claim.records.steps.find(x => x.id === s.target.id)?.status, "pending");
});

test("the target cannot be the source storage, and missing or wrong Stores are named", async t => {
  const s = await graphSource(t);
  await assert.rejects(createSnapshot(base(s, { targetStores: sourceGroup })), (e: { code?: string }) => e.code === "SNAPSHOT_STORE_INVALID");
  await assert.rejects(createSnapshot(base(s, { targetStores: { ...group("snap"), review: "missing/review" } })), /review Store is not registered/);
  await assert.rejects(createSnapshot(base(s, { targetStores: { ...group("snap"), review: "snap/step" } })), /review Store snap\/step must be a ValueStore of memsphere\/context_control\/review.json/);
  await assert.rejects(createSnapshot(base(s, { sourceRunId: "run-missing" })), (e: { code?: string }) => e.code === "SNAPSHOT_SOURCE_NOT_FOUND");
});

test("another Project resolves the reference by storage identity, and reports unattached or mismatched Stores", async t => {
  const s = await graphSource(t);
  const created = await createSnapshot(base(s));
  const other = await project(t);
  await assert.rejects(openSnapshot(other.root, created.ref), (e: { code?: string }) => e.code === "SNAPSHOT_STORE_NOT_ATTACHED");
  await registerGroup(other.root, "elsewhere", e => join(s.root, "data/snap", e));
  const opened = await openSnapshot(other.root, created.ref);
  assert.equal(opened.run.id, created.runId);
  assert.equal(opened.group.ids.run, "elsewhere/run");
  const third = await project(t);
  await registerGroup(third.root, "snap", e => `data/other/${e}`);
  await assert.rejects(openSnapshot(third.root, created.ref), (e: { code?: string }) => e.code === "SNAPSHOT_STORE_IDENTITY_MISMATCH");
});

test("the initial package exports and verifies offline, and tampering is detected", async t => {
  const s = await graphSource(t);
  const created = await createSnapshot(base(s));
  const dir = await mkdtemp(join(tmpdir(), "memsphere-snapshot-export-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "pkg");
  const exported = await exportSnapshot(s.root, created.ref, out);
  assert.equal(exported.materialCount, 2);
  assert.equal((await verifyPackage(out)).initialDigest, created.claim.initialDigest);
  await assert.rejects(exportSnapshot(s.root, created.ref, out), /already exists/);
  const manifest = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
  await writeFile(join(out, manifest.bodies[0].path), "tampered");
  await assert.rejects(verifyPackage(out), /size or SHA-256 mismatch/);
});

test("offline verification derives the material index from the digested records and rejects incomplete or unknown packages", async t => {
  const s = await graphSource(t);
  const created = await createSnapshot(base(s));
  const dir = await mkdtemp(join(tmpdir(), "memsphere-snapshot-verify-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "pkg");
  await exportSnapshot(s.root, created.ref, out);
  assert.deepEqual((await readdir(out)).sort(), ["manifest.json", "materials"], "the staged manifest is renamed after verification");
  const variant = async (name: string, change: (manifest: Record<string, any>, root: string) => Promise<void>) => {
    const copy = join(dir, name); await cp(out, copy, { recursive: true });
    const path = join(copy, "manifest.json"), manifest = JSON.parse(await readFile(path, "utf8"));
    await change(manifest, copy); await writeFile(path, JSON.stringify(manifest));
    return copy;
  };
  // A body removed from both the index and the materials directory is still required by the records.
  const dropped = await variant("dropped", async (m, root) => { const [body] = m.bodies.splice(0, 1); await unlink(join(root, body.path)); });
  await assert.rejects(verifyPackage(dropped), (e: { code?: string; message: string }) => e.code === "SNAPSHOT_PACKAGE_INVALID" && /material entry missing/.test(e.message));
  // An index entry that no record body backs is rejected.
  const forged = await variant("forged", async m => { m.bodies.push({ ...m.bodies[0], id: "artifact-forged" }); });
  await assert.rejects(verifyPackage(forged), /no matching record body/);
  // Unknown states never fall back to a default.
  // The public Run ID must be the digested Run record's ID.
  const renamed = await variant("renamed", async m => { m.runId = "run-someone-else"; });
  await assert.rejects(verifyPackage(renamed), /runId does not match/);
  const malformed = await variant("malformed", async m => { m.records.artifacts[0].content = { payload: 7 }; });
  await assert.rejects(verifyPackage(malformed), (e: { code?: string }) => e.code === "SNAPSHOT_PACKAGE_INVALID");
  const unknown = await variant("unknown", async m => { m.state = "latest"; });
  await assert.rejects(verifyPackage(unknown), /Unknown package state/);
  await assert.rejects(verifyPackage(join(dir, "missing")), (e: { code?: string }) => e.code === "SNAPSHOT_PACKAGE_INVALID");
});

test("a TOS target group publishes, reopens and exports a snapshot, and a write whose result was lost is confirmed by reading it back", async t => {
  const { useTosService } = await import("./support/tos-sdk-service.js");
  const { TosRequestError } = await import("../src/data/extensions/tos-datastore/response.js");
  const transport = useTosService(t);
  for (const [name, value] of [["SNAPSHOT_TOS_TEST_AK", "fake-ak"], ["SNAPSHOT_TOS_TEST_SK", "fake-sk"]] as const) {
    const previous = process.env[name]; process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const s = await graphSource(t);
  for (const entity of ENTITIES) await createBusinessStore({}, s.root, `cloud/${entity}`, { kind: "value", factory: "memsphere/tos-json", model: modelId(entity), config: {
    region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "test-bucket", prefix: `snapshot/${entity}/`,
    credentials: { source: "env", accessKeyIdEnv: "SNAPSHOT_TOS_TEST_AK", accessKeySecretEnv: "SNAPSHOT_TOS_TEST_SK" } } });
  // The first Step write reaches TOS but its response is lost.
  const put = transport.put.bind(transport);
  let lost = false;
  transport.put = async (...args: Parameters<typeof put>) => {
    const result = await put(...args);
    if (!lost && String(args[1]).startsWith("snapshot/step/")) { lost = true; throw new TosRequestError("TOS_DEADLINE"); }
    return result;
  };
  const created = await createSnapshot(base(s, { targetStores: group("cloud") }));
  assert.ok(lost, "the lost response was exercised");
  assert.equal(created.reused, false);
  const opened = await openSnapshot(s.root, created.ref);
  assert.equal(opened.run.origin?.snapshot?.sourceRunId, s.runId);
  assert.equal((await createSnapshot(base(s, { targetStores: group("cloud") }))).reused, true);
  const dir = await mkdtemp(join(tmpdir(), "memsphere-snapshot-tos-")); t.after(() => rm(dir, { recursive: true, force: true }));
  await exportSnapshot(s.root, created.ref, join(dir, "pkg"));
  assert.equal((await verifyPackage(join(dir, "pkg"))).initialDigest, created.claim.initialDigest);
});

test("input group order survives the first publication, a retry after the claim and the initial export", async t => {
  const p = await project(t);
  const joined = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["order"], defines: ["g"], actions: [
    ...["Z", "A"].map(id => ({ tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from: "START" }],
      artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } } })),
    { tag: "!action", id: "C", description: "Join", dependencies: [{ tag: "!dependency", from: ["Z", "A"] }],
      artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } } }
  ] }) as GraphProcedureMemory;
  const { runId, target } = await p.service.withGraph(async g => {
    let snap = await g.start({ name: "order", procedure: joined });
    for (const id of ["Z", "A"]) {
      const step = snap.steps.find(s => s.source?.actionId === id && s.status !== "done")!;
      await g.enter(snap.run.id, step.id); snap = (await g.report(snap.run.id, step.id, { text: JSON.stringify(id) })).snapshot;
    }
    return { runId: snap.run.id, target: snap.steps.find(s => s.source?.actionId === "C")! };
  });
  assert.deepEqual(Object.keys(target.inputs ?? {}), ["Z", "A"], "fixture: the join delivers Z before A");
  await registerGroup(p.root, "snap", e => `data/snap/${e}`);
  const request = { root: p.root, now: "2026-11-30T00:00:00.000Z", sourceStores: sourceGroup, targetStores: group("snap"), sourceRunId: runId,
    locator: { kind: "step", stepId: target.id, attempt: "first" }, tier: "full", requestId: "order-1" };
  // The first attempt claims and writes children, then stops before the Run record; the retry finishes from the claim.
  await assert.rejects(createSnapshot({ ...request, beforePublish: async () => { throw Object.assign(new Error("stop"), { code: "INVALID_ARGUMENT" }); } }), /stop/);
  const created = await createSnapshot(request);
  const { content } = await snapshotContent(p.root, created.ref, "initial");
  assert.deepEqual(Object.keys(content.records.steps.find(s => s.id === target.id)!.inputs ?? {}), ["Z", "A"], "initial content keeps the order");
  const opened = await openSnapshot(p.root, created.ref);
  const stored = (await opened.group.stores.step.get({}, `${created.runId}/${target.id}`))!.value as Step;
  assert.deepEqual(Object.keys(stored.inputs ?? {}), ["Z", "A"], "the published Step keeps the order");
  // Order is part of the content: the same records with the groups reversed have another digest.
  const reversed = structuredClone(content);
  const c = reversed.records.steps.find(x => x.id === target.id)!;
  c.inputs = Object.fromEntries(Object.entries(c.inputs!).reverse());
  assert.notEqual(initialDigest(reversed), initialDigest(content));
});
