import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { writeData, readData } from "../src/project/data-service.js";
import { businessFixture, snapshotTree } from "./helpers/business-data.js";
import { filesystemWorker } from "./helpers/filesystem-process.js";
import { initializeProjectModelRegistrations } from "../src/project/model-registration.js";
import { ownTestProcess } from "./helpers/owned-process.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const loader = new URL("../node_modules/tsx/dist/loader.mjs", import.meta.url).href;
type Fixture = Awaited<ReturnType<typeof businessFixture>>;
type Result = { code: number | null; stdout: string; stderr: string; bytes: Buffer };

function cli(t: TestContext, fixture: Fixture, args: string[], input?: string | Uint8Array, keepStdin = false): Promise<Result> {
  t.signal.throwIfAborted();
  const child = spawn(process.execPath, [cliPath, "--project", "test-project", ...args], {
    cwd: fixture.cwd, env: { ...process.env, MEMSPHERE_HOME: fixture.home }, stdio: ["pipe", "pipe", "pipe"]
  });
  ownTestProcess(child, t.signal, fixture.beforeCleanup);
  const stdout: Buffer[] = []; const stderr: Buffer[] = [];
  child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
  if (!keepStdin) child.stdin.end(input);
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      if (t.signal.aborted) { reject(t.signal.reason); return; }
      const bytes = Buffer.concat(stdout); resolve({ code, stdout: bytes.toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), bytes });
    });
  });
}
function success(result: Result): any {
  assert.equal(result.code, 0, result.stderr); assert.equal(result.stderr, ""); assert.notEqual(result.stdout.trim(), "");
  return JSON.parse(result.stdout);
}
function failure(result: Result, code?: string): any {
  assert.equal(result.code, 1, result.stdout); assert.equal(result.stdout, "");
  const error = JSON.parse(result.stderr).error; assert.equal(typeof error.code, "string"); assert.equal(Object.hasOwn(error, "message"), false);
  if (code) assert.equal(error.code, code); return error;
}

test("data CLI creates from stdin, reads/updates/edits complete values and returns explicit identities", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  const created = success(await cli(t, fixture, ["data", "create", "item", "--store", "records", "--value-file", "-", "--output", "json"], '{"name":"first","count":1}'));
  assert.equal(created.project, "test-project"); assert.equal(created.storeId, "records"); assert.equal(created.modelRef, "record.json"); assert.equal(created.id, "item"); assert.equal(created.revision, "1");
  success(await cli(t, fixture, ["data", "update", "item", "--store", "records", "--value", '{"name":"replaced","count":2}', "--expected-revision", "1", "--output", "json"]));
  const edited = success(await cli(t, fixture, ["data", "edit", "item", "--store", "records", "--patch", '[{"op":"replace","path":"/count","value":3}]', "--output", "json"]));
  assert.equal(edited.revision, "3");
  const read = success(await cli(t, fixture, ["data", "read", "item", "--store", "records", "--output", "json"]));
  assert.deepEqual(read.value, { name: "replaced", count: 3 });
  const query = success(await cli(t, fixture, ["data", "read", "item", "--store", "records", "--path", "$.count", "--output", "json"]));
  assert.deepEqual(query.value, [3]);
});

test("CLI reports parsing, input, missing/conflict and capability failures as one JSON error", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  failure(await cli(t, fixture, ["data", "create", "item", "--store", "records", "--output", "json"], undefined, true), "INVALID_ARGUMENT");
  failure(await cli(t, fixture, ["data", "read", "item", "--unknown", "--store", "records", "--output=json"]), "INVALID_ARGUMENT");
  failure(await cli(t, fixture, ["data", "create", "item", "--store", "records", "--value", "{broken", "--output", "json"]), "INPUT_INVALID");
  failure(await cli(t, fixture, ["data", "read", "missing", "--store", "records", "--output", "json"]), "NOT_FOUND");
  await writeData({}, fixture.root, "records", "item", "create", { kind: "value", value: { name: "valid", count: 0 } });
  failure(await cli(t, fixture, ["data", "delete", "item", "--store", "records", "--expected-revision", "2", "--output", "json"]), "REVISION_CONFLICT");
  await fixture.createStore("files", "record.json", "data");
  failure(await cli(t, fixture, ["data", "update", "item.json", "--store", "files", "--expected-revision", "1", "--value-file", "-", "--output", "json"], undefined, true), "UNSUPPORTED_CAPABILITY");
});

