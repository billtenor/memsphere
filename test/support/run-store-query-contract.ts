import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { runStoreQuery } from "../../src/context_control/run-store-query.js";
import type { ValueStore } from "../../src/data/api/value-store.js";

/** `at` sets the time of the following writes, so order never depends on how fast a machine writes. */
export type RunStoreQueryFixture = { store: ValueStore; touch: (id: string, at: number) => Promise<void> };

/** The query contract every Run Store storage must answer the same way. */
export function runStoreQueryContract(name: string, setup: (t: TestContext) => Promise<RunStoreQueryFixture>) {
  test(`${name}: one Run's records are complete and exclude Runs with a similar ID`, async t => {
    const { store } = await setup(t);
    for (const id of ["run-1/b", "run-1/a", "run-10/a", "run-1-x/a", "run-2/a"]) await store.create({}, id, { name: id });
    assert.deepEqual(await runStoreQuery(store).recordsOfRun("run-1"), ["run-1/a", "run-1/b"]);
    assert.deepEqual(await runStoreQuery(store).recordsOfRun("run-3"), []);
  });
  test(`${name}: a deleted record is absent once it is read`, async t => {
    const { store } = await setup(t);
    for (const id of ["run-1/a", "run-1/b"]) await store.create({}, id, { name: id });
    await store.delete({}, "run-1/a");
    const live = [];
    for (const id of await runStoreQuery(store).recordsOfRun("run-1")) if (await store.get({}, id)) live.push(id);
    assert.deepEqual(live, ["run-1/b"]);
  });
  test(`${name}: records are ordered by last change, newest first, then by ID`, async t => {
    const { store, touch } = await setup(t);
    for (const id of ["run-c", "run-a", "run-b", "run-d"]) await store.create({}, id, { name: id });
    await touch("run-a", 2_000_000); await touch("run-b", 1_000_000); await touch("run-c", 2_000_000); await touch("run-d", 3_000_000);
    assert.deepEqual((await runStoreQuery(store).byLastChange()).map(row => row.id), ["run-d", "run-a", "run-c", "run-b"]);
  });
}
