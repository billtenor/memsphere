import assert from "node:assert/strict";
import fs, { mkdtemp, readdir, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Config } from "../../../src/data/api/config.js";
import { FilesystemJsonValueStoreFactory } from "../../../src/data/extensions/filesystem-json-valuestore/index.js";
import { checkModelDefinition } from "../../../src/project/model-validation.js";
import { provideStorageRunQuery } from "../../../src/project/run-store-queries.js";
import { runStoreQueryContract } from "../../support/run-store-query-contract.js";

const model = async () => (await checkModelDefinition({}, { modelRef: "record.json", definition: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } })).runtime!;

async function local(t: TestContext) {
  const directory = await fs.realpath(await mkdtemp(join(tmpdir(), "memsphere-run-query-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = await new FilesystemJsonValueStoreFactory().createStore({}, "runs", await model(), new Config({ directory }));
  provideStorageRunQuery(store, directory);
  return { directory, store, touch: async (id: string, at: number) => { await utimes(join(directory, `${id}.json`), at / 1000, at / 1000); } };
}

// Order by file times, and removing directories other processes may use, differ between systems.
runStoreQueryContract("filesystem Store", local);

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
