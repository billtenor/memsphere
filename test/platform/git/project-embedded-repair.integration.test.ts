import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, symlink, chmod, cp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import test from "node:test";
import { projectCreateCommand, projectRepairCommand, applyEmbeddedSystemMemoryRepair, prepareEmbeddedSystemMemoryRepair } from "../../../src/commands/project.js";
import { gitOutput, runGit } from "../../../src/git.js";
import { withCurrentMemorySyntax } from "../../helpers/memory.js";
import { bundledReservedMemoryRoot, readBundledSystemMemories, readReservedMemoryManifest } from "../../../src/reserved/store.js";

async function installBundledSystemMemory(memoryRoot: string): Promise<void> {
  const sourceRoot = bundledReservedMemoryRoot();
  const manifest = await readReservedMemoryManifest(sourceRoot);
  const sources = new Map((await readBundledSystemMemories(sourceRoot)).map((memory) => [memory.path, memory.sourcePath]));
  for (const path of manifest.system_memory.install) {
    await mkdir(dirname(join(memoryRoot, path)), { recursive: true });
    await cp(sources.get(path)!, join(memoryRoot, path));
  }
}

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

test("Embedded System Memory repair rejects dirty targets and stale preparations", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-project-embedded-repair-cas-"));
  const home = join(fixture, "home");
  const workspace = join(fixture, "workspace");
  const memoryRoot = join(workspace, ".memsphere", "memory");
  const targetPath = join(memoryRoot, "concepts", "memsphere-framework.yaml");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME };
  try {
    await mkdir(workspace);
    await runGit(["init", "-b", "master"], { cwd: workspace });
    await installBundledSystemMemory(memoryRoot);
    const bundled = await readFile(targetPath, "utf8");
    await writeFile(targetPath, `${bundled}\n# committed drift\n`);
    await runGit(["add", ".memsphere/memory"], { cwd: workspace });
    await runGit(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "drift system memory"], { cwd: workspace });
    process.env.MEMSPHERE_HOME = home;
    process.chdir(workspace);
    await projectCreateCommand("embedded-cas", { embedded: memoryRoot, bind: true });

    await writeFile(targetPath, `${bundled}\n# dirty target\n`);
    await assert.rejects(projectRepairCommand("embedded-cas"), /target has uncommitted changes/);
    assert.match(await readFile(targetPath, "utf8"), /dirty target/);

    await runGit(["restore", "--", ".memsphere/memory/concepts/memsphere-framework.yaml"], { cwd: workspace });
    const prepared = await prepareEmbeddedSystemMemoryRepair("embedded-cas");
    assert(prepared);
    await writeFile(targetPath, `${bundled}\n# concurrent edit\n`);
    await assert.rejects(applyEmbeddedSystemMemoryRepair(prepared), /target changed during repair/);
    assert.match(await readFile(targetPath, "utf8"), /concurrent edit/);

    await runGit(["restore", "--", ".memsphere/memory/concepts/memsphere-framework.yaml"], { cwd: workspace });
    if (process.platform !== "win32") {
      const modePrepared = await prepareEmbeddedSystemMemoryRepair("embedded-cas");
      assert(modePrepared);
      await chmod(targetPath, 0o755);
      await assert.rejects(applyEmbeddedSystemMemoryRepair(modePrepared), /target changed during repair/);
      assert.equal((await stat(targetPath)).mode & 0o777, 0o755);
    }

    await runGit(["restore", "--", ".memsphere/memory/concepts/memsphere-framework.yaml"], { cwd: workspace });
    const first = await prepareEmbeddedSystemMemoryRepair("embedded-cas");
    const overlapping = await prepareEmbeddedSystemMemoryRepair("embedded-cas");
    assert(first && overlapping);
    let ready!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { ready = resolve; });
    const resumed = new Promise<void>(resolve => { release = resolve; });
    const activeRepair = applyEmbeddedSystemMemoryRepair(first, { afterApply: async () => {
      ready(); await resumed;
      await writeFile(targetPath, `${bundled}\n# newer external edit\n`);
      throw Error("receipt failure");
    } });
    const failedRepair = assert.rejects(activeRepair, /rollback was incomplete/);
    await started;
    try {
      await assert.rejects(applyEmbeddedSystemMemoryRepair(overlapping), { code: "MEMORY_REPAIR_BUSY" });
    } finally { release(); await failedRepair; }
    assert.match(await readFile(targetPath, "utf8"), /newer external edit/);
    await runGit(["restore", "--", ".memsphere/memory/concepts/memsphere-framework.yaml"], { cwd: workspace });
    const rollbackPrepared = await prepareEmbeddedSystemMemoryRepair("embedded-cas");
    assert(rollbackPrepared);
    await writeFile(
      join(memoryRoot, "concepts", "invalid-alias.yaml"),
      withCurrentMemorySyntax("!concept\nnames: [invalid-alias, Memory]\ndefines: [Concurrent invalid Memory.]\n")
    );
    await assert.rejects(applyEmbeddedSystemMemoryRepair(rollbackPrepared), /post-write validation failed/);
    assert.match(await readFile(targetPath, "utf8"), /committed drift/);
  } finally {
    process.chdir(previous.cwd);
    if (previous.home === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previous.home;
    await rm(fixture, { recursive: true, force: true });
  }
});
