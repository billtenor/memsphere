import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs/promises";
import { join } from "node:path";
import { businessFixture } from "./helpers/business-data.js";
import { createBusinessStore } from "../src/project/business-stores.js";
import { listData, readData, writeData } from "../src/project/data-service.js";
import { initializeProjectModelRegistrations, withModelRegistrationMaintenance } from "../src/project/model-registration.js";
import { projectConfigSchema } from "../src/project/model.js";

// A Project written before the rename keeps "value"/"data" in config.json until the system next writes it.
async function legacyProject(t: Parameters<typeof businessFixture>[0]) {
  const f = await businessFixture(t);
  await f.createStore("records", "record.json", "entity");
  await f.createStore("files", "record.json", "payload");
  await writeData({}, f.root, "records", "one", "create", { kind: "value", value: { name: "one", count: 1 } });
  const path = join(f.root, "config.json");
  const config = JSON.parse(await fs.readFile(path, "utf8"));
  config.dataStores.records.kind = "value";
  config.dataStores.files.kind = "data";
  await fs.writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
  return { ...f, path, legacyBytes: await fs.readFile(path) };
}

test("reading a legacy Project returns new kinds and leaves config.json byte for byte unchanged", async t => {
  const f = await legacyProject(t);
  assert.deepEqual(await listData({}, f.root, "records"), { items: [{ id: "one" }] });
  assert.deepEqual((await readData({}, f.root, "records", "one")).value, { name: "one", count: 1 });
  const parsed = projectConfigSchema.parse(JSON.parse(f.legacyBytes.toString("utf8")));
  assert.equal(parsed.dataStores!.records.kind, "entity");
  assert.equal(parsed.dataStores!.files.kind, "payload");
  assert.deepEqual(await fs.readFile(f.path), f.legacyBytes);
});

test("a normal configuration write serializes every binding with the new kinds and keeps other fields", async t => {
  const f = await legacyProject(t);
  const before = JSON.parse(f.legacyBytes.toString("utf8"));
  await createBusinessStore({}, f.root, "more", { model: "record.json", kind: "entity", factory: "memsphere/filesystem-json", config: { directory: "data/more" } });
  const after = JSON.parse(await fs.readFile(f.path, "utf8"));
  assert.equal(after.dataStores.records.kind, "entity");
  assert.equal(after.dataStores.files.kind, "payload");
  for (const id of ["records", "files"]) assert.deepEqual({ ...after.dataStores[id], kind: undefined }, { ...before.dataStores[id], kind: undefined });
  assert.deepEqual((await readData({}, f.root, "records", "one")).value, { name: "one", count: 1 });
});

test("model maintenance compares raw bytes: a legacy file is not a conflict, a changed file is", async t => {
  const f = await legacyProject(t);
  const input = (value: ReturnType<typeof projectConfigSchema.parse>) => ({ root: f.root, modelsDirectory: value.modelsDirectory, modelRegistration: value.modelRegistration });
  const value = projectConfigSchema.parse(JSON.parse(f.legacyBytes.toString("utf8")));
  await withModelRegistrationMaintenance(f.root, () =>
    initializeProjectModelRegistrations({}, input(value), { config: { path: f.path, value, rawBytes: f.legacyBytes } }));
  const afterInitialize = await fs.readFile(f.path);
  // Initialization may write its registration block; kinds are only re-serialized when it actually writes.
  if (!afterInitialize.equals(f.legacyBytes)) assert.equal(JSON.parse(afterInitialize.toString("utf8")).dataStores.records.kind, "entity");
  const stale = Buffer.from(f.legacyBytes);
  await fs.writeFile(f.path, `${JSON.stringify({ ...JSON.parse(afterInitialize.toString("utf8")), marker: 1 }, null, 2)}\n`);
  await assert.rejects(withModelRegistrationMaintenance(f.root, () =>
    initializeProjectModelRegistrations({}, input(value), { config: { path: f.path, value, rawBytes: stale } })), /configuration conflict/);
});
