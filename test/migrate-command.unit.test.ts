import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { migrateMemorySyntaxCommand, migrationNextAction } from "../src/commands/migrate.js";

// If the guard under test regressed, the command would go on to resolve a real
// Project, home or Skill directory. Point every such lookup at a path that does
// not exist so a regression fails at resolution instead of touching real data.
const isolated = { MEMSPHERE_HOME: "/nonexistent/memsphere-unit-home", MEMSPHERE_PROJECT: "unit-nonexistent-project", HOME: "/nonexistent/memsphere-unit-home", USERPROFILE: "/nonexistent/memsphere-unit-home" };
const saved = Object.fromEntries(Object.keys(isolated).map(key => [key, process.env[key]]));
before(() => { Object.assign(process.env, isolated); });
after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });

// The mode guard runs before configuration or Memory is read, so a conflicting
// request cannot reach a check or write.
const commands = { syntax: migrateMemorySyntaxCommand };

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

test("a blocked syntax migration asks for a fresh check, except when only Memory without a declared syntax blocks it", () => {
  const issue = (code: string) => ({ code, file: "concepts/a.yaml", path: "syntax" });
  assert.deepEqual(migrationNextAction({ status: "blocked", issues: [issue("migration.syntax.invalid")] }, {})?.args,
    ["migrate", "syntax", "--check"]);
  assert.deepEqual(migrationNextAction({ status: "blocked", issues: [issue("migration.syntax.start_retired"), issue("migration.syntax.invalid")] }, { to: "x" })?.args,
    ["migrate", "syntax", "--check", "--to", "x"]);
  // Only an older release can upgrade Memory without a declared syntax: re-checking here would change nothing.
  assert.equal(migrationNextAction({ status: "blocked", issues: [issue("migration.syntax.start_retired"), issue("migration.syntax.start_retired")] }, {}), undefined);
  assert.deepEqual(migrationNextAction({ status: "ready", issues: [] }, { write: true })?.args, ["validate"]);
  assert.equal(migrationNextAction({ status: "ready", issues: [] }, {}), undefined);
});
