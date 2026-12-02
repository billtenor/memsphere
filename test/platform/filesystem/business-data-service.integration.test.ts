import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { removeBusinessStore, getBusinessBinding, openBusinessStore } from "../../../src/project/business-stores.js";
import { writeData, readData, exportData } from "../../../src/project/data-service.js";
import { businessFixture, snapshotTree } from "../../helpers/business-data.js";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runGit } from "../../../src/git.js";
import { resolveWorkspaceIdentity } from "../../../src/project/workspace.js";

test("both filesystem Store kinds retain data in explicitly configured absolute directories outside the Project", async (t) => {
  const { root, directory, createStore } = await businessFixture(t);
  for (const kind of ["value", "data"] as const) {
    const storeId = `external-${kind}`; const external = join(directory, "outside", kind);
    const config = { directory: external }; const id = kind === "value" ? "item" : "item.json";
    const value = { name: storeId, count: 1 };
    assert.equal((await createStore(storeId, "record.json", kind, config)).directory, external);
    await writeData({}, root, storeId, id, "create", { kind: "value", value });
    const reopened = await openBusinessStore({}, root, storeId);
    assert.equal(reopened.directory, external); assert.equal(reopened.binding.config.directory, external);
    assert.deepEqual((await readData({}, root, storeId, id)).value, value);
    assert.equal((await fs.stat(join(external, "item.json"))).isFile(), true);
    const dataBefore = await snapshotTree(external);
    const removed = await removeBusinessStore({}, root, storeId);
    assert.equal(removed.dataRetained, true); assert.equal(removed.directory, external);
    await assert.rejects(openBusinessStore({}, root, storeId), { code: "STORE_NOT_FOUND" });
    assert.deepEqual(await snapshotTree(external), dataBefore);
    await createStore(storeId, "record.json", kind, config);
    assert.deepEqual((await readData({}, root, storeId, id)).value, value);
    assert.deepEqual(await snapshotTree(external), dataBefore);
  }
});

test("parent-relative Store paths resolve from the Registry Project root and cannot alias an existing absolute binding", async (t) => {
  const { root, directory, createStore } = await businessFixture(t);
  for (const kind of ["value", "data"] as const) {
    const storeId = `absolute-${kind}`; const relativeId = `relative-${kind}`;
    const external = join(directory, "outside", kind); const relativeConfig = { directory: `../outside/${kind}` };
    await createStore(storeId, "record.json", kind, { directory: external });
    const before = await snapshotTree(directory);
    await assert.rejects(createStore(relativeId, "record.json", kind, relativeConfig, true), { code: "STORE_PATH_CONFLICT" });
    assert.deepEqual(await snapshotTree(directory), before);
    await removeBusinessStore({}, root, storeId);
    assert.equal((await createStore(relativeId, "record.json", kind, relativeConfig)).directory, external);
    const id = kind === "value" ? "item" : "item.json"; const value = { name: relativeId, count: 2 };
    await writeData({}, root, relativeId, id, "create", { kind: "value", value });
    assert.equal((await getBusinessBinding(root, relativeId)).directory, external);
    assert.deepEqual((await readData({}, root, relativeId, id)).value, value);
    assert.equal((await fs.stat(join(external, "item.json"))).isFile(), true);
  }
});

test("Store directories resolve at Project root and aliases/overlap/system Store IDs are rejected", async (t) => {
  const { root, directory, createStore } = await businessFixture(t); await createStore();
  assert.equal((await getBusinessBinding(root, "records")).directory, join(root, "data/records"));
  for (const path of ["data/records", "data/records/nested", "data", "models/registrations/system", "memory", "runs", "archives", ".runtime", "backups/model-registration"]) {
    await assert.rejects(createStore("conflict", "record.json", "value", { directory: path }, true), { code: "STORE_PATH_CONFLICT" }, path);
  }
  const alias = join(directory, "alias"); await fs.symlink(join(root, "data/records"), alias, "junction");
  await assert.rejects(createStore("alias", "record.json", "value", { directory: alias }, true), { code: "STORE_PATH_CONFLICT" });
  for (const id of ["models/system/raw", "memsphere/model-registrations", "memsphere/run/artifact/current"]) await assert.rejects(createStore(id), { code: "SYSTEM_STORE_FORBIDDEN" });
});

