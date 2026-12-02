import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Config } from "../../../src/data/api/config.js";
import { appendFileContent, atomicPublish, deleteFile, findFile, INTERNAL_PREFIX, isCode, listFilenames, listRelativeFilenames, prepareDirectory, readFileSnapshot, resolveFileParent } from "../../../src/data/extensions/shared/filesystem.js";
import { bytesContent } from "../../../src/data/extensions/shared/payload.js";

const bytes = (value: string) => new TextEncoder().encode(value);

async function temporary(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await fs.mkdtemp(join(tmpdir(), "memsphere file helpers "));
  try { await action(directory); }
  finally { await fs.rm(directory, { recursive: true, force: true }); }
}

test("nested parent lookup rejects case aliases while preserving physical Unicode normalization", async () => {
  await temporary(async (directory) => {
    await fs.mkdir(join(directory, "Orders"));
    await fs.mkdir(join(directory, "cafe\u0301"));
    await assert.rejects(resolveFileParent({}, directory, "orders/file.json"), /case alias/);
    await assert.rejects(resolveFileParent({}, directory, "ORDERS/child/file.json", true), /case alias/);
    assert.deepEqual(await fs.readdir(join(directory, "Orders")), []);
    const parent = (await resolveFileParent({}, directory, "café/订单/file.json", true))!;
    await atomicPublish({}, parent.directory, parent.filename, bytes("body"), "create");
    assert.equal(await fs.readFile(join(directory, "cafe\u0301", "订单", "file.json"), "utf8"), "body");
    assert.deepEqual(await listRelativeFilenames({}, directory), ["café/订单/file.json"]);
  });
});

test("nested directory aliases are detected on case-sensitive filesystems", async (t) => {
  await temporary(async (directory) => {
    await fs.mkdir(join(directory, "a"));
    await fs.mkdir(join(directory, "a", "Orders"));
    try { await fs.mkdir(join(directory, "a", "orders")); }
    catch (error) {
      if (isCode(error, "EEXIST")) { t.skip("filesystem is case insensitive"); return; }
      throw error;
    }
    await assert.rejects(listRelativeFilenames({}, directory), /Ambiguous filenames/);
    await assert.rejects(resolveFileParent({}, directory, "a/Orders/file.json"), /Ambiguous filenames/);
  });
});

test("relative resolution rejects directory symlinks and recursive listing never traverses them", async (t) => {
  await temporary(async (directory) => {
    await temporary(async (outside) => {
      await fs.writeFile(join(outside, "outside.txt"), "external");
      await fs.writeFile(join(directory, "inside.txt"), "internal");
      try { await fs.symlink(outside, join(directory, "linked"), process.platform === "win32" ? "junction" : "dir"); }
      catch (error) {
        if (process.platform === "win32" && (isCode(error, "EPERM") || isCode(error, "EACCES"))) {
          t.skip("creating directory links requires Windows privileges");
          return;
        }
        throw error;
      }
      await assert.rejects(resolveFileParent({}, directory, "linked/outside.txt"), /parent must be a directory/);
      await assert.rejects(resolveFileParent({}, directory, "linked/new/record.json", true), /parent must be a directory/);
      assert.deepEqual(await listRelativeFilenames({}, directory), ["inside.txt"]);
      assert.deepEqual(await fs.readdir(outside), ["outside.txt"]);
    });
  });
});

test("prepareDirectory uses a canonical directory, accepts spaces and honors cancellation", async () => {
  await temporary(async (directory) => {
    const nested = join(directory, "new directory", "订单");
    assert.equal(await prepareDirectory({}, new Config({ directory: nested })), await fs.realpath(nested));
    await assert.rejects(prepareDirectory({}, new Config({})), /directory.*non-empty/);
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    const notCreated = join(directory, "cancelled");
    await assert.rejects(prepareDirectory({ signal: controller.signal }, new Config({ directory: notCreated })), /cancelled/);
    await assert.rejects(fs.stat(notCreated), (error: unknown) => isCode(error, "ENOENT"));
  });
});

