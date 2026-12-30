import assert from "node:assert/strict";
import test from "node:test";
import { runConcurrently } from "../src/context_control/run-concurrently.js";

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test("results keep the item order and at most 16 items are in progress", async () => {
  let active = 0, most = 0;
  const items = Array.from({ length: 50 }, (_, i) => i);
  const results = await runConcurrently(items, async item => { most = Math.max(most, ++active); for (let i = item % 3; i >= 0; i--) await turn(); active--; return item * 2; });
  assert.deepEqual(results, items.map(item => item * 2));
  assert.equal(most, 16);
  assert.deepEqual(await runConcurrently([], async () => assert.fail("no item")), []);
});

test("a failure starts nothing more, waits for what has started and reports the earliest item", async () => {
  let started = 0, active = 0;
  await assert.rejects(runConcurrently(Array.from({ length: 50 }, (_, i) => i), async item => {
    started++; active++;
    try {
      await turn(); if (item === 5) throw new Error("item 5");
      await turn(); if (item === 2) throw new Error("item 2");
      await turn();
    } finally { active--; }
  }), { message: "item 2" });
  assert.equal(active, 0, "nothing is still running");
  assert.ok(started < 50, "the remaining items were not started");
});
