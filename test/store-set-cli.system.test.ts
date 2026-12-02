import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { businessFixture } from "./helpers/business-data.js";
import { ccDefinition, cli, fails, migratedFixture, ok, runAction } from "./helpers/store-set-cli.js";

test("data store-set lists builtins, reads parameters and reports Store sources", async t => {
  const f = await migratedFixture(t);
  const list = ok(await cli(t, f, ["data", "store-set", "list", "--output", "json"]));
  assert.deepEqual(list.items.map((i: { storeSetId: string; active: boolean }) => [i.storeSetId, i.active]), [["context_control-local", true], ["context_control-tos", false]]);
  assert.equal(list.lastOperation.kind, "project-create");
  const tos = ok(await cli(t, f, ["data", "store-set", "read", "context_control-tos", "--output", "json"]));
  assert.deepEqual(tos.missingParameters["context_control/runs"], ["region", "endpoint", "bucket", "prefix", "credentials"]);
  const stores = ok(await cli(t, f, ["data", "store", "list", "--output", "json"]));
  assert.ok(stores.items.every((i: { source: string }) => i.source === "storeSet:context_control-local"));
  assert.doesNotMatch(JSON.stringify(stores), /accessKeySecret|registrationId/);
  const text = await cli(t, f, ["data", "store-set", "list"]);
  assert.equal(text.code, 0); assert.match(text.stdout, /context_control-local/);
});

test("activation needs a preview digest; the returned action replays exactly; repeats are replays", async t => {
  const f = await migratedFixture(t);
  await writeFile(join(f.cwd, "alt.json"), JSON.stringify(ccDefinition("data/alt")));
  ok(await cli(t, f, ["data", "store-set", "create", "alt", "--file", join(f.cwd, "alt.json"), "--output", "json"]));
  fails(await cli(t, f, ["data", "store-set", "activate", "alt", "--dry-run", "--output", "json"]), "STORE_SET_CONFLICT");
  fails(await cli(t, f, ["data", "store-set", "activate", "alt", "--replace", "context_control-local", "--output", "json"]), "CONFIRMATION_REQUIRED");
  const before = await readFile(join(f.root, "config.json"), "utf8");
  const preview = ok(await cli(t, f, ["data", "store-set", "activate", "alt", "--replace", "context_control-local", "--dry-run", "--output", "json"]));
  assert.equal(await readFile(join(f.root, "config.json"), "utf8"), before, "dry-run does not write");
  assert.equal(preview.needsConfirmation, true);
  assert.deepEqual(preview.deactivated, ["context_control-local"]);
  fails(await cli(t, f, ["data", "store-set", "activate", "alt", "--replace", "context_control-local", "--confirm", "0".repeat(64), "--output", "json"]), "CONFIRMATION_STALE");
  const done = ok(await runAction(t, f, preview.nextAction));
  assert.equal(done.changes.length, 5);
  const replay = ok(await runAction(t, f, preview.nextAction));
  assert.equal(replay.replayed, true);
  fails(await cli(t, f, ["data", "store-set", "remove", "alt", "--output", "json"]), "STORE_SET_ACTIVE");
  fails(await cli(t, f, ["data", "store-set", "update", "context_control-local", "--file", join(f.cwd, "alt.json"), "--output", "json"]), "STORE_SET_READ_ONLY");
});

test("deactivation blocks new Runs until a StoreSet is active again; parameters are validated", async t => {
  const f = await migratedFixture(t);
  const off = ok(await cli(t, f, ["data", "store-set", "deactivate", "context_control-local", "--dry-run", "--output", "json"]));
  ok(await runAction(t, f, off.nextAction));
  fails(await cli(t, f, ["run", "start", "--name", "blocked", "--output", "json"]), "CONTEXT_STORE_SET_INACTIVE");
  fails(await cli(t, f, ["data", "store-set", "activate", "context_control-tos", "--dry-run", "--output", "json"]), "STORE_SET_PARAMETERS_MISSING");
  fails(await cli(t, f, ["data", "store-set", "activate", "context_control-local", "--var", "typo=1", "--dry-run", "--output", "json"]), "UNUSED_PARAMETER");
  const on = ok(await cli(t, f, ["data", "store-set", "activate", "context_control-local", "--dry-run", "--output", "json"]));
  ok(await runAction(t, f, on.nextAction));
  ok(await cli(t, f, ["run", "start", "--name", "after", "--output", "json"]));
});

