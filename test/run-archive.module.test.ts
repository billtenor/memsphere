import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { failure } from "../src/context_control/errors.js";
import { ENTITIES } from "../src/context_control/model-assets.js";
import { provideRunStoreQuery, runStoreQuery } from "../src/context_control/run-store-query.js";
import type { ContextControl, Stores } from "../src/context_control/service.js";
import { textContent } from "../src/context_control/types.js";
import type { ValueStore } from "../src/data/api/value-store.js";
import { archiveRunRecords, migrateArchivedRuns, restoreRunRecords, setArchivedRunTags, type RunArchive } from "../src/project/run-archive.js";
import { TosRequestError } from "../src/data/extensions/tos-datastore/response.js";
import { contextModuleFixture } from "./helpers/module-context.js";

type Write = { side: "current" | "archive"; store: string; kind: "create" | "update" | "delete"; id: string };
type Fault = (write: Write, phase: "before" | "after") => void | Promise<void>;

async function fixture(t: TestContext, options: { archive?: boolean } = {}) {
  const current = await contextModuleFixture(t), archive = await contextModuleFixture(t);
  let fault: Fault = () => {}, unchanged = async () => {};
  const instrument = (side: Write["side"], service: ContextControl) => {
    for (const entity of ENTITIES) {
      const store = service.stores[entity] as ValueStore;
      for (const kind of ["create", "update", "delete"] as const) {
        const original = (store[kind] as (...args: unknown[]) => Promise<unknown>).bind(store);
        Object.assign(store, { [kind]: async (...args: unknown[]) => {
          const write = { side, store: entity, kind, id: args[1] as string };
          await fault(write, "before");
          const result = await original(...args);
          await fault(write, "after");
          return result;
        } });
      }
    }
    return service;
  };
  const held = new Set<string>();
  const access: RunArchive = {
    current: instrument("current", current.reopen()), ...(options.archive === false ? {} : { archive: instrument("archive", archive.reopen()) }),
    assertUnchanged: () => unchanged(),
    async exclusive(runId, action) {
      if (held.has(runId)) throw failure("ARCHIVE_RUN_BUSY", "busy");
      held.add(runId);
      try { return await action(); } finally { held.delete(runId); }
    }
  };
  const service = current.service;
  async function finishedRun(name = "归档对象") {
    current.clock.advance(1000);
    const run = await service.start(name);
    const a = (await service.report(run.id, { name: "A", content: textContent("A") })).artifact;
    await service.report(run.id, { name: "B", content: textContent("B") });
    await service.review(run.id, a.id, "human", ["确认"]);
    await service.finish(run.id);
    return run.id;
  }
  return { access, current: current.stores, archive: archive.stores, service, held, finishedRun, clock: current.clock,
    inject: (next: Fault) => { fault = next; }, onUnchanged: (next: () => Promise<void>) => { unchanged = next; } };
}

/** Everything one side holds of a Run, without the archived mark. */
async function contents(stores: Stores, runId: string) {
  const result: Record<string, unknown> = {};
  for (const entity of ENTITIES) for (const { id } of (await stores[entity].list({}, { limit: 1000 })).items) {
    if (id !== runId && !id.startsWith(`${runId}/`)) continue;
    const { archived: _archived, ...value } = (await stores[entity].get({}, id))!.value as Record<string, unknown>;
    result[`${entity} ${id}`] = value;
  }
  return result;
}
const runOf = async (stores: Stores, runId: string) => (await stores.run.get({}, runId))?.value as { archived?: boolean; tags?: string[] } | undefined;

