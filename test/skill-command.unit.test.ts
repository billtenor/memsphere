import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { skillInitFacts, skillUpgradeFacts } from "../src/commands/skill.js";

// If the guard under test regressed, the command would go on to resolve a real
// Project, home or Skill directory. Point every such lookup at a path that does
// not exist so a regression fails at resolution instead of touching real data.
const isolated = { MEMSPHERE_HOME: "/nonexistent/memsphere-unit-home", MEMSPHERE_PROJECT: "unit-nonexistent-project", HOME: "/nonexistent/memsphere-unit-home", USERPROFILE: "/nonexistent/memsphere-unit-home" };
const saved = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
before(() => { Object.assign(process.env, isolated); });
after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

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
