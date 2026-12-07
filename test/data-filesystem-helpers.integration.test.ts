import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { appendFileContent, atomicPublish, cleanupCreatedDirectories, FILESYSTEM_JSON_METADATA_DIRECTORY, INTERNAL_PREFIX, listRelativeFilenames, resolveFileParent, withRecordLock } from "../src/data/extensions/shared/filesystem.js";
import { bytesContent } from "../src/data/extensions/shared/payload.js";

const bytes = (value: string) => new TextEncoder().encode(value);

async function temporary(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = await fs.mkdtemp(join(tmpdir(), "memsphere file helpers "));
  try { await action(directory); }
  finally { await fs.rm(directory, { recursive: true, force: true }); }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("stream consumption does not retain earlier chunks while waiting for EOF", async () => {
  // Inspect an active operation in a separate GC-enabled process. A permanently
  // pending abort Promise raced against every read retains all previous chunks.
  const helper = new URL("../src/data/extensions/shared/payload.ts", import.meta.url).href;
  const script = `
    import { consumeContent } from ${JSON.stringify(helper)};
    const retained = [];
    for (const signal of [undefined, new AbortController().signal]) {
      global.gc();
      const baseline = process.memoryUsage().arrayBuffers;
      let ready;
      const waiting = new Promise(resolve => { ready = resolve; });
      let controller;
      let count = 0;
      const source = new ReadableStream({
        start(value) { controller = value; },
        pull(value) {
          if (count++ < 1024) value.enqueue(new Uint8Array(64 * 1024));
          else ready();
        }
      }, { highWaterMark: 0 });
      const pending = consumeContent({ signal }, { stream: () => source }, async () => {});
      await waiting;
      await new Promise(setImmediate);
      global.gc();
      global.gc();
      retained.push(process.memoryUsage().arrayBuffers - baseline);
      controller.close();
      await pending;
    }
    process.stdout.write(JSON.stringify(retained));
  `;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", "--import", "tsx", "--input-type=module", "-e", script], { env });
  assert.notEqual(stdout.trim(), "", "GC probe returned no output; child-process execution must be permitted");
  const retained = JSON.parse(stdout) as number[];
  assert.equal(retained.length, 2);
  for (const [index, bytesRetained] of retained.entries()) {
    assert.ok(bytesRetained < 8 * 1024 * 1024, `retained ${bytesRetained} bytes (signal: ${index === 1}) after consuming 64 MiB`);
  }
});

test("relative parent resolution creates nested directories only when requested and after validation", async () => {
  await temporary(async (directory) => {
    assert.equal(await resolveFileParent({}, directory, "a/b/c/order.json"), undefined);
    assert.deepEqual(await fs.readdir(directory), []);
    for (const path of ["created/../escape.json", "created/nested/CON.json", "created/nested//file.json"]) {
      await assert.rejects(resolveFileParent({}, directory, path, true));
      assert.deepEqual(await fs.readdir(directory), []);
    }
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await assert.rejects(resolveFileParent({ signal: controller.signal }, directory, "cancelled/child/file.json", true), /stop/);
    assert.deepEqual(await fs.readdir(directory), []);
    const parent = (await resolveFileParent({}, directory, "a/b/c/order.json", true))!;
    assert.deepEqual(parent, { directory: join(directory, "a", "b", "c"), filename: "order.json" });
    assert.deepEqual(await resolveFileParent({}, directory, "a/b/c/order.json"), parent);
    await atomicPublish({}, parent.directory, parent.filename, bytes('{"order":1}'), "create");
    assert.equal(await fs.readFile(join(directory, "a", "b", "c", "order.json"), "utf8"), '{"order":1}');
    assert.deepEqual(await listRelativeFilenames({}, directory), ["a/b/c/order.json"]);
    await assert.rejects(resolveFileParent({}, directory, "a/b/c/order.json/child.txt", true), /parent must be a directory/);
  });
});

test("concurrent relative parent creation rechecks mkdir EEXIST without requiring a lock", async () => {
  await temporary(async (directory) => {
    const [first, second] = await Promise.all([
      resolveFileParent({}, directory, "a/b/first.json", true),
      resolveFileParent({}, directory, "a/b/second.json", true)
    ]);
    assert.equal(first?.directory, join(directory, "a", "b"));
    assert.equal(second?.directory, first?.directory);
    assert.equal(first?.filename, "first.json");
    assert.equal(second?.filename, "second.json");
    assert.deepEqual(await fs.readdir(join(directory, "a", "b")), []);
  });
});

test("recursive listing walks names only and excludes internal entries at every depth", async (t) => {
  await temporary(async (directory) => {
    await fs.mkdir(join(directory, "a", "b"), { recursive: true });
    await fs.mkdir(join(directory, `${INTERNAL_PREFIX}hidden`));
    await fs.writeFile(join(directory, "root.txt"), "root");
    await fs.writeFile(join(directory, "a", "one.json"), "{}");
    await fs.writeFile(join(directory, "a", "b", "two.md"), "# Text");
    await fs.writeFile(join(directory, "a", "b", `${INTERNAL_PREFIX}staged.tmp`), "unfinished");
    await fs.writeFile(join(directory, `${INTERNAL_PREFIX}hidden`, "not-a-record.txt"), "hidden");
    const read = t.mock.method(fs, "readFile", async () => { throw new Error("payload must not be read"); });
    const open = t.mock.method(fs, "open", async () => { throw new Error("payload must not be opened"); });
    try {
      assert.deepEqual((await listRelativeFilenames({}, directory)).sort(), ["a/b/two.md", "a/one.json", "root.txt"]);
    } finally {
      read.mock.restore();
      open.mock.restore();
    }
  });
});

test("failed stream cleanup removes only newly created empty directories", async () => {
  await temporary(async (directory) => {
    await fs.mkdir(join(directory, "existing"));
    const created: string[] = [];
    await resolveFileParent({}, directory, "existing/a/b/item.bin", true, created);
    assert.deepEqual(created, [join(directory, "existing", "a"), join(directory, "existing", "a", "b")]);
    await fs.writeFile(join(directory, "existing", "a", "keep.txt"), "another writer's data");
    await cleanupCreatedDirectories(created);
    assert.deepEqual(await fs.readdir(join(directory, "existing", "a")), ["keep.txt"]);
    assert.equal(await fs.readFile(join(directory, "existing", "a", "keep.txt"), "utf8"), "another writer's data");
  });
});

test("streamed file writes retry short writes without rereading their source", async (t) => {
  await temporary(async (directory) => {
    const originalOpen = fs.open;
    let writes = 0;
    const open = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      const originalWrite = handle.write.bind(handle);
      t.mock.method(handle, "write", async (chunk: Uint8Array, offset: number, length: number, position: number | null) => {
        writes += 1;
        return originalWrite(chunk, offset, Math.min(length, 2), position);
      });
      return handle;
    });
    try {
      let opened = 0;
      await atomicPublish({}, directory, "item.txt", {
        stream() {
          opened += 1;
          assert.equal(opened, 1);
          return new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes("12345"));
              controller.enqueue(new Uint8Array());
              controller.enqueue(bytes("678"));
              controller.close();
            }
          });
        }
      }, "create");
      assert.equal(writes, 5);
      assert.equal(await fs.readFile(join(directory, "item.txt"), "utf8"), "12345678");
      await appendFileContent({}, directory, "item.txt", bytesContent(bytes("90abc")));
      assert.equal(writes, 8);
      assert.equal(await fs.readFile(join(directory, "item.txt"), "utf8"), "1234567890abc");
    } finally {
      open.mock.restore();
    }
  });
});

