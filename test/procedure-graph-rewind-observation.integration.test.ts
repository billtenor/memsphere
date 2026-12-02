import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { bounded, cleanupFixtureResources, rewindFixtureResources, stopFixtureChild } from "./helpers/fixture-process.js";
import { processGates } from "./fixtures/process-gates.mjs";
import { createConnection } from "node:net";

test("a failed cleanup probe cannot skip other owned probes, workers or transport cleanup", async t => {
  const [first, second] = await Promise.all([0, 1].map(async () => {
    const child = spawn(process.execPath, ["-e", "process.on('message',()=>{});process.send('ready');"], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
    t.after(() => stopFixtureChild(child));
    await bounded(once(child, "message"), "cleanup regression child readiness");
    return child;
  }));
  const failedProbe = Error("first cleanup probe rejected"), failedClose = Error("gate close rejected");
  const attempts: string[] = [];
  await assert.rejects(cleanupFixtureResources([
    () => { attempts.push("first probe"); throw failedProbe; },
    () => { attempts.push("second probe"); },
    () => stopFixtureChild(first),
    () => stopFixtureChild(second),
    () => { attempts.push("gates"); throw failedClose; },
    () => { attempts.push("observer"); }
  ]), error => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failedProbe, failedClose], "cleanup reports every failure");
    return true;
  });
  assert.deepEqual(attempts, ["first probe", "second probe", "gates", "observer"]);
  assert.notEqual(first.signalCode ?? first.exitCode, null);
  assert.notEqual(second.signalCode ?? second.exitCode, null);
});

test("observer initialization failure closes the already-listening rewind gate", async t => {
  const failure = Error("injected observer readiness failure");
  let endpoint = 0;
  await assert.rejects(rewindFixtureResources(t, {
    createGates: async signal => {
      const gates = await processGates(signal);
      endpoint = gates.endpoint;
      return gates;
    },
    createObserver: async () => { throw failure; }
  }), error => error === failure);
  assert.ok(endpoint, "the real gate had acquired a listening port before failure");
  const connection = createConnection({ host: "127.0.0.1", port: endpoint, signal: AbortSignal.timeout(5_000) });
  try { await assert.rejects(once(connection, "connect"), { code: "ECONNREFUSED" }); }
  finally { connection.destroy(); }
});
