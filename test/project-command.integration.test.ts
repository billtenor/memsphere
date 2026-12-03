import { invokeCliModule } from "./helpers/cli-module.js";
import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { projectCloneCommand, projectCreateCommand } from "../src/commands/project.js";
import { runGit } from "../src/git.js";
import { readProjectRegistry } from "../src/project/registry.js";
import { resolveWorkspaceIdentity } from "../src/project/workspace.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { withFileLock } from "../src/persistence.js";

test("Embedded Project creation rolls back registration when System Memory bootstrap conflicts", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-embedded-bootstrap-conflict-"));
  const home = join(fixture, "home");
  const workspace = join(fixture, "workspace");
  const memoryRoot = join(workspace, ".memsphere", "memory");
  const conflictPath = join(memoryRoot, "concepts", "memsphere-memory.yaml");
  const conflictSource = withCurrentMemorySyntax("!concept\nnames: [user-memory]\ndefines: [User-owned Memory.]\n");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME };
  try {
    await mkdir(dirname(conflictPath), { recursive: true });
    await writeFile(conflictPath, conflictSource);
    await runGit(["init", "-b", "master"], { cwd: workspace });
    process.env.MEMSPHERE_HOME = home;
    process.chdir(workspace);

    await assert.rejects(
      projectCreateCommand("embedded-conflict", { embedded: memoryRoot, bind: true }),
      /System Memory install path conflict.*concepts\/memsphere-memory\.yaml.*concepts\/user-memory/
    );

    const registry = await readProjectRegistry(home);
    assert.equal(registry.projects["embedded-conflict"], undefined);
    assert.deepEqual(registry.workspaces, {});
    await assert.rejects(access(join(home, "projects", "embedded-conflict")), /ENOENT/);
    assert.equal(await readFile(conflictPath, "utf8"), conflictSource);
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    await rm(fixture, { recursive: true, force: true });
  }
});

test("Project clone accepts a valid non-empty Memory repository and rejects an empty one", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-clone-"));
  const home = join(fixture, "home");
  const source = join(fixture, "source");
  const empty = join(fixture, "empty");
  const workspace = join(fixture, "workspace");
  const gitConfig = join(fixture, "gitconfig");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME, gitConfig: process.env.GIT_CONFIG_GLOBAL };
  try {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(workspace);
    await mkdir(source);
    await mkdir(empty);
    await writeFile(gitConfig, "[user]\n\tname = Test User\n\temail = test@example.com\n");
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    for (const kind of ["concepts", "statements", "procedures", "schemas"]) {
      await mkdir(join(source, kind));
      await writeFile(join(source, kind, ".gitkeep"), "");
    }
    await writeFile(join(source, "concepts", "valid.yaml"), withCurrentMemorySyntax("!concept\nnames: [valid]\ndefines: []\n"));
    await runGit(["init", "-b", "master"], { cwd: source });
    await runGit(["add", "-A"], { cwd: source });
    await runGit(["commit", "-m", "Memory Store"], { cwd: source });
    await runGit(["init", "-b", "master"], { cwd: empty });
    process.env.MEMSPHERE_HOME = home;
    process.chdir(workspace);
    const clone = await invokeCliModule(["project", "clone", source, "--name", "cloned", "--bind", "--output", "json"],
      process.cwd(), process.env, "memsphere");
    assert.equal(JSON.parse(clone.stdout).project, "cloned");
    const registry = await readProjectRegistry(home);
    assert.equal(registry.workspaces[(await resolveWorkspaceIdentity()).key]?.primary, "cloned");
    assert.match(await runGit(["rev-parse", "HEAD"], { cwd: join(registry.projects.cloned.root, "memory") }).then((result) => result.stdout), /^[0-9a-f]{40,64}$/);
    await assert.rejects(projectCloneCommand(empty, { name: "empty" }), /empty Memory repository/);
    assert.equal((await readProjectRegistry(home)).projects.empty, undefined);
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    if (previous.gitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous.gitConfig;
    await rm(fixture, { recursive: true, force: true });
  }
});

test("prune removes only missing registrations and bindings", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-prune-"));
  const previousHome = process.env.MEMSPHERE_HOME;
  try {
    process.env.MEMSPHERE_HOME = fixture;
    const { updateProjectRegistry } = await import("../src/project/registry.js");
    const workspace = await resolveWorkspaceIdentity();
    await updateProjectRegistry(fixture, (registry) => {
      registry.projects.missing = { root: join(fixture, "gone") };
      registry.workspaces[workspace.key] = { primary: "missing", mounted: [] };
    });
    const result = await invokeCliModule(["project", "prune", "--output", "json"], process.cwd(), process.env, "memsphere");
    assert.deepEqual(JSON.parse(result.stdout), { removedCount: 1 });
    const registry = await readProjectRegistry(fixture);
    assert.deepEqual(registry.projects, {});
    assert.deepEqual(registry.workspaces, {});
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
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
