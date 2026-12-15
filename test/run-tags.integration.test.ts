import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { businessFixture, publishFixtureDefinition } from "./helpers/business-data.js";
import { openContextControl } from "../src/project/context-control.js";
import { openNewContextControl } from "./helpers/context-control.js";
import { upgradeContextControlOutputs } from "../src/project/context-control-upgrade.js";
import { withModelMaintenance } from "../src/project/model-operation.js";
import { createContextRunReader } from "../src/project/context-run-summaries.js";
import { filterRuns, parseRunListFilter } from "../src/context_control/run-query.js";
import type { Run } from "../src/context_control/types.js";

test("a Project installed with the previous Run model must upgrade before reading; existing Runs then take tags", async t => {
  const f = await businessFixture(t, {}), s = await openNewContextControl(f.root);
  const old = await s.start("before tags");
  const model = JSON.parse(await readFile(new URL("../reserved-models/context-control/run.json", import.meta.url), "utf8"));
  for (const field of ["tags", "origin"]) delete model.properties[field];
  // The release before tags also predates context continuity.
  delete model.definitions.ReviewConfig.properties.participants;
  await publishFixtureDefinition(f.root, "memsphere/context_control/run.json", JSON.stringify(model, null, 2) + "\n");
  await assert.rejects(openContextControl(f.root), (e: { code?: string; message?: string }) => e.code === "MODEL_INCOMPATIBLE" && /project models initialize/.test(e.message ?? ""));
  const before = (await s.stores.run.get({}, old.id))!;
  assert.equal((await withModelMaintenance(f.root, () => upgradeContextControlOutputs(f.root)))?.records, 0);
  const reopened = (await openContextControl(f.root))!;
  assert.deepEqual(await reopened.stores.run.get({}, old.id), before, "existing Run records are not rewritten");
  await reopened.setTags(old.id, { add: ["business"] });
  const listed = await createContextRunReader(f.root)();
  assert.deepEqual(filterRuns(listed.map(r => ({ ...r })), parseRunListFilter({ tags: ["business"] })).map(r => r.id), [old.id]);
});

test("tags change on active and archived Runs; an unchanged set and invalid input write nothing", async t => {
  const f = await businessFixture(t, {}), s = await openNewContextControl(f.root);
  const active = await s.start("active"), archived = await s.start("archived", "zh-CN", { tags: ["business"] });
  await s.finish(archived.id); await s.archive(archived.id);
  assert.deepEqual((await s.setTags(active.id, { add: ["eval", "batch-1"] })).run.tags, ["eval", "batch-1"]);
  const changed = await s.setTags(archived.id, { add: ["eval"], remove: ["business"] });
  assert.equal(changed.changed, true);
  const stored = (await s.findRun(archived.id)) as Run;
  assert.deepEqual([stored.tags, stored.archived], [["eval"], true], "archived Runs are tagged without restoring");
  const before = await s.stores.run.get({}, active.id);
  assert.equal((await s.setTags(active.id, { add: ["eval"] })).changed, false);
  await assert.rejects(s.setTags(active.id, { add: [" bad"] }), /tags/);
  assert.deepEqual(await s.stores.run.get({}, active.id), before);
});

test("a concurrent Run change makes a tag change fail as a whole", async t => {
  const f = await businessFixture(t, {}), s = await openNewContextControl(f.root);
  const run = await s.start("race");
  const original = s.stores.run.get.bind(s.stores.run);
  let raced = false;
  s.stores.run.get = async (context, id) => {
    const row = await original(context, id);
    if (!raced && row) { raced = true; await s.stores.run.update({}, id, { ...(row.value as Run), name: "renamed" }, { expectedRevision: row.revision }); }
    return row;
  };
  await assert.rejects(s.setTags(run.id, { add: ["eval"] }), (e: { code?: string }) => e.code === "REVISION_CONFLICT");
  s.stores.run.get = original;
  const stored = (await s.findRun(run.id)) as Run;
  assert.equal(stored.name, "renamed"); assert.equal(stored.tags, undefined);
});
