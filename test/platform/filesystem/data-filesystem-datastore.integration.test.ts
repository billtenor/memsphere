import assert from "node:assert/strict";
import fs, { mkdtemp, mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Config } from "../../../src/data/api/config.js";
import type { Data } from "../../../src/data/api/data.js";
import type { AppendableDataStore } from "../../../src/data/api/data-store.js";
import { FilesystemDataStoreFactory } from "../../../src/data/extensions/filesystem-datastore/index.js";
import { bytesContent } from "../../../src/data/extensions/shared/payload.js";

const MODEL = "example/file-v1.json";
const STORE = "example/files";
const factory = new FilesystemDataStoreFactory();

async function withDirectory(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "memsphere-data-filesystem-"));
  try { await action(directory); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

async function withStore(action: (store: AppendableDataStore, directory: string) => Promise<void>): Promise<void> {
  await withDirectory(async (directory) => {
    await action(await factory.createStore({}, STORE, MODEL, new Config({ directory })), directory);
  });
}

function data(id: string, bytes: Uint8Array | string = new Uint8Array([0, 255, 128, 13, 10, 0]), contentType = "application/octet-stream", model = MODEL): Data {
  return { id, model, payload: { contentType, content: bytesContent(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes) } };
}

test("relative IDs validate every segment and never interpret traversal or Windows paths", async () => {
  await withStore(async (store, directory) => {
    const invalid = ["../outside.bin", "nested/CON/file.bin"];
    for (const id of invalid) {
      await assert.rejects(store.create({}, data(id)));
      await assert.rejects(store.update({}, data(id)));
      await assert.rejects(store.get({}, id));
      await assert.rejects(store.has({}, id));
      await assert.rejects(store.delete({}, id));
    }
    assert.deepEqual(await readdir(directory), []);
    await store.create({}, data("Reports/Month 01/item.bin", "bytes"));
    await assert.rejects(store.create({}, data("reports/Month 01/item.bin")), /case alias/);
    await assert.rejects(store.get({}, "Reports/month 01/item.bin"), /case alias/);
    await assert.rejects(store.delete({}, "reports/Month 01/item.bin"), /case alias/);
  });
});

test("relative reads, writes and enumeration never traverse symlink directories", async () => {
  await withDirectory(async (outer) => {
    const directory = join(outer, "store");
    const outside = join(outer, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "existing.bin"), "outside must stay unchanged");
    const store = await factory.createStore({}, STORE, MODEL, new Config({ directory }));
    await symlink(outside, join(directory, "linked"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(store.get({}, "linked/existing.bin"), /symlink|directory/i);
    await assert.rejects(store.has({}, "linked/existing.bin"), /symlink|directory/i);
    await assert.rejects(store.delete({}, "linked/existing.bin"), /symlink|directory/i);
    await assert.rejects(store.update({}, data("linked/existing.bin", "changed")), /symlink|directory/i);
    await assert.rejects(store.create({}, data("linked/new.bin", "new")), /symlink|directory/i);
    assert.deepEqual(await store.list({}), { items: [] });
    assert.deepEqual(await readdir(outside), ["existing.bin"]);
    assert.equal(await readFile(join(outside, "existing.bin"), "utf8"), "outside must stay unchanged");
    await writeFile(join(directory, "not-a-directory"), "file");
    await assert.rejects(store.create({}, data("not-a-directory/new.bin")), /directory/i);
  });
});

test("portable readable IDs reject path traversal and Windows-invalid names on every OS", async () => {
  await withStore(async (store, directory) => {
    const invalid = ["CON.bin"];
    for (const id of invalid) {
      await assert.rejects(store.create({}, data(id)));
      await assert.rejects(store.get({}, id));
      await assert.rejects(store.delete({}, id));
    }
    for (const id of ["中文💾.bin", "café.bin", "Order 001.bin"]) await store.create({}, data(id));
    await assert.rejects(store.create({}, data("order 001.bin")), /case alias/);
    await assert.rejects(store.get({}, "CAFÉ.bin"), /case alias/);
    assert.deepEqual((await readdir(directory)).map((id) => id.normalize("NFC")).sort(), ["中文💾.bin", "café.bin", "Order 001.bin"].sort());
  });
});

test("concurrent create never overwrites an existing file and leaves no lock or temporary artifacts", async () => {
  await withStore(async (store, directory) => {
    const second = await factory.createStore({}, STORE, MODEL, new Config({ directory }));
    const results = await Promise.allSettled([store.create({}, data("item.bin", "one")), second.create({}, data("item.bin", "two"))]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.ok(["one", "two"].includes(await readFile(join(directory, "item.bin"), "utf8")));
    assert.deepEqual(await readdir(directory), ["item.bin"]);
  });
});
