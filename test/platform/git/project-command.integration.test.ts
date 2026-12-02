import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { projectCreateCommand, projectBindCommand, projectMountCommand } from "../../../src/commands/project.js";
import { runGit, gitOutput } from "../../../src/git.js";
import { readProjectRegistry } from "../../../src/project/registry.js";
import { bundledSystemMemoryRoot, readReservedMemoryManifest } from "../../../src/reserved/store.js";
import { invokeCliModule } from "../../helpers/cli-module.js";
import { resolveWorkspaceIdentity } from "../../../src/project/workspace.js";
import { readAllMemoryFiles } from "../../../src/memory/store.js";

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

test("Project lifecycle keeps creation separate from Workspace binding", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-command-"));
  const home = join(fixture, "home");
  const workspace = join(fixture, "workspace");
  const gitConfig = join(fixture, "gitconfig");
  const previous = {
    cwd: process.cwd(),
    home: process.env.MEMSPHERE_HOME,
    gitConfig: process.env.GIT_CONFIG_GLOBAL
  };
  try {
    await writeFile(gitConfig, "[user]\n\tname = Test User\n\temail = test@example.com\n");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(workspace));
    await runGit(["init", "-b", "master"], { cwd: workspace });
    process.env.MEMSPHERE_HOME = home;
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    process.chdir(workspace);

    await projectCreateCommand("primary", { bind: true });
    await projectCreateCommand("career", {});
    const identity = await resolveWorkspaceIdentity();
    let registry = await readProjectRegistry(home);
    assert.equal(registry.workspaces[identity.key]?.primary, "primary");
    assert.deepEqual(registry.workspaces[identity.key]?.mounted, []);

    const primary = registry.projects.primary;
    await Promise.all([
      "memory",
      "changes",
      "runs",
      "archives",
      "evals",
      ".runtime"
    ].map((directory) => access(join(primary.root, directory))));
    for (const format of ["json", "text"] as const) {
      const env = { ...process.env, MEMSPHERE_HOME: join(fixture, "separate-" + format) };
      const call = (...args: string[]) => invokeCliModule(["project", ...args, "--output", format], workspace, env, "memsphere");
      const registration = await call("register", primary.root);
      assert.equal(registration.stderr, "");
      const shown = await call("show", "primary");
      assert.equal(shown.stderr, "");
      if (format === "json") {
        assert.deepEqual(JSON.parse(registration.stdout), { project: "primary", root: await realpath(primary.root), storeType: "managed",
          bound: false, nextAction: { kind: "command", launcher: "memsphere", args: ["project", "show", "primary"] } });
        const details = JSON.parse(shown.stdout);
        assert.equal(details.name, "primary");
        assert.equal(details.revision, (await runGit(["rev-parse", "HEAD"], { cwd: join(primary.root, "memory") })).stdout);
      } else {
        assert.match(registration.stdout, /memsphere project show primary/);
        assert.ok(shown.stdout.includes("primary") && shown.stdout.includes("managed"));
      }
      await assert.rejects(call("register", primary.root), (error: Error & { stdout?: string; stderr?: string; code?: number }) =>
        error.code === 1 && error.stdout === "" && Boolean(error.stderr?.includes("INTERNAL_ERROR")));
    }
    const projectConfig = JSON.parse(await readFile(join(primary.root, "config.json"), "utf8")) as {
      store: { published_revision: string };
    };
    assert.match(projectConfig.store.published_revision, /^[0-9a-f]{40,64}$/);
    assert.deepEqual(
      await runGit(["log", "--reverse", "--format=%s"], { cwd: join(primary.root, "memory") })
        .then((result) => result.stdout.split("\n")),
      ["Initialize Memsphere Memory Store", "Bootstrap Memsphere system Memory"]
    );
    assert.deepEqual(
      (await readAllMemoryFiles(join(primary.root, "memory")))
        .map((file) => relative(join(primary.root, "memory"), file.path).replaceAll("\\", "/"))
        .sort(),
      [...(await readReservedMemoryManifest()).system_memory.install].sort()
    );

    const command = async (...args: string[]) => JSON.parse((await invokeCliModule(
      ["project", ...args, "--output", "json"], workspace, process.env, "memsphere")).stdout);
    assert.deepEqual(await command("mount", "career"), { project: "career", relation: "mounted" });
    registry = await readProjectRegistry(home);
    assert.deepEqual(registry.workspaces[identity.key]?.mounted, ["career"]);
    await assert.rejects(projectMountCommand("career"), /already mounted/);
    assert.deepEqual(await command("unmount", "career"), { project: "career", relation: "unbound" });

    await assert.rejects(projectBindCommand("career"), /project unbind/);
    assert.equal((await command("unbind")).relation, "unbound");
    assert.deepEqual(await command("bind", "career"), { project: "career", relation: "primary" });
    registry = await readProjectRegistry(home);
    assert.equal(registry.workspaces[identity.key]?.primary, "career");
    assert.deepEqual(registry.workspaces[identity.key]?.mounted, []);
    assert.equal((await command("unbind")).relation, "unbound");
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    if (previous.gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous.gitConfig;
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Embedded Project reuses the current repository without nested Git", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-embedded-"));
  const home = join(fixture, "home");
  const workspace = join(fixture, "workspace");
  const memoryRoot = join(workspace, ".memsphere", "memory");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME };
  try {
    await import("node:fs/promises").then(({ mkdir }) => mkdir(memoryRoot, { recursive: true }));
    await runGit(["init", "-b", "master"], { cwd: workspace });
    process.env.MEMSPHERE_HOME = home;
    process.chdir(workspace);
    await projectCreateCommand("embedded", { embedded: memoryRoot, bind: true });
    assert.deepEqual(
      (await readAllMemoryFiles(memoryRoot))
        .map((file) => relative(memoryRoot, file.path).replaceAll("\\", "/"))
        .sort(),
      [...(await readReservedMemoryManifest()).system_memory.install].sort()
    );
    assert.equal(await gitOutput(["diff", "--cached", "--name-only"], workspace), "");
    const registry = await readProjectRegistry(home);
    const config = JSON.parse(await readFile(join(registry.projects.embedded.root, "config.json"), "utf8"));
    assert.deepEqual(config.store, {
      type: "embedded",
      repository_path: await realpath(workspace),
      memory_path: ".memsphere/memory"
    });
    await assert.rejects(readFile(join(memoryRoot, ".git")), /ENOENT/);
    const other = join(fixture, "other-workspace");
    await import("node:fs/promises").then(({ mkdir }) => mkdir(other));
    await runGit(["init", "-b", "master"], { cwd: other });
    process.chdir(other);
    await assert.rejects(projectBindCommand("embedded"), /only be used by worktrees of its own Git repository/);
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    await rm(fixture, { recursive: true, force: true });
  }
});