test("archiving moves every record and restoring brings them back unchanged, repeatedly", async t => {
  const f = await fixture(t), id = await f.finishedRun(), before = await contents(f.current, id);
  assert.ok(Object.keys(before).length >= 6, "Run, Steps, Artifacts and a Review");
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await archiveRunRecords(f.access, id), { moved: true });
    assert.deepEqual(await contents(f.current, id), {});
    assert.deepEqual(await contents(f.archive, id), before);
    assert.equal((await runOf(f.archive, id))!.archived, true);
    assert.deepEqual(await archiveRunRecords(f.access, id), { moved: false }, "already in the archive");
    assert.deepEqual(await restoreRunRecords(f.access, id), { moved: true });
    assert.deepEqual(await contents(f.archive, id), {});
    assert.deepEqual(await contents(f.current, id), before);
    assert.equal((await runOf(f.current, id))!.archived, false);
    assert.deepEqual(await restoreRunRecords(f.access, id), { moved: false });
  }
});

test("without archive Stores only the mark changes", async t => {
  const f = await fixture(t, { archive: false }), id = await f.finishedRun(), before = await contents(f.current, id);
  assert.deepEqual(await archiveRunRecords(f.access, id), { moved: false });
  assert.deepEqual(await contents(f.current, id), before);
  assert.equal((await runOf(f.current, id))!.archived, true);
  assert.deepEqual(await restoreRunRecords(f.access, id), { moved: false });
  assert.equal((await runOf(f.current, id))!.archived, false);
  await assert.rejects(migrateArchivedRuns(f.access), { code: "ARCHIVE_STORE_INACTIVE" });
});

test("missing and running Runs are refused, with and without archive Stores", async t => {
  const f = await fixture(t, { archive: false }), both = await fixture(t), running = (await both.service.start("进行中")).id;
  for (const access of [f.access, both.access]) for (const action of [archiveRunRecords, restoreRunRecords]) await assert.rejects(action(access, "run-missing"), { code: "NOT_FOUND" });
  await assert.rejects(archiveRunRecords(both.access, running), { code: "RUN_RUNNING" });
});

for (const [operation, act] of [["archive", archiveRunRecords], ["restore", restoreRunRecords]] as const)
  for (const phase of ["before", "after"] as const)
    test(`${operation} interrupted ${phase} any single write keeps a whole archived Run and finishes when repeated`, async t => {
      // `before` stops as a lost connection would; `after` is a write whose success was never reported.
      for (let stopAt = 1; ; stopAt++) {
        const f = await fixture(t), id = await f.finishedRun(), before = await contents(f.current, id);
        if (operation === "restore") await archiveRunRecords(f.access, id);
        let writes = 0, stopped = false;
        f.inject((_write, at) => { if (at === phase && ++writes >= stopAt) { stopped = true; throw new Error("connection lost"); } });
        const outcome = await act(f.access, id).then(() => undefined, error => error as { code: string; details?: unknown });
        if (!stopped) { assert.ok(stopAt > 10, "every write was interrupted once"); return; }
        const current = await runOf(f.current, id), archived = await runOf(f.archive, id);
        assert.ok(current || archived, `write ${stopAt}: the Run stays readable`);
        if (current) assert.deepEqual(await contents(f.current, id), before, `write ${stopAt}: a side with the Run holds all of it`);
        if (archived) assert.deepEqual(await contents(f.archive, id), before, `write ${stopAt}: a side with the Run holds all of it`);
        if (archived) assert.ok(!current || current.archived, `write ${stopAt}: shown on one side only`);
        // Only a failure to mark the Run as archived is not a move that began: nothing was changed.
        if (outcome && !(operation === "archive" && stopAt === 1)) assert.equal(outcome.code, "ARCHIVE_MOVE_INCOMPLETE", `write ${stopAt}`);
        f.inject(() => {});
        await act(f.access, id);
        const [to, from] = operation === "archive" ? [f.archive, f.current] : [f.current, f.archive];
        assert.deepEqual(await contents(to, id), before, `write ${stopAt}: complete after repeating`);
        assert.deepEqual(await contents(from, id), {}, `write ${stopAt}: nothing left behind`);
        assert.equal(Boolean((await runOf(to, id))!.archived), operation === "archive");
      }
    });

