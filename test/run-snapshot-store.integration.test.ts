import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { cp, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { businessFixture } from "./helpers/business-data.js";
import { openNewContextControl } from "./helpers/context-control.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { createSnapshot } from "../src/snapshot/service.js";
import { openResolvedGroup, resolveStoreSetGroup } from "../src/snapshot/stores.js";
import { claimDigest } from "../src/snapshot/publish.js";
import { exportRun, verifyRunExport } from "../src/context_control/run-export.js";
import { textContent, type Run, type Step } from "../src/context_control/types.js";

const PROJECT = "test-project";
const artifact = { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } };
const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["snap"], defines: ["g"], actions: ["A", "B", "C"].map((id, i) => ({
  tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from: i ? ["A", "B"][i - 1] : "START" }], artifact })) }) as GraphProcedureMemory;

const CC = ["runs", "steps", "artifacts", "externals", "reviews"];
/** A StoreSet that provides the five Run Stores from one config template. */
const runStoreSet = (config: Record<string, unknown>, factory = "memsphere/filesystem-json") => ({
  template: { factory, model: "memsphere/context_control/{{entity}}.json", config },
  members: Object.fromEntries(CC.map(name => [`context_control/${name}`, { entity: name.replace(/s$/, ""), name }]))
});

/** Define a StoreSet in a Project without activating it. */
async function defineStoreSet(root: string, id: string, definition: unknown) {
  const path = join(root, "config.json");
  const config = JSON.parse(await readFile(path, "utf8"));
  config.storeSets = { ...(config.storeSets ?? {}), [id]: definition };
  await writeFile(path, JSON.stringify(config));
}

async function project(t: TestContext) {
  const f = await businessFixture(t, {});
  const service = await openNewContextControl(f.root);
  return { root: f.root, home: f.home, service };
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
  await defineStoreSet(p.root, "snap", runStoreSet({ directory: "data/snap/{{name}}" }));
  const steps = (await p.service.withGraph(g => g.snapshot(runId))).steps;
  const b = steps.find(s => s.source?.actionId === "B")!;
  const cut = { artifactId: b.artifact!.mode === "produce" ? b.artifact!.id : "", stage: "reviewed" };
  return { ...p, runId, cut, steps };
}

type Source = Awaited<ReturnType<typeof graphSource>>;
const base = (s: Source, extra: Partial<Parameters<typeof createSnapshot>[0]> = {}) => ({
  home: s.home, currentProject: PROJECT, now: "2026-11-30T00:00:00.000Z",
  from: { project: PROJECT }, to: { storeSet: "snap" }, sourceRunId: s.runId,
  at: [s.cut], mode: "full", requestId: "req-1", tags: ["eval"], ...extra
});
const openStoreSet = async (home: string, storeSet: string) => openResolvedGroup(await resolveStoreSetGroup({ project: PROJECT, storeSet }, { home, label: "Target" }), false);
const openTarget = (s: Source, storeSet = "snap") => openStoreSet(s.home, storeSet);

test("a snapshot is written to the target StoreSet as a new Run that records its source", async t => {
  const s = await graphSource(t);
  const created = await createSnapshot(base(s));
  assert.deepEqual([created.reused, created.project, created.storeSet], [false, PROJECT, "snap"]);
  assert.notEqual(created.runId, s.runId);
  const target = await openTarget(s);
  const run = (await target.stores.run.get({}, created.runId))!.value as Run;
  const { sourceStores, claimExternalId, claimDigest: digest, requestDigest, ...source } = run.origin!.snapshot!;
  assert.deepEqual(source, { sourceProject: PROJECT, sourceStoreSet: "context_control-local", sourceRunId: s.runId,
    at: JSON.stringify([s.cut]), mode: "full" });
  assert.equal(Object.keys(sourceStores).length, 5);
  assert.ok(Object.values(sourceStores).every(value => /^sha256:[0-9a-f]{64}$/.test(value)), "records name source storage by digest only");
  assert.ok(!JSON.stringify(run).includes(s.root), "records carry no host paths");
  assert.ok(claimExternalId && digest && requestDigest);
  assert.deepEqual(run.tags, ["eval"]);
  // The source Run is unchanged and the target holds no record of it.
  assert.equal(await target.stores.run.get({}, s.runId), undefined);
  assert.equal(((await s.service.findRun(s.runId)) as Run).tags, undefined);
});

