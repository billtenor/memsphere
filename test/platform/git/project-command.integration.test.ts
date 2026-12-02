import { withFileLock } from "../../../src/persistence.js";

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { projectCreateCommand } from "../../../src/commands/project.js";
import { runGit } from "../../../src/git.js";
import { readProjectRegistry } from "../../../src/project/registry.js";
import { bundledSystemMemoryRoot } from "../../../src/reserved/store.js";

test("Embedded Project created from a linked worktree records the main worktree", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-linked-embedded-"));
  const home = join(fixture, "home");
  const main = join(fixture, "main");
  const linked = join(fixture, "linked");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME };
  try {
    await import("node:fs/promises").then(({ mkdir }) => mkdir(join(main, ".memsphere", "memory"), { recursive: true }));
    await writeFile(join(main, ".memsphere", "memory", ".gitkeep"), "");
    await runGit(["init", "-b", "master"], { cwd: main });
    await runGit(["add", ".memsphere"], { cwd: main });
    await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture"], { cwd: main });
    await runGit(["worktree", "add", "-b", "feature", linked], { cwd: main });
    process.env.MEMSPHERE_HOME = home;
    process.chdir(linked);

    await projectCreateCommand("linked-embedded", {
      embedded: join(linked, ".memsphere", "memory"),
      bind: true
    });
    const registry = await readProjectRegistry(home);
    const config = JSON.parse(await readFile(join(registry.projects["linked-embedded"].root, "config.json"), "utf8"));
    assert.deepEqual(config.store, {
      type: "embedded",
      repository_path: await realpath(main),
      memory_path: ".memsphere/memory"
    });
    assert.deepEqual(
      await readFile(join(linked, ".memsphere", "memory", "concepts", "memsphere-memory.yaml")),
      await readFile(join(bundledSystemMemoryRoot(), "concepts", "memsphere-memory.yaml"))
    );
    await assert.rejects(
      readFile(join(main, ".memsphere", "memory", "concepts", "memsphere-memory.yaml")),
      /ENOENT/
    );
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    await rm(fixture, { recursive: true, force: true });
  }
});

test("concurrent creation of one Project preserves the winning Project Root", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-concurrent-"));
  const home = join(fixture, "home");
  const workspace = join(fixture, "workspace");
  const gitConfig = join(fixture, "gitconfig");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME, gitConfig: process.env.GIT_CONFIG_GLOBAL };
  try {
    await import("node:fs/promises").then(({ mkdir }) => mkdir(workspace));
    // Keep Git maintenance in the foreground so it finishes before fixture cleanup.
    await writeFile(gitConfig, "[user]\n\tname = Test User\n\temail = test@example.com\n[maintenance]\n\tautoDetach = false\n[gc]\n\tautoDetach = false\n");
    process.env.MEMSPHERE_HOME = home;
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    process.chdir(workspace);
    const results = await withFileLock(join(home, ".runtime", "projects", "shared.lock"), () => Promise.allSettled([
      projectCreateCommand("shared", {}),
      projectCreateCommand("shared", {})
    ]));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.filter((result) => result.status === "rejected").length, 1);
    const registry = await readProjectRegistry(home);
    const root = registry.projects.shared.root;
    assert.equal(JSON.parse(await readFile(join(root, "project.json"), "utf8")).name, "shared");
    assert.match(await runGit(["rev-parse", "HEAD"], { cwd: join(root, "memory") }).then((result) => result.stdout), /^[0-9a-f]{40,64}$/);
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    if (previous.gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous.gitConfig;
    await rm(fixture, { recursive: true, force: true });
  }
});
