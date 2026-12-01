import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { ReviewAttemptCancelled, watchAttemptCancellation } from "../src/acp/review-worker.js";

const conflict = () => Object.assign(new Error("Review attempt is no longer current and running"), { code: "REVIEW_CONFLICT" });

/** Resolves once the watcher has performed the given number of checks. */
function counter() {
  let count = 0;
  const waiters: Array<{ target: number; resolve(): void }> = [];
  return {
    tick() { count++; for (const waiter of waiters.filter(w => w.target <= count)) waiter.resolve(); },
    reached(target: number) { return count >= target ? Promise.resolve() : new Promise<void>(resolve => waiters.push({ target, resolve })); }
  };
}

test("a stale attempt aborts the session with a cancellation reason", async t => {
  const watch = watchAttemptCancellation({ assertCurrent: async () => { throw conflict(); }, isSubmitted: async () => false, intervalMs: 1 });
  t.after(() => watch.stop());
  await once(watch.signal, "abort");
  assert.ok(watch.signal.reason instanceof ReviewAttemptCancelled);
});

test("a completed submission is not treated as a cancellation", async t => {
  const checks = counter();
  const watch = watchAttemptCancellation({ assertCurrent: async () => { checks.tick(); throw conflict(); }, isSubmitted: async () => true, intervalMs: 1 });
  t.after(() => watch.stop());
  await checks.reached(3);
  assert.equal(watch.signal.aborted, false);
});

test("read failures are checked again instead of aborting", async t => {
  const checks = counter();
  let calls = 0;
  const watch = watchAttemptCancellation({
    assertCurrent: async () => {
      checks.tick();
      if (++calls < 3) throw Object.assign(new Error("transient read failure"), { code: "EBUSY" });
      throw conflict();
    },
    isSubmitted: async () => false,
    intervalMs: 1
  });
  t.after(() => watch.stop());
  await checks.reached(2);
  assert.equal(watch.signal.aborted, false, "a read failure is not a confirmed cancellation");
  await once(watch.signal, "abort");
  assert.equal(calls, 3);
});

test("an unreadable submission state does not hide a confirmed cancellation", async t => {
  const watch = watchAttemptCancellation({ assertCurrent: async () => { throw conflict(); }, isSubmitted: async () => { throw new Error("unreadable"); }, intervalMs: 1 });
  t.after(() => watch.stop());
  await once(watch.signal, "abort");
  assert.ok(watch.signal.reason instanceof ReviewAttemptCancelled);
});

test("a current attempt keeps running and stop ends the checks", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  let calls = 0;
  const watch = watchAttemptCancellation({ assertCurrent: async () => { calls++; }, isSubmitted: async () => false, intervalMs: 1_000 });
  t.mock.timers.tick(1_000); await settle();
  t.mock.timers.tick(1_000); await settle();
  assert.equal(calls, 2, "a current attempt is checked on every interval");
  watch.stop();
  t.mock.timers.tick(10_000); await settle();
  assert.equal(calls, 2, "no check runs after stop");
  assert.equal(watch.signal.aborted, false);
});

test("stop waits for a check that is still reading the Store", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const reading = Promise.withResolvers<void>();
  let started = false;
  const watch = watchAttemptCancellation({ assertCurrent: async () => { started = true; await reading.promise; }, isSubmitted: async () => false, intervalMs: 1_000 });
  t.mock.timers.tick(1_000); await settle();
  assert.equal(started, true, "a check is in flight");
  let stopped = false;
  const stopping = watch.stop().then(() => { stopped = true; });
  await settle();
  assert.equal(stopped, false, "stop does not return while the Store read is open");
  reading.resolve();
  await stopping;
  assert.equal(stopped, true);
});

