import assert from "node:assert/strict";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runStoreQuery } from "../src/context_control/run-store-query.js";
import { textContent } from "../src/context_control/types.js";
import type { ValueStore } from "../src/data/api/value-store.js";
import { openBusinessStore } from "../src/project/business-stores.js";
import { openContextControl, openContextControlArchive } from "../src/project/context-control.js";
import { archiveRunRecords, openRunArchive, restoreRunRecords } from "../src/project/run-archive.js";
import { migrateStoreSet, type StoreSetMigrationRequest } from "../src/project/store-sets/migrate.js";
import { createActivationDeps } from "../src/project/store-sets/runtime-deps.js";
import { objectSchema, snapshotTree } from "./helpers/business-data.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { activateArchive, changeStoreSet } from "./helpers/run-archive.js";
import { useTosService } from "./support/tos-sdk-service.js";

const LOCAL = "context_control_archive-local", TOS = "context_control_archive-tos";
const parameters = { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team", prefix: "archive/", credentials: { source: "env", accessKeyIdEnv: "MIGRATE_TOS_AK", accessKeySecretEnv: "MIGRATE_TOS_SK" } };
const migrate = (root: string, request: StoreSetMigrationRequest) => migrateStoreSet({}, root, request, createActivationDeps());
const totals = (result: { stores: Array<{ copied: number; existing: number; conflicts: number }> }) => result.stores.reduce((sum, s) => [sum[0] + s.copied, sum[1] + s.existing, sum[2] + s.conflicts], [0, 0, 0]);

async function archived(t: TestContext, count: number) {
  process.env.MIGRATE_TOS_AK = "fake-ak"; process.env.MIGRATE_TOS_SK = "fake-sk";
  const service = useTosService(t), f = await initializedContextFixture(t); await activateArchive(f.root);
  const current = (await openContextControl(f.root, true))!, ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const { id } = await current.start(`归档 ${i}`); await current.report(id, { name: "A", content: textContent("正文") }); await current.finish(id);
    await archiveRunRecords(await openRunArchive(f.root), id); ids.push(id);
  }
  const contents = async () => { const archive = (await openContextControlArchive(f.root))!; return Promise.all(ids.map(id => archive.snapshot(id))); };
  const order = async () => (await runStoreQuery((await openContextControlArchive(f.root))!.stores.run).byLastChange()).map(row => row.id);
  return { ...f, service, ids, contents, order };
}

test("archived Runs migrate from local to TOS, stay readable after the switch, and migrate back", { timeout: 100_000 }, async t => {
  const f = await archived(t, 3), before = await f.contents(), order = await f.order();
  const source = await snapshotTree(join(f.root, "data")), config = await stat(join(f.root, "config.json"));
  const first = await migrate(f.root, { from: LOCAL, to: TOS, parameters });
  assert.deepEqual([first.from, first.to, first.stores.map(s => s.storeId)], [LOCAL, TOS, ["artifacts", "externals", "reviews", "runs", "steps"].map(name => `context_control_archive/${name}`)]);
  assert.deepEqual(totals(first), [9, 0, 0]);
  assert.deepEqual(await snapshotTree(join(f.root, "data")), source, "the source is kept as it was");
  assert.equal((await stat(join(f.root, "config.json"))).mtimeMs, config.mtimeMs, "nothing is activated");
  assert.deepEqual(totals(await migrate(f.root, { from: LOCAL, to: TOS, parameters })), [0, 9, 0], "a repeated migration copies nothing again");
  await changeStoreSet(f.root, { kind: "activate", storeSetId: TOS, parameters, replace: [LOCAL] } as never);
  assert.deepEqual(await f.contents(), before);
  // Records are copied in batches, so the change times at the target only roughly keep the order.
  assert.deepEqual((await f.order()).sort(), order.sort());
  // The active side now is the source, with its saved parameters; the target still holds the earlier copies.
  await restoreRunRecords(await openRunArchive(f.root), f.ids[0]);
  assert.deepEqual(totals(await migrate(f.root, { from: TOS, to: LOCAL })), [0, 6, 0]);
});

