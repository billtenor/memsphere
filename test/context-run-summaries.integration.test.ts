import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { businessFixture } from "./helpers/business-data.js";
import { openContextControl } from "../src/project/context-control.js";
import { createContextRunReader } from "../src/project/context-run-summaries.js";
import { contextRunSummary } from "../src/context_control/view.js";
import { textContent } from "../src/context_control/types.js";
import { FilesystemJsonValueStoreFactory } from "../src/data/extensions/filesystem-json-valuestore/index.js";
import { readContextControlModels } from "../src/context_control/model-assets.js";
import { openNewContextControl, publishLegacyContextModel, switchContextControl } from "./helpers/context-control.js";

test("list summaries read only Run records, include all pages and reuse unchanged summary records while detecting updates", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const a = await service.start("first"), b = await service.start("second");
  await service.report(a.id, { name: "result", content: textContent("body") });
  const before = await service.stores.run.get({}, a.id);
  const opened: string[] = [], reads: string[] = [];
  const original = FilesystemJsonValueStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype, "openExisting", async function(this: FilesystemJsonValueStoreFactory, ...args: Parameters<typeof original>) {
    if (!args[1].startsWith("context_control/")) return original.apply(this, args);
    opened.push(args[1]);
    assert.equal(args[1], "context_control/runs", "basic lists must not open child Stores");
    const store = await original.apply(this, args);
    return new Proxy(store, { get(target, property, receiver) {
      if (property === "list") return (context: any, options: any) => target.list(context, { ...options, limit: 1 });
      if (property === "get") return (context: any, id: string) => { reads.push(id); return target.get(context, id); };
      if (["create", "update", "upsert", "delete"].includes(String(property))) return () => { throw Error("Unexpected summary write"); };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  });
  const read = createContextRunReader(f.root);
  assert.deepEqual(new Set((await read()).map(r => r.id)), new Set([a.id, b.id]));
  assert.deepEqual(opened, ["context_control/runs"]);
  const firstReads=reads.length;await read();assert.equal(reads.length,firstReads,"unchanged records must not be reread");
  const row = (await service.stores.run.get({}, b.id))!;
  await service.stores.run.update({}, b.id, { ...b, name: "renamed", status: "done", endedAt: new Date().toISOString() }, { expectedRevision: row.revision });
  const next = await read();
  assert.equal(next.find(r => r.id === b.id)!.name, "renamed");
  assert.equal(next.find(r => r.id === b.id)!.status, "done");
  assert.equal(opened.length, 1);
  assert.deepEqual(await service.stores.run.get({}, a.id), before);
  assert.ok(reads.every(id => id === a.id || id === b.id));
  const summary = contextRunSummary(next.find(r => r.id === a.id)!);
  for (const field of ["context", "contextRevision", "eventCount", "outputArtifactIds"]) assert.equal(Object.hasOwn(summary, field), false);
});

test("child corruption does not block the Run list or trigger production recovery", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const run = await service.start("damaged child");
  const artifact = (await service.report(run.id, { name: "result", content: textContent("body") })).artifact;
  const path = join(f.root, "data/context_control/artifacts", run.id, `${artifact.id}.json`);
  await writeFile(path, "not JSON");
  const before = await service.stores.run.get({}, run.id);
  assert.equal((await createContextRunReader(f.root)())[0].id, run.id);
  assert.equal(await readFile(path, "utf8"), "not JSON");
  assert.deepEqual(await service.stores.run.get({}, run.id), before);
  await assert.rejects(service.snapshot(run.id));
});

test("View can isolate a corrupt Run using only the Run Store while configuration errors remain fatal", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const healthy = await service.start("healthy"), other = await service.start("other"), broken = await service.start("broken");
  const before = await service.stores.run.get({}, healthy.id);
  await writeFile(join(f.root, "data/context_control/runs", `${broken.id}.json`), "broken JSON");
  const original = FilesystemJsonValueStoreFactory.prototype.openExisting;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype, "openExisting", async function(this: FilesystemJsonValueStoreFactory, ...args: Parameters<typeof original>) {
    if (args[1].startsWith("context_control/")) assert.equal(args[1], "context_control/runs");
    return original.apply(this, args);
  });
  const read = createContextRunReader(f.root, { isolateCorruptRecords: true }), rows = await read();
  assert.equal(rows.find(r => r.id === healthy.id)!.name, "healthy");
  assert.equal(rows.find(r => r.id === other.id)!.name, "other");
  const unavailable = rows.find(r => r.id === broken.id)!;
  assert.equal(unavailable.unavailable, true); assert.ok(unavailable.error);
  assert.equal(contextRunSummary(unavailable).readOnly, true);
  assert.deepEqual(await service.stores.run.get({}, healthy.id), before);
  await switchContextControl(f.root, undefined);
  assert.deepEqual(await read(), [], "no active StoreSet lists no Runs");
  const config = JSON.parse(await readFile(join(f.root, "config.json"), "utf8"));
  await writeFile(join(f.root, "config.json"), JSON.stringify({ ...config, activeStoreSets: { "context_control-local": { vars: {} } } }));
  await assert.rejects(read(), { code: "STORE_BINDING_LEDGER_INVALID" });
});