test("a write that fails while later ones succeed keeps the Run whole, and repeating finishes the move", async t => {
  const f = await fixture(t), id = await f.finishedRun(), before = { ...await contents(f.current, id) };
  for (let i = 0; i < 40; i++) {
    const external = { id: `external-${i}`, runId: id, source: `s${i}`, capturedAt: "2026-01-01T00:00:00.000Z" };
    await f.current.external.create({}, `${id}/${external.id}`, external); before[`external ${id}/${external.id}`] = external;
  }
  for (const [act, side, target, source] of [[archiveRunRecords, "archive", f.archive, f.current], [restoreRunRecords, "current", f.current, f.archive]] as const) {
    let failed: string | undefined, later = 0, release!: () => void; const others = new Promise<void>(resolve => { release = resolve; });
    f.inject(async (write, at) => {
      if (write.side !== side || write.kind !== "create") return;
      if (at === "after") { if (++later === 5) release(); return; }
      if (failed === undefined) { failed = write.id; await others; throw new Error("connection lost"); }
    });
    await assert.rejects(act(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" });
    assert.ok(later >= 5, "writes started with the failed one were completed");
    assert.equal(await runOf(target, id), undefined, "the Run record is not published");
    assert.deepEqual(await contents(source, id), before);
    f.inject(() => {});
    assert.deepEqual(await act(f.access, id), { moved: true });
    assert.deepEqual(await contents(target, id), before); assert.deepEqual(await contents(source, id), {});
  }
});

for (const phase of ["before", "after"] as const)
  test(`a connection lost ${phase} each child write or delete is made up for within one archive and one restore`, async t => {
    const f = await fixture(t), id = await f.finishedRun(), before = await contents(f.current, id), failed = new Set<string>();
    f.inject(({ side, store, kind, id: record }, at) => {
      const key = `${side} ${store} ${kind} ${record}`;
      if (store === "run" || at !== phase || failed.has(key)) return;
      failed.add(key); throw new TosRequestError("TOS_TRANSPORT_ERROR");
    });
    assert.deepEqual(await archiveRunRecords(f.access, id), { moved: true });
    assert.deepEqual(await contents(f.archive, id), before); assert.deepEqual(await contents(f.current, id), {});
    assert.deepEqual(await restoreRunRecords(f.access, id), { moved: true });
    assert.deepEqual(await contents(f.current, id), before); assert.deepEqual(await contents(f.archive, id), {});
    assert.equal(failed.size, 4 * (Object.keys(before).length - 1), "every child was written and deleted once on both sides");
  });

for (const kind of ["create", "delete"] as const)
  test(`a child ${kind} that keeps losing its connection stops after three tries, and repeating finishes the move`, async t => {
    const f = await fixture(t), id = await f.finishedRun(), before = await contents(f.current, id); let tries = 0, only: string | undefined;
    f.inject((write, at) => {
      if (write.kind !== kind || write.store === "run" || at !== "before" || (only ??= write.id) !== write.id) return;
      tries++; throw new TosRequestError("TOS_DEADLINE");
    });
    await assert.rejects(archiveRunRecords(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" }); assert.equal(tries, 3);
    f.inject(() => {}); assert.deepEqual(await archiveRunRecords(f.access, id), { moved: true });
    assert.deepEqual(await contents(f.archive, id), before); assert.deepEqual(await contents(f.current, id), {});
  });

test("an unreachable archive leaves the Run as it was", async t => {
  const f = await fixture(t), id = await f.finishedRun(), row = await f.current.run.get({}, id);
  f.access.archive!.stores.run.get = async () => { throw failure("ARCHIVE_STORE_UNAVAILABLE", "offline"); };
  await assert.rejects(archiveRunRecords(f.access, id), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  await assert.rejects(restoreRunRecords(f.access, id), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  assert.deepEqual(await f.current.run.get({}, id), row);
});

test("a Run being moved refuses another operation and changes nothing", async t => {
  const f = await fixture(t), id = await f.finishedRun(), row = await f.current.run.get({}, id);
  f.held.add(id);
  for (const action of [() => archiveRunRecords(f.access, id), () => restoreRunRecords(f.access, id), () => setArchivedRunTags(f.access, id, { add: ["x"] })])
    await assert.rejects(action(), { code: "ARCHIVE_RUN_BUSY" });
  assert.deepEqual(await f.current.run.get({}, id), row);
});

test("tags of an archived Run cannot change between copying and deleting, and later ones survive the retry", async t => {
  const f = await fixture(t), id = await f.finishedRun();
  let refused: unknown;
  f.inject(async ({ side, store, kind }, at) => {
    if (side !== "current" || store !== "run" || kind !== "delete" || at !== "before") return;
    f.inject(() => {});
    refused = await setArchivedRunTags(f.access, id, { add: ["during"] }).catch(error => error);
    throw new Error("killed before deleting the source");
  });
  await assert.rejects(archiveRunRecords(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" });
  assert.equal((refused as { code: string }).code, "ARCHIVE_RUN_BUSY");
  assert.deepEqual((await setArchivedRunTags(f.access, id, { add: ["after"] })).run.tags, ["after"]);
  await restoreRunRecords(f.access, id);
  assert.deepEqual((await runOf(f.current, id))!.tags, ["after"], "the archive's record counted while both sides held the Run");
  await assert.rejects(setArchivedRunTags(f.access, id, { add: ["x"] }), { code: "NOT_FOUND" }, "no longer an archived Run");
});

test("different records on the two sides are never deleted or overwritten", async t => {
  const f = await fixture(t), id = await f.finishedRun();
  // A stale copy of a Run that was restored and tagged since.
  for (const entity of ENTITIES) for (const { id: key } of (await f.current[entity].list({}, { limit: 1000 })).items)
    await f.archive[entity].create({}, key, (await f.current[entity].get({}, key))!.value);
  await f.service.setTags(id, { add: ["new"] });
  const current = await contents(f.current, id), archived = await contents(f.archive, id);
  await assert.rejects(archiveRunRecords(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" });
  await assert.rejects(restoreRunRecords(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" });
  assert.deepEqual([await contents(f.current, id), await contents(f.archive, id)], [current, archived]);
  assert.ok(!(await runOf(f.current, id))!.archived, "the current Run is not replaced by the stale copy");
});

test("leftovers of an interrupted restore must match before the Run is archived again", async t => {
  const f = await fixture(t), id = await f.finishedRun(), step = (await f.current.step.list({}, {})).items[0].id;
  const extra = { id: "external-old", runId: id, source: "old", capturedAt: "2026-01-01T00:00:00.000Z" };
  await f.archive.external.create({}, `${id}/external-old`, extra);
  const before = await contents(f.current, id);
  await assert.rejects(archiveRunRecords(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" });
  assert.deepEqual(await contents(f.current, id), before);
  assert.deepEqual(Object.keys(await contents(f.archive, id)), [`external ${id}/external-old`], "nothing was written beside the leftover");
  await f.archive.external.delete({}, `${id}/external-old`);
  await f.archive.step.create({}, step, (await f.current.step.get({}, step))!.value);
  assert.deepEqual(await archiveRunRecords(f.access, id), { moved: true }, "an identical leftover is reused");
});

test("a source record changed after copying stops the move", async t => {
  const f = await fixture(t), id = await f.finishedRun(), step = (await f.current.step.list({}, {})).items[0].id;
  f.inject(async ({ side, store, kind }, at) => {
    if (side !== "archive" || store !== "run" || kind !== "create" || at !== "after") return;
    f.inject(() => {});
    await f.current.step.update({}, step, { ...(await f.current.step.get({}, step))!.value as object });
  });
  await assert.rejects(archiveRunRecords(f.access, id), { code: "ARCHIVE_MOVE_INCOMPLETE" });
  assert.ok(await f.current.step.get({}, step), "the changed record is kept");
});

test("switching the Stores stops a move and leaves later Runs alone", async t => {
  const f = await fixture(t), ids = [await f.finishedRun("1"), await f.finishedRun("2")];
  // Runs move oldest change first; equal times would leave the order to their random IDs.
  for (const id of ids) { f.clock.advance(1000); await f.service.archive(id); }
  let switched = false;
  f.inject(({ side, store, kind }, at) => { if (side === "current" && store === "run" && kind === "delete" && at === "after") switched = true; });
  f.onUnchanged(async () => { if (switched) throw failure("STORE_CHANGED", "switched"); });
  await assert.rejects(migrateArchivedRuns(f.access), { code: "STORE_CHANGED" });
  assert.deepEqual(await contents(f.archive, ids[1]), {});
  assert.ok(await runOf(f.current, ids[1]));
});

test("migration moves all archived Runs oldest change first, and one failure does not stop the others", async t => {
  const f = await fixture(t), ids = [await f.finishedRun("1"), await f.finishedRun("2"), await f.finishedRun("3")], active = await f.finishedRun("active");
  for (const id of [ids[1], ids[0], ids[2]]) { f.clock.advance(1000); await f.service.archive(id); }
  const moved: string[] = [];
  f.inject(({ side, store, kind, id }, at) => {
    if (at !== "after" || side !== "archive" || store !== "run" || kind !== "create") return;
    moved.push(id);
  });
  f.held.add(ids[0]);
  const partial = await migrateArchivedRuns(f.access);
  assert.deepEqual([partial.movedCount, partial.remainingCount, partial.failures?.map(item => item.runId)], [2, 1, [ids[0]]]);
  assert.deepEqual(moved, [ids[1], ids[2]]);
  f.held.clear();
  assert.deepEqual(await migrateArchivedRuns(f.access), { movedCount: 1, remainingCount: 0 });
  assert.deepEqual(await migrateArchivedRuns(f.access), { movedCount: 0, remainingCount: 0 });
  assert.ok(!(await runOf(f.current, active))!.archived);
});

test("migration fails when a current Run cannot be read, instead of reporting the rest as everything", async t => {
  const f = await fixture(t), ids = [await f.finishedRun("1"), await f.finishedRun("2")];
  for (const id of ids) { f.clock.advance(1000); await f.service.archive(id); }
  const store = f.access.current!.stores.run, get = store.get.bind(store); let failing = true;
  // Like the real Stores, listing by last change reads no record, so only reading the Run itself fails.
  const query = runStoreQuery(store), order = await query.byLastChange();
  provideRunStoreQuery(store, { recordsOfRun: runId => query.recordsOfRun(runId), byLastChange: async () => order });
  store.get = async (context, id, ...rest) => { if (failing && id === ids[1]) throw Object.assign(new Error("permission denied"), { code: "EACCES" }); return get(context, id, ...rest); };
  await assert.rejects(migrateArchivedRuns(f.access), { code: "ARCHIVE_MOVE_INCOMPLETE", details: { runId: ids[1], operation: "migrate" }, message: /^No Run was moved: .*permission denied/ });
  for (const id of ids) assert.deepEqual(await contents(f.archive, id), {}, "nothing moved");
  failing = false;
  assert.deepEqual(await migrateArchivedRuns(f.access), { movedCount: 2, remainingCount: 0 });
});

test("migration stops at an archive that cannot be reached", async t => {
  const f = await fixture(t);
  for (const name of ["1", "2", "3"]) await f.service.archive(await f.finishedRun(name));
  const get = f.access.archive!.stores.run.get.bind(f.access.archive!.stores.run); let reachable = 0;
  f.access.archive!.stores.run.get = async (...args) => { if (reachable-- <= 0) throw failure("ARCHIVE_STORE_UNAVAILABLE", "offline"); return get(...args); };
  await assert.rejects(migrateArchivedRuns(f.access), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  reachable = 1;
  const result = await migrateArchivedRuns(f.access);
  assert.deepEqual([result.movedCount, result.remainingCount, result.failures?.length], [1, 2, 1]);
});
