import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { runGit } from "../../../src/git.js";
import { resolveWorkspaceIdentity } from "../../../src/project/workspace.js";

// Workspace identity keys are canonical paths (case-folded on Windows), so the
// same repository and worktree must resolve to the same keys from any directory.
const key = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

test("workspace identity distinguishes a repository from its worktrees and falls back outside a work tree", async t => {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "memsphere-workspace-identity-")));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const main = join(fixture, "main");
  const linked = join(fixture, "linked");
  const plain = join(fixture, "plain");
  await mkdir(join(main, "nested", "deeper"), { recursive: true });
  await mkdir(plain);
  await runGit(["init", "-b", "master"], { cwd: main });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "initial"], { cwd: main });
  await runGit(["worktree", "add", "-b", "feature", linked], { cwd: main });
  const commonDir = await realpath(join(main, ".git"));
  const linkedGitDir = await realpath(join(commonDir, "worktrees", "linked"));

  const fromNested = await resolveWorkspaceIdentity(join(main, "nested", "deeper"));
  assert.deepEqual(fromNested, { key: `git:${key(commonDir)}`, instanceKey: `git-worktree:${key(commonDir)}`, path: await realpath(main), kind: "git" });
  assert.deepEqual(await resolveWorkspaceIdentity(main), fromNested, "the repository root and its subdirectories share one identity");

  assert.deepEqual(await resolveWorkspaceIdentity(linked), {
    key: `git:${key(commonDir)}`, instanceKey: `git-worktree:${key(linkedGitDir)}`, path: await realpath(linked), kind: "git"
  }, "a linked worktree shares the repository key but has its own instance and root");

  assert.deepEqual(await resolveWorkspaceIdentity(plain), { key: `dir:${key(plain)}`, instanceKey: `dir:${key(plain)}`, path: plain, kind: "directory" });
  const insideGitDir = await realpath(commonDir);
  assert.deepEqual(await resolveWorkspaceIdentity(insideGitDir), {
    key: `dir:${key(insideGitDir)}`, instanceKey: `dir:${key(insideGitDir)}`, path: insideGitDir, kind: "directory"
  }, "a Git administrative directory is not a work tree");
});
