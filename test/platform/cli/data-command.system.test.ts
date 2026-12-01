import assert from "node:assert/strict";
import { once } from "node:events";
import { fork, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { writeData, readData } from "../../../src/project/data-service.js";
import { businessFixture, snapshotTree } from "../../helpers/business-data.js";
import { filesystemWorker } from "../../helpers/filesystem-process.js";
import { initializeProjectModelRegistrations } from "../../../src/project/model-registration.js";
import { invokeCliModule } from "../../helpers/cli-module.js";
import { ownTestProcess } from "../../helpers/owned-process.js";

const cliPath = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
const loader = new URL("../../../node_modules/tsx/dist/loader.mjs", import.meta.url).href;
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

async function ipcCli(t: TestContext, fixture: Fixture, args: string[], pauseRead = false, signal = t.signal) {
  signal.throwIfAborted();
  const child = fork(new URL("../../fixtures/data-cli-worker.ts", import.meta.url), [JSON.stringify({ args: ["--project", "test-project", ...args], recordPath: join(fixture.root, "data/records/item.json"), pauseRead })], {
    cwd: fixture.cwd, execArgv: ["--import", loader], env: { ...process.env, MEMSPHERE_HOME: fixture.home }, stdio: ["ignore", "pipe", "pipe", "ipc"]
  });
  ownTestProcess(child, signal, fixture.beforeCleanup);
  const messages: string[] = []; const waits = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  const stdout: Buffer[] = []; const stderr: Buffer[] = [];
  child.stdout!.on("data", chunk => stdout.push(chunk)); child.stderr!.on("data", chunk => stderr.push(chunk));
  child.on("message", (message: { type: string }) => {
    const waiter = waits.get(message.type); if (waiter) { waits.delete(message.type); waiter.resolve(); } else messages.push(message.type);
  });
  let closed = false;
  const result = new Promise<Result>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      closed = true; const bytes = Buffer.concat(stdout); const error = Buffer.concat(stderr).toString("utf8");
      for (const waiter of waits.values()) waiter.reject(new Error(`CLI exited before IPC barrier: ${error}`));
      resolve({ code, stdout: bytes.toString("utf8"), stderr: error, bytes });
    });
  });
  const abort = () => {
    for (const waiter of waits.values()) waiter.reject(signal.reason);
    waits.clear();
  };
  signal.addEventListener("abort", abort, { once: true });
  child.once("exit", () => signal.removeEventListener("abort", abort));
  // Observe cancellation before the caller starts awaiting the final receipt.
  void result.catch(() => undefined);
  function next(type: string): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const index = messages.indexOf(type); if (index !== -1) { messages.splice(index, 1); return Promise.resolve(); }
    if (closed) return Promise.reject(new Error(`CLI exited before ${type}`));
    return new Promise((resolve, reject) => waits.set(type, { resolve, reject }));
  }
  await next("ready"); return { next, result, child, send: (message: string) => child.send(message) };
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
  await fixture.createStore("files", "record.json", "payload");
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
  const args = ["data", "store", "create", "records", "--model", "record.json", "--kind", "entity", "--factory", "memsphere/filesystem-json", "--config-file", "-", "--output", "json"];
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

