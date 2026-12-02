import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveMainWorkspacePath, resolveWorkspaceIdentity } from "../../../src/project/workspace.js";

test("linked worktrees share a Workspace key", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-workspace-"));
  const main = join(root, "main");
  const linked = join(root, "linked");
  try {
    await mkdir(main);
    const { runGit } = await import("../../../src/git.js");
    try {
      await runGit(["init", "-b", "master"], { cwd: main });
      await writeFile(join(main, "README.md"), "fixture\n");
      await runGit(["add", "README.md"], { cwd: main });
      await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], { cwd: main });
      await runGit(["worktree", "add", "-b", "linked", linked], { cwd: main });
    } catch (error) {
      t.skip(`git worktree unavailable: ${String(error)}`);
      return;
    }
    assert.equal((await resolveWorkspaceIdentity(main)).key, (await resolveWorkspaceIdentity(linked)).key);
    assert.equal(await resolveMainWorkspacePath(linked), await realpath(main));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