test("a saved Data write can be verified after its receipt template fails", { timeout: 30_000 }, async t => {
  const fixture = await businessFixture(t);
  await fixture.createStore();
  const preload = join(fixture.directory, "unavailable-result-template.mjs");
  await fs.writeFile(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = function (file, ...args) {
  if (typeof file === "string" && file.endsWith("result.hbs")) throw new Error("PRIVATE_TEMPLATE_FAILURE");
  return read.call(this, file, ...args);
};
syncBuiltinESMExports();
`);
  const child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, cliPath, "--project", "test-project",
    "data", "create", "saved", "--store", "records", "--value", '{"name":"saved","count":0}'], {
    cwd: fixture.cwd, env: { ...process.env, MEMSPHERE_HOME: fixture.home }, stdio: ["ignore", "pipe", "pipe"]
  });
  ownTestProcess(child, t.signal, fixture.beforeCleanup);
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout.on("data", chunk => stdout.push(chunk)); child.stderr.on("data", chunk => stderr.push(chunk));
  const [code] = await once(child, "close");
  assert.equal(code, 1);
  assert.equal(Buffer.concat(stdout).length, 0);
  const error = Buffer.concat(stderr).toString();
  assert.match(error, /OUTPUT_RENDER_FAILED/);
  assert.match(error, /savedId[：:] ?saved/);
  assert.doesNotMatch(error, /PRIVATE_TEMPLATE_FAILURE/);
  const args = ["--project", "test-project", "data", "read", "saved", "--store", "records", "--metadata-only", "--output", "json"];
  assert.ok(error.includes(`memsphere ${args.join(" ")}`));
  const verified = success(await cli(t, fixture, args.slice(2)));
  assert.equal(verified.revision, "1");
  assert.equal(verified.id, "saved");
  const listed = success(await cli(t, fixture, ["data", "list", "--store", "records", "--output", "json"]));
  assert.deepEqual(listed.items, [{ id: "saved" }]);
});

test("CLI Store configuration paths are relative to selected Project and remove permits explicit re-registration", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t);
  const args = ["data", "store", "create", "records", "--model", "record.json", "--kind", "value", "--factory", "memsphere/filesystem-json", "--config-file", "-", "--output", "json"];
  const configured = success(await cli(t, fixture, args, '{"directory":"data/records"}'));
  assert.equal(configured.storeId, "records");
  assert.equal(Object.hasOwn(configured, "directory"), false);
  await writeData({}, fixture.root, "records", "item", "create", { kind: "value", value: { name: "keep", count: 1 } });
  const removed = success(await cli(t, fixture, ["data", "store", "remove", "records", "--output", "json"]));
  assert.equal(removed.dataRetained, true);
  failure(await cli(t, fixture, ["data", "read", "item", "--store", "records", "--output", "json"]), "STORE_NOT_FOUND");
  success(await cli(t, fixture, args, '{"directory":"data/records"}'));
  assert.deepEqual(success(await cli(t, fixture, ["data", "read", "item", "--store", "records", "--output", "json"])).value, { name: "keep", count: 1 });
});

test("CLI list/read/validate and dry-run produce no Project filesystem writes", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  const before = await snapshotTree(fixture.root);
  for (const args of [
    ["data", "list", "--store", "records"], ["data", "has", "missing", "--store", "records"],
    ["data", "store", "list"], ["data", "store", "read", "records"],
    ["data", "validate", "--model", "record.json", "--value", '{"name":"candidate","count":0}'],
    ["data", "create", "planned", "--store", "records", "--value", '{"name":"dry","count":0}', "--dry-run"]
  ]) success(await cli(t, fixture, [...args, "--output", "json"]));
  assert.deepEqual(await snapshotTree(fixture.root), before);
});

test("CLI opaque Payload export writes exact bytes and keeps raw stdout free of receipts", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore("files", "record.json", "data");
  const bytes = Buffer.from([0, 255, 128, 10, 65]);
  success(await cli(t, fixture, ["data", "create", "item.bin", "--store", "files", "--payload-file", "-", "--content-type", "application/octet-stream", "--output", "json"], bytes));
  const out = await cli(t, fixture, ["data", "export", "item.bin", "--store", "files", "--as", "payload", "--out", "-"]);
  assert.equal(out.code, 0, out.stderr); assert.equal(out.stderr, ""); assert.deepEqual(out.bytes, bytes);
  failure(await cli(t, fixture, ["data", "export", "item.bin", "--store", "files", "--as", "payload", "--out", "-", "--output", "json"]), "INVALID_ARGUMENT");
  const target = join(fixture.directory, "export.bin"); await fs.writeFile(target, "retained");
  failure(await cli(t, fixture, ["data", "export", "item.bin", "--store", "files", "--as", "payload", "--out", target, "--output", "json"]), "ALREADY_EXISTS");
  assert.equal(await fs.readFile(target, "utf8"), "retained");
});

test("Store read reports raw Runtime Payload capability without claiming JSON value decoding", { timeout: 15_000 }, async (t) => {
  const fixture = await businessFixture(t);
  await initializeProjectModelRegistrations({}, { root: fixture.root });
  await fixture.createStore("raw-files", "memsphere/run/artifact.json", "data");
  const result = success(await cli(t, fixture, ["data", "store", "read", "raw-files", "--output", "json"]));
  assert.equal(result.status, "available");
  assert.equal(result.capabilities.payload, true); assert.equal(result.capabilities.value, false);
  assert.equal(result.capabilities.conditionalWrite, false); assert.equal(result.capabilities.edit, false);
  assert.deepEqual(result.contentTypeExtensions["application/json"], [".json"]);
});

test("Store discovery does not advertise an incompatible existing raw ValueStore as available", { timeout: 15_000 }, async (t) => {
  const fixture = await businessFixture(t);
  await initializeProjectModelRegistrations({}, { root: fixture.root });
  const configFile = join(fixture.root, "config.json"); const project = JSON.parse(await fs.readFile(configFile, "utf8"));
  project.dataStores = { "raw-values": { model: "memsphere/run/artifact.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/raw-values" } } };
  await fs.writeFile(configFile, JSON.stringify(project));
  const before = await snapshotTree(fixture.root);
  const read = success(await cli(t, fixture, ["data", "store", "read", "raw-values", "--output", "json"]));
  const list = success(await cli(t, fixture, ["data", "store", "list", "--output", "json"]));
  assert.deepEqual(await snapshotTree(fixture.root), before);
  assert.equal(read.status, "unavailable");
  assert.equal(list.items[0].status, "unavailable");
  assert.equal(read.errorCode, "STORE_INCOMPATIBLE");
  assert.equal(list.items[0].errorCode, "STORE_INCOMPATIBLE");
  assert.equal(read.error, undefined); assert.equal(list.items[0].error, undefined);
  assert.deepEqual(read.capabilities, { value: false, payload: false, conditionalWrite: false, update: false, upsert: false, edit: false });
});

test("Store discovery keeps missing and Runtime-unsupported models unavailable without opening data directories", { timeout: 15_000 }, async (t) => {
  const fixture = await businessFixture(t, { "advanced.json": { anyOf: [{ type: "string" }, { type: "number" }] } });
  const configFile = join(fixture.root, "config.json"); const project = JSON.parse(await fs.readFile(configFile, "utf8"));
  project.dataStores = Object.fromEntries(["missing", "advanced"].map(id => [id, {
    model: `${id}.json`, kind: "value", factory: "memsphere/filesystem-json", config: { directory: `data/${id}` }
  }]));
  await fs.writeFile(configFile, JSON.stringify(project));
  const before = await snapshotTree(fixture.root);
  const list = success(await cli(t, fixture, ["data", "store", "list", "--output", "json"]));
  assert.deepEqual(list.items.map((item: any) => [item.storeId, item.status]), [["advanced", "unavailable"], ["missing", "unavailable"]]);
  for (const id of ["missing", "advanced"]) {
    const read = success(await cli(t, fixture, ["data", "store", "read", id, "--output", "json"]));
    assert.equal(read.status, "unavailable");
    assert.equal(read.error, undefined);
    assert.equal(read.errorCode, id === "missing" ? "MODEL_NOT_FOUND" : "MODEL_RUNTIME_UNSUPPORTED");
    assert.deepEqual(read.capabilities, { value: false, payload: false, conditionalWrite: false, update: false, upsert: false, edit: false });
  }
  assert.deepEqual(await snapshotTree(fixture.root), before);
});

test("Factory delete followed by CLI recreation cannot reuse a stale client revision", { timeout: 15_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  await writeData({}, fixture.root, "records", "item", "create", { kind: "value", value: { name: "initial", count: 0 } });
  const directory = join(fixture.root, "data/records");
  const deleted = await filesystemWorker(t, directory, { operation: "delete", expectedRevision: "1" });
  deleted.send("start"); assert.equal((await deleted.next("result")).value, true);
  const recreated = success(await cli(t, fixture, ["data", "create", "item", "--store", "records", "--value", '{"name":"recreated","count":1}', "--output", "json"]));
  assert.equal(recreated.revision, "2");
  for (const operation of ["update", "delete"]) {
    const stale = await filesystemWorker(t, directory, { operation, expectedRevision: "1", value: { name: "stale", count: 2 } });
    stale.send("start"); assert.equal((await stale.next("result")).code, "REVISION_CONFLICT");
  }
  assert.deepEqual((await readData({}, fixture.root, "records", "item")).value, { name: "recreated", count: 1 });
});

test("data upsert CLI creates then replaces a whole value and dry-run leaves data unchanged", async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  const args = ["data", "upsert", "item", "--store", "records", "--output", "json"];
  assert.equal(success(await cli(t, fixture, [...args, "--value-file", "-"], '{"name":"first","count":1,"items":[2]}')).revision, "1");
  assert.equal(success(await cli(t, fixture, [...args, "--value", '{"name":"second","count":2}'])).revision, "2");
  assert.deepEqual((await readData({}, fixture.root, "records", "item")).value, { name: "second", count: 2 });
  success(await cli(t, fixture, [...args, "--value", '{"name":"dry","count":3}', "--dry-run"]));
  assert.equal((await readData({}, fixture.root, "records", "item")).revision, "2");
  await fixture.createStore("files", "record.json", "data");
  failure(await cli(t, fixture, ["data", "upsert", "item.json", "--store", "files", "--value", '{"name":"x","count":0}', "--output", "json"]), "UNSUPPORTED_CAPABILITY");
});

test("TOS update policy errors are reported before consuming stdin or resolving cloud credentials", { timeout: 15_000 }, async t => {
  const fixture = await businessFixture(t);
  const path = join(fixture.root, "config.json"), project = JSON.parse(await fs.readFile(path, "utf8"));
  project.dataStores = Object.fromEntries(["raw", "revision"].map(mode => [mode, { kind: "data", factory: "memsphere/tos", model: "record.json", config: { mode, region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "test-bucket", prefix: `${mode}/`, credentials: { source: "env", accessKeyIdEnv: "MEMSPHERE_MISSING_PROBE_AK", accessKeySecretEnv: "MEMSPHERE_MISSING_PROBE_SK" } } }]));
  await fs.writeFile(path, JSON.stringify(project));
  failure(await cli(t, fixture, ["data", "update", "item", "--store", "revision", "--value-file", "-", "--output", "json"], undefined, true), "INVALID_ARGUMENT");
  failure(await cli(t, fixture, ["data", "update", "item", "--store", "revision", "--expected-revision", "*", "--value-file", "-", "--output", "json"], undefined, true), "INVALID_ARGUMENT");
  failure(await cli(t, fixture, ["data", "update", "item", "--store", "raw", "--value-file", "-", "--output", "json"], undefined, true), "UNSUPPORTED_CAPABILITY");
});
