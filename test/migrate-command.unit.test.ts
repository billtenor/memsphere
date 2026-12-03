import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { migrateArtifactContractV2Command, migrateMemorySyntaxCommand, migrateSchemaContractV2Command } from "../src/commands/migrate.js";

// If the guard under test regressed, the command would go on to resolve a real
// Project, home or Skill directory. Point every such lookup at a path that does
// not exist so a regression fails at resolution instead of touching real data.
const isolated = { MEMSPHERE_HOME: "/nonexistent/memsphere-unit-home", MEMSPHERE_PROJECT: "unit-nonexistent-project", HOME: "/nonexistent/memsphere-unit-home", USERPROFILE: "/nonexistent/memsphere-unit-home" };
const saved = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
before(() => { Object.assign(process.env, isolated); });
after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

// The mode guard runs before configuration or Memory is read, so a conflicting
// request cannot reach a check or write.
const commands = { syntax: migrateMemorySyntaxCommand, "artifact-contract-v2": migrateArtifactContractV2Command, "schema-contract-v2": migrateSchemaContractV2Command };

for (const [name, command] of Object.entries(commands)) {
  test(`migrate ${name} requires exactly one of --check and --write`, async () => {
    for (const options of [{}, { check: false, write: false }, { check: true, write: true }]) {
      await assert.rejects(command(options), (error: { code?: string; issues?: unknown }) => {
        assert.equal(error.code, "INVALID_ARGUMENT");
        assert.deepEqual(error.issues, [{ code: "exactly_one_required", path: ["--check", "--write"] }]);
        return true;
      }, JSON.stringify(options));
    }
  });
}
