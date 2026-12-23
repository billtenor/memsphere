import assert from "node:assert/strict";
import { readdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readStableRun } from "../../../src/context_control/stable-read.js";
import type { ContextControl } from "../../../src/context_control/service.js";
import { textContent } from "../../../src/context_control/types.js";
import { parseRunListFilter } from "../../../src/context_control/run-query.js";
import { listArchivedRuns, type ArchivePosition } from "../../../src/project/archived-runs.js";
import { openContextControl } from "../../../src/project/context-control.js";
import { archiveRunRecords, locateRun, migrateArchivedRuns, openRunArchive, restoreRunRecords, setArchivedRunTags } from "../../../src/project/run-archive.js";
import { initializedContextFixture } from "../../helpers/initialized-context.js";
import { activateArchive } from "../../helpers/run-archive.js";

async function finishedRun(service: ContextControl, name: string, tags?: string[]) {
  const run = await service.start(name, "zh-CN", tags ? { tags } : {});
  await service.report(run.id, { name: "A", content: textContent("正文") });
  await service.finish(run.id);
  return run.id;
}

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

async function listFixture(t: TestContext) {
  const f = await initializedContextFixture(t), service = (await openContextControl(f.root, true))!;
  const ids: string[] = [];
  for (const [name, tag] of [["甲", "a"], ["乙", "b"], ["丙", "a"], ["丁", "b"], ["戊", "a"]]) ids.push(await finishedRun(service, name, [tag]));
  await finishedRun(service, "未归档");
  for (const id of ids) await service.archive(id);
  const recordFile = async (id: string) => {
    for (const group of ["context_control", "context_control_archive"]) {
      const directory = join(f.root, "data", group, "runs");
      const name = (await readdir(directory).catch(() => [] as string[])).find(entry => entry === `${id}.json`);
      if (name) return join(directory, name);
    }
    throw new Error(`no record of ${id}`);
  };
  /** The recorded change times are the list's order, so set them instead of waiting for the clock. */
  const changedInOrder = async (order: string[]) => { for (const [i, id] of order.entries()) { const at = new Date(Date.UTC(2026, 0, 1 + i)); await utimes(await recordFile(id), at, at); } };
  const config = { runsRoot: join(f.root, "runs"), archiveRoot: join(f.root, "archives") };
  const list = async (input: { search?: string; tags?: string[] } = {}, limit = 30, after?: ArchivePosition) =>
    listArchivedRuns(config, await openRunArchive(f.root), parseRunListFilter({ ...input, archived: true }), limit, after);
  const all = async (limit: number) => { const seen: string[] = []; let after: ArchivePosition | undefined; do { const page = await list({}, limit, after); seen.push(...page.rows.map(row => row.id)); after = page.next; } while (after); return seen; };
  return { ...f, ids, list, all, changedInOrder, recordFile };
}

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

test("text and tags match the page that was read; a complete Run ID is found among all", { timeout: 60_000 }, async t => {
  const f = await listFixture(t), [a, b, c, d, e] = f.ids;
  await activateArchive(f.root); await migrateArchivedRuns(await openRunArchive(f.root));
  await f.changedInOrder([a, b, c, d, e]);
  const tagged = await f.list({ tags: ["a"] }, 2);
  assert.deepEqual([tagged.rows.map(row => row.id), tagged.searchScope, Boolean(tagged.next)], [[e], "page", true]);
  const named = await f.list({ search: "甲" }, 2);
  assert.deepEqual([named.rows, named.searchScope, Boolean(named.next)], [[], "page", true], "not on this page, more to load");
  const exact = await f.list({ search: a }, 2);
  assert.deepEqual([exact.rows.map(row => row.id), exact.searchScope, exact.next], [[a], undefined, undefined]);
  assert.deepEqual((await f.list({ search: a, tags: ["b"] }, 2)).rows, []);
});

test("an unreachable archive is an error, never an empty list", { timeout: 60_000 }, async t => {
  const f = await listFixture(t); await activateArchive(f.root);
  const directory = join(f.root, "data/context_control_archive/runs");
  await rm(directory, { recursive: true }); await writeFile(directory, "");
  await assert.rejects(f.list(), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  await assert.rejects(f.list({ search: f.ids[0] }), { code: "ARCHIVE_STORE_UNAVAILABLE" });
});
