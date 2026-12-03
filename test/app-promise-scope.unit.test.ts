import assert from "node:assert/strict";
import test from "node:test";
import { AppPromiseScope } from "../src/app/promise-scope.js";

// The App host (src/app/backend.ts) watches every Store task it hands to an
// operation, waits for those tasks, drains the scope and finally checks it.
// These tests follow the same protocol with an in-memory Store call so the
// Promise patterns an App may use are covered without a Project or backend file.
type StoreCall = <T>(action: () => T | Promise<T>) => Promise<T>;
type Operation = (store: StoreCall) => Promise<unknown>;

const exists = () => { throw Object.assign(new Error("Record already exists"), { code: "ALREADY_EXISTS" }); };

function operationScope() {
  const scope = new AppPromiseScope();
  const inFlight = new Set<Promise<unknown>>();
  const store: StoreCall = action => {
    const task = Promise.resolve().then(action);
    scope.watch(task);
    inFlight.add(task);
    scope.ignore(() => { void task.then(() => inFlight.delete(task), () => inFlight.delete(task)); });
    return task;
  };
  return {
    scope,
    async run(operation: Operation) {
      try {
        let result: unknown, failure: unknown, failed = false;
        try { result = await scope.run(() => operation(store)); } catch (error) { failed = true; failure = error; }
        while (inFlight.size) await scope.ignore(() => Promise.allSettled([...inFlight]));
        await scope.drain();
        if (failed) throw failure;
        scope.check();
        return result;
      } finally { scope.close(); }
    }
  };
}
const runOperation = (operation: Operation) => operationScope().run(operation);

const unobserved: Array<[string, Operation]> = [
  ["a discarded Store rejection", async store => { void store(exists); return "started"; }],
  ["a fulfillment-only chain", async store => { void store(exists).then(() => {}); return "started"; }],
  ["a finally chain", async store => { void store(exists).finally(() => {}); return "started"; }],
  ["an asynchronous catch that rethrows", async store => { void store(exists).catch(async error => { await Promise.resolve(); throw error; }); return "started"; }],
  ["an asynchronous catch that returns a rejection", async store => { void store(exists).catch(async error => Promise.reject(error)); return "started"; }],
  ["a handled branch beside an unhandled finally branch", async store => { const p = store(exists); void p.catch(() => "recovered"); void p.finally(() => {}); return "started"; }],
  ["a handled branch beside an unhandled then branch", async store => { const p = store(exists); void p.catch(() => "recovered"); void p.then(() => {}); return "started"; }],
  ["a recovered error rethrown by a later then", async store => { void store(exists).catch(error => error).then(error => { throw error; }); return "started"; }]
];
for (const [name, operation] of unobserved) test(`App Promise scope reports ${name} after the operation returns`, async () => {
  await assert.rejects(runOperation(operation), { code: "ALREADY_EXISTS" });
});

const recovered: Array<[string, Operation, unknown]> = [
  ["an awaited try/catch", async store => { try { await store(exists); } catch (error) { if ((error as { code?: string }).code !== "ALREADY_EXISTS") throw error; } return "recovered"; }, "recovered"],
  ["a chained catch", async store => store(exists).then(() => false).catch(error => error.code === "ALREADY_EXISTS"), true],
  ["an asynchronous catch", async store => { void store(exists).catch(async () => { await Promise.resolve(); return "recovered"; }); return "started"; }, "started"],
  ["each branch handled independently", async store => { const p = store(exists); void p.catch(() => "recovered"); void p.finally(() => {}).catch(() => "also recovered"); return "started"; }, "started"]
];
for (const [name, operation, expected] of recovered) test(`App Promise scope accepts a Store rejection handled by ${name}`, async () => {
  assert.deepEqual(await runOperation(operation), expected);
});

const aggregators: Record<string, (task: Promise<unknown>) => Promise<unknown>> = {
  all: task => Promise.all([task]),
  resolve: task => Promise.resolve(task),
  async: task => (async () => { await task; })()
};
for (const [mode, aggregate] of Object.entries(aggregators)) test(`native ${mode} aggregation preserves success, recovery and unhandled failure`, async () => {
  assert.equal(await runOperation(async store => { void aggregate(store(() => "created")); return "started"; }), "started");
  assert.equal(await runOperation(async store => { await aggregate(store(exists)).catch(() => {}); return "recovered"; }), "recovered");
  await assert.rejects(runOperation(async store => { void aggregate(store(exists)); return "started"; }), { code: "ALREADY_EXISTS" });
});

for (const mode of ["all", "async"] as const) for (const outcome of ["recover", "throw", "reject"] as const) {
  test(`native ${mode} drains a delayed ${outcome} recovery before the operation settles`, async () => {
    let release!: () => void, entered!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const reached = new Promise<void>(resolve => { entered = resolve; });
    let settled = false;
    const result = runOperation(async store => {
      void aggregators[mode]!(store(exists)).catch(async error => {
        entered();
        await barrier;
        if (outcome === "throw") throw error;
        if (outcome === "reject") return Promise.reject(error);
        return "recovered";
      });
      return "started";
    }).then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
    try {
      await reached;
      // Let every unrelated continuation run; only the recovery barrier remains.
      for (let turn = 0; turn < 5; turn++) await new Promise(resolve => setImmediate(resolve));
      assert.equal(settled, false, "the operation must wait for its pending recovery");
    } finally { release(); }
    const outcomeValue = await result;
    if (outcome === "recover") assert.deepEqual(outcomeValue, { value: "started" });
    else assert.equal("error" in outcomeValue && (outcomeValue.error as { code?: string }).code, "ALREADY_EXISTS");
  });
}

test("overlapping App Promise scopes stay independent when one closes before the other fails", async () => {
  let releaseFirst!: () => void, releaseSecond!: () => void, firstEntered!: () => void, secondEntered!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; });
  const second = new Promise<void>(resolve => { releaseSecond = resolve; });
  const bothEntered = Promise.all([new Promise<void>(resolve => { firstEntered = resolve; }), new Promise<void>(resolve => { secondEntered = resolve; })]);
  const successful = runOperation(async store => {
    void Promise.all([store(exists)]).catch(async () => { firstEntered(); await first; return "recovered"; });
    return "started";
  });
  const failing = runOperation(async store => {
    void (async () => { await store(exists); })().catch(async error => { secondEntered(); await second; throw error; });
    return "started";
  }).then(value => ({ value }), error => ({ error }));
  try {
    await bothEntered;
    releaseFirst();
    assert.equal(await successful, "started");
  } finally { releaseFirst(); releaseSecond(); }
  const settled = await failing;
  assert.equal("error" in settled && (settled.error as { code?: string }).code, "ALREADY_EXISTS");
});
