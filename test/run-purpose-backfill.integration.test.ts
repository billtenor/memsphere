// @integration-platform: native — verifies real filesystem, process or build-adapter behavior.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { businessFixture, publishFixtureDefinition } from "./helpers/business-data.js";
import { openContextControl } from "../src/project/context-control.js";
import { upgradeContextControlOutputs } from "../src/project/context-control-upgrade.js";
import { withModelMaintenance } from "../src/project/model-operation.js";
import { createContextRunReader } from "../src/project/context-run-summaries.js";
import { filterRuns, parseRunListFilter } from "../src/context_control/run-query.js";
import type { Run } from "../src/context_control/types.js";

const audit = { entry: "cli" as const, auth: "local" as const, operator: "dev" };

test("a Project installed with the previous Run model must upgrade before reading, then reads old Runs as uncategorized", async t => {
  const f = await businessFixture(t, {}), s = (await openContextControl(f.root, true))!;
  const old = await s.start("before purpose");
  const model = JSON.parse(await readFile(new URL("../reserved-models/context-control/run.json", import.meta.url), "utf8"));
  for (const field of ["purpose", "tags", "origin", "purposeAudit"]) delete model.properties[field];
  await publishFixtureDefinition(f.root, "memsphere/context_control/run.json", JSON.stringify(model, null, 2) + "\n");
  await assert.rejects(openContextControl(f.root), (e: { code?: string; message?: string }) => e.code === "MODEL_INCOMPATIBLE" && /project models initialize/.test(e.message ?? ""));
  const before = (await s.stores.run.get({}, old.id))!;
  assert.equal((await withModelMaintenance(f.root, () => upgradeContextControlOutputs(f.root)))?.records, 0);
  const reopened = (await openContextControl(f.root))!;
  assert.deepEqual(await reopened.stores.run.get({}, old.id), before, "existing Run records are not rewritten");
  const listed = await createContextRunReader(f.root)();
  assert.deepEqual(filterRuns(listed.map(r => ({ ...r })), parseRunListFilter({ purpose: "uncategorized" })).map(r => r.id), [old.id]);
  await reopened.setPurpose(old.id, { purpose: "business", reason: "known business run", ...audit });
  assert.equal((await reopened.findRun(old.id))?.purpose, "business");
});

test("purpose backfill records operator, time, values and reason for active and archived Runs", async t => {
  const f = await businessFixture(t, {}), s = (await openContextControl(f.root, true))!;
  const active = await s.start("active"), archived = await s.start("archived", "zh-CN", { purpose: "business" });
  await s.finish(archived.id); await s.archive(archived.id);
  const first = await s.setPurpose(active.id, { purpose: "eval-replay", reason: "replay batch 1", note: "from audit sheet", ...audit });
  assert.equal(first.changed, true); assert.equal(first.previous, undefined);
  const second = await s.setPurpose(archived.id, { purpose: "eval-authoring", reason: "was authoring", ...audit });
  assert.equal(second.previous, "business");
  const stored = (await s.findRun(archived.id)) as Run;
  assert.equal(stored.archived, true, "archived Runs are backfilled without restoring");
  assert.deepEqual(stored.purposeAudit?.map(({ at: _at, ...rest }) => rest), [{ entry: "cli", auth: "local", operator: "dev", from: "business", to: "eval-authoring", reason: "was authoring" }]);
  assert.match(stored.purposeAudit![0].at, /^\d{4}-\d{2}-\d{2}T/);
});

test("backfill to the same purpose writes nothing, and invalid input leaves the Run unchanged", async t => {
  const f = await businessFixture(t, {}), s = (await openContextControl(f.root, true))!;
  const run = await s.start("same", "zh-CN", { purpose: "business" });
  const before = await s.stores.run.get({}, run.id);
  assert.equal((await s.setPurpose(run.id, { purpose: "business", reason: "again", ...audit })).changed, false);
  await assert.rejects(s.setPurpose(run.id, { purpose: "evaluation", reason: "r", ...audit }), /Unsupported Run purpose/);
  await assert.rejects(s.setPurpose(run.id, { purpose: "eval-replay", reason: "  ", ...audit }), /reason/);
  assert.deepEqual(await s.stores.run.get({}, run.id), before);
});

test("a concurrent Run change makes backfill fail as a whole", async t => {
  const f = await businessFixture(t, {}), s = (await openContextControl(f.root, true))!;
  const run = await s.start("race");
  const original = s.stores.run.get.bind(s.stores.run);
  let raced = false;
  s.stores.run.get = async (context, id) => {
    const row = await original(context, id);
    if (!raced && row) { raced = true; await s.stores.run.update({}, id, { ...(row.value as Run), name: "renamed" }, { expectedRevision: row.revision }); }
    return row;
  };
  await assert.rejects(s.setPurpose(run.id, { purpose: "business", reason: "r", ...audit }), (e: { code?: string }) => e.code === "REVISION_CONFLICT");
  s.stores.run.get = original;
  const stored = (await s.findRun(run.id)) as Run;
  assert.equal(stored.name, "renamed"); assert.equal(stored.purpose, undefined); assert.equal(stored.purposeAudit, undefined);
});