test("data store commands refuse reserved and StoreSet-provided IDs", async t => {
  const f = await migratedFixture(t);
  await writeFile(join(f.cwd, "store.json"), JSON.stringify({ directory: "data/x" }));
  fails(await cli(t, f, ["data", "store", "create", "context_control/runs", "--model", "memsphere/context_control/run.json", "--kind", "value", "--factory", "memsphere/filesystem-json", "--config-file", join(f.cwd, "store.json"), "--output", "json"]), "SYSTEM_STORE_FORBIDDEN");
  fails(await cli(t, f, ["data", "store", "remove", "context_control/runs", "--output", "json"]), "SYSTEM_STORE_FORBIDDEN");
});

test("unmigrated Projects refuse StoreSet writes but keep read-only commands", async t => {
  const f = await businessFixture(t, {});
  fails(await cli(t, f, ["data", "store-set", "activate", "context_control-local", "--dry-run", "--output", "json"]), "STORE_SET_MIGRATION_REQUIRED");
  ok(await cli(t, f, ["data", "store-set", "list", "--output", "json"]));
});

test("a user StoreSet provides business Stores; typed parameters from every input form reach the activation", async t => {
  const f = await migratedFixture(t, { "record.json": { type: "object" } });
  await writeFile(join(f.cwd, "biz.json"), JSON.stringify({
    template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "{{base}}/shard-{{shard}}/{{name}}" } },
    members: { "biz/notes": { name: "notes" }, "biz/tags": { name: "tags" } }
  }));
  ok(await cli(t, f, ["data", "store-set", "create", "biz", "--file", join(f.cwd, "biz.json"), "--output", "json"]));
  await writeFile(join(f.cwd, "vars.json"), JSON.stringify({ base: "data" }));
  const preview = ok(await cli(t, f, ["data", "store-set", "activate", "biz", "--vars-file", join(f.cwd, "vars.json"), "--var-json", "shard=2", "--dry-run", "--output", "json"]));
  assert.deepEqual(preview.changes.map((c: { storeId: string; after: { location: string } }) => [c.storeId, c.after.location]).sort(),
    [["biz/notes", "fs:rel:data/shard-2/notes"], ["biz/tags", "fs:rel:data/shard-2/tags"]], "the JSON number renders inside the path");
  assert.ok(!preview.nextAction.args.includes("--vars-file"), "the returned action inlines the file");
  ok(await runAction(t, f, preview.nextAction));
  const read = ok(await cli(t, f, ["data", "store-set", "read", "biz", "--output", "json"]));
  assert.deepEqual(read.parameters, { base: "data", shard: 2 }, "parameters keep their JSON types");
  // --var supplies strings; a string "2" is a different request from the number 2.
  const again = ok(await cli(t, f, ["data", "store-set", "activate", "biz", "--var", "base=data", "--var", "shard=2", "--dry-run", "--output", "json"]));
  assert.notEqual(again.digest, preview.digest);
  // The provided Store works through the ordinary data commands.
  ok(await cli(t, f, ["data", "create", "n1", "--store", "biz/notes", "--value", JSON.stringify({ text: "hi" }), "--output", "json"]));
  assert.deepEqual(ok(await cli(t, f, ["data", "read", "n1", "--store", "biz/notes", "--output", "json"])).value, { text: "hi" });
  const stores = ok(await cli(t, f, ["data", "store", "list", "--output", "json"]));
  assert.equal(stores.items.find((i: { storeId: string }) => i.storeId === "biz/notes").source, "storeSet:biz");
  fails(await cli(t, f, ["data", "store", "remove", "biz/notes", "--output", "json"]), "STORE_PROVIDED_BY_STORE_SET");
});

async function createdProject(t: import("node:test").TestContext) {
  const f = await businessFixture(t, {});
  // CI runners have no git identity; Managed Project creation commits Memory.
  const gitEnv = { GIT_AUTHOR_NAME: "StoreSet test", GIT_AUTHOR_EMAIL: "storeset@example.test", GIT_COMMITTER_NAME: "StoreSet test", GIT_COMMITTER_EMAIL: "storeset@example.test",
    GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "StoreSet test", GIT_CONFIG_KEY_1: "user.email", GIT_CONFIG_VALUE_1: "storeset@example.test" };
  const git = spawnSync("git", ["init", "-q", "-b", "master"], { cwd: f.cwd, encoding: "utf8", env: { ...process.env, ...gitEnv } });
  assert.equal(git.status, 0, git.stderr);
  ok(await cli(t, f, ["project", "create", "up", "--output", "json"], gitEnv));
  const up = (args: string[]) => cli(t, f, ["--project", "up", ...args], gitEnv);
  return { f, up, gitEnv, configPath: join(f.home, "projects", "up", "config.json"), runs: join(f.home, "projects", "up", "data", "context_control", "runs") };
}

