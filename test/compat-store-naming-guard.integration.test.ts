import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";

// Legacy Store names may only appear where old data is deliberately understood (src/compat/store-naming),
// in tests and fixtures dedicated to that compatibility, in the App migration guide, and in historical records.
const scanned = ["src", "modules", "test", "reserved-memory", ".memsphere/memory", "docs", "examples", "prototypes", "README.md", "README.en.md"];
const allowedPath = (path: string) => path.startsWith("src/compat/store-naming/")
  || /(^|\/)compat-store-naming[^/]*\.test\.ts$/.test(path)
  || path.startsWith("test/fixtures/compat/store-naming/")
  || /^docs\/context-control-[^/]*\.md$/.test(path);
const guideFiles = new Set(["docs/app-contract.md", "docs/app-contract.en.md"]);
const guideHeading = /^#{1,6}\s+(从旧 Store 命名迁移|Migrating from the old Store names)\s*$/;

const identifiers = ["ValueStore", "DataStore", "StoredValue", "StoredData", "DeletedStoredData", "AppendableDataStore", "DataStoreReadResult",
  "valueStoreFactories", "dataStoreFactories", "getValueStoreFactory", "getDataStoreFactory"];
const identifierPattern = new RegExp(`(?<![A-Za-z0-9_])(${identifiers.join("|")})(?![A-Za-z0-9_])`);
const pathPattern = /(filesystem-json-valuestore|filesystem-datastore|tos-json-valuestore|tos-datastore)/;
// A legacy binding kind is only meaningful next to its Store factory, which keeps DataInput's kind "value" legal.
const bindingKindPattern = /kind\\?"?\s*:\s*\\?["'](value|data)\\?["'][^\n]*factory|factory[^\n]*kind\\?"?\s*:\s*\\?["'](value|data)\\?["']|--kind[ =]["']?(value|data)\b|["']--kind["'],\s*["'](value|data)["']/;

export function legacyStoreNameViolations(path: string, text: string): string[] {
  if (allowedPath(path)) return [];
  const violations: string[] = [];
  let inGuide = false, guideLevel = 0;
  text.split("\n").forEach((line, index) => {
    if (guideFiles.has(path)) {
      const heading = /^(#{1,6})\s/.exec(line);
      if (heading && guideHeading.test(line)) { inGuide = true; guideLevel = heading[1].length; return; }
      if (heading && inGuide && heading[1].length <= guideLevel) inGuide = false;
      if (inGuide) return;
    }
    const match = identifierPattern.exec(line) ?? pathPattern.exec(line) ?? bindingKindPattern.exec(line);
    if (match) violations.push(`${path}:${index + 1}: ${match[0]}`);
  });
  return violations;
}

test("the guard reports legacy Store names and leaves the umbrella data vocabulary alone", () => {
  assert.deepEqual(legacyStoreNameViolations("src/x.ts", "const s: ValueStore = x;"), ["src/x.ts:1: ValueStore"]);
  assert.deepEqual(legacyStoreNameViolations("src/x.ts", 'import "memsphere/data/extensions/tos-datastore";'), ["src/x.ts:1: tos-datastore"]);
  assert.deepEqual(legacyStoreNameViolations("test/x.ts", '{ kind: "value", factory: "memsphere/filesystem-json" }').length, 1);
  assert.deepEqual(legacyStoreNameViolations("README.md", "memsphere data store create orders --kind data"), ["README.md:1: --kind data"]);
  assert.equal(legacyStoreNameViolations("test/x.ts", "run(['store', 'create', 'v', '--kind', 'value'])").length, 1);
  for (const legal of ['{ kind: "value", value: 1 }', "registerDataStoreCommands(data)", "publicDataStoreListEntryItem", "config.dataStores",
    "memsphere data store list", "memsphere-data-store", "EntityStore PayloadStore", "const entityStore = 1;"])
    assert.deepEqual(legacyStoreNameViolations("src/x.ts", legal), [], legal);
  assert.deepEqual(legacyStoreNameViolations("src/compat/store-naming/kinds.ts", "ValueStore"), []);
  assert.deepEqual(legacyStoreNameViolations("docs/app-contract.md", "## 从旧 Store 命名迁移\nValueStore\n## Next\nValueStore"), ["docs/app-contract.md:4: ValueStore"]);
});

test("the repository uses only the new Store names outside the allowed compatibility locations", () => {
  const files = execFileSync("git", ["ls-files", "--", ...scanned], { encoding: "utf8" }).split("\n").filter(Boolean);
  const violations = files.flatMap(path => {
    let text: string;
    try { text = readFileSync(path, "utf8"); } catch { return []; }
    return legacyStoreNameViolations(path, text);
  });
  assert.deepEqual(violations, []);
});
