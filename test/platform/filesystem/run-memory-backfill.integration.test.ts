import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { backfillRunMemoryManifest } from "../../../scripts/backfill-run-memory-manifest.mjs";

test("Standalone manifest tool preserves state on missing directory or a linked snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-manifest-error-"));
  try {
    const id = "run-old";
    const path = join(root, `${id}.json`);
    const original = JSON.stringify({ id, memorySnapshot: { path: "memory" } });
    await writeFile(path, original);
    await assert.rejects(backfillRunMemoryManifest(path, true), { code: "ENOENT" });
    await mkdir(join(root, id));
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), join(root, id, "memory"), process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(backfillRunMemoryManifest(path, true), /regular directory/);
    assert.equal(await readFile(path, "utf8"), original);
  } finally { await rm(root, { recursive: true, force: true }); }
});