test("project upgrade reports records in the default directories and recovers through the returned --adopt-existing action", { timeout: 60000 }, async t => {
  // A Project created by the real CLI, so every upgrade stage runs as for users.
  const { f, up, gitEnv, configPath } = await createdProject(t);
  const run = ok(await up(["run", "start", "--name", "kept", "--output", "json"]));
  // Turn it into a pre-StoreSet Project: Runs in the default directories, no configuration entries for them.
  const config = JSON.parse(await readFile(configPath, "utf8"));
  for (const key of ["storeSets", "activeStoreSets", "storeBindings", "lastBindingOperation", "contextControlLocationHistory", "storeSetsMigration"]) delete config[key];
  await writeFile(configPath, JSON.stringify(config));
  const blocked = await up(["project", "upgrade", "up", "--output", "json"]);
  assert.equal(blocked.code, 1, blocked.stderr);
  const receipt = JSON.parse(blocked.stdout);
  assert.deepEqual(receipt.failure, { stage: "storeBindings", code: "CONTEXT_CONTROL_DEFAULT_NOT_EMPTY" });
  assert.deepEqual(receipt.storeBindings.adoptionRequired, { records: { "context_control/runs": 1 } });
  assert.equal(receipt.storeBindings.recovery, "verify_records_then_adopt", "the receipt asks to verify before adopting");
  assert.equal(receipt.nextAction.kind, "human_confirmation", "adoption waits for a Human to confirm the records");
  assert.deepEqual(receipt.nextAction.resume.args.slice(-1), ["--adopt-existing"], "the confirmed step adopts explicitly");
  const text = await up(["project", "upgrade", "up"]);
  assert.match(text.stdout, /adoptionRequired/); assert.match(text.stdout, /verify_records_then_adopt/);
  assert.match(text.stdout, /请 Human 确认。\s*\n\s*memsphere .*--adopt-existing/, "the adopt command follows an explicit Human confirmation");
  // After checking the counted records, the Human runs the confirmed step.
  const adopted = ok(await cli(t, f, [...receipt.nextAction.resume.args, "--output", "json"], gitEnv));
  assert.deepEqual(adopted.storeBindings, { status: "upgraded", case: "zero-binding" });
  assert.equal(ok(await up(["run", "status", "--run", run.runId, "--output", "json"])).runId, run.runId);
});

test("a blocked project upgrade leaves configuration and Runs unchanged and succeeds after the stated fix", { timeout: 60000 }, async t => {
  const { up, configPath, runs } = await createdProject(t);
  const run = ok(await up(["run", "start", "--name", "kept", "--output", "json"]));
  // A pre-StoreSet Project with four of the five legacy entries (reviews is missing).
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const legacy = Object.fromEntries(["runs", "steps", "artifacts", "externals"].map(name => [`context_control/${name}`, {
    model: `memsphere/context_control/${name.replace(/s$/, "")}.json`, kind: "value", factory: "memsphere/filesystem-json",
    registrationId: config.storeBindings[`context_control/${name}`].generation, config: { directory: `data/context_control/${name}` } }]));
  for (const key of ["storeSets", "activeStoreSets", "storeBindings", "lastBindingOperation", "contextControlLocationHistory", "storeSetsMigration"]) delete config[key];
  config.dataStores = { ...config.dataStores, ...legacy };
  await writeFile(configPath, JSON.stringify(config));
  const before = await readFile(configPath, "utf8"), runFile = join(runs, `${run.runId}.json`), runBefore = await readFile(runFile, "utf8");
  const blocked = await up(["project", "upgrade", "up", "--output", "json"]);
  assert.equal(blocked.code, 1, blocked.stderr);
  const receipt = JSON.parse(blocked.stdout);
  assert.deepEqual(receipt.failure, { stage: "storeBindings", code: "STORE_BINDINGS_UPGRADE_BLOCKED" });
  assert.deepEqual(receipt.storeBindings.blocked, { missing: ["context_control/reviews"] });
  assert.equal(receipt.storeBindings.recovery, "fix_configuration_then_retry");
  assert.equal(await readFile(configPath, "utf8"), before, "the blocked upgrade writes no configuration");
  assert.equal(await readFile(runFile, "utf8"), runBefore, "Run records are untouched");
  // The stated fix: restore the missing entry pointing to the default directory, then retry.
  const fixed = JSON.parse(before);
  fixed.dataStores["context_control/reviews"] = { model: "memsphere/context_control/review.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/context_control/reviews" } };
  await writeFile(configPath, JSON.stringify(fixed));
  const upgraded = ok(await up(["project", "upgrade", "up", "--output", "json"]));
  assert.deepEqual(upgraded.storeBindings, { status: "upgraded", case: "legacy-default" });
  assert.equal(ok(await up(["run", "status", "--run", run.runId, "--output", "json"])).runId, run.runId);
});
