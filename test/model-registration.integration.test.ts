import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProjectModelHost, DEFAULT_MODELS_DIRECTORY } from "../src/project/models.js";
import { createModelRegistrationStore, initializeProjectModelRegistrations, modelRegistrationSchema, MODEL_REGISTRATION_MODEL, readModelRegistrations, validateModelRegistration } from "../src/project/model-registration.js";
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
test("Empty registry stays empty until explicit initialization installs its persistent system models", async () => fixture(async (root) => {
  const empty = await createProjectModelHost({}, { root });
  assert.equal(empty.initialized, false);
  assert.deepEqual(await empty.list(), []);
  await assert.rejects(empty.definition(MODEL_REGISTRATION_MODEL), { code: "MODEL_NOT_FOUND" });
  await assert.rejects(readFile(join(root, "models/registrations/initialized.json")), { code: "ENOENT" });
  await initializeProjectModelRegistrations({}, { root });
  const host = await createProjectModelHost({}, { root });
  const runtime = await host.runtime(MODEL_REGISTRATION_MODEL);
  assert.equal(runtime.descriptor.id, MODEL_REGISTRATION_MODEL);
  assert.equal(runtime.reflect({ modelRef: "sales/order.json", storage: "store", store_id: "models/json-schema/draft-07" }).kind, "object");
  assert.equal((await host.definition(MODEL_REGISTRATION_MODEL)).registration.storage, "store");
  assert.equal((await host.definition("memsphere/model-registration.json")).id, MODEL_REGISTRATION_MODEL);
  assert.throws(() => validateModelRegistration({ modelRef: "x.json", storage: "store" }), /store_id/);
  assert.throws(() => validateModelRegistration({ modelRef: "x.json", storage: "builtin", store_id: "x" }), /must not/);
}));
test("Explicit initialization uses UUID records for slash IDs, preserves metadata on repeat and definition bytes", async () => fixture(async (root, directory) => {
  const source = '\uFEFF  {"type":"string","title":"Title","description":"Description"}\r\n';
  await mkdir(join(directory, "sales"));
  await writeFile(join(directory, "sales/order.json"), source);
  const initial = await initializeProjectModelRegistrations({}, { root });
  assert.equal(initial.created, 1);
  const state = await readModelRegistrations({}, { root });
  assert.equal(state.records.filter(record => record.origin === "project").length, 1);
  assert.equal(state.records.filter(record => record.origin === "system").length, 10);
  assert.equal(state.records[0]!.registration.modelRef, "sales/order.json");
  assert.ok(!state.records[0]!.id.includes("/"));
  const store = await createModelRegistrationStore({}, "registry", join(root, "models/registrations/project"));
  await store.update({}, state.records[0]!.id, { ...state.records[0]!.registration, name: "Custom", description: "", package: "local.orders", package_name: "本项目订单", tags: ["custom"] });
  const repeated = await initializeProjectModelRegistrations({}, { root });
  assert.equal(repeated.created, 0);
  assert.equal(repeated.retained, 1);
  const host = await createProjectModelHost({}, { root });
  assert.equal(host.initialized, true);
  const model = await host.definition("sales/order.json");
  assert.equal(model.source, source);
  assert.equal(model.registration.name, "Custom");
  assert.equal(model.registration.description, "");
  assert.equal(model.origin, "project");
  assert.equal((await readFile(join(directory, "sales/order.json"), "utf8")), source);
}));
test("Corrupt single records are diagnosed and do not hide good models; unknown storage cannot fall back", async () => fixture(async (root, directory) => {
  await writeFile(join(directory, "good.json"), '{"type":"string"}');
  await writeFile(join(directory, "wrong.json"), '{"type":"number"}');
  await initializeProjectModelRegistrations({}, { root });
  const state = await readModelRegistrations({}, { root });
  const wrong = state.records.find(r => r.registration.modelRef === "wrong.json")!;
  const store = await createModelRegistrationStore({}, "registry", join(root, "models/registrations/project"));
  await store.update({}, wrong.id, { ...wrong.registration, store_id: "unknown" });
  await writeFile(join(root, "models/registrations/project/broken.json"), "invalid");
  const host = await createProjectModelHost({}, { root });
  assert.equal(host.diagnostics.length, 1);
  assert.equal((await host.list()).find(m => m.id === "good.json")?.status, "available");
  assert.equal((await host.list()).find(m => m.id === "wrong.json")?.status, "unavailable");
  await assert.rejects(host.definition("wrong.json"), /binding/);
  await assert.rejects(initializeProjectModelRegistrations({}, { root }), /Damaged/);
}));
test("A canonical system filename already owned by a project model is preserved as an explicit identity conflict", async () => fixture(async (root, directory) => {
  await mkdir(join(directory, "memsphere"));
  const source = `  ${JSON.stringify(modelRegistrationSchema, null, 2)}\n`;
  const filename = join(directory, "memsphere/model-registration.json");
  await writeFile(filename, source);
  await writeFile(join(directory, "one.json"), '{"type":"string"}');
  await assert.rejects(initializeProjectModelRegistrations({}, { root }), { code: "SYSTEM_MODEL_CONFLICT" });
  assert.equal(await readFile(filename, "utf8"), source);
  await assert.rejects(readFile(join(root, "models/registrations/initialized.json")), { code: "ENOENT" });
}));