test("retrying the same request returns the same Run, and changed parameters conflict", async t => {
  const s = await graphSource(t);
  const first = await createSnapshot(base(s));
  const again = await createSnapshot(base(s));
  assert.deepEqual([again.runId, again.reused], [first.runId, true]);
  await assert.rejects(createSnapshot(base(s, { mode: "direct" })), (e: { code?: string }) => e.code === "SNAPSHOT_REQUEST_CONFLICT");
  await assert.rejects(createSnapshot(base(s, { at: [{ ...s.cut, stage: "submitted" }] })), (e: { code?: string }) => e.code === "SNAPSHOT_REQUEST_CONFLICT", "the cut list is part of the request");
  await assert.rejects(createSnapshot(base(s, { requestId: "req-tier", mode: "no-review" })), (e: { code?: string }) => e.code === "INVALID_ARGUMENT", "only full and direct exist");
  await assert.rejects(createSnapshot(base(s, { name: "renamed copy" })), (e: { code?: string }) => e.code === "SNAPSHOT_REQUEST_CONFLICT", "the effective name is part of the request");
  const other = await createSnapshot(base(s, { requestId: "req-2" }));
  assert.notEqual(other.runId, first.runId);
});

test("an interruption before the Run record leaves nothing visible, and the same request completes it", async t => {
  const s = await graphSource(t);
  await assert.rejects(createSnapshot(base(s, { beforePublish: async () => { throw Object.assign(new Error("crash"), { code: "INVALID_ARGUMENT" }); } })), /crash/);
  const target = await openTarget(s);
  assert.deepEqual((await target.stores.run.list({})).items, []);
  // The source moves on and then its storage goes away; the retry publishes what the first attempt claimed without reading it.
  const c = s.steps.find(x => x.source?.actionId === "C")!;
  await s.service.withGraph(async g => { await g.enter(s.runId, c.id); await g.report(s.runId, c.id, { text: JSON.stringify("C-later") }); });
  await rm(join(s.root, "data", "context_control"), { recursive: true, force: true });
  const done = await createSnapshot(base(s));
  assert.equal(done.reused, false);
  const run = (await target.stores.run.get({}, done.runId))!.value as Run;
  assert.equal(run.origin?.snapshot?.mode, "full");
  const steps = done.claim.records.steps.filter(x => x.source?.actionId === "C");
  assert.equal(steps.length, 1);
  assert.equal(((await target.stores.step.get({}, `${done.runId}/${steps[0].id}`))!.value as Step).status, "pending", "the claimed state is published, not the source's later state");
});

test("a retry after an interruption publishes from the stored claim even when the source Run can no longer be read", async t => {
  const s = await graphSource(t);
  await assert.rejects(createSnapshot(base(s, { beforePublish: async () => { throw Object.assign(new Error("crash"), { code: "INVALID_ARGUMENT" }); } })), /crash/);
  const source = await openStoreSet(s.home, "context_control-local");
  assert.equal(await source.stores.run.delete({}, s.runId), true);
  assert.equal(await source.stores.run.get({}, s.runId), undefined, "the source Run is gone");
  const done = await createSnapshot(base(s));
  assert.equal(done.reused, false);
  const run = (await (await openTarget(s)).stores.run.get({}, done.runId))!.value as Run;
  assert.equal(run.origin?.snapshot?.sourceRunId, s.runId, "the claimed plan was published without reading the source");
});