test("a failed destination cancels its one-shot source and does not publish partial data", async (t) => {
  await temporary(async (directory) => {
    await atomicPublish({}, directory, "item.txt", bytes("original"), "create");
    const originalOpen = fs.open;
    const open = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
      const handle = await originalOpen(...args);
      t.mock.method(handle, "write", async () => { throw new Error("disk full"); });
      return handle;
    });
    let cancelled = false;
    try {
      await assert.rejects(atomicPublish({}, directory, "item.txt", {
        stream() {
          return new ReadableStream<Uint8Array>({
            pull(controller) { controller.enqueue(bytes("replacement")); },
            cancel(reason) { assert.match(String(reason), /disk full/); cancelled = true; }
          }, { highWaterMark: 0 });
        }
      }, "replace"), /disk full/);
      assert.equal(cancelled, true);
      assert.equal(await fs.readFile(join(directory, "item.txt"), "utf8"), "original");
      assert.deepEqual(await fs.readdir(directory), ["item.txt"]);
    } finally {
      open.mock.restore();
    }
  });
});

test("failed publication and cancellation remove temporary files without altering data", async (t) => {
  await temporary(async (directory) => {
    const originalLink = fs.link;
    const link = t.mock.method(fs, "link", async () => { throw Object.assign(new Error("hard links unavailable"), { code: "ENOTSUP" }); });
    await assert.rejects(atomicPublish({}, directory, "one.txt", bytes("body"), "create"), /hard links unavailable/);
    assert.deepEqual(await fs.readdir(directory), []);
    link.mock.restore();
    assert.equal(fs.link, originalLink);
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await assert.rejects(atomicPublish({ signal: controller.signal }, directory, "one.txt", bytes("body"), "create"), /stop/);
    assert.deepEqual(await fs.readdir(directory), []);
  });
});

