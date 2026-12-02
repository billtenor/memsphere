import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProjectConfigFile } from "../src/project/model.js";
import { planBindingChange } from "../src/project/store-sets/ledger.js";

const CC = ["runs", "steps", "artifacts", "externals", "reviews"].map(n => `context_control/${n}`);
const base = (extra: Partial<ProjectConfigFile> = {}): ProjectConfigFile => ({ store: { type: "managed", branch: "master", published_revision: "r" }, storeSetsMigration: 1, ...extra }) as ProjectConfigFile;
const fs = (directory: string) => ({ model: "m.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory } }) as const;
const ccSet = (root: string) => ({ template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: `${root}/{{name}}` } },
  members: Object.fromEntries(CC.map(id => [id, { entity: id.split("/")[1].replace(/s$/, ""), name: id.split("/")[1] }])) });

async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "storeset-ledger-"));
  try { await fn(root); } finally { await rm(root, { recursive: true, force: true }); }
}

test("generations: create mints, credential edit keeps, recreate mints again", () => withRoot(async root => {
  const created = await planBindingChange(root, base(), base({ dataStores: { a: fs("a") } as never }), { writer: "data-store" });
  const first = created.config.storeBindings!.a.generation;
  const same = await planBindingChange(root, created.config, created.config, { writer: "settings" });
  assert.equal(same.config.storeBindings!.a.generation, first);
  assert.deepEqual(same.changedStoreIds, []);
  const removed = await planBindingChange(root, same.config, { ...same.config, dataStores: {} }, { writer: "data-store" });
  const recreated = await planBindingChange(root, removed.config, { ...removed.config, dataStores: { a: fs("a") } as never }, { writer: "data-store" });
  assert.notEqual(recreated.config.storeBindings!.a.generation, first);
}));

test("location edits of an existing Store are rejected", () => withRoot(async root => {
  const created = await planBindingChange(root, base(), base({ dataStores: { a: fs("a") } as never }), { writer: "data-store" });
  await assert.rejects(planBindingChange(root, created.config, { ...created.config, dataStores: { a: fs("b") } as never }, { writer: "settings" }), /STORE_BINDING_EDIT_FORBIDDEN|cannot be changed/);
}));

test("reserved context_control IDs cannot be added to dataStores", () => withRoot(async root => {
  await assert.rejects(planBindingChange(root, base(), base({ dataStores: { "context_control/runs": fs("x") } as never }), { writer: "data-store" }), /Reserved Store/);
}));

test("activating a set records history; switching requires authorization; partial relocation is rejected", () => withRoot(async root => {
  const a = await planBindingChange(root, base(), base({ storeSets: { a: ccSet("A") }, activeStoreSets: { a: { vars: {} } } }), { writer: "store-set", authorizedSources: new Set(["storeSet:a"]) });
  assert.equal(a.config.contextControlLocationHistory?.length, 1);
  const withB = { ...a.config, storeSets: { ...a.config.storeSets, b: ccSet("B") } };
  await assert.rejects(planBindingChange(root, a.config, { ...withB, activeStoreSets: { b: { vars: {} } } }, { writer: "store-set", authorizedSources: new Set(["storeSet:b"]) }), /without authorization/);
  const b = await planBindingChange(root, a.config, { ...withB, activeStoreSets: { b: { vars: {} } } }, { writer: "store-set", authorizedSources: new Set(["storeSet:a", "storeSet:b"]) });
  assert.equal(b.config.contextControlLocationHistory?.length, 2);
  for (const id of CC) assert.notEqual(b.config.storeBindings![id].generation, a.config.storeBindings![id].generation);
  // C reuses A's runs directory but moves steps: partial relocation against history.
  const c = ccSet("C"); (c.members["context_control/runs"] as Record<string, string>).name = "../A/runs";
  await assert.rejects(planBindingChange(root, b.config, { ...b.config, storeSets: { ...b.config.storeSets, c }, activeStoreSets: { c: { vars: {} } } }, { writer: "store-set", authorizedSources: new Set(["storeSet:b", "storeSet:c"]) }), /CONTEXT_CONTROL_PARTIAL_RELOCATION|overlap/);
  // Switching back to A as a whole group is allowed and appends nothing.
  const back = await planBindingChange(root, b.config, { ...b.config, activeStoreSets: { a: { vars: {} } } }, { writer: "store-set", authorizedSources: new Set(["storeSet:a", "storeSet:b"]) });
  assert.equal(back.config.contextControlLocationHistory?.length, 2);
}));

