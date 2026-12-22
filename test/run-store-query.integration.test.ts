import assert from "node:assert/strict";
import fs, { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runStoreQuery } from "../src/context_control/run-store-query.js";
import { Config } from "../src/data/api/config.js";
import { FilesystemJsonValueStoreFactory } from "../src/data/extensions/filesystem-json-valuestore/index.js";
import { TosJsonValueStoreFactory } from "../src/data/extensions/tos-json-valuestore/index.js";
import { checkModelDefinition } from "../src/project/model-validation.js";
import { provideStorageRunQuery } from "../src/project/run-store-queries.js";
import { runStoreQueryContract } from "./support/run-store-query-contract.js";
import { MemoryTosClient } from "./support/tos-object-client.js";

const model = async () => (await checkModelDefinition({}, { modelRef: "record.json", definition: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } })).runtime!;

async function local(t: TestContext) {
  const directory = await fs.realpath(await mkdtemp(join(tmpdir(), "memsphere-run-query-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await new FilesystemJsonValueStoreFactory().createStore({}, "runs", await model(), new Config({ directory }));
  provideStorageRunQuery(store, directory);
  return { directory, store, touch: async (id: string, at: number) => { await utimes(join(directory, `${id}.json`), at / 1000, at / 1000); } };
}

async function tos() {
  const client = new MemoryTosClient();
  const store = await new TosJsonValueStoreFactory(async () => ({ accessKeyId: "id", accessKeySecret: "secret" }), () => client)
    .createStore({}, "runs", await model(), new Config({ region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "bucket", prefix: "archive/runs/", credentials: { source: "env", accessKeyIdEnv: "CC_TOS_AK", accessKeySecretEnv: "CC_TOS_SK" } }));
  provideStorageRunQuery(store, undefined);
  return { client, store, touch: async (id: string, at: number) => { client.now = () => at; await store.upsert!({}, id, { name: id }); } };
}

runStoreQueryContract("filesystem Store", local);
runStoreQueryContract("TOS Store", tos);

test("reading one Run from TOS lists only its own prefix and probes no other record", async () => {
  const { client, store } = await tos();
  for (let run = 0; run < 20; run++) await store.create({}, `run-${run}/a`, { name: "a" });
  client.calls.length = 0;
  assert.deepEqual(await runStoreQuery(store).recordsOfRun("run-7"), ["run-7/a"]);
  assert.deepEqual(client.calls.map(call => call.method), ["LIST"]);
});

test("deleting a Run's last record removes its directory and the Run can be written again", async t => {
  const { directory, store } = await local(t);
  await store.create({}, "run-1/a", { name: "a" }); await store.create({}, "run-1/b", { name: "b" });
  await store.delete({}, "run-1/a");
  assert.ok((await readdir(directory)).includes("run-1"));
  await store.delete({}, "run-1/b");
  assert.ok(!(await readdir(directory)).includes("run-1"));
  assert.equal(await store.get({}, "run-1/b"), undefined);
  assert.equal((await store.create({}, "run-1/b", { name: "again" })).revision, "2");
});

test("a record created while the Run's last record is being deleted keeps its directory", async t => {
  const { directory, store } = await local(t);
  await store.create({}, "run-1/old", { name: "old" });
  // The creation starts between taking the deletion locks and removing the emptied directory.
  const unlink = fs.unlink.bind(fs); let creating: Promise<unknown> | undefined;
  t.mock.method(fs, "unlink", async (path: string) => {
    if (path === join(directory, "run-1", "old.json")) creating = store.create({}, "run-1/new", { name: "new" });
    return unlink(path);
  });
  await store.delete({}, "run-1/old");
  assert.ok(creating); await creating;
  assert.deepEqual((await store.get({}, "run-1/new"))?.value, { name: "new" });
});
