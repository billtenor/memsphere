import assert from "node:assert/strict";
import { once } from "node:events";
import { fork, spawn } from "node:child_process";
import fs from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { writeData, readData } from "../../../src/project/data-service.js";
import { businessFixture, snapshotTree } from "../../helpers/business-data.js";
import { filesystemWorker } from "../../helpers/filesystem-process.js";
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

test("CLI uses external absolute directories for both Store kinds and retains records across re-registration", { timeout: 30_000 }, async (t) => {
  const fixture = await businessFixture(t);
  for (const kind of ["value", "data"] as const) {
    const storeId = `outside-${kind}`; const directory = join(fixture.directory, "external-cli", kind);
    const factory = kind === "value" ? "memsphere/filesystem-json" : "memsphere/filesystem";
    const args = ["data", "store", "create", storeId, "--model", "record.json", "--kind", kind, "--factory", factory, "--config-file", "-", "--output", "json"];
    const config = JSON.stringify({ directory });
    assert.equal(success(await cli(t, fixture, args, config)).storeId, storeId);
    const id = kind === "value" ? "item" : "item.json"; const value = { name: storeId, count: 1 };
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
  await fixture.createStore("files", "record.json", "data");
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