test("cached Run resources follow binding removal and replacement without a model-operation stamp change", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const old = await service.start("old location"), read = createContextRunReader(f.root);
  assert.equal((await read())[0].id, old.id);
  await switchContextControl(f.root, undefined);
  assert.deepEqual(await read(), []);
  for (const name of ["runs", "steps", "artifacts", "externals", "reviews"]) await mkdir(join(f.root, "data/rebound", name), { recursive: true });
  await switchContextControl(f.root, "rebound", { template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: "data/rebound/{{name}}" } }, members: Object.fromEntries(["run", "step", "artifact", "external", "review"].map(entity => [`context_control/${entity}s`, { entity, name: `${entity}s` }])) });
  assert.deepEqual(await read(), []);
  const fresh = (await openContextControl(f.root))!;
  const current = await fresh.start("new location");
  assert.deepEqual((await read()).map(r => r.id), [current.id]);
});

test("cached Run resources reject an incompatible model and recover after a controlled repair", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const run = await service.start("model revision"), read = createContextRunReader(f.root);
  await read();
  // System models are read-only; an incompatible definition can only come from an earlier release's Project model layout.
  const source = readContextControlModels().find(asset => asset.entity === "run")!.source;
  const changed = JSON.parse(source); changed.description = "incompatible definition";
  await switchContextControl(f.root, undefined);
  await publishLegacyContextModel(f.root, "memsphere/context_control/run.json", JSON.stringify(changed));
  await switchContextControl(f.root, "context_control-local");
  await assert.rejects(read(), (error: { code?: string; message?: string }) => error.code === "MODEL_INCOMPATIBLE" && /project upgrade/.test(error.message ?? ""));
  await switchContextControl(f.root, undefined);
  await publishLegacyContextModel(f.root, "memsphere/context_control/run.json", source);
  await switchContextControl(f.root, "context_control-local");
  assert.equal((await read())[0].id, run.id);
});

for (const broken of ["identity", "invalid-status", "running-archived"] as const) {
  test(`a ${broken} Run record cannot be listed as valid`, async t => {
    const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root)), run = await service.start("invalid");
    const path = join(f.root, "data/context_control/runs", `${run.id}.json`);
    const row = JSON.parse(await readFile(path, "utf8"));
    if (broken === "identity") row.value.id = "other";
    if (broken === "invalid-status") row.value.status = "unknown";
    if (broken === "running-archived") row.value.archived = true;
    await writeFile(path, JSON.stringify(row));
    await assert.rejects(createContextRunReader(f.root));
  });
}

const rebound = (name: string) => ({ template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: `data/${name}/{{name}}` } }, members: Object.fromEntries(["run", "step", "artifact", "external", "review"].map(entity => [`context_control/${entity}s`, { entity, name: `${entity}s` }])) });

