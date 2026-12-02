import assert from "node:assert/strict";
import { readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { applyEmbeddedSystemMemoryRepair, prepareEmbeddedSystemMemoryRepair } from "../src/commands/project.js";
import { embeddedFixture, fixture, memoryPath } from "./helpers/project-upgrade.js";

// Domain repair API with a real Git worktree; no CLI entry is involved, so this
// rollback contract is an integration test (moved from project-upgrade-embedded.system).
test("Embedded repair API restores updated and created targets when the afterApply callback fails", async () => {
  const f = await fixture();
  const previousCwd = process.cwd();
  const environmentKeys = ["MEMSPHERE_HOME", "MEMSPHERE_PROJECT", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM"] as const;
  const previous = Object.fromEntries(environmentKeys.map(key => [key, process.env[key]]));
  try {
    const { project, memoryRoot } = await embeddedFixture(f);
    const createdPath = "concepts/memsphere-memory.yaml";
    await rm(join(memoryRoot, createdPath));
    f.git(["add", "--", ".memsphere/memory"]);
    f.git(["commit", "-m", "Previous bundle lacked a system file"]);
    const linked = join(f.root, "upgrade-worktree");
    f.git(["worktree", "add", "-b", "upgrade/system", linked, "master"]);
    process.env.MEMSPHERE_HOME = f.home;
    delete process.env.MEMSPHERE_PROJECT;
    process.env.GIT_CONFIG_GLOBAL = f.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.chdir(linked);
    const target = join(linked, ".memsphere/memory", memoryPath);
    const createdTarget = join(linked, ".memsphere/memory", createdPath);
    const baseline = await readFile(target, "utf8");
    const recordsBefore = await readdir(join(project, "changes"));
    const prepared = await prepareEmbeddedSystemMemoryRepair("embedded");
    assert.ok(prepared);
    assert.ok(prepared.created > 0);
    assert.ok(prepared.updated > 0);
    let invoked = false;
    await assert.rejects(applyEmbeddedSystemMemoryRepair(prepared, { afterApply: async () => {
      invoked = true;
      assert.notEqual(await readFile(target, "utf8"), baseline, "Callback runs after actual file writes");
      assert.ok(await readFile(createdTarget, "utf8"));
      throw new Error("Injected dedicated record persistence failure");
    } }), /Injected dedicated record persistence failure/);
    assert.equal(invoked, true);
    assert.equal(await readFile(target, "utf8"), baseline);
    await assert.rejects(readFile(createdTarget), { code: "ENOENT" });
    assert.equal(f.git(["status", "--porcelain", "--", ".memsphere/memory"], linked), "");
    assert.deepEqual(await readdir(join(project, "changes")), recordsBefore);
  } finally {
    process.chdir(previousCwd);
    for (const key of environmentKeys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await f.cleanup();
  }
});