test("CLI uses external absolute directories for both Store kinds and retains records across re-registration", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t);
  for (const kind of ["entity", "payload"] as const) {
    const storeId = `outside-${kind}`; const directory = join(fixture.directory, "external-cli", kind);
    const factory = kind === "entity" ? "memsphere/filesystem-json" : "memsphere/filesystem";
    const args = ["data", "store", "create", storeId, "--model", "record.json", "--kind", kind, "--factory", factory, "--config-file", "-", "--output", "json"];
    const config = JSON.stringify({ directory });
    assert.equal(success(await cli(t, fixture, args, config)).storeId, storeId);
    const id = kind === "entity" ? "item" : "item.json"; const value = { name: storeId, count: 1 };
    // Record creation is setup for the re-registration contract. Keep the
    // registration/removal/re-registration/read sequence in separate processes.
    await writeData({}, fixture.root, storeId, id, "create", { kind: "value", value });
    const receipt = await invokeCliModule(["--project", "test-project", "data", "store", "read", storeId, "--output", "json"], fixture.cwd,
      { ...process.env, MEMSPHERE_HOME: fixture.home }, cliPath);
    assert.equal(receipt.stderr, "");
    const loaded = JSON.parse(receipt.stdout);
    assert.equal(Object.hasOwn(loaded, "directory"), false); assert.equal(Object.hasOwn(loaded, "config"), false); assert.equal(loaded.status, "available");
    assert.deepEqual((await readData({}, fixture.root, storeId, id)).value, value);
    const dataBefore = await snapshotTree(directory);
    const removed = success(await cli(t, fixture, ["data", "store", "remove", storeId, "--output", "json"]));
    assert.equal(removed.dataRetained, true); assert.equal(removed.storeId, storeId);
    assert.deepEqual(await snapshotTree(directory), dataBefore);
    success(await cli(t, fixture, args, config));
    assert.deepEqual(success(await cli(t, fixture, ["data", "read", id, "--store", storeId, "--output", "json"])).value, value);
    assert.deepEqual(await snapshotTree(directory), dataBefore);
  }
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
  const fixture = await businessFixture(t); await fixture.createStore("files", "record.json", "payload");
  const bytes = Buffer.from([0, 255, 128, 10, 65]);
  success(await cli(t, fixture, ["data", "create", "item.bin", "--store", "files", "--payload-file", "-", "--content-type", "application/octet-stream", "--output", "json"], bytes));
  const out = await cli(t, fixture, ["data", "export", "item.bin", "--store", "files", "--as", "payload", "--out", "-"]);
  assert.equal(out.code, 0, out.stderr); assert.equal(out.stderr, ""); assert.deepEqual(out.bytes, bytes);
  failure(await cli(t, fixture, ["data", "export", "item.bin", "--store", "files", "--as", "payload", "--out", "-", "--output", "json"]), "INVALID_ARGUMENT");
  const target = join(fixture.directory, "export.bin"); await fs.writeFile(target, "retained");
  failure(await cli(t, fixture, ["data", "export", "item.bin", "--store", "files", "--as", "payload", "--out", target, "--output", "json"]), "ALREADY_EXISTS");
  assert.equal(await fs.readFile(target, "utf8"), "retained");
});

test("closing stdout after a write returns a read-only receipt on stderr", { timeout: 30_000 }, async t => {
  const fixture = await businessFixture(t);
  await fixture.createStore();
  const child = spawn(process.execPath, [cliPath, "--project", "test-project", "data", "create", "saved-once",
    "--store", "records", "--value", '{"name":"saved","count":0}', "--output", "json"], {
    cwd: fixture.cwd, env: { ...process.env, MEMSPHERE_HOME: fixture.home }, stdio: ["ignore", "pipe", "pipe"]
  });
  ownTestProcess(child, t.signal, fixture.beforeCleanup);
  child.stdout.destroy();
  const stderr: Buffer[] = [];
  child.stderr.on("data", chunk => stderr.push(chunk));
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null);
  assert.equal(code, 1);
  const { error } = JSON.parse(Buffer.concat(stderr).toString());
  assert.equal(error.code, "OUTPUT_RENDER_FAILED");
  assert.deepEqual(error.details, { savedId: "saved-once" });
  assert.deepEqual(error.nextAction.args.slice(0, 4), ["--project", "test-project", "data", "read"]);
  const actual = success(await cli(t, fixture, error.nextAction.args.slice(2)));
  assert.equal(actual.id, "saved-once");
  assert.equal(actual.revision, "1");
  assert.equal(Object.hasOwn(actual, "value"), false);
});

