import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Config } from "../src/data/api/config.js";
import { FilesystemJsonValueStoreFactory } from "../src/data/extensions/filesystem-json-valuestore/index.js";
import { createPlainRuntime } from "../src/data/extensions/shared/reflection.js";
import { filesystemWorker } from "./helpers/filesystem-process.js";

async function fixture(t: TestContext) {
  const directory = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "memsphere-process-store-")));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const runtime = createPlainRuntime({ id: "test/record.json", root: { kind: "object", fields: [], field: () => undefined } });
  const store = await new FilesystemJsonValueStoreFactory().openExisting({}, "test/records", runtime, new Config({ directory }));
  return { directory, store };
}

test("delete/recreate across processes retains revision and rejects stale update and delete", { timeout: 15_000 }, async (t) => {
  const { directory, store } = await fixture(t);
  await store.create({}, "item", { initial: true });
  const deleted = await filesystemWorker(t, directory, { operation: "delete", expectedRevision: "1" });
  deleted.send("start"); assert.equal((await deleted.next("result")).value, true);
  const recreated = await filesystemWorker(t, directory, { operation: "create" });
  recreated.send("start"); assert.equal((await recreated.next("result")).value.revision, "2");
  for (const operation of ["update", "delete"]) {
    const stale = await filesystemWorker(t, directory, { operation, expectedRevision: "1" });
    stale.send("start"); assert.equal((await stale.next("result")).code, "REVISION_CONFLICT");
  }
  assert.equal((await store.get({}, "item"))?.revision, "2");
  assert.deepEqual(await store.list({}), { items: [{ id: "item" }] });
});
