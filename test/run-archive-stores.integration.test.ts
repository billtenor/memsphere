import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runStoreQuery } from "../src/context_control/run-store-query.js";
import { contextControlBindingsUnchanged, openContextControl, openContextControlArchive } from "../src/project/context-control.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { activateArchive, changeStoreSet } from "./helpers/run-archive.js";

test("without archive Stores there is no separate archive", async t => {
  const f = await initializedContextFixture(t);
  assert.equal(await openContextControlArchive(f.root), undefined);
});

test("the archive opens on its own directory and answers Run queries", async t => {
  const f = await initializedContextFixture(t);
  await activateArchive(f.root);
  const archive = (await openContextControlArchive(f.root))!;
  assert.deepEqual(await runStoreQuery(archive.stores.run).byLastChange(), []);
  assert.deepEqual(await runStoreQuery(archive.stores.step).recordsOfRun("run-a"), []);
  assert.equal(archive.stores.run.id, "context_control_archive/runs");
});

test("only some archive Stores is an error that names the missing ones, and current Runs are unaffected", async t => {
  const f = await initializedContextFixture(t);
  const path = join(f.root, "config.json"), config = JSON.parse(await readFile(path, "utf8"));
  config.storeSets = { partial: { template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/run.json", config: { directory: "data/partial" } }, members: { "context_control_archive/runs": {} } } };
  await writeFile(path, JSON.stringify(config, null, 2));
  await changeStoreSet(f.root, { kind: "activate", storeSetId: "partial" });
  await assert.rejects(openContextControlArchive(f.root), (error: { code: string; message: string }) => error.code === "CONTEXT_CONTROL_INCOMPLETE" && /context_control_archive\/steps missing/.test(error.message));
  assert.ok(await openContextControl(f.root, true));
});

test("an archive that overlaps the current Stores cannot be activated and changes nothing", async t => {
  const f = await initializedContextFixture(t), path = join(f.root, "config.json");
  const entities = { runs: "run", steps: "step", artifacts: "artifact", externals: "external", reviews: "review" };
  for (const [storeSetId, directory] of [["same", "data/context_control/{{name}}"], ["inside", "data/context_control/runs/archive/{{name}}"]]) {
    await changeStoreSet(f.root, { kind: "create", storeSetId, definition: { template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory } },
      members: Object.fromEntries(Object.entries(entities).map(([name, entity]) => [`context_control_archive/${name}`, { entity, name }])) } });
    const before = await readFile(path, "utf8");
    await assert.rejects(changeStoreSet(f.root, { kind: "activate", storeSetId }), { code: "STORE_PATH_CONFLICT" }, storeSetId);
    assert.equal(await readFile(path, "utf8"), before);
  }
});

test("an archive whose storage cannot be read is unavailable, never empty", async t => {
  const f = await initializedContextFixture(t);
  await activateArchive(f.root);
  const directory = join(f.root, "data/context_control_archive/runs");
  const archive = (await openContextControlArchive(f.root))!;
  await rm(directory, { recursive: true });
  await writeFile(directory, "not a directory");
  await assert.rejects(runStoreQuery(archive.stores.run).byLastChange(), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  await assert.rejects(archive.stores.run.get({}, "run-a"), { code: "ARCHIVE_STORE_UNAVAILABLE" });
});

test("a service knows when its Stores were switched", async t => {
  const f = await initializedContextFixture(t);
  const current = await openContextControl(f.root, true);
  await activateArchive(f.root);
  const archive = (await openContextControlArchive(f.root))!;
  assert.equal(await contextControlBindingsUnchanged(f.root, current), true);
  await activateArchive(f.root, "deactivate");
  assert.equal(await contextControlBindingsUnchanged(f.root, current), true);
  assert.equal(await contextControlBindingsUnchanged(f.root, archive), false);
});