test("a raw export exits cleanly when the consumer closes after the first bytes", { timeout: 30_000 }, async t => {
  const fixture = await businessFixture(t);
  await fixture.createStore("files", "record.json", "payload");
  const bytes = Buffer.alloc(4 * 1024 * 1024, 0xa5);
  success(await cli(t, fixture, ["data", "create", "large.bin", "--store", "files", "--payload-file", "-",
    "--content-type", "application/octet-stream", "--output", "json"], bytes));
  const child = spawn(process.execPath, [cliPath, "--project", "test-project", "data", "export", "large.bin",
    "--store", "files", "--as", "payload", "--out", "-"], {
    cwd: fixture.cwd, env: { ...process.env, MEMSPHERE_HOME: fixture.home }, stdio: ["ignore", "pipe", "pipe"]
  });
  ownTestProcess(child, t.signal, fixture.beforeCleanup);
  const stderr: Buffer[] = [];
  child.stderr.on("data", chunk => stderr.push(chunk));
  let prefix: Buffer | undefined;
  child.stdout.once("data", chunk => {
    prefix = chunk;
    child.stdout.destroy();
  });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.ok(prefix && prefix.length > 0 && prefix.length < bytes.length);
  assert.deepEqual(prefix, bytes.subarray(0, prefix.length));
  const diagnostic = Buffer.concat(stderr).toString();
  assert.match(diagnostic, /OUTPUT_PIPE_CLOSED/);
  assert.doesNotMatch(diagnostic, /Unhandled|at Socket|EPIPE/);
  const retry = await cli(t, fixture, ["data", "export", "large.bin", "--store", "files", "--as", "payload", "--out", "-"]);
  assert.equal(retry.code, 0, retry.stderr);
  assert.deepEqual(retry.bytes, bytes);
});

test("CLI and direct Factory conditional writes use the same cross-process record lock", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  await writeData({}, fixture.root, "records", "item", "create", { kind: "value", value: { name: "initial", count: 0 } });
  const factory = await filesystemWorker(t, join(fixture.root, "data/records"), { operation: "update", expectedRevision: "1", pause: "after-lock", value: { name: "factory", count: 1 } });
  const command = await ipcCli(t, fixture, ["data", "update", "item", "--store", "records", "--value", '{"name":"CLI","count":2}', "--expected-revision", "1", "--output", "json"]);
  factory.send("start"); await factory.next("paused");
  command.send("start"); await command.next("waiting");
  factory.send("continue"); assert.equal((await factory.next("result")).ok, true);
  failure(await command.result, "REVISION_CONFLICT");
  assert.deepEqual((await readData({}, fixture.root, "records", "item")).value, { name: "factory", count: 1 });
});

test("two CLI edits that capture the same revision commit exactly one complete patch", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t); await fixture.createStore();
  await writeData({}, fixture.root, "records", "item", "create", { kind: "value", value: { name: "original", count: 0 } });
  const first = await ipcCli(t, fixture, ["data", "edit", "item", "--store", "records", "--patch", '[{"op":"replace","path":"/name","value":"first"}]', "--output", "json"], true);
  const second = await ipcCli(t, fixture, ["data", "edit", "item", "--store", "records", "--patch", '[{"op":"replace","path":"/count","value":2}]', "--output", "json"], true);
  first.send("start"); second.send("start");
  await Promise.all([first.next("captured"), second.next("captured")]);
  first.send("continue"); assert.equal(success(await first.result).revision, "2");
  second.send("continue"); failure(await second.result, "REVISION_CONFLICT");
  const final = await readData({}, fixture.root, "records", "item");
  assert.equal(final.revision, "2"); assert.deepEqual(final.value, { name: "first", count: 0 });
});

