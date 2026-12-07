import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { readFile, writeFile, mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { businessFixture, snapshotTree } from "../../helpers/business-data.js";
import { commitModelOperation, optionalFileBytes, readModelOperationStamp, recoverModelOperation, withModelMaintenance } from "../../../src/project/model-operation.js";
import { createProjectModelHost } from "../../../src/project/models.js";

async function worker(t: TestContext, root: string, request: object) {
  const child = fork(new URL("../../fixtures/model-operation-worker.ts", import.meta.url), [root, JSON.stringify(request)], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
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

test("Model writes through an aliased Project root target the same physical Project", async t => {
  const f = await setup(t);
  const alias = join(f.directory, "project-alias");
  await symlink(f.root, alias, process.platform === "win32" ? "junction" : "dir");
  const path = join(alias, "models/json-schema/draft-07/existing.json");
  await withModelMaintenance(alias, () => commitModelOperation(alias, "model.update", [
    { path, before: Buffer.from("before\n"), after: Buffer.from("updated\n") }
  ]));
  assert.equal(await readFile(f.definition, "utf8"), "updated\n");
  assert.equal(await readModelOperationStamp(alias), await readModelOperationStamp(f.root));
});

test("Interrupted model writes through an aliased Project root roll back in the physical Project", async t => {
  const f = await setup(t);
  const alias = join(f.directory, "project-alias");
  await symlink(f.root, alias, process.platform === "win32" ? "junction" : "dir");
  const path = join(alias, "models/json-schema/draft-07/existing.json");
  await assert.rejects(withModelMaintenance(alias, () => commitModelOperation(alias, "model.update", [
    { path, before: Buffer.from("before\n"), after: Buffer.from("interrupted\n") }
  ], { afterFile: async () => { throw new Error("interrupted write"); } })), /interrupted write/);
  assert.equal(await readFile(f.definition, "utf8"), "before\n");
  assert.match(await readModelOperationStamp(f.root), /:recovered$/);
  assert.equal(await readModelOperationStamp(alias), await readModelOperationStamp(f.root));
});

for (const pause of ["pending", "file-0", "file-1", "file-2"]) {
  test(`Killed model writer at ${pause}: pure reads fail, a different request restores before preflight`, { timeout: 30_000 }, async t => {
    const f = await setup(t);
    const writing = await worker(t, f.root, { mode: "write", pause });
    writing.start(); await writing.next("paused"); writing.child.kill("SIGKILL"); await writing.exit;
    const pending = await snapshotTree(f.root);
    await assert.rejects(readModelOperationStamp(f.root), { code: "MODEL_OPERATION_PENDING" });
    await assert.rejects(createProjectModelHost({}, { root: f.root }), { code: "MODEL_OPERATION_PENDING" });
    assert.deepEqual(await snapshotTree(f.root), pending, "Reads must not create locks, repair files or advance the journal");
    const next = await worker(t, f.root, { mode: "new-write" });
    next.start(); const result = await next.next("result"); await next.exit;
    assert.equal(result.ok, true, result.message);
    assert.equal(await readFile(f.definition, "utf8"), "before\n");
    assert.deepEqual(await readFile(join(f.root, "config.json")), f.config);
    assert.equal(await optionalFileBytes(join(f.root, "models/registrations/project/created.json")), undefined);
    assert.equal(await readFile(join(f.root, "models/json-schema/draft-07/new-request.json"), "utf8"), "new request\n");
    assert.match(await readModelOperationStamp(f.root), /:committed$/);
  });
}

for (const pause of ["pending", "file-0"]) {
  test(`Recovery itself killed at ${pause}: a fresh process completes it without replay`, { timeout: 30_000 }, async t => {
    const f = await setup(t);
    const writing = await worker(t, f.root, { mode: "write", pause: "file-2" });
    writing.start(); await writing.next("paused"); writing.child.kill("SIGKILL"); await writing.exit;
    const recovering = await worker(t, f.root, { mode: "recover", pause });
    recovering.start(); await recovering.next("paused"); recovering.child.kill("SIGKILL"); await recovering.exit;
    await assert.rejects(readModelOperationStamp(f.root), { code: "MODEL_OPERATION_PENDING" });
    const retry = await worker(t, f.root, { mode: "recover" });
    retry.start(); const result = await retry.next("result"); await retry.exit;
    assert.equal(result.ok, true, result.message);
    assert.equal(await readFile(f.definition, "utf8"), "before\n");
    assert.deepEqual(await readFile(join(f.root, "config.json")), f.config);
    assert.equal(await optionalFileBytes(join(f.root, "models/registrations/project/created.json")), undefined);
    assert.match(await readModelOperationStamp(f.root), /:recovered$/);
    const settled = await snapshotTree(f.root);
    await recoverModelOperation(f.root);
    assert.deepEqual(await snapshotTree(f.root), settled);
  });
}

test("Recovery preserves external newer content and keeps the Project unavailable until conflict is addressed", { timeout: 30_000 }, async t => {
  const f = await setup(t);
  const writing = await worker(t, f.root, { mode: "write", pause: "file-0" });
  writing.start(); await writing.next("paused"); writing.child.kill("SIGKILL"); await writing.exit;
  await writeFile(f.definition, "external newer content\n");
  await assert.rejects(recoverModelOperation(f.root), { code: "MODEL_OPERATION_CONFLICT" });
  assert.equal(await readFile(f.definition, "utf8"), "external newer content\n");
  await assert.rejects(readModelOperationStamp(f.root), { code: "MODEL_OPERATION_PENDING" });
  await writeFile(f.definition, "before\n");
  await withModelMaintenance(f.root, async () => {});
  assert.match(await readModelOperationStamp(f.root), /:recovered$/);
});

test("A symlink cannot redirect a journal write or recovery into another directory", { skip: process.platform === "win32" }, async t => {
  const f = await setup(t);
  const outside = join(f.directory, "outside"); await mkdir(outside);
  await symlink(outside, join(f.root, "models/json-schema/draft-07/alias"));
  await assert.rejects(commitModelOperation(f.root, "symlink", [{ path: join(f.root, "models/json-schema/draft-07/alias/escape.json"), before: undefined, after: Buffer.from("bad") }]), { code: "MODEL_OPERATION_CONFLICT" });
  assert.equal(await optionalFileBytes(join(outside, "escape.json")), undefined);
});

for (const running of ["write", "recover"] as const) {
  test(`Journal admission rejects a second writer and recovery while ${running} is active`, { timeout: 30_000 }, async t => {
    const f = await setup(t);
    if (running === "recover") {
      const interrupted = await worker(t, f.root, { mode: "write", pause: "file-0" });
      interrupted.start(); await interrupted.next("paused");
      interrupted.child.kill("SIGKILL"); await interrupted.exit;
    }
    const active = await worker(t, f.root, { mode: running, pause: "pending" });
    active.start(); await active.next("paused");
    const heldClaims = [".runtime/model-operation.claim", ".runtime/config.json.lock", ".runtime/shared-store.lock"];
    const before = await snapshotTree(f.root, heldClaims);
    const alias = join(f.directory, "active-alias");
    await symlink(f.root, alias, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(withModelMaintenance(alias, async () => { assert.fail("Busy request must not run preflight"); }), { code: "MODEL_OPERATION_BUSY" });
    await assert.rejects(recoverModelOperation(f.root), { code: "MODEL_OPERATION_BUSY" });
    const other = await worker(t, f.root, { mode: "new-write" });
    other.start(); const result = await other.next("result"); await other.exit;
    assert.equal(result.code, "MODEL_OPERATION_BUSY");
    assert.deepEqual(await snapshotTree(f.root, heldClaims), before, "Rejected requests must not change the active journal or files");
    active.child.send("continue");
    assert.equal((await active.next("result")).ok, true); await active.exit;
    await withModelMaintenance(f.root, async () => {});
    assert.match(await readModelOperationStamp(f.root), running === "write" ? /:committed$/ : /:recovered$/);
  });
}
