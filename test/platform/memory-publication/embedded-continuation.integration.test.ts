import assert from "node:assert/strict";
import { readFile, writeFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runGit, gitOutput } from "../../../src/git.js";
import { validateMemoryChange } from "../../../src/memory/changeset.js";
import { EmbeddedChangeAmbiguityError } from "../../../src/memory/embedded-bindings.js";
import { resolveWorkspaceIdentity } from "../../../src/project/workspace.js";
import { concept, fixture } from "../../helpers/embedded-continuation.js";

for (const sameRoot of [false, true]) {
  test(`recycled detached worktree administrative path cannot silently reuse a ChangeSet at ${sameRoot ? "the same" : "another"} root`, async () => fixture(async f => {
    const oldRoot = join(f.home, "old", "task"), nextRoot = sameRoot ? oldRoot : join(f.home, "new", "task");
    await runGit(["worktree", "add", "--detach", oldRoot], { cwd: f.main }); process.chdir(oldRoot);
    const identity = await resolveWorkspaceIdentity();
    await writeFile(join(oldRoot, "memory/concepts/example.yaml"), concept("Old task"));
    const first = await validateMemoryChange();
    const metadata = join(f.changes, first.changeId, "change.json"), before = await readFile(metadata, "utf8");
    process.chdir(f.main); await runGit(["worktree", "remove", "--force", oldRoot]);
    await runGit(["worktree", "add", "--detach", nextRoot]); process.chdir(nextRoot);
    assert.equal((await resolveWorkspaceIdentity()).instanceKey, identity.instanceKey);
    await writeFile(join(nextRoot, "memory/concepts/example.yaml"), concept("New task"));
    try { assert.notEqual((await validateMemoryChange()).changeId, first.changeId); }
    catch (error) { if (!(error instanceof EmbeddedChangeAmbiguityError)) throw error; }
    assert.equal(await readFile(metadata, "utf8"), before);
    assert.equal(await readFile(join(f.changes, first.changeId, "checkpoints", first.checkpointDigest, "memory/concepts/example.yaml"), "utf8"), concept("Old task"));
  }));
}

test("missing current generation keeps a known detached record ambiguous instead of implicitly creating another", async () => fixture(async f => {
  await writeFile(join(f.memory, "concepts/example.yaml"), concept("First")); const first = await validateMemoryChange();
  const metadata = join(f.changes, first.changeId, "change.json"), before = await readFile(metadata);
  const record = JSON.parse(before.toString()); assert(record.bindings.worktrees[0].generation); assert.equal(record.claim, undefined);
  const filesystem = (await import("node:fs/promises")).default, { syncBuiltinESMExports } = await import("node:module");
  const originalStat = filesystem.stat, admin = await gitOutput(["rev-parse", "--absolute-git-dir"]);
  try {
    filesystem.stat = (async (path: unknown, options: unknown) => {
      const result = await (originalStat as Function)(path, options);
      if (path === admin && (options as { bigint?: boolean })?.bigint) result.birthtimeNs = 0n;
      return result;
    }) as typeof originalStat; syncBuiltinESMExports();
    await writeFile(join(f.memory, "concepts/example.yaml"), concept("Next"));
    await assert.rejects(validateMemoryChange(), error => {
      assert(error instanceof EmbeddedChangeAmbiguityError); assert.deepEqual(error.candidates.map(c => c.id), [first.changeId]); return true;
    });
    assert.deepEqual(await readFile(metadata), before);
    assert.deepEqual((await readdir(f.changes)).filter(id => id.startsWith("change-")), [first.changeId]);
    assert.equal(await readFile(join(f.memory, "concepts/example.yaml"), "utf8"), concept("Next"));
    assert.equal(await readFile(join(f.changes, first.changeId, "checkpoints", first.checkpointDigest, "memory/concepts/example.yaml"), "utf8"), concept("First"));
    assert.equal((await validateMemoryChange(first.changeId)).changeId, first.changeId);
  } finally { filesystem.stat = originalStat; syncBuiltinESMExports(); }
}));
