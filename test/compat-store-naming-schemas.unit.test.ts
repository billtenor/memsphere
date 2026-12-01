import assert from "node:assert/strict";
import test from "node:test";
import { businessStoreBindingSchema, projectConfigSchema } from "../src/project/model.js";
import { appManifestSchema } from "../src/app/contracts.js";

const tos = { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "b", prefix: "p/", credentials: { source: "settings", id: "default" } };
const legacyBindings = {
  values: { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/values" } },
  files: { model: "record.json", kind: "data", factory: "memsphere/filesystem", config: { directory: "data/files" } },
  cloudFiles: { model: "record.json", kind: "data", factory: "memsphere/tos", config: { ...tos, mode: "revision" } },
  cloudValues: { model: "record.json", kind: "value", factory: "memsphere/tos-json", config: tos }
};

test("a Project config with legacy kinds for all four factories parses to the new kinds with other fields unchanged", () => {
  const parsed = projectConfigSchema.parse({ store: { type: "managed", published_revision: "rev-1" }, dataStores: legacyBindings });
  assert.deepEqual(Object.fromEntries(Object.entries(parsed.dataStores!).map(([id, binding]) => [id, binding.kind])),
    { values: "entity", files: "payload", cloudFiles: "payload", cloudValues: "entity" });
  for (const [id, binding] of Object.entries(parsed.dataStores!)) {
    const { kind: _legacy, ...expected } = legacyBindings[id as keyof typeof legacyBindings];
    const { kind: _current, ...actual } = binding;
    assert.deepEqual(actual, expected);
  }
});

test("normalization does not rescue a kind that conflicts with its factory or an unknown kind", () => {
  assert.throws(() => businessStoreBindingSchema.parse({ ...legacyBindings.values, kind: "data" }));
  assert.throws(() => businessStoreBindingSchema.parse({ ...legacyBindings.files, kind: "value" }));
  assert.throws(() => businessStoreBindingSchema.parse({ ...legacyBindings.values, kind: "binary" }));
});

test("App manifests accept legacy Store kinds in stores and projectStores and expose only the new kinds", () => {
  const manifest = (stores: unknown[], projectStores: unknown[]) => ({ schemaVersion: 1, id: "org.example.legacy", name: "Legacy", version: "1.0.0", description: "d",
    assets: {}, stores, projectStores });
  const parsed = appManifestSchema.parse(manifest(
    [{ key: "ledger", model: "m.json", kind: "ValueStore", factory: "memsphere/filesystem-json", config: {} }],
    [{ key: "files", model: "m.json", kind: "DataStore", configKey: "filesStore" }]));
  assert.equal(parsed.stores[0].kind, "EntityStore");
  assert.equal(parsed.projectStores[0].kind, "PayloadStore");
  assert.throws(() => appManifestSchema.parse(manifest([{ key: "ledger", model: "m.json", kind: "Blob", factory: "f", config: {} }], [])));
  assert.throws(() => appManifestSchema.parse(manifest([], [{ key: "files", model: "m.json", kind: "valuestore", configKey: "k" }])));
});
