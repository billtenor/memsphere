import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createProjectModelHost, DEFAULT_MODELS_DIRECTORY } from "../../../src/project/models.js";

async function fixture(fn: (root: string, directory: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-models-"));
  const directory = join(root, DEFAULT_MODELS_DIRECTORY);
  await mkdir(join(directory, "sales"), { recursive: true });
  try { await fn(root, directory); } finally { await rm(root, { recursive: true, force: true }); }
}

test("Relative and absolute model directories use the Project root rather than cwd", async () => fixture(async (root) => {
  const canonicalRoot = await realpath(root);
  const relative = await createProjectModelHost({}, { root, modelsDirectory: "custom" });
  assert.equal(relative.directory, resolve(canonicalRoot, "custom"));
  const absolute = await createProjectModelHost({}, { root, modelsDirectory: resolve(root, "absolute") });
  assert.equal(absolute.directory, resolve(canonicalRoot, "absolute"));
  const fresh = await createProjectModelHost({}, { root, modelsDirectory: "new/missing" });
  assert.equal((await fresh.list()).filter(model => !model.builtin).length, 0);
}));
