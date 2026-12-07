import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { validateModelStoragePaths } from "../../../src/project/model-storage-paths.js";
async function fixture(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "model-paths-"));
  try {
    await fn(root);
  }
  finally {
    await rm(root, { recursive: true, force: true });
  }
}
test("Conflicting scan roots and canonical symlink aliases fail before any write", async () => fixture(async (root) => {
  await mkdir(join(root, "registry"));
  await symlink(join(root, "registry"), join(root, "alias"), process.platform === "win32" ? "junction" : "dir");
  const config = { storeId: "main", stores: { main: { factory: "memsphere/filesystem-json" as const, directory: "registry" } } };
  for (const modelsDirectory of ["registry", "registry/nested", "alias", "alias/nested"])
    await assert.rejects(validateModelStoragePaths({ root, modelsDirectory, modelRegistration: config }), /conflict/);
  await assert.rejects(validateModelStoragePaths({ root, modelsDirectory: "models", modelRegistration: { storeId: "main", stores: { main: { factory: "memsphere/filesystem-json", directory: "." } } } }), /conflict/);
  await assert.rejects(validateModelStoragePaths({ root, modelRegistration: { storeId: "main", stores: { main: { factory: "memsphere/filesystem-json", directory: "backups" } } } }), /conflict/);
}));
