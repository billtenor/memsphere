import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import test from "node:test";
import { withNativeFileLock } from "../src/file-lock.js";

test("native lock cancellation and action failure release handles without running canceled work", async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), "memsphere-aborted-lock-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = join(directory, "coordination.lock");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(withNativeFileLock(file, async () => assert.fail("must not execute"), { signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(await fs.readdir(directory), []);
  await assert.rejects(withNativeFileLock(file, async () => { throw new Error("failed action"); }), /failed action/);
  assert.equal(await withNativeFileLock(file, async () => 42), 42);
});

test("unsupported native locking fails closed before entering the write action", async (t) => {
  const directory = await fs.mkdtemp(join(tmpdir(), "memsphere-unsupported-lock-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const native = createRequire(import.meta.url)("fs-native-extensions");
  const mocked = t.mock.method(native, "tryLock", () => { throw Object.assign(new Error("unsupported"), { code: "ENOTSUP" }); });
  await assert.rejects(withNativeFileLock(join(directory, "coordination.lock"), async () => assert.fail("must not write")), { code: "UNSUPPORTED_CAPABILITY" });
  mocked.mock.restore();
  assert.equal(await withNativeFileLock(join(directory, "coordination.lock"), async () => true), true);
});