test("an interrupted migration reports each Store and continues when run again", { timeout: 100_000 }, async t => {
  const f = await archived(t, 2), put = f.service.put.bind(f.service);
  let writes = 0;
  f.service.put = (async (...args: Parameters<typeof put>) => { if (++writes > 3) throw new Error("connection lost"); return put(...args); }) as typeof put;
  const error = await migrate(f.root, { from: LOCAL, to: TOS, parameters }).then(() => assert.fail("completed"), error => error);
  assert.equal(error.code, "STORE_SET_MIGRATE_INCOMPLETE"); assert.match(error.details.reason, /^context_control_archive\//);
  assert.deepEqual([error.details.stores.length, totals(error.details)], [5, [3, 0, 0]]);
  f.service.put = put;
  assert.deepEqual(totals(await migrate(f.root, { from: LOCAL, to: TOS, parameters })), [3, 3, 0]);
});

const member = (directory: string, extra = {}) => ({ factory: "memsphere/filesystem-json", model: "record.json", config: { directory }, ...extra });
const storeSet = (binding: unknown, ...ids: string[]) => ({ template: binding, members: Object.fromEntries(ids.map(id => [id, { name: id }])) });

test("any StoreSet of ValueStores migrates; different content at the target is kept and listed", { timeout: 60_000 }, async t => {
  const f = await initializedContextFixture(t, { "record.json": objectSchema });
  await changeStoreSet(f.root, { kind: "create", storeSetId: "near", definition: storeSet(member("data/near/{{name}}"), "books", "films") });
  await changeStoreSet(f.root, { kind: "create", storeSetId: "far", definition: storeSet(member("data/far/{{name}}"), "books", "films") });
  await changeStoreSet(f.root, { kind: "activate", storeSetId: "near" });
  const open = async (id: string) => (await openBusinessStore({}, f.root, id)).store as ValueStore;
  const books = await open("books"), films = await open("films");
  for (const [id, count] of [["a", 1], ["b", 2], ["gone", 3]] as const) await books.create({}, id, { name: id, count });
  await books.delete({}, "gone"); await films.create({}, "c", { name: "c", count: 3 });
  assert.deepEqual((await migrate(f.root, { from: "near", to: "far" })).stores, [{ storeId: "books", copied: 2, existing: 0, conflicts: 0 }, { storeId: "films", copied: 1, existing: 0, conflicts: 0 }]);
  await books.update({}, "a", { name: "a", count: 9 }); await books.create({}, "late", { name: "late", count: 4 });
  // After the switch the source is the inactive side.
  await changeStoreSet(f.root, { kind: "activate", storeSetId: "far", replace: ["near"] });
  const error = await migrate(f.root, { from: "near", to: "far" }).then(() => assert.fail("completed"), error => error);
  assert.equal(error.code, "STORE_SET_MIGRATE_INCOMPLETE");
  assert.deepEqual(error.details.stores, [{ storeId: "books", copied: 1, existing: 1, conflicts: 1, conflictIds: ["a"] }, { storeId: "films", copied: 0, existing: 1, conflicts: 0 }]);
  assert.deepEqual((await (await open("books")).get({}, "a"))!.value, { name: "a", count: 1 }, "the target's content is kept");
});

test("a migration that cannot be done is refused before anything is written", { timeout: 60_000 }, async t => {
  const f = await initializedContextFixture(t, { "record.json": objectSchema, "other.json": objectSchema });
  const define = (storeSetId: string, definition: unknown) => changeStoreSet(f.root, { kind: "create", storeSetId, definition });
  await define("base", storeSet(member("data/base/{{name}}"), "books"));
  await define("more", storeSet(member("data/more/{{name}}"), "books", "films"));
  await define("model", storeSet(member("data/model/{{name}}", { model: "other.json" }), "books"));
  await define("files", storeSet(member("data/files/{{name}}", { factory: "memsphere/filesystem" }), "books"));
  await define("inside", storeSet(member("data/base/{{name}}/inner"), "books"));
  await define("taken", storeSet(member("data/taken/{{name}}"), "books"));
  await define("place", storeSet(member("{{place}}/{{name}}"), "books"));
  await define("place2", storeSet(member("{{place}}/2/{{name}}"), "books"));
  await f.createStore("occupied", "record.json", "value", { directory: "data/taken" });
  await changeStoreSet(f.root, { kind: "activate", storeSetId: "base" });
  await ((await openBusinessStore({}, f.root, "books")).store as ValueStore).create({}, "a", { name: "a", count: 1 });
  const before = await snapshotTree(f.root);
  for (const [code, request] of [
    ["INVALID_ARGUMENT", { from: "base", to: "base" }], ["STORE_SET_NOT_FOUND", { from: "base", to: "missing" }],
    ["STORE_SET_MIGRATE_UNSUPPORTED", { from: "base", to: "more" }], ["STORE_SET_MIGRATE_UNSUPPORTED", { from: "base", to: "model" }], ["STORE_SET_MIGRATE_UNSUPPORTED", { from: "base", to: "files" }],
    ["STORE_PATH_CONFLICT", { from: "base", to: "inside" }], ["STORE_PATH_CONFLICT", { from: "base", to: "taken" }],
    ["STORE_SET_PARAMETERS_MISSING", { from: "base", to: "place" }], ["UNUSED_PARAMETER", { from: "base", to: "place", parameters: { place: "data/p", extra: "x" } }],
    ["INVALID_ARGUMENT", { from: "place", to: "place2", parameters: { place: "data/p" } }], ["STORE_NOT_FOUND", { from: "place", to: "base", parameters: { place: "data/nowhere" } }]
  ] as Array<[string, StoreSetMigrationRequest]>) await assert.rejects(migrate(f.root, request), { code }, JSON.stringify(request));
  assert.deepEqual(await snapshotTree(f.root), before);
});