test("a summary request that spans a switch reads only the group it opened", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const olds = [await service.start("old one"), await service.start("old two")];
  // Pause the first request inside its record read, switch, let a second request open the new group, then resume.
  let release!: () => void; const paused = new Promise<void>(resolve => { release = resolve; });
  let reached!: () => void; const atGet = new Promise<void>(resolve => { reached = resolve; });
  const original = FilesystemJsonValueStoreFactory.prototype.openExisting;
  let first = true;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype, "openExisting", async function(this: FilesystemJsonValueStoreFactory, ...args: Parameters<typeof original>) {
    const store = await original.apply(this, args);
    if (args[1] !== "context_control/runs" || !first) return store;
    first = false;
    return new Proxy(store, { get(target, property, receiver) {
      if (property === "get") return async (context: any, id: string) => { reached(); await paused; return target.get(context, id); };
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  });
  const fresh = createContextRunReader(f.root);
  // A new reader opens through the mocked factory first, so it is the one that pauses.
  const pending = fresh();
  await atGet;
  for (const name of ["runs", "steps", "artifacts", "externals", "reviews"]) await mkdir(join(f.root, "data/second", name), { recursive: true });
  await switchContextControl(f.root, "second", rebound("second"));
  const next = (await openContextControl(f.root))!;
  const current = await next.start("new location");
  let during: ReturnType<typeof fresh>;
  try { during = fresh(); } finally { release(); }
  const [before, after] = await Promise.all([pending, during]);
  assert.deepEqual(before.map(r => [r.id, r.unavailable ?? false]).sort(), olds.map(r => [r.id, false]).sort(), "the paused request finishes on the old group");
  assert.deepEqual(after.map(r => r.id), [current.id]);
});

test("summary reads and Run opens refuse a context_control layout outside every registered location group", async t => {
  const f = await businessFixture(t, {}); await openNewContextControl(f.root);
  const read = createContextRunReader(f.root);
  await read();
  const config = JSON.parse(await readFile(join(f.root, "config.json"), "utf8"));
  config.contextControlLocationHistory = [{ locations: Object.fromEntries(["runs", "steps", "artifacts", "externals", "reviews"].map(n => [`context_control/${n}`, `fs:rel:elsewhere/${n}`])) }];
  await writeFile(join(f.root, "config.json"), JSON.stringify(config));
  await assert.rejects(read(), { code: "STORE_BINDING_LEDGER_INVALID" });
  await assert.rejects(openContextControl(f.root), { code: "STORE_BINDING_LEDGER_INVALID" });
});

test("an open ContextControl refreshes after model maintenance on the same Stores but refuses to follow a switch", async t => {
  const f = await businessFixture(t, {}), service = (await openNewContextControl(f.root));
  const before = await service.start("before maintenance");
  // A finished model maintenance leaves a new committed journal: that is what moves the model-operation stamp.
  const maintain = async () => { await mkdir(join(f.root, ".runtime"), { recursive: true }); await writeFile(join(f.root, ".runtime/model-operation.json"), JSON.stringify({ version: 1, operationId: randomUUID(), root: f.root, kind: "test", phase: "committed", changes: [], createdDirectories: [] })); };
  await maintain();
  assert.equal((await service.start("same group after maintenance")).name, "same group after maintenance");
  for (const name of ["runs", "steps", "artifacts", "externals", "reviews"]) await mkdir(join(f.root, "data/third", name), { recursive: true });
  await switchContextControl(f.root, "third", rebound("third"));
  await maintain();
  await assert.rejects(service.start("rerouted"), { code: "STORE_CHANGED" });
  const fresh = (await openContextControl(f.root))!;
  assert.deepEqual((await fresh.stores.run.list({}, {})).items, [], "nothing was written to the new group");
  assert.ok(await service.stores.run.get({}, before.id), "the old group keeps its records");
});

test("a switch that lands while an instance is opening cannot relabel it: a later refresh still refuses the new group", async t => {
  const f = await businessFixture(t, {}); await openNewContextControl(f.root);
  for (const name of ["runs", "steps", "artifacts", "externals", "reviews"]) await mkdir(join(f.root, "data/fourth", name), { recursive: true });
  const original = FilesystemJsonValueStoreFactory.prototype.openExisting;
  let switched = false;
  t.mock.method(FilesystemJsonValueStoreFactory.prototype, "openExisting", async function(this: FilesystemJsonValueStoreFactory, ...args: Parameters<typeof original>) {
    const store = await original.apply(this, args);
    // The old group is fully resolved; the switch commits before the instance is handed out.
    if (args[1] === "context_control/reviews" && !switched) { switched = true; await switchContextControl(f.root, "fourth", rebound("fourth")); }
    return store;
  });
  const service = (await openContextControl(f.root))!;
  assert.ok(switched);
  await mkdir(join(f.root, ".runtime"), { recursive: true });
  await writeFile(join(f.root, ".runtime/model-operation.json"), JSON.stringify({ version: 1, operationId: randomUUID(), root: f.root, kind: "test", phase: "committed", changes: [], createdDirectories: [] }));
  await assert.rejects(service.start("rerouted"), { code: "STORE_CHANGED" });
  const fresh = (await openContextControl(f.root))!;
  assert.deepEqual((await fresh.stores.run.list({}, {})).items, [], "nothing was written to the new group");
});