test("raw files atomically create and replace, retain snapshot metadata, and leave no sidecars", async () => {
  await temporary(async (directory) => {
    const created = await atomicPublish({}, directory, "订单.json", bytes('{"quantity":1}\n'), "create");
    assert.equal(created.size, bytes('{"quantity":1}\n').length);
    assert.equal(await fs.readFile(join(directory, "订单.json"), "utf8"), '{"quantity":1}\n');
    const snapshot = (await readFileSnapshot({}, directory, "订单.json"))!;
    await assert.rejects(atomicPublish({}, directory, "订单.json", bytes("wrong"), "create"), (error: unknown) => isCode(error, "EEXIST"));
    await assert.rejects(atomicPublish({}, directory, "missing.json", bytes("wrong"), "replace"), (error: unknown) => isCode(error, "ENOENT"));
    const replaced = await atomicPublish({}, directory, "订单.json", bytes('{"quantity":22}\n'), "replace");
    assert.equal(replaced.size, bytes('{"quantity":22}\n').length);
    assert.equal(new TextDecoder().decode(snapshot.bytes), '{"quantity":1}\n');
    assert.equal(snapshot.stat.size, bytes('{"quantity":1}\n').length);
    assert.equal(await fs.readFile(join(directory, "订单.json"), "utf8"), '{"quantity":22}\n');
    assert.deepEqual(await fs.readdir(directory), ["订单.json"]);
    assert.equal(await deleteFile({}, directory, "订单.json"), true);
    assert.equal(await deleteFile({}, directory, "订单.json"), false);
    assert.equal(await readFileSnapshot({}, directory, "订单.json"), undefined);
  });
});

test("exclusive create publishes exactly one complete contender", async () => {
  await temporary(async (directory) => {
    const first = "a".repeat(16_000);
    const second = "b".repeat(16_000);
    const results = await Promise.allSettled([
      atomicPublish({}, directory, "one.txt", bytes(first), "create"),
      atomicPublish({}, directory, "one.txt", bytes(second), "create")
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const failure = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    assert.equal(isCode(failure.reason, "EEXIST"), true);
    assert.ok([first, second].includes(await fs.readFile(join(directory, "one.txt"), "utf8")));
    assert.deepEqual(await fs.readdir(directory), ["one.txt"]);
  });
});

test("finding and listing reject case aliases, normalize decomposed filenames, and ignore internal files", async () => {
  await temporary(async (directory) => {
    await fs.writeFile(join(directory, "Report.txt"), "hello");
    await fs.writeFile(join(directory, "cafe\u0301.txt"), "world");
    await fs.writeFile(join(directory, `${INTERNAL_PREFIX}staged.tmp`), "unfinished");
    await fs.mkdir(join(directory, "subdirectory"));
    assert.deepEqual((await listFilenames({}, directory)).sort(), ["Report.txt", "café.txt"]);
    await assert.rejects(findFile({}, directory, "report.txt"), /case alias/);
    await assert.rejects(atomicPublish({}, directory, "REPORT.txt", bytes("overwrite"), "create"), /case alias/);
    assert.equal(new TextDecoder().decode((await readFileSnapshot({}, directory, "café.txt"))!.bytes), "world");
    await atomicPublish({}, directory, "café.txt", bytes("updated"), "replace");
    assert.equal(await fs.readFile(join(directory, "cafe\u0301.txt"), "utf8"), "updated");
    await assert.rejects(findFile({}, directory, "subdirectory"), /regular file/);
  });
});

test("case-sensitive disks report existing case and normalization collisions", async (t) => {
  await temporary(async (directory) => {
    await fs.writeFile(join(directory, "A.txt"), "first");
    await fs.writeFile(join(directory, "a.txt"), "second");
    if ((await fs.readdir(directory)).length < 2) { t.skip("filesystem is case insensitive"); return; }
    await assert.rejects(listFilenames({}, directory), /Ambiguous filenames/);
    await assert.rejects(findFile({}, directory, "A.txt"), /Ambiguous filenames/);
  });
  await temporary(async (directory) => {
    await fs.writeFile(join(directory, "café.txt"), "first");
    await fs.writeFile(join(directory, "cafe\u0301.txt"), "second");
    if ((await fs.readdir(directory)).length < 2) return;
    await assert.rejects(listFilenames({}, directory), /Ambiguous filenames/);
  });
});

test("record symlinks are not followed or overwritten", async (t) => {
  await temporary(async (directory) => {
    const target = join(directory, "actual.txt");
    const alias = join(directory, "alias.txt");
    await fs.writeFile(target, "original");
    try { await fs.symlink(target, alias, "file"); }
    catch (error) {
      if (process.platform === "win32" && (isCode(error, "EPERM") || isCode(error, "EACCES"))) {
        t.skip("creating symlinks requires Windows privileges");
        return;
      }
      throw error;
    }
    assert.deepEqual(await listFilenames({}, directory), ["actual.txt"]);
    await assert.rejects(readFileSnapshot({}, directory, "alias.txt"), /regular file/);
    await assert.rejects(atomicPublish({}, directory, "alias.txt", bytes("wrong"), "replace"), /regular file/);
    await assert.rejects(appendFileContent({}, directory, "alias.txt", bytesContent(bytes("wrong"))), /regular file/);
    await assert.rejects(deleteFile({}, directory, "alias.txt"), /regular file/);
    assert.equal(await fs.readFile(target, "utf8"), "original");
  });
});
