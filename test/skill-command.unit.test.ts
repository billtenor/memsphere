import assert from "node:assert/strict";
import test from "node:test";
import { skillInitFacts, skillUpgradeFacts } from "../src/commands/skill.js";

// The destination conflict is rejected before any directory is created.
for (const [operation, install] of [["init", skillInitFacts], ["upgrade", skillUpgradeFacts]] as const) {
  test(`skill ${operation} rejects --global together with --directory`, async () => {
    await assert.rejects(install({ global: true, directory: "/nonexistent/memsphere-skill-unit" }), (error: { code?: string; issues?: unknown }) => {
      assert.equal(error.code, "INVALID_ARGUMENT");
      assert.deepEqual(error.issues, [{ code: "mutually_exclusive", path: ["--global", "--directory"] }]);
      return true;
    });
  });
}
