import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { moveFileExclusive, renameDirectoryExclusive } from "../../../src/migration/run-flow-graph.js";

/**
 * OS contract: moving a legacy Run into the backup must never replace an existing target. POSIX rename replaces an
 * empty directory and Windows rename refuses any existing one; a hard link refuses an existing name everywhere, and
 * a link left by an interrupted move is recognised by its file identity.
 */

async function directory(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "run-flow-graph-move-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function runDirectory(root: string) {
  const from = join(root, "runs", "run-1");
  await mkdir(join(from, "artifacts"), { recursive: true });
  await writeFile(join(from, "run-1.json"), "{}");
  await writeFile(join(from, "artifacts", "a.md"), "# A");
  return from;
}
const tree = async (path: string) => (await readdir(path, { recursive: true })).sort();

test("a directory move never replaces an existing target, not even an empty directory", async t => {
  const root = await directory(t);
  const from = await runDirectory(root);
  for (const prepare of [async (to: string) => mkdir(to), async (to: string) => { await mkdir(to); await writeFile(join(to, "keep"), "x"); }, async (to: string) => writeFile(to, "file")]) {
    const to = join(root, "backup", `target-${Math.random().toString(36).slice(2)}`);
    await mkdir(join(root, "backup"), { recursive: true });
    await prepare(to);
    const before = (await lstat(to)).isDirectory() ? await tree(to) : await readFile(to, "utf8");
    await assert.rejects(renameDirectoryExclusive(from, to), (error: NodeJS.ErrnoException) => error.code === "EEXIST" || error.code === "ENOTEMPTY" || error.code === "EPERM");
    assert.deepEqual(await tree(from), ["artifacts", join("artifacts", "a.md"), "run-1.json"].sort());
    assert.deepEqual((await lstat(to)).isDirectory() ? await tree(to) : await readFile(to, "utf8"), before);
  }
  const to = join(root, "backup", "run-1");
  await renameDirectoryExclusive(from, to);
  assert.equal(await lstat(from).then(() => true, () => false), false);
  assert.equal(await readFile(join(to, "artifacts", "a.md"), "utf8"), "# A");
});

test("a file move refuses an existing name and finishes a move interrupted after its link", async t => {
  const root = await directory(t);
  const from = join(root, "run-1.json"), to = join(root, "run-1", "run-1.json");
  await mkdir(join(root, "run-1"));
  await writeFile(from, "legacy");
  await writeFile(to, "other");
  await assert.rejects(moveFileExclusive(from, to), (error: NodeJS.ErrnoException) => error.code === "EEXIST");
  assert.equal(await readFile(from, "utf8"), "legacy");
  assert.equal(await readFile(to, "utf8"), "other");

  await rm(to);
  await link(from, to); // interrupted between link and unlink
  await moveFileExclusive(from, to);
  assert.equal(await lstat(from).then(() => true, () => false), false);
  assert.equal(await readFile(to, "utf8"), "legacy");
});
