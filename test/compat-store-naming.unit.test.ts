import assert from "node:assert/strict";
import test from "node:test";
import { BASELINE_BINDING_ENCODING, BASELINE_MANIFEST_ENCODING, LEGACY_BINDING_KINDS, LEGACY_MANIFEST_KINDS } from "../src/compat/store-naming/kinds.js";
import { isEntityBindingKind, normalizeLegacyBindingKind, normalizeLegacyManifestKind } from "../src/compat/store-naming/normalize.js";
import { legacyFingerprintKind, legacyManifestKind } from "../src/compat/store-naming/encodings.js";

test("the legacy mapping and the baseline encoding are exact inverses for both kind vocabularies", () => {
  for (const [legacy, current] of Object.entries(LEGACY_BINDING_KINDS)) assert.equal(BASELINE_BINDING_ENCODING[current], legacy);
  for (const [legacy, current] of Object.entries(LEGACY_MANIFEST_KINDS)) assert.equal(BASELINE_MANIFEST_ENCODING[current], legacy);
  assert.deepEqual(Object.keys(BASELINE_BINDING_ENCODING).sort(), ["entity", "payload"]);
  assert.deepEqual(Object.keys(BASELINE_MANIFEST_ENCODING).sort(), ["EntityStore", "PayloadStore"]);
});

test("binding normalization replaces only an exact legacy kind and leaves every other field untouched", () => {
  const binding = { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/value" } };
  assert.deepEqual(normalizeLegacyBindingKind(binding), { ...binding, kind: "entity" });
  assert.deepEqual(normalizeLegacyBindingKind({ ...binding, kind: "data", factory: "memsphere/filesystem" }), { ...binding, kind: "payload", factory: "memsphere/filesystem" });
  assert.equal((binding as { kind: string }).kind, "value", "the input object is not mutated");
  for (const input of [{ ...binding, kind: "entity" }, { ...binding, kind: "Value" }, { ...binding, kind: 1 }, { model: "x" }, [binding], "value", null, undefined])
    assert.equal(normalizeLegacyBindingKind(input), input);
});

test("manifest normalization replaces only an exact legacy Store kind string", () => {
  assert.equal(normalizeLegacyManifestKind("ValueStore"), "EntityStore");
  assert.equal(normalizeLegacyManifestKind("DataStore"), "PayloadStore");
  for (const input of ["EntityStore", "PayloadStore", "valuestore", "Store", 1, null, undefined]) assert.equal(normalizeLegacyManifestKind(input), input);
});

test("journal recovery recognizes an entity binding in either vocabulary and nothing else", () => {
  assert.equal(isEntityBindingKind("entity"), true);
  assert.equal(isEntityBindingKind("value"), true);
  for (const kind of ["payload", "data", "Entity", undefined, null, 1]) assert.equal(isEntityBindingKind(kind), false);
});

test("persisted encodings keep the baseline tokens", () => {
  assert.equal(legacyFingerprintKind("entity"), "value");
  assert.equal(legacyFingerprintKind("payload"), "data");
  assert.equal(legacyManifestKind("EntityStore"), "ValueStore");
  assert.equal(legacyManifestKind("PayloadStore"), "DataStore");
});
