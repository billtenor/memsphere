import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runGit } from "../../../src/git.js";
import { claimMemoryChange, validateMemoryChange } from "../../../src/memory/changeset.js";
import { concept, fixture } from "../../helpers/embedded-continuation.js";

test("unverified existing claim requires force after its worktree is recycled at the same root", async () => fixture(async f => {
  const owner = join(f.home, "owner");
  await runGit(["worktree", "add", "--detach", owner]); process.chdir(owner);
  await writeFile(join(owner, "memory/concepts/example.yaml"), concept("Claimed candidate"));
  const first = await validateMemoryChange(); await claimMemoryChange({ changeId: first.changeId });
  const metadata = join(f.changes, first.changeId, "change.json");
  process.chdir(f.main); await runGit(["worktree", "remove", "--force", owner]);
  await runGit(["worktree", "add", "--detach", owner]); process.chdir(owner);
  const before = await readFile(metadata), body = await readFile(join(owner, "memory/concepts/example.yaml"));
  const candidate = join(f.changes, first.changeId, "checkpoints", first.checkpointDigest, "memory/concepts/example.yaml");
  const frozen = await readFile(candidate);
  await assert.rejects(validateMemoryChange(first.changeId), /claim ownership cannot be confirmed/);
  await assert.rejects(claimMemoryChange({ changeId: first.changeId }), /use --force/);
  assert.deepEqual(await readFile(metadata), before); assert.deepEqual(await readFile(candidate), frozen);
  assert.deepEqual(await readFile(join(owner, "memory/concepts/example.yaml")), body);
  assert((await claimMemoryChange({ changeId: first.changeId, force: true })).change.claim);
}));
