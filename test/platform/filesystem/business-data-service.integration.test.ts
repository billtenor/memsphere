import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { removeBusinessStore, getBusinessBinding, openBusinessStore } from "../../../src/project/business-stores.js";
import { writeData, readData, listData, exportData } from "../../../src/project/data-service.js";
import { businessFixture, snapshotTree } from "../../helpers/business-data.js";
import { filesystemWorker } from "../../helpers/filesystem-process.js";

test("both filesystem Store kinds retain data in explicitly configured absolute directories outside the Project", async (t) => {
  const { root, directory, createStore } = await businessFixture(t);
  for (const kind of ["value", "data"] as const) {
    const storeId = `external-${kind}`; const external = join(directory, "outside", kind);
    const config = { directory: external }; const id = kind === "value" ? "item" : "item.json";
    const value = { name: storeId, count: 1 };
    assert.equal((await createStore(storeId, "record.json", kind, config)).directory, external);
    await writeData({}, root, storeId, id, "create", { kind: "value", value });
    const reopened = await openBusinessStore({}, root, storeId);
    assert.equal(reopened.directory, external); assert.equal(reopened.binding.config.directory, external);
    assert.deepEqual((await readData({}, root, storeId, id)).value, value);
    assert.equal((await fs.stat(join(external, "item.json"))).isFile(), true);
    const dataBefore = await snapshotTree(external);
    const removed = await removeBusinessStore({}, root, storeId);
    assert.equal(removed.dataRetained, true); assert.equal(removed.directory, external);
    await assert.rejects(openBusinessStore({}, root, storeId), { code: "STORE_NOT_FOUND" });
    assert.deepEqual(await snapshotTree(external), dataBefore);
    await createStore(storeId, "record.json", kind, config);
    assert.deepEqual((await readData({}, root, storeId, id)).value, value);
    assert.deepEqual(await snapshotTree(external), dataBefore);
  }
});

test("parent-relative Store paths resolve from the Registry Project root and cannot alias an existing absolute binding", async (t) => {
  const { root, directory, createStore } = await businessFixture(t);
  for (const kind of ["value", "data"] as const) {
    const storeId = `absolute-${kind}`; const relativeId = `relative-${kind}`;
    const external = join(directory, "outside", kind); const relativeConfig = { directory: `../outside/${kind}` };
    await createStore(storeId, "record.json", kind, { directory: external });
    const before = await snapshotTree(directory);
    await assert.rejects(createStore(relativeId, "record.json", kind, relativeConfig, true), { code: "STORE_PATH_CONFLICT" });
    assert.deepEqual(await snapshotTree(directory), before);
    await removeBusinessStore({}, root, storeId);
    assert.equal((await createStore(relativeId, "record.json", kind, relativeConfig)).directory, external);
    const id = kind === "value" ? "item" : "item.json"; const value = { name: relativeId, count: 2 };
    await writeData({}, root, relativeId, id, "create", { kind: "value", value });
    assert.equal((await getBusinessBinding(root, relativeId)).directory, external);
    assert.deepEqual((await readData({}, root, relativeId, id)).value, value);
    assert.equal((await fs.stat(join(external, "item.json"))).isFile(), true);
  }
});

test("Store directories resolve at Project root and aliases/overlap/system Store IDs are rejected", async (t) => {
  const { root, directory, createStore } = await businessFixture(t); await createStore();
  assert.equal((await getBusinessBinding(root, "records")).directory, join(root, "data/records"));
  for (const path of ["data/records", "data/records/nested", "data", "models/registrations/system", "memory", "runs", "archives", ".runtime", "backups/model-registration"]) {
    await assert.rejects(createStore("conflict", "record.json", "value", { directory: path }, true), { code: "STORE_PATH_CONFLICT" }, path);
  }
  const alias = join(directory, "alias"); await fs.symlink(join(root, "data/records"), alias, "junction");
  await assert.rejects(createStore("alias", "record.json", "value", { directory: alias }, true), { code: "STORE_PATH_CONFLICT" });
  for (const id of ["models/system/raw", "memsphere/model-registrations", "memsphere/run/artifact/current"]) await assert.rejects(createStore(id), { code: "SYSTEM_STORE_FORBIDDEN" });
});

test("DataStore registration refuses unknown implementation metadata and symlink contents", async (t) => {
  const { root, directory, createStore } = await businessFixture(t);
  const unknown = join(root, "data/unknown"); await fs.mkdir(unknown, { recursive: true });
  await fs.writeFile(join(unknown, ".memsphere-foreign-metadata"), "must retain");
  await assert.rejects(createStore("unknown", "record.json", "data", { directory: unknown }, true), { code: "STORE_INCOMPATIBLE" });
  const linked = join(root, "data/linked"); await fs.mkdir(linked);
  const foreign = join(directory, "outside"); await fs.mkdir(foreign);
  await fs.symlink(foreign, join(linked, "link"), "junction");
  await assert.rejects(createStore("linked", "record.json", "data", { directory: linked }, true), { code: "STORE_INCOMPATIBLE" });
  assert.equal(await fs.readFile(join(unknown, ".memsphere-foreign-metadata"), "utf8"), "must retain");
});

test("business reads remain valid while a direct Factory has staged an atomic replacement", { timeout: 15_000 }, async (t) => {
  const { root, createStore } = await businessFixture(t); await createStore();
  const initial = { name: "original", count: 0 };
  await writeData({}, root, "records", "item", "create", { kind: "value", value: initial });
  const worker = await filesystemWorker(t, join(root, "data/records"), { operation: "update", expectedRevision: "1", pause: "before-publish", value: { name: "published", count: 1 } });
  worker.send("start"); await worker.next("paused");
  try {
    assert.deepEqual((await readData({}, root, "records", "item")).value, initial);
    assert.deepEqual(await listData({}, root, "records"), { items: [{ id: "item" }] });
  } finally { worker.send("continue"); }
  assert.equal((await worker.next("result")).ok, true);
  assert.deepEqual((await readData({}, root, "records", "item")).value, { name: "published", count: 1 });
});

test("streaming Payload export publishes only complete bytes and preserves existing targets", async t => {
  const { root, directory, createStore } = await businessFixture(t);
  await createStore("files", "record.json", "data");
  const parts = [Buffer.alloc(128 * 1024, 1), Buffer.alloc(128 * 1024, 2)];
  await writeData({}, root, "files", "item.json", "create", { kind: "payload-stream", contentType: "application/json", content: { stream: () => new ReadableStream<Uint8Array>({ start(output) { for (const part of parts) output.enqueue(part); output.close(); } }) } });
  const target = join(directory, "streamed.json");
  const receipt = await exportData({}, root, "files", "item.json", "payload", target);
  assert.equal(receipt?.bytes, 256 * 1024);
  assert.deepEqual(await fs.readFile(target), Buffer.concat(parts));
  await assert.rejects(exportData({}, root, "files", "item.json", "payload", target), { code: "EEXIST" });
  assert.deepEqual(await fs.readFile(target), Buffer.concat(parts));
  assert.deepEqual((await fs.readdir(directory)).filter(name => name.startsWith(".memsphere-export-")), []);
});
