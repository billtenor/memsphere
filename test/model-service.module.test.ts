import assert from "node:assert/strict";
import test from "node:test";
import { assertWritableModelRef } from "../src/project/model-service.js";
import { readBundledSystemModels } from "../src/reserved/models.js";

// The model CLI calls this guard before reading --definition-file input, so these
// rejections also hold for create/update commands whose stdin is still open.
test("writable model guard rejects every bundled System model as read-only", () => {
  const systems = readBundledSystemModels().map(model => model.registration.modelRef);
  assert.ok(systems.includes("memsphere/model-registration.json"));
  assert.ok(systems.includes("memsphere/run/artifact.json"));
  for (const ref of systems) assert.throws(() => assertWritableModelRef(ref), { code: "SYSTEM_MODEL_READ_ONLY" });
});

test("writable model guard rejects invalid model identities before the System model check", () => {
  for (const ref of ["no-suffix", "../outside.json", "/absolute.json", "a\\b.json", "upper.JSON"])
    assert.throws(() => assertWritableModelRef(ref), { code: "MODEL_ID_INVALID", details: { modelRef: ref, path: "modelRef" } });
});

test("writable model guard accepts ordinary project model identities", () => {
  for (const ref of ["record.json", "sales/order.json", "planned/nested.json"]) assert.doesNotThrow(() => assertWritableModelRef(ref));
});
