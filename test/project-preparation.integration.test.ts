import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { withNewProjectDirectory, assertProjectPrepared, projectPreparationPath } from "../src/project/preparation.js";
import { readProjectRegistry, updateProjectRegistry } from "../src/project/registry.js";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "memsphere-project-preparation-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const home = join(directory, "home");
  await mkdir(home);
  return { directory, home, root: join(directory, "project") };
}

test("Failed preparation removes only its own directory and never registers a Project", async t => {
  const f = await fixture(t);
  await assert.rejects(withNewProjectDirectory(f.home, "failed", f.root, async () => { throw Error("bootstrap failed"); }), /bootstrap failed/);
  await assert.rejects(readFile(projectPreparationPath(f.root)), { code: "ENOENT" });
  assert.equal((await readProjectRegistry(f.home)).projects.failed, undefined);
  await mkdir(f.root);
  await writeFile(join(f.root, "keep"), "existing root");
  await assert.rejects(withNewProjectDirectory(f.home, "failed", f.root, async () => {}), { code: "EEXIST" });
  assert.equal(await readFile(join(f.root, "keep"), "utf8"), "existing root");
});

test("Concurrent registration checks the name and workspace binding inside the Registry update", async t => {
  const f = await fixture(t);
  const previousHome = process.env.MEMSPHERE_HOME;
  process.env.MEMSPHERE_HOME = f.home;
  try {
    const { projectRegisterCommand } = await import("../src/commands/project.js");
    const roots = [f.root, join(f.directory, "other-project")];
    for (const [index, root] of roots.entries()) {
      await mkdir(root);
      await writeFile(join(root, "project.json"), JSON.stringify({ format_version: 1, name: `registered-${index}`, created_at: new Date().toISOString() }));
      await writeFile(join(root, "config.json"), JSON.stringify({ store: { type: "managed", branch: "master", published_revision: "fixture" } }));
    }
    const results = await Promise.allSettled(roots.map(root => projectRegisterCommand(root, { bind: true })));
    assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
    assert.equal(results.filter(result => result.status === "rejected").length, 1);
    assert.equal(Object.keys((await readProjectRegistry(f.home)).projects).length, 1);
    assert.equal(Object.keys((await readProjectRegistry(f.home)).workspaces).length, 1);
    for (const root of roots) assert.match(await readFile(join(root, "project.json"), "utf8"), /registered-/);
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
  }
});

test("An error reported after Registry publication preserves the published Project", async t => {
  const f = await fixture(t);
  await assert.rejects(withNewProjectDirectory(f.home, "published", f.root, async () => {
    await writeFile(join(f.root, "keep"), "published content");
    await updateProjectRegistry(f.home, registry => { registry.projects.published = { root: f.root }; });
    throw Error("publication reported failure");
  }), /publication reported failure/);
  assert.equal(await readFile(join(f.root, "keep"), "utf8"), "published content");
  await assertProjectPrepared(f.root);
});
