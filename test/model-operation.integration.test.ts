import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { businessFixture, snapshotTree } from "./helpers/business-data.js";
import { assertModelOperationStamp, commitModelOperation, optionalFileBytes, readModelOperationStamp, recoverModelOperation, withModelMaintenance } from "../src/project/model-operation.js";
import { withNativeFileLock } from "../src/file-lock.js";

async function worker(t: TestContext, root: string, request: object) {
  const child = fork(new URL("./fixtures/model-operation-worker.ts", import.meta.url), [root, JSON.stringify(request)], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  type Message = { type: string; ok?: boolean; code?: string; message?: string };
  const messages: Message[] = [];
  const waiters = new Map<string, { resolve: (message: Message) => void; reject: (cause: Error) => void }>();
  let exited = false, stderr = "";
  child.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.on("message", (message: Message) => {
    const waiter = waiters.get(message.type);
    if (waiter) { waiters.delete(message.type); waiter.resolve(message); } else messages.push(message);
  });
  const exit = new Promise<void>(resolve => child.once("exit", () => {
    exited = true;
    for (const waiter of waiters.values()) waiter.reject(new Error(`Worker exited before IPC barrier: ${stderr}`));
    waiters.clear(); resolve();
  }));
  t.after(async () => { if (!exited) child.kill("SIGKILL"); await exit; });
  const next = (type: string): Promise<Message> => {
    const index = messages.findIndex(message => message.type === type);
    if (index >= 0) return Promise.resolve(messages.splice(index, 1)[0]);
    if (exited) return Promise.reject(new Error(`Worker exited: ${stderr}`));
    return new Promise((resolve, reject) => { waiters.set(type, { resolve, reject }); });
  };
  await next("ready");
  return { child, next, exit, start: () => child.send("start") };
}
async function setup(t: TestContext) {
  const f = await businessFixture(t);
  const definition = join(f.root, "models/json-schema/draft-07/existing.json");
  await writeFile(definition, "before\n");
  return { ...f, definition, config: await readFile(join(f.root, "config.json")) };
}

test("model transactions that change config hold its file lock and can roll back without reacquiring it", async t => {
  const f = await setup(t);
  const configPath = join(f.root, "config.json");
  const after = Buffer.from(JSON.stringify({ ...JSON.parse(f.config.toString()), modelsDirectory: "next-models" }));
  await assert.rejects(withModelMaintenance(f.root, () => commitModelOperation(f.root, "config-test", [
    { path: configPath, before: f.config, after }
  ], { afterPending: () => withNativeFileLock(join(f.root, ".runtime", "config.json.lock"), async () => {}, { timeoutMs: 50 }) })), { code: "LOCK_TIMEOUT" });
  assert.deepEqual(await readFile(configPath), f.config);
  assert.match(await readModelOperationStamp(f.root), /:recovered$/);
  await withModelMaintenance(f.root, () => commitModelOperation(f.root, "config-test", [{ path: configPath, before: f.config, after }]));
  assert.deepEqual(await readFile(configPath), after);
});

test("Failure rolls back all published files and retains a changed stamp to reject cached reads", async t => {
  const f = await setup(t);
  const stamp = await readModelOperationStamp(f.root);
  const created = join(f.root, "models/json-schema/draft-07/new/deep.json");
  await assert.rejects(withModelMaintenance(f.root, () => commitModelOperation(f.root, "failure", [
    { path: f.definition, before: Buffer.from("before\n"), after: Buffer.from("after\n") },
    { path: created, before: undefined, after: Buffer.from("created\n") }
  ], { afterFile: async index => { if (index === 1) throw new Error("injected failure"); } })), /injected failure/);
  assert.equal(await readFile(f.definition, "utf8"), "before\n");
  assert.equal(await optionalFileBytes(created), undefined);
  await assert.rejects(readFile(join(f.root, "models/json-schema/draft-07/new")), { code: "ENOENT" });
  await assert.rejects(assertModelOperationStamp(f.root, stamp), { code: "MODEL_READ_CONFLICT" });
});

test("Conflicts and targets outside model roots fail before any journal or target write", async t => {
  const f = await setup(t);
  await withModelMaintenance(f.root, async () => {}); // Create the permanent admission inode, not a journal.
  const snapshot = await snapshotTree(f.root);
  await assert.rejects(commitModelOperation(f.root, "wrong-before", [{ path: f.definition, before: Buffer.from("wrong"), after: Buffer.from("bad") }]), { code: "MODEL_OPERATION_CONFLICT" });
  await assert.rejects(commitModelOperation(f.root, "out-of-scope", [{ path: join(f.root, "memory/forbidden.json"), before: undefined, after: Buffer.from("bad") }]), { code: "MODEL_OPERATION_DAMAGED" });
  assert.deepEqual(await snapshotTree(f.root), snapshot);
});

test("Completed staging state stays readable after Project publication without acting on old paths", async t => {
  const f = await setup(t);
  await withModelMaintenance(f.root, () => commitModelOperation(f.root, "create-project", [{ path: f.definition, before: Buffer.from("before\n"), after: Buffer.from("published\n") }]));
  const published = join(f.directory, "published"); await rename(f.root, published);
  assert.match(await readModelOperationStamp(published), /:committed$/);
  await recoverModelOperation(published);
  assert.equal(await readFile(join(published, "models/json-schema/draft-07/existing.json"), "utf8"), "published\n");
});

test("ordinary model operations cannot write business records and the narrow upgrade cannot target Store metadata", async t => {
  const f = await businessFixture(t); await f.createStore();
  const path = join(f.root, "data/records/record.json");
  await assert.rejects(withModelMaintenance(f.root, () => commitModelOperation(f.root, "model.update", [{ path, before: undefined, after: Buffer.from("{}") }])) , { code: "MODEL_OPERATION_DAMAGED" });
  const { openContextControl } = await import("../src/project/context-control.js"); await openContextControl(f.root, true);
  const metadata = join(f.root, "data/context_control/runs/.memsphere-json-store/invalid.json");
  await assert.rejects(withModelMaintenance(f.root, () => commitModelOperation(f.root, "context-control.outputs-upgrade", [{ path: metadata, before: undefined, after: Buffer.from("{}") }])) , { code: "MODEL_OPERATION_DAMAGED" });
});

test("Maintenance proceeds while the obsolete Project settings lock is held", async t => {
  const f = await setup(t);
  await mkdir(join(f.root, ".runtime"), { recursive: true });
  await withNativeFileLock(join(f.root, ".runtime/settings.lock"), async () => {
    await withModelMaintenance(f.root, () => commitModelOperation(f.root, "no-project-lock", [
      { path: f.definition, before: Buffer.from("before\n"), after: Buffer.from("updated\n") }
    ]));
    assert.equal(await readFile(f.definition, "utf8"), "updated\n");
  });
});
