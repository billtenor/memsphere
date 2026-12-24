import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readStableRun } from "../../../src/context_control/stable-read.js";
import { openContextControl } from "../../../src/project/context-control.js";
import { archiveRunRecords, locateRun, migrateArchivedRuns, openRunArchive, restoreRunRecords, setArchivedRunTags } from "../../../src/project/run-archive.js";
import { finishedRun, listFixture } from "../../helpers/archived-run-list.js";
import { initializedContextFixture } from "../../helpers/initialized-context.js";
import { activateArchive } from "../../helpers/run-archive.js";

test("archiving, restoring and tagging one Run never overlap", { timeout: 60_000 }, async t => {
  const f = await initializedContextFixture(t); await activateArchive(f.root);
  const current = (await openContextControl(f.root, true))!, id = await finishedRun(current, "归档对象"), other = await finishedRun(current, "其他");
  const before = await readStableRun(current.stores, id, () => new Error("missing"));
  const access = await openRunArchive(f.root);
  // Stop the archiving after it began and before it copies anything.
  let reached!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { reached = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const archiving = archiveRunRecords({ ...access, assertUnchanged: async () => { reached(); await gate; } }, id);
  try {
    await started;
    await assert.rejects(restoreRunRecords(access, id), { code: "ARCHIVE_RUN_BUSY" });
    await assert.rejects(archiveRunRecords(access, id), { code: "ARCHIVE_RUN_BUSY" });
    await assert.rejects(setArchivedRunTags(access, id, { add: ["late"] }), { code: "ARCHIVE_RUN_BUSY" });
    assert.deepEqual(await archiveRunRecords(access, other), { moved: true }, "another Run is not held up");
  } finally { release(); await Promise.allSettled([archiving]); }
  assert.deepEqual(await archiving, { moved: true });
  assert.equal(await locateRun(f.root, id, false), undefined);
  assert.deepEqual(await restoreRunRecords(access, id), { moved: true });
  assert.deepEqual(await readStableRun(current.stores, id, () => new Error("missing")), { ...before, run: { ...before.run, archived: false } });
});

test("archived Runs are listed last changed first; the archive Stores alone are read once they are active", { timeout: 60_000 }, async t => {
  const f = await listFixture(t), [a, b, c, d, e] = f.ids;
  await f.changedInOrder([c, a, e, b, d]);
  assert.deepEqual(await f.all(2), [d, b, e, a, c], "without archive Stores");
  await activateArchive(f.root);
  const access = await openRunArchive(f.root);
  for (const id of [a, b]) await archiveRunRecords(access, id);
  await f.changedInOrder([c, a, e, b, d]);
  // No Run of the current Stores is read, whether archived or not.
  for (const id of [c, d, e]) assert.equal((await f.list({ search: id })).rows.length, 0);
  await writeFile(await f.recordFile(e), "damaged");
  assert.deepEqual(await f.all(2), [b, a]);
  // An interrupted move left the Run on both sides; it is listed once.
  const row = (await access.current!.stores.run.get({}, c))!;
  await access.archive!.stores.run.create({}, c, row.value);
  assert.deepEqual((await f.all(2)).sort(), [a, b, c].sort());
  await access.archive!.stores.run.delete({}, c);
  assert.deepEqual(await migrateArchivedRuns(access), { movedCount: 2, remainingCount: 0 }, "a damaged record is not known to be archived");
  // Their new order follows the real file times of the move, which may be equal; the order of moving is a module contract.
  assert.deepEqual((await f.all(2)).sort(), [a, b, c, d].sort(), "every moved Run is listed once");
});

test("an unreachable archive is an error, never an empty list", { timeout: 60_000 }, async t => {
  const f = await listFixture(t); await activateArchive(f.root);
  const directory = join(f.root, "data/context_control_archive/runs");
  await rm(directory, { recursive: true }); await writeFile(directory, "");
  await assert.rejects(f.list(), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  await assert.rejects(f.list({ search: f.ids[0] }), { code: "ARCHIVE_STORE_UNAVAILABLE" });
});