test("the target cannot be the source storage, and unknown Projects or StoreSets are named", async t => {
  const s = await graphSource(t);
  await assert.rejects(createSnapshot(base(s, { to: {} })), (e: { code?: string }) => e.code === "SNAPSHOT_STORE_SET_INVALID", "the default target is the same active StoreSet as the source");
  await assert.rejects(createSnapshot(base(s, { to: { storeSet: "missing" } })), /StoreSet missing is not defined/);
  await assert.rejects(createSnapshot(base(s, { from: { project: "nowhere" } })), (e: { code?: string }) => e.code === "SNAPSHOT_PROJECT_NOT_FOUND");
  await assert.rejects(createSnapshot(base(s, { sourceRunId: "run-missing" })), (e: { code?: string }) => e.code === "SNAPSHOT_SOURCE_NOT_FOUND");
  await defineStoreSet(s.root, "needs-vars", runStoreSet({ directory: "{{place}}/{{name}}" }));
  await assert.rejects(createSnapshot(base(s, { to: { storeSet: "needs-vars" } })), /needs parameters \(place\)/);
  // A target nested inside the source storage overlaps it, even though the paths differ.
  await defineStoreSet(s.root, "nested", runStoreSet({ directory: "data/context_control/runs/{{name}}" }));
  await assert.rejects(createSnapshot(base(s, { to: { storeSet: "nested" } })), /overlaps the storage of the source/);
  assert.equal(await readdir(join(s.root, "data", "context_control", "runs")).then(names => names.includes("runs")), false, "nothing is created before the overlap check");
  // A target that activation would refuse (inside the Project's Memory) is refused before anything is written.
  await defineStoreSet(s.root, "in-memory", runStoreSet({ directory: "memory/{{name}}" }));
  await assert.rejects(createSnapshot(base(s, { to: { storeSet: "in-memory" } })), (e: { code?: string; message: string }) => e.code === "SNAPSHOT_STORE_SET_INVALID" && /cannot hold Run records/.test(e.message));
  assert.equal(await readdir(join(s.root, "memory")).then(names => names.includes("runs")), false);
});

test("a StoreSet configuration change after resolving is caught before anything is written", async t => {
  const s = await graphSource(t);
  const result = createSnapshot(base(s, { afterResolve: () => defineStoreSet(s.root, "late", runStoreSet({ directory: "data/late/{{name}}" })) }));
  await assert.rejects(result, (e: { code?: string; message: string }) => e.code === "SNAPSHOT_STORE_SET_CHANGED" && /nothing was written/.test(e.message));
  const target = await openTarget(s);
  for (const entity of ["run", "step", "artifact", "external", "review"] as const) assert.deepEqual((await target.stores[entity].list({}, { limit: 10 })).items, [], entity);
  // Once the configuration is stable, the same request completes.
  assert.equal((await createSnapshot(base(s))).reused, false);
});

test("any Run exports to a directory that verifies offline, and tampering is detected", async t => {
  const s = await graphSource(t);
  const created = await createSnapshot(base(s));
  const dir = await mkdtemp(join(tmpdir(), "memsphere-run-export-")); t.after(() => rm(dir, { recursive: true, force: true }));
  // A snapshot Run in its target StoreSet and the ordinary source Run export the same way.
  const target = await openTarget(s);
  const snapshotExport = await exportRun(target.stores, created.runId, join(dir, "snapshot"));
  assert.equal(snapshotExport.materialCount, 2);
  const manifest = JSON.parse(await readFile(join(dir, "snapshot", "manifest.json"), "utf8"));
  assert.ok(!manifest.records.externals.some((e: { id: string }) => e.id.startsWith("external-snapshot-claim")), "the internal claim is not part of the Run's content");
  assert.deepEqual((await readdir(join(dir, "snapshot"))).sort(), ["manifest.json", "materials"], "the staged manifest is renamed after verification");
  assert.equal((await verifyRunExport(join(dir, "snapshot"))).digest, snapshotExport.digest);
  await exportRun(s.service.stores, s.runId, join(dir, "source"));
  assert.equal((await verifyRunExport(join(dir, "source"))).runId, s.runId);
  await assert.rejects(exportRun(target.stores, created.runId, join(dir, "snapshot")), /already exists/);
  await writeFile(join(dir, "snapshot", manifest.bodies[0].path), "tampered");
  await assert.rejects(verifyRunExport(join(dir, "snapshot")), /size or SHA-256 mismatch/);
});