test("Store read reports raw Runtime Payload capability without claiming JSON value decoding", { timeout: 15_000 }, async (t) => {
  const fixture = await businessFixture(t);
  await initializeProjectModelRegistrations({}, { root: fixture.root });
  await fixture.createStore("raw-files", "memsphere/run/artifact.json", "payload");
  const result = success(await cli(t, fixture, ["data", "store", "read", "raw-files", "--output", "json"]));
  assert.equal(result.status, "available");
  assert.equal(result.capabilities.payload, true); assert.equal(result.capabilities.value, false);
  assert.equal(result.capabilities.conditionalWrite, false); assert.equal(result.capabilities.edit, false);
  assert.deepEqual(result.contentTypeExtensions["application/json"], [".json"]);
});

test("Store discovery does not advertise an incompatible existing raw EntityStore as available", { timeout: 15_000 }, async (t) => {
  const fixture = await businessFixture(t);
  await initializeProjectModelRegistrations({}, { root: fixture.root });
  const configFile = join(fixture.root, "config.json"); const project = JSON.parse(await fs.readFile(configFile, "utf8"));
  project.dataStores = { "raw-values": { model: "memsphere/run/artifact.json", kind: "entity", factory: "memsphere/filesystem-json", config: { directory: "data/raw-values" } } };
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
    model: `${id}.json`, kind: "entity", factory: "memsphere/filesystem-json", config: { directory: `data/${id}` }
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
  await fixture.createStore("files", "record.json", "payload");
  failure(await cli(t, fixture, ["data", "upsert", "item.json", "--store", "files", "--value", '{"name":"x","count":0}', "--output", "json"]), "UNSUPPORTED_CAPABILITY");
});

for (const mode of ["abort", "fixture-cleanup"] as const) {
  test(`data IPC worker waiting at its read barrier exits before fixture deletion on ${mode}`, { timeout: 15_000 }, async t => {
    const fixture = await businessFixture(t);
    await fixture.createStore();
    await writeData({}, fixture.root, "records", "item", "create", { kind: "value", value: { name: "before", count: 1 } });
    const controller = new AbortController();
    const command = await ipcCli(t, fixture, ["data", "edit", "item", "--store", "records", "--patch", '[{"op":"replace","path":"/name","value":"after"}]', "--output", "json"], true, controller.signal);
    command.send("start");
    await command.next("captured");
    fixture.beforeCleanup(async () => {
      assert.ok(command.child.exitCode !== null || command.child.signalCode !== null, "IPC worker must exit before the fixture can be deleted");
    });
    if (mode === "abort") {
      const exit = once(command.child, "exit");
      const blocked = command.next("never");
      const rejected = assert.rejects(blocked, { name: "AbortError" });
      controller.abort();
      await rejected;
      await exit;
      assert.ok((await fs.stat(fixture.root)).isDirectory());
    }
  });
}

test("TOS update policy errors are reported before consuming stdin or resolving cloud credentials", { timeout: 15_000 }, async t => {
  const fixture = await businessFixture(t);
  const path = join(fixture.root, "config.json"), project = JSON.parse(await fs.readFile(path, "utf8"));
  project.dataStores = Object.fromEntries(["raw", "revision"].map(mode => [mode, { kind: "payload", factory: "memsphere/tos", model: "record.json", config: { mode, region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "test-bucket", prefix: `${mode}/`, credentials: { source: "env", accessKeyIdEnv: "MEMSPHERE_MISSING_PROBE_AK", accessKeySecretEnv: "MEMSPHERE_MISSING_PROBE_SK" } } }]));
  await fs.writeFile(path, JSON.stringify(project));
  failure(await cli(t, fixture, ["data", "update", "item", "--store", "revision", "--value-file", "-", "--output", "json"], undefined, true), "INVALID_ARGUMENT");
  failure(await cli(t, fixture, ["data", "update", "item", "--store", "revision", "--expected-revision", "*", "--value-file", "-", "--output", "json"], undefined, true), "INVALID_ARGUMENT");
  failure(await cli(t, fixture, ["data", "update", "item", "--store", "raw", "--value-file", "-", "--output", "json"], undefined, true), "UNSUPPORTED_CAPABILITY");
});