test("Existing examples retain all constraints and sources while unsupported models remain unavailable", async () => fixture(async (root, directory) => {
  const snapshots = JSON.parse(await readFile(new URL("../prototypes/model-registration/models.json", import.meta.url), "utf8")) as {
    registration: {
      modelRef: string;
    };
    source: string;
  }[];
  const examples = snapshots.filter(m => m.registration.modelRef.startsWith("examples/"));
  assert.equal(examples.length, 8);
  for (const example of examples) {
    const path = join(directory, example.registration.modelRef);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, example.source);
  }
  const result = await initializeProjectModelRegistrations({}, { root });
  assert.equal(result.created, 8);
  const host = await createProjectModelHost({}, { root });
  assert.equal((await host.list()).length, 18);
  assert.deepEqual((await host.list()).filter(m => m.status === "unavailable").map(m => m.id), ["examples/04-dictionaries-and-encodings.json", "examples/05-unions-and-conditions.json"]);
  assert.equal((await host.definition("examples/02-nested-order.json")).registration.package, "memsphere.examples.orders");
  for (const example of examples)
    assert.equal((await host.inspect(example.registration.modelRef)).source, example.source);
}));
test("Identity initialization never rewrites cross-model refs or ordinary annotation strings into identity aliases", async () => fixture(async (root, directory) => {
  const source = '\uFEFF {"type":"object","properties":{"registration":{"$ref":"memsphere/model-registration.json"}},"description":"memsphere/model-registration", "examples":[{"$ref":"memsphere/model-registration"}]}\r\n';
  await writeFile(join(directory, "reference.json"), source);
  await assert.rejects(initializeProjectModelRegistrations({}, { root }), { code: "MODEL_REFERENCE_UNSUPPORTED" });
  assert.equal(await readFile(join(directory, "reference.json"), "utf8"), source);
  const host = await createProjectModelHost({}, { root });
  assert.equal((await host.list()).find(model => model.id === "reference.json")?.status, "unavailable");
  await assert.rejects(host.definition("reference.json"), { code: "MODEL_NOT_REGISTERED" });
  await assert.rejects(host.runtime("reference.json"), { code: "MODEL_NOT_REGISTERED" });
}));

test("Registry Store writes enforce storage conditions as business validation, including bootstrap", async () => fixture(async (root) => {
  const store = await createModelRegistrationStore({}, "registry", join(root, "registry"));
  await assert.rejects(store.create({}, "missing", { modelRef: "x.json", storage: "store" }), /store_id/);
  await assert.rejects(store.create({}, "builtin", { modelRef: "x.json", storage: "builtin", store_id: "x" }), /must not/);
  await assert.rejects(store.create({}, "package", { modelRef: "x.json", storage: "builtin", package_name: "Name" }), /requires package/);
}));