test("offline verification derives the material index from the records and rejects incomplete or altered exports", async t => {
  const s = await graphSource(t);
  const dir = await mkdtemp(join(tmpdir(), "memsphere-run-verify-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const out = join(dir, "pkg");
  await exportRun(s.service.stores, s.runId, out);
  const variant = async (name: string, change: (manifest: Record<string, any>, root: string) => Promise<void>) => {
    const copy = join(dir, name); await cp(out, copy, { recursive: true });
    const path = join(copy, "manifest.json"), manifest = JSON.parse(await readFile(path, "utf8"));
    await change(manifest, copy); await writeFile(path, JSON.stringify(manifest));
    return copy;
  };
  const dropped = await variant("dropped", async (m, root) => { const [body] = m.bodies.splice(0, 1); await unlink(join(root, body.path)); });
  await assert.rejects(verifyRunExport(dropped), (e: { code?: string; message: string }) => e.code === "RUN_EXPORT_INVALID" && /material entry missing/.test(e.message));
  const forged = await variant("forged", async m => { m.bodies.push({ ...m.bodies[0], id: "artifact-forged" }); });
  await assert.rejects(verifyRunExport(forged), /no matching record body/);
  const repeated = await variant("repeated", async m => { m.bodies.push(structuredClone(m.bodies[0])); });
  await assert.rejects(verifyRunExport(repeated), /repeats an entry/);
  const outside = await variant("outside", async m => { m.records.artifacts[0].contentRef = { ref: "elsewhere" }; });
  await assert.rejects(verifyRunExport(outside), /body kept outside the export/);
  const renamed = await variant("renamed", async m => { m.runId = "run-someone-else"; });
  await assert.rejects(verifyRunExport(renamed), /runId does not match/);
  const altered = await variant("altered", async m => { m.records.run.name = "changed"; });
  await assert.rejects(verifyRunExport(altered), /digest mismatch/);
  const malformed = await variant("malformed", async m => { m.records.artifacts[0].content = { payload: 7 }; });
  await assert.rejects(verifyRunExport(malformed), (e: { code?: string }) => e.code === "RUN_EXPORT_INVALID");
  await assert.rejects(verifyRunExport(join(dir, "missing")), (e: { code?: string }) => e.code === "RUN_EXPORT_INVALID");
});

test("a TOS target StoreSet receives a snapshot, and a write whose result was lost is confirmed by reading it back", async t => {
  const { useTosService } = await import("./support/tos-sdk-service.js");
  const { TosRequestError } = await import("../src/data/extensions/tos-datastore/response.js");
  const transport = useTosService(t);
  for (const [name, value] of [["SNAPSHOT_TOS_TEST_AK", "fake-ak"], ["SNAPSHOT_TOS_TEST_SK", "fake-sk"]] as const) {
    const previous = process.env[name]; process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const s = await graphSource(t);
  await defineStoreSet(s.root, "cloud", runStoreSet({ region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "test-bucket", prefix: "snapshot/{{name}}/",
    credentials: { source: "env", accessKeyIdEnv: "SNAPSHOT_TOS_TEST_AK", accessKeySecretEnv: "SNAPSHOT_TOS_TEST_SK" } }, "memsphere/tos-json"));
  // The first Step write reaches TOS but its response is lost.
  const put = transport.put.bind(transport);
  let lost = false;
  transport.put = async (...args: Parameters<typeof put>) => {
    const result = await put(...args);
    if (!lost && String(args[1]).startsWith("snapshot/steps/")) { lost = true; throw new TosRequestError("TOS_DEADLINE"); }
    return result;
  };
  const created = await createSnapshot(base(s, { to: { storeSet: "cloud" } }));
  assert.ok(lost, "the lost response was exercised");
  assert.equal(created.reused, false);
  const target = await openTarget(s, "cloud");
  assert.equal(((await target.stores.run.get({}, created.runId))!.value as Run).origin?.snapshot?.sourceRunId, s.runId);
  assert.equal((await createSnapshot(base(s, { to: { storeSet: "cloud" } }))).reused, true);
  const dir = await mkdtemp(join(tmpdir(), "memsphere-snapshot-tos-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const exported = await exportRun(target.stores, created.runId, join(dir, "pkg"));
  assert.equal((await verifyRunExport(join(dir, "pkg"))).digest, exported.digest);
});

test("input group order survives the first publication, a retry after the claim and an export", async t => {
  const p = await project(t);
  const joined = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["order"], defines: ["g"], actions: [
    ...["Z", "A"].map(id => ({ tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from: "START" }], artifact })),
    { tag: "!action", id: "C", description: "Join", dependencies: [{ tag: "!dependency", from: ["Z", "A"] }], artifact }
  ] }) as GraphProcedureMemory;
  const { runId, target } = await p.service.withGraph(async g => {
    let snap = await g.start({ name: "order", procedure: joined });
    for (const id of ["Z", "A", "C"]) {
      const step = snap.steps.find(s => s.source?.actionId === id && s.status !== "done")!;
      await g.enter(snap.run.id, step.id); snap = (await g.report(snap.run.id, step.id, { text: JSON.stringify(id) })).snapshot;
    }
    return { runId: snap.run.id, target: snap.steps.find(s => s.source?.actionId === "C")! };
  });
  assert.deepEqual(Object.keys(target.inputs ?? {}), ["Z", "A"], "fixture: the join delivers Z before A");
  await defineStoreSet(p.root, "snap", runStoreSet({ directory: "data/snap/{{name}}" }));
  const request = { home: p.home, currentProject: PROJECT, now: "2026-11-30T00:00:00.000Z", from: { project: PROJECT }, to: { storeSet: "snap" }, sourceRunId: runId,
    at: [{ artifactId: target.artifact!.mode === "produce" ? target.artifact!.id : "", stage: "reviewed" }], mode: "full", requestId: "order-1" };
  // The first attempt claims and writes children, then stops before the Run record; the retry finishes from the claim.
  await assert.rejects(createSnapshot({ ...request, beforePublish: async () => { throw Object.assign(new Error("stop"), { code: "INVALID_ARGUMENT" }); } }), /stop/);
  const created = await createSnapshot(request);
  assert.deepEqual(Object.keys(created.claim.records.steps.find(s => s.id === target.id)!.inputs ?? {}), ["Z", "A"], "the claim keeps the order");
  const group = await openStoreSet(p.home, "snap");
  const stored = (await group.stores.step.get({}, `${created.runId}/${target.id}`))!.value as Step;
  assert.deepEqual(Object.keys(stored.inputs ?? {}), ["Z", "A"], "the published Step keeps the order");
  const dir = await mkdtemp(join(tmpdir(), "memsphere-snapshot-order-")); t.after(() => rm(dir, { recursive: true, force: true }));
  await exportRun(group.stores, created.runId, join(dir, "pkg"));
  const exported = JSON.parse(await readFile(join(dir, "pkg", "manifest.json"), "utf8"));
  assert.deepEqual(Object.keys(exported.records.steps.find((x: Step) => x.id === target.id).inputs), ["Z", "A"], "the export keeps the order");
  // Order is part of the content: the same records with the groups reversed have another digest.
  const reversed = structuredClone(created.claim);
  const c = reversed.records.steps.find(x => x.id === target.id)!;
  c.inputs = Object.fromEntries(Object.entries(c.inputs!).reverse());
  assert.notEqual(claimDigest(reversed), claimDigest(created.claim));
});

test("source tags come along with the given tags once; more than 16 together is refused", async t => {
  const s = await graphSource(t);
  await s.service.setTags(s.runId, { add: ["eval", "source-only"] });
  const created = await createSnapshot(base(s, { tags: ["eval", "extra"] }));
  assert.deepEqual(created.claim.records.run.tags, ["eval", "source-only", "extra"]);
  const many = Array.from({ length: 15 }, (_, i) => `t${i}`);
  await assert.rejects(createSnapshot(base(s, { requestId: "req-many", tags: many })), (e: { code?: string; message: string }) => e.code === "INVALID_ARGUMENT" && /at most 16/.test(e.message));
});

test("a Run whose body is kept outside the Store is not exported", async t => {
  const s = await graphSource(t);
  const dir = await mkdtemp(join(tmpdir(), "memsphere-run-export-ref-")); t.after(() => rm(dir, { recursive: true, force: true }));
  await s.service.stores.external.create({}, `${s.runId}/external-ref`, { id: "external-ref", runId: s.runId, source: "user", capturedAt: "2026-11-30T00:00:00.000Z", contentRef: { storeId: "elsewhere", dataId: "x", sha256: "0".repeat(64) } });
  await assert.rejects(exportRun(s.service.stores, s.runId, join(dir, "pkg")), (e: { code?: string; message: string }) => e.code === "RUN_EXPORT_INVALID" && /contentRef/.test(e.message));
  assert.equal(await readdir(dir).then(names => names.length), 0, "nothing is written");
});

test("export and verification count one material per body entry, also when entries share a file", async t => {
  const p = await project(t);
  const run = await p.service.start("shared bodies");
  for (const name of ["first", "second"]) await p.service.report(run.id, { name, content: textContent("same body") });
  const dir = await mkdtemp(join(tmpdir(), "memsphere-run-export-shared-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const exported = await exportRun(p.service.stores, run.id, join(dir, "pkg"));
  assert.equal((await readdir(join(dir, "pkg", "materials"))).length, 1, "fixture: both bodies share one file");
  assert.deepEqual([exported.materialCount, (await verifyRunExport(join(dir, "pkg"))).materialCount], [2, 2]);
});
