import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readBundledSystemModels } from "../../../src/reserved/models.js";
import { createProjectModelHost, DEFAULT_MODELS_DIRECTORY } from "../../../src/project/models.js";
import { createModelRegistrationStore, initializeProjectModelRegistrations, prepareModelRegistrationMigration, readModelRegistrations } from "../../../src/project/model-registration.js";

async function fixture(fn: (root: string, directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "model-registration-"));
  const directory = join(root, DEFAULT_MODELS_DIRECTORY);
  await mkdir(directory, { recursive: true });
  try {
    await fn(root, directory);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("Changing registry directory requires explicit migration and preserves original and copied bytes", async () => fixture(async (root, directory) => {
  await writeFile(join(directory, "one.json"), '{"type":"string"}');
  await initializeProjectModelRegistrations({}, { root });
  const target = { storeId: "other", stores: { other: { factory: "memsphere/filesystem-json" as const, directory: "internal/registry" } } };
  await assert.rejects(prepareModelRegistrationMigration({}, { root }, target), { code: "MODEL_REGISTRATION_MIGRATION_REQUIRED" });
  const before = await readModelRegistrations({}, { root });
  const migration = await prepareModelRegistrationMigration({}, { root }, target, { migrate: true });
  assert.equal(migration.migrated, true);
  const after = await readModelRegistrations({}, { root, modelRegistration: target });
  assert.deepEqual(after.records, before.records);
  const migratedHost = await createProjectModelHost({}, { root, modelRegistration: target });
  for (const model of readBundledSystemModels()) {
    const path = join("system/definitions", model.metaModel === "raw.json" ? "raw" : "json-schema/draft-07", model.registration.modelRef);
    assert.deepEqual(await readFile(join(root, "models/registrations", path)), await readFile(join(root, "internal/registry", path)));
    assert.equal((await migratedHost.definition(model.registration.modelRef)).source, model.source);
  }
  const filename = `${before.records[0]!.id}.json`;
  assert.deepEqual(await readFile(join(root, "models/registrations/project", filename)), await readFile(join(root, "internal/registry/project", filename)));
  assert.ok(migration.excludedDirectories.includes(await realpath(join(root, "models/registrations"))));
  const conflictStore = await createModelRegistrationStore({}, "conflict", join(root, "bad/project"));
  await conflictStore.create({}, "one", { modelRef: "one.json", storage: "store", store_id: "models/json-schema/draft-07", name: "Different" });
  await assert.rejects(prepareModelRegistrationMigration({}, { root }, { storeId: "bad", stores: { bad: { factory: "memsphere/filesystem-json", directory: "bad" } } }, { migrate: true }), /conflict/);
  assert.deepEqual((await readModelRegistrations({}, { root })).records, before.records);
}));
