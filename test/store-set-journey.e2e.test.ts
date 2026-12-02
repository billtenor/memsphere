// User journey with the real CLI and filesystem Stores (no TOS): local → another group → back.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { ccDefinition, cli, fails, migratedFixture, ok, runAction } from "./helpers/store-set-cli.js";

test("Runs stay with their location group: switch away, start another Run, switch back and continue", async t => {
  const f = await migratedFixture(t);
  const a = ok(await cli(t, f, ["run", "start", "--name", "run-a", "--output", "json"]));
  await writeFile(join(f.cwd, "b.json"), JSON.stringify(ccDefinition("data/group-b")));
  ok(await cli(t, f, ["data", "store-set", "create", "group-b", "--file", join(f.cwd, "b.json"), "--output", "json"]));
  const toB = ok(await cli(t, f, ["data", "store-set", "activate", "group-b", "--replace", "context_control-local", "--dry-run", "--output", "json"]));
  assert.deepEqual(toB.warnings.runs.ids, [a.runId], "the running Run is listed as a warning");
  ok(await runAction(t, f, toB.nextAction));
  const missing = await cli(t, f, ["run", "status", "--run", a.runId, "--output", "json"]);
  fails(missing, "NOT_FOUND");
  assert.deepEqual(JSON.parse(missing.stderr).error.nextAction.args.slice(-3), ["data", "store-set", "list"], "the missing Run points to the active StoreSets");
  const b = ok(await cli(t, f, ["run", "start", "--name", "run-b", "--output", "json"]));
  ok(await cli(t, f, ["run", "status", "--run", b.runId, "--output", "json"]));
  const back = ok(await cli(t, f, ["data", "store-set", "activate", "context_control-local", "--replace", "group-b", "--dry-run", "--output", "json"]));
  assert.equal(back.newGroupRecords, undefined, "switching back to a known group needs no adoption");
  ok(await runAction(t, f, back.nextAction));
  assert.equal(ok(await cli(t, f, ["run", "status", "--run", a.runId, "--output", "json"])).runId, a.runId);
  // A set that keeps local runs but moves steps is a partial relocation.
  await writeFile(join(f.cwd, "c.json"), JSON.stringify(ccDefinition("data/group-c", { runs: "../context_control/runs" })));
  ok(await cli(t, f, ["data", "store-set", "create", "group-c", "--file", join(f.cwd, "c.json"), "--output", "json"]));
  fails(await cli(t, f, ["data", "store-set", "activate", "group-c", "--replace", "context_control-local", "--dry-run", "--output", "json"]), "CONTEXT_CONTROL_PARTIAL_RELOCATION");
});
