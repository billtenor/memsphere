import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// The npm entry points follow the renamed directories one to one; the old subpaths are removed without aliases.
test("package exports publish the new Store extension subpaths and drop the legacy ones", () => {
  const exports = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).exports as Record<string, string>;
  assert.deepEqual({
    entity: exports["./data/extensions/filesystem-json-entitystore"],
    payload: exports["./data/extensions/filesystem-payloadstore"],
    tosEntity: exports["./data/extensions/tos-json-entitystore"],
    tosPayload: exports["./data/extensions/tos-payloadstore"],
    tosShort: exports["./tos-payloadstore"],
    tos: exports["./tos"]
  }, {
    entity: "./dist/data/extensions/filesystem-json-entitystore/index.js",
    payload: "./dist/data/extensions/filesystem-payloadstore/index.js",
    tosEntity: "./dist/data/extensions/tos-json-entitystore/index.js",
    tosPayload: "./dist/data/extensions/tos-payloadstore/index.js",
    tosShort: "./dist/data/extensions/tos-payloadstore/index.js",
    tos: "./dist/data/extensions/tos-payloadstore/index.js"
  });
  for (const legacy of ["./data/extensions/filesystem-json-valuestore", "./data/extensions/filesystem-datastore",
    "./data/extensions/tos-json-valuestore", "./data/extensions/tos-datastore", "./tos-datastore"])
    assert.equal(Object.hasOwn(exports, legacy), false, legacy);
});
