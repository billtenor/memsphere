import assert from "node:assert/strict";
import test from "node:test";
import { modelArtifactFingerprint } from "../src/project/model-artifact.js";
import { projectStoreBindingToken } from "../src/app/project-stores.js";

// The constants were computed independently with the baseline 86f6856 formulas (sha256 over the
// canonical binding with kind "value"/"data", and over the token tuple with "ValueStore"/"DataStore").
// Equality proves Runs and App pages created before the rename keep their frozen identities.
const common = { metaModel: "json-schema/draft-07.json", definition: { type: "object" }, metaDefinition: { title: "meta" } };

test("Run fingerprints for both Store kinds equal the baseline values byte for byte", () => {
  assert.equal(modelArtifactFingerprint({ ...common, directory: "/fixed/root/data/records",
    binding: { model: "record.json", kind: "entity", factory: "memsphere/filesystem-json", config: { directory: "data/records" } } }),
  "874fd3db30ef1d4ea78b4fe75bb97fee9efeeee716d718924c4673b465541a37");
  assert.equal(modelArtifactFingerprint({ ...common, directory: "/fixed/root/data/files",
    binding: { model: "record.json", kind: "payload", factory: "memsphere/filesystem", config: { directory: "data/files" } } }),
  "c832bed9142d3cdf7476ce54123fb3865822b8840d84466056f69c2cbeb83c81");
});

test("App Project Store binding tokens for both Store kinds equal the baseline values", () => {
  const parts = { root: "/fixed/root", memoryRoot: "/fixed/root/memory", appId: "org.example.app", key: "records", generation: "gen-1",
    storeId: "records", registrationId: "reg-1", model: "record.json" };
  assert.equal(projectStoreBindingToken({ ...parts, kind: "EntityStore" }), "1ed57f09c69018686d39c1313f2d2910f3d0ee0115f1989f0a117d25a888c359");
  assert.equal(projectStoreBindingToken({ ...parts, kind: "PayloadStore" }), "606ea78644faf3153ba5272c2c4087eb6e3c58babd7f114347a7cc82f0144a0c");
});
