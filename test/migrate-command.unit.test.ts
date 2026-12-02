import assert from "node:assert/strict";
import test from "node:test";
import { migrateArtifactContractV2Command, migrateMemorySyntaxCommand, migrateSchemaContractV2Command } from "../src/commands/migrate.js";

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