test("Windows replacement retries transient sharing errors without unlinking the old file", async (t) => {
  await temporary(async (directory) => {
    await atomicPublish({}, directory, "one.txt", bytes("old"), "create");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const originalRename = fs.rename;
    let calls = 0;
    const rename = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
      calls += 1;
      if (calls === 1) {
        assert.equal(await fs.readFile(join(directory, "one.txt"), "utf8"), "old");
        throw Object.assign(new Error("sharing violation"), { code: "EPERM" });
      }
      return originalRename(...args);
    });
    try {
      Object.defineProperty(process, "platform", { ...platform, value: "win32" });
      await atomicPublish({}, directory, "one.txt", bytes("new"), "replace");
      assert.equal(calls, 2);
    } finally {
      Object.defineProperty(process, "platform", platform);
      rename.mock.restore();
    }
    assert.equal(await fs.readFile(join(directory, "one.txt"), "utf8"), "new");
    assert.deepEqual(await fs.readdir(directory), ["one.txt"]);
  });
});

test("record lock serializes the same canonical file while unrelated files proceed", async () => {
  await temporary(async (directory) => {
    const started = deferred();
    const release = deferred();
    const events: string[] = [];
    const first = withRecordLock({}, directory, "one.json", async () => {
      events.push("first");
      started.resolve();
      await release.promise;
      events.push("first done");
    });
    await started.promise;
    const second = withRecordLock({}, join(directory, "."), "ONE.json", async () => { events.push("second"); });
    await withRecordLock({}, directory, "two.json", async () => { events.push("other"); });
    assert.deepEqual(events, ["first", "other"]);
    release.resolve();
    await Promise.all([first, second]);
    assert.deepEqual(events, ["first", "other", "first done", "second"]);
    assert.deepEqual(await fs.readdir(directory), [FILESYSTEM_JSON_METADATA_DIRECTORY]);
  });
});

test("cancelled lock waiter cannot let a later writer bypass its active predecessor", async (t) => {
  await temporary(async (directory) => {
    const started = deferred();
    const release = deferred();
    const events: string[] = [];
    const first = withRecordLock({}, directory, "one.json", async () => {
      started.resolve();
      await release.promise;
      events.push("first done");
    });
    await started.promise;
    const native = createRequire(import.meta.url)("fs-native-extensions");
    const tryLock = native.tryLock;
    let contended = deferred();
    t.mock.method(native, "tryLock", (...args) => {
      const acquired = tryLock(...args);
      if (!acquired) contended.resolve();
      return acquired;
    });
    const controller = new AbortController();
    const cancelled = withRecordLock({ signal: controller.signal }, directory, "one.json", async () => { events.push("cancelled ran"); });
    await contended.promise;
    controller.abort(new Error("cancel waiter"));
    await assert.rejects(cancelled, /cancel waiter/);
    contended = deferred();
    const next = withRecordLock({}, directory, "one.json", async () => { events.push("next"); });
    await contended.promise;
    assert.deepEqual(events, []);
    release.resolve();
    await Promise.all([first, next]);
    assert.deepEqual(events, ["first done", "next"]);
    await assert.rejects(withRecordLock({}, directory, "one.json", async () => { throw new Error("failed action"); }), /failed action/);
    assert.equal(await withRecordLock({}, directory, "one.json", async () => 42), 42);
  });
});