test("context_control must be complete from one set", () => withRoot(async root => {
  const partial = { template: ccSet("A").template, members: { "context_control/runs": { entity: "run", name: "runs" } } };
  await assert.rejects(planBindingChange(root, base(), base({ storeSets: { p: partial }, activeStoreSets: { p: { vars: {} } } }), { writer: "store-set", authorizedSources: new Set(["storeSet:p"]) }), /CONTEXT_CONTROL_INCOMPLETE|uncovered or provided completely/);
}));

test("business Stores cannot overlap historical context_control locations", () => withRoot(async root => {
  const a = await planBindingChange(root, base(), base({ storeSets: { a: ccSet("A") }, activeStoreSets: { a: { vars: {} } } }), { writer: "store-set", authorizedSources: new Set(["storeSet:a"]) });
  const off = await planBindingChange(root, a.config, { ...a.config, activeStoreSets: {} }, { writer: "store-set", authorizedSources: new Set(["storeSet:a"]) });
  const { validateHistoryPlacement } = await import("../src/project/store-sets/placement.js");
  await assert.rejects(planBindingChange(root, off.config, { ...off.config, dataStores: { biz: fs("A/steps") } as never }, { writer: "data-store", validatePlacements: validateHistoryPlacement }), /historical context_control/);
}));

test("compat adoption keeps legacy generations only when bindings are equivalent", () => withRoot(async root => {
  const legacy = base({ storeSetsMigration: undefined, dataStores: Object.fromEntries(CC.map((id, i) => [id, { ...fs(`data/context_control/${id.split("/")[1]}`), model: `memsphere/context_control/${id.split("/")[1].replace(/s$/, "")}.json`, registrationId: `0000000${i}-0000-4000-8000-000000000000` }])) as never });
  const next = { ...legacy, dataStores: {}, activeStoreSets: { "context_control-local": { vars: {} } } };
  const adopted = await planBindingChange(root, legacy, next, { writer: "compat", adoptLegacy: true, setMigrationMarker: true });
  assert.equal(adopted.config.storeBindings!["context_control/runs"].generation, "00000000-0000-4000-8000-000000000000");
  assert.equal(adopted.config.storeSetsMigration, 1);
  await assert.rejects(planBindingChange(root, legacy, next, { writer: "data-store", adoptLegacy: true, setMigrationMarker: true }), /without authorization/);
}));

test("every binding write replaces lastBindingOperation, unrelated writes do not", () => withRoot(async root => {
  const tos = (id: string) => ({ model: "m.json", kind: "value", factory: "memsphere/tos-json", config: { region: "r", endpoint: "e", bucket: "b", prefix: "p/", credentials: { source: "settings", id } } });
  const created = await planBindingChange(root, base(), base({ dataStores: { t: tos("x") } as never }), { writer: "data-store", operation: { kind: "activate", digest: "d1", request: { r: 1 }, receipt: {} } });
  const op1 = created.config.lastBindingOperation!.opId;
  const edited = await planBindingChange(root, created.config, { ...created.config, dataStores: { t: tos("y") } as never }, { writer: "settings" });
  assert.notEqual(edited.config.lastBindingOperation!.opId, op1);
  const back = await planBindingChange(root, edited.config, { ...edited.config, dataStores: { t: tos("x") } as never }, { writer: "settings" });
  assert.notEqual(back.config.lastBindingOperation!.digest, "d1");
  const unrelated = await planBindingChange(root, back.config, { ...back.config, modelsDirectory: "models2" }, { writer: "settings" });
  assert.equal(unrelated.config.lastBindingOperation!.opId, back.config.lastBindingOperation!.opId);
}));
