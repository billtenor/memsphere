import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectCreateCommand, projectRepairCommand } from "../../../src/commands/project.js";
import { gitOutput, runGit } from "../../../src/git.js";

test("Embedded System Memory repair never stages through a symbolic-link kind directory", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-embedded-repair-symlink-"));
  const home = join(fixture, "home");
  const workspace = join(fixture, "workspace");
  const memoryRoot = join(workspace, ".memsphere", "memory");
  const outsideConcepts = join(fixture, "outside-concepts");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME };
  try {
    await mkdir(memoryRoot, { recursive: true });
    await mkdir(outsideConcepts);
    await runGit(["init", "-b", "master"], { cwd: workspace });
    process.env.MEMSPHERE_HOME = home;
    process.chdir(workspace);
    await projectCreateCommand("embedded-symlink", { embedded: memoryRoot, bind: true });
    await runGit(["add", ".memsphere/memory"], { cwd: workspace });
    await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "install system memory"], { cwd: workspace });
    await rm(join(memoryRoot, "concepts"), { recursive: true });
    await symlink(outsideConcepts, join(memoryRoot, "concepts"), "dir");
    await runGit(["add", "-A", ".memsphere/memory"], { cwd: workspace });
    await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "replace concepts with symlink"], { cwd: workspace });

    await assert.rejects(projectRepairCommand("embedded-symlink"), /symbolic links are not allowed/);
    assert.deepEqual(await readdir(outsideConcepts), []);
    assert.equal(await gitOutput(["status", "--short"], workspace), "");
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    await rm(fixture, { recursive: true, force: true });
  }
});