test("DataStore registration refuses unknown implementation metadata and symlink contents", async (t) => {
  const { root, directory, createStore } = await businessFixture(t);
  const unknown = join(root, "data/unknown"); await fs.mkdir(unknown, { recursive: true });
  await fs.writeFile(join(unknown, ".memsphere-foreign-metadata"), "must retain");
  await assert.rejects(createStore("unknown", "record.json", "data", { directory: unknown }, true), { code: "STORE_INCOMPATIBLE" });
  const linked = join(root, "data/linked"); await fs.mkdir(linked);
  const foreign = join(directory, "outside"); await fs.mkdir(foreign);
  await fs.symlink(foreign, join(linked, "link"), "junction");
  await assert.rejects(createStore("linked", "record.json", "data", { directory: linked }, true), { code: "STORE_INCOMPATIBLE" });
  assert.equal(await fs.readFile(join(unknown, ".memsphere-foreign-metadata"), "utf8"), "must retain");
});

test("streaming Payload export publishes only complete bytes and preserves existing targets", async t => {
  const { root, directory, createStore } = await businessFixture(t);
  await createStore("files", "record.json", "data");
  const parts = [Buffer.alloc(128 * 1024, 1), Buffer.alloc(128 * 1024, 2)];
  await writeData({}, root, "files", "item.json", "create", { kind: "payload-stream", contentType: "application/json", content: { stream: () => new ReadableStream<Uint8Array>({ start(output) { for (const part of parts) output.enqueue(part); output.close(); } }) } });
  const target = join(directory, "streamed.json");
  const receipt = await exportData({}, root, "files", "item.json", "payload", target);
  assert.equal(receipt?.bytes, 256 * 1024);
  assert.deepEqual(await fs.readFile(target), Buffer.concat(parts));
  await assert.rejects(exportData({}, root, "files", "item.json", "payload", target), { code: "EEXIST" });
  assert.deepEqual(await fs.readFile(target), Buffer.concat(parts));
  assert.deepEqual((await fs.readdir(directory)).filter(name => name.startsWith(".memsphere-export-")), []);
});

test("Embedded Store registration protects Memory in every worktree of its own repository", async (t) => {
  const { root, directory, home, createStore } = await businessFixture(t);
  const repository = join(directory, "repository"); const linked = join(directory, "linked");
  await fs.mkdir(repository);
  await runGit(["init", "-b", "master"], { cwd: repository });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "fixture"], { cwd: repository });
  await runGit(["worktree", "add", "-b", "linked-test", linked], { cwd: repository });
  const mainIdentity = await resolveWorkspaceIdentity(repository); const linkedIdentity = await resolveWorkspaceIdentity(linked);
  assert.equal(mainIdentity.kind, "git"); assert.equal(linkedIdentity.kind, "git");
  assert.equal(mainIdentity.key, linkedIdentity.key); assert.notEqual(mainIdentity.instanceKey, linkedIdentity.instanceKey);
  const memoryPath = "embedded-memory";
  const mainMemory = join(repository, memoryPath); const linkedMemory = join(linked, memoryPath);
  await fs.mkdir(mainMemory); await fs.mkdir(linkedMemory);
  const configFile = join(root, "config.json"); const project = JSON.parse(await fs.readFile(configFile, "utf8"));
  project.store = { type: "embedded", repository_path: repository, memory_path: memoryPath };
  await fs.writeFile(configFile, JSON.stringify(project));
  const storeConfigFile = join(directory, "store-config.json");
  await fs.writeFile(storeConfigFile, JSON.stringify({ directory: linkedMemory }));
  const before = await snapshotTree(directory);
  await assert.rejects(createStore("main-memory", "record.json", "value", { directory: mainMemory }, true), { code: "STORE_PATH_CONFLICT" });
  for (const kind of ["value", "data"] as const) {
    await t.test(`linked Memory rejects ${kind} registration`, async () => {
      await assert.rejects(createStore(`linked-${kind}`, "record.json", kind, { directory: linkedMemory }, true), { code: "STORE_PATH_CONFLICT" });
    });
  }
  await t.test("selected Project CLI rejects linked Memory during dry-run", async () => {
    const cliPath = fileURLToPath(new URL("../../../dist/cli.js", import.meta.url));
    await assert.rejects(promisify(execFile)(process.execPath, [cliPath, "--project", "test-project",
      "data", "store", "create", "linked-cli", "--model", "record.json", "--kind", "value", "--factory", "memsphere/filesystem-json",
      "--config-file", storeConfigFile, "--dry-run", "--output", "json"], { cwd: linked, env: { ...process.env, MEMSPHERE_HOME: home } }),
    (error: unknown) => {
      const failure = error as { code: number; stdout: string; stderr: string };
      assert.equal(failure.code, 1); assert.equal(failure.stdout, "");
      assert.equal(JSON.parse(failure.stderr).error.code, "STORE_PATH_CONFLICT"); return true;
    });
  });
  assert.deepEqual(await snapshotTree(directory), before);
});
