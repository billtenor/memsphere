import assert from "node:assert/strict";
import test from "node:test";
import { assertSettingsReadOnly, settingsFieldSchema } from "../src/view/app-settings-schema.js";

// The settings form resolves readOnly, required and enum for every field
// (including a Store field after its configKey is known) through this lookup.
const appSchema = {
    type: "object",
    required: ["name", "store"],
    properties: {
        name: { type: "string" },
        store: { type: "string", readOnly: true, enum: ["first"] },
        prefs: { type: "object", readOnly: true, properties: { color: { type: "string" } } },
        rows: { type: "array", items: { type: "object", required: ["name"], properties: { name: { type: "string", readOnly: true, enum: ["A"] }, choice: { type: "string", enum: ["A"] } } } },
        tuple: { type: "array", items: [{ type: "object", required: ["choice"], properties: { choice: { type: "string", enum: ["A"] } } }], additionalItems: { type: "object", properties: { extra: { type: "integer" } } } }
    }
};

test("a resolved configKey path carries its own readOnly, enum and the parent's required list", () => {
    const store = settingsFieldSchema(appSchema, ["store"]);
    assert.deepEqual(store.node?.enum, ["first"]);
    assert.equal(store.readOnly, true);
    assert.equal(store.required, true);
    const name = settingsFieldSchema(appSchema, ["name"]);
    assert.deepEqual({ readOnly: name.readOnly, required: name.required }, { readOnly: false, required: true });
});

test("readOnly is inherited from any ancestor while required stays local to the direct parent", () => {
    const color = settingsFieldSchema(appSchema, ["prefs", "color"]);
    assert.equal(color.node?.type, "string");
    assert.equal(color.readOnly, true);
    assert.equal(color.required, false);
    const root = settingsFieldSchema({ ...appSchema, readOnly: true }, ["name"]);
    assert.equal(root.readOnly, true);
    assert.equal(settingsFieldSchema(appSchema, []).node, appSchema);
});

test("homogeneous array items resolve every index to the item schema and its local constraints", () => {
    for (const index of ["0", "7"]) {
        const name = settingsFieldSchema(appSchema, ["rows", index, "name"]);
        assert.deepEqual(name.node?.enum, ["A"]);
        assert.deepEqual({ readOnly: name.readOnly, required: name.required }, { readOnly: true, required: true });
        const choice = settingsFieldSchema(appSchema, ["rows", index, "choice"]);
        assert.deepEqual({ readOnly: choice.readOnly, required: choice.required }, { readOnly: false, required: false });
    }
    assert.equal(settingsFieldSchema(appSchema, ["rows", "0"]).required, false, "an array element is not a required object property");
});

test("tuple items resolve by position and fall back to additionalItems beyond the tuple", () => {
    const first = settingsFieldSchema(appSchema, ["tuple", "0", "choice"]);
    assert.deepEqual(first.node?.enum, ["A"]);
    assert.equal(first.required, true);
    assert.equal(settingsFieldSchema(appSchema, ["tuple", "1", "extra"]).node?.type, "integer");
    assert.equal(settingsFieldSchema({ type: "array", items: [{ type: "string" }] }, ["1"]).node, undefined);
    assert.equal(settingsFieldSchema(appSchema, ["rows", "first", "name"]).node, undefined, "a non-index segment is not an array element");
});

test("missing schema or undeclared paths produce no constraints", () => {
    assert.deepEqual(settingsFieldSchema(undefined, ["name"]), { node: undefined, readOnly: false, required: false });
    const unknown = settingsFieldSchema(appSchema, ["unknown", "child"]);
    assert.deepEqual(unknown, { node: undefined, readOnly: false, required: false });
});

test("readOnly checks compare whole values structurally and name the first changed path", () => {
    const schema = { properties: { prefs: { readOnly: true }, rows: { items: [{ properties: { name: { readOnly: true } } }] } } };
    assertSettingsReadOnly(schema, { prefs: { a: 1, b: [1, 2] } }, { prefs: { b: [1, 2], a: 1 } });
    assertSettingsReadOnly(schema, { rows: [{ name: "A", note: "old" }] }, { rows: [{ name: "A", note: "new" }, { name: "free" }] });
    assert.throws(() => assertSettingsReadOnly(schema, { prefs: { a: 1 } }, { prefs: { a: 2 } }), { code: "APP_SETTINGS_READ_ONLY", message: /prefs$/ });
    assert.throws(() => assertSettingsReadOnly(schema, { rows: [{ name: "A" }] }, { rows: [{ name: "B" }] }), { code: "APP_SETTINGS_READ_ONLY", message: /rows\.0\.name$/ });
    assert.throws(() => assertSettingsReadOnly({ readOnly: true }, {}, { added: true }), { message: /: \$$/ });
});
