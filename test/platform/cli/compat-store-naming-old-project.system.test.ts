import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { writeData } from "../../../src/project/data-service.js";
import { businessFixture } from "../../helpers/business-data.js";
import { ownTestProcess } from "../../helpers/owned-process.js";

// Projects created before the rename keep "value"/"data" binding kinds until the system next writes config.json.
// Each scenario rebuilds its own legacy Project so an earlier write cannot change a later precondition.
const cliPath = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
type Fixture = Awaited<ReturnType<typeof businessFixture>>;
type Result = { code: number | null; stdout: string; stderr: string };

function cli(t: TestContext, fixture: Fixture, args: string[]): Promise<Result> {
  t.signal.throwIfAborted();
  const child = spawn(process.execPath, [cliPath, ...args], { cwd: fixture.cwd, env: { ...process.env, MEMSPHERE_HOME: fixture.home }, stdio: ["pipe", "pipe", "pipe"] });
  ownTestProcess(child, t.signal, fixture.beforeCleanup);
  const stdout: Buffer[] = []; const stderr: Buffer[] = [];
  child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
  child.stdin.end();
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => t.signal.aborted ? reject(t.signal.reason)
      : resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") }));
  });
}
function json(result: Result): any {
  assert.equal(result.code, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function legacyProject(t: TestContext) {
  const f = await businessFixture(t);
  await f.createStore("records", "record.json", "entity");
  await f.createStore("files", "record.json", "payload");
  await writeData({}, f.root, "records", "one", "create", { kind: "value", value: { name: "one", count: 1 } });
  await writeData({}, f.root, "files", "note.json", "create", { kind: "payload", bytes: Buffer.from('{"name":"note","count":2}'), contentType: "application/json" });
  const path = join(f.root, "config.json");
  const config = JSON.parse(await fs.readFile(path, "utf8"));
  config.dataStores.records.kind = "value"; config.dataStores.files.kind = "data";
  await fs.writeFile(path, `${JSON.stringify(config, null, 2)}\n`);
  assert.equal(JSON.parse(await fs.readFile(path, "utf8")).dataStores.records.kind, "value", "precondition: legacy kinds on disk");
  return { ...f, path, legacyBytes: await fs.readFile(path) };
}

test("CLI reads a legacy Project with new kinds and leaves config.json untouched", async t => {
  const f = await legacyProject(t);
  const list = json(await cli(t, f, ["--project", "test-project", "data", "store", "list", "--output", "json"]));
  assert.deepEqual(list.items.map((item: { storeId: string; kind: string }) => [item.storeId, item.kind]).sort(), [["files", "payload"], ["records", "entity"]]);
  assert.equal(json(await cli(t, f, ["--project", "test-project", "data", "store", "read", "records", "--output", "json"])).kind, "entity");
  assert.deepEqual(json(await cli(t, f, ["--project", "test-project", "data", "read", "one", "--store", "records", "--output", "json"])).value, { name: "one", count: 1 });
  const exported = await cli(t, f, ["--project", "test-project", "data", "export", "note.json", "--store", "files", "--as", "payload", "--out", "-"]);
  assert.equal(exported.code, 0, exported.stderr);
  assert.equal(exported.stdout, '{"name":"note","count":2}');
  assert.deepEqual(await fs.readFile(f.path), f.legacyBytes);
});

test("CLI writes on a legacy Project succeed and a new binding re-serializes every kind", async t => {
  const f = await legacyProject(t);
  json(await cli(t, f, ["--project", "test-project", "data", "update", "one", "--store", "records", "--value", '{"name":"two","count":2}', "--output", "json"]));
  await fs.writeFile(join(f.cwd, "store.json"), JSON.stringify({ directory: "data/more" }));
  const created = json(await cli(t, f, ["--project", "test-project", "data", "store", "create", "more", "--model", "record.json", "--kind", "entity",
    "--factory", "memsphere/filesystem-json", "--config-file", join(f.cwd, "store.json"), "--output", "json"]));
  assert.equal(created.kind, "entity");
  const config = JSON.parse(await fs.readFile(f.path, "utf8"));
  assert.deepEqual(Object.fromEntries(Object.entries(config.dataStores).map(([id, binding]) => [id, (binding as { kind: string }).kind])),
    { records: "entity", files: "payload", more: "entity" });
  assert.deepEqual(json(await cli(t, f, ["--project", "test-project", "data", "read", "one", "--store", "records", "--output", "json"])).value, { name: "two", count: 2 });
});

test("model maintenance on a legacy Project reports no configuration conflict", async t => {
  const f = await legacyProject(t);
  const result = await cli(t, f, ["--project", "test-project", "project", "models", "initialize", "--output", "json"]);
  assert.equal(result.code, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /configuration conflict/);
  assert.deepEqual(json(await cli(t, f, ["--project", "test-project", "data", "read", "one", "--store", "records", "--output", "json"])).value, { name: "one", count: 1 });
});

test("a legacy --kind value is rejected with the allowed values and creates nothing", async t => {
  const f = await legacyProject(t);
  await fs.writeFile(join(f.cwd, "store.json"), JSON.stringify({ directory: "data/rejected" }));
  for (const args of [["data", "store", "list", "--kind", "value"],
    ["data", "store", "create", "rejected", "--model", "record.json", "--kind", "data", "--factory", "memsphere/filesystem", "--config-file", join(f.cwd, "store.json")]]) {
    const result = await cli(t, f, ["--project", "test-project", ...args, "--output", "json"]);
    assert.notEqual(result.code, 0);
    const error = JSON.parse(result.stderr).error;
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.deepEqual(error.details.diagnostics, [{ code: "invalid_value", path: ["--kind"], allowed: ["entity", "payload"] }]);
  }
  assert.deepEqual(await fs.readFile(f.path), f.legacyBytes);
  await assert.rejects(fs.stat(join(f.root, "data/rejected")), { code: "ENOENT" });
  const help = await cli(t, f, ["data", "store", "create", "--help"]);
  assert.match(help.stdout, /entity \| payload/);
});
