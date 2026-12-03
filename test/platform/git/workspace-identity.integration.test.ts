import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { runGit } from "../../../src/git.js";
import { resolveWorkspaceIdentity } from "../../../src/project/workspace.js";

// Workspace identity keys are canonical paths (case-folded on Windows), so the
// same repository and worktree must resolve to the same keys from any directory.
const key = (path: string) => process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path);

// Git discovers repositories upwards and reads the machine's global and system
// configuration (for example commit signing or hooks). Stop discovery at the
// fixture and use an empty global configuration so neither the location of the
// temporary directory nor the machine's Git settings can change results.
async function isolatedFixture(t: TestContext) {
  const fixture = await realpath(await mkdtemp(join(tmpdir(), "memsphere-workspace-identity-")));
  const isolated = { GIT_CEILING_DIRECTORIES: fixture, GIT_CONFIG_GLOBAL: join(fixture, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
  const previous = Object.fromEntries(Object.keys(isolated).map(name => [name, process.env[name]]));
  // Register cleanup before any further step can fail; restoring variables that
  // were not changed yet is harmless.
  t.after(async () => {
    for (const [name, value] of Object.entries(previous)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    await rm(fixture, { recursive: true, force: true });
  });
  await writeFile(isolated.GIT_CONFIG_GLOBAL, "");
  Object.assign(process.env, isolated);
  return fixture;
}

async function createCommittedRepository(path: string) {
  await mkdir(path, { recursive: true });
  await runGit(["init", "-b", "master"], { cwd: path });
  await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "initial"], { cwd: path });
}

test("workspace identity distinguishes a repository from its worktrees and falls back outside a work tree", async t => {
  const fixture = await isolatedFixture(t);
  const main = join(fixture, "main");
  const linked = join(fixture, "linked");
  const plain = join(fixture, "plain");
  await createCommittedRepository(main);
  await mkdir(join(main, "nested", "deeper"), { recursive: true });
  await mkdir(plain);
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

// Windows does not allow a line break in a file name.
test("a repository path containing a line break keeps its Git workspace identity", { skip: process.platform === "win32" }, async t => {
  const fixture = await isolatedFixture(t);
  const main = join(fixture, "repo\nwith a line break");
  await createCommittedRepository(main);
  await mkdir(join(main, "nested"));
  const commonDir = await realpath(join(main, ".git"));
  assert.deepEqual(await resolveWorkspaceIdentity(join(main, "nested")), {
    key: `git:${key(commonDir)}`, instanceKey: `git-worktree:${key(commonDir)}`, path: await realpath(main), kind: "git"
  });
});
