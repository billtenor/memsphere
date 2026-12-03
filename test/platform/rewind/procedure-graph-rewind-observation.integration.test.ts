import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { bounded, stopFixtureChild } from "../../helpers/fixture-process.js";

async function readyChild(t: test.TestContext) {
  const child = spawn(process.execPath, ["-e", "process.on('message', message => process.send(message));process.send('ready');"], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  t.after(() => stopFixtureChild(child));
  const [ready] = await bounded(once(child, "message"), "fixture readiness");
  assert.equal(ready, "ready");
  return child;
}

test("owned child cleanup after exit leaves a real unrelated fixture alive", async t => {
  const old = await readyChild(t), unrelated = await readyChild(t);
  await stopFixtureChild(old);
  assert.notEqual(old.signalCode ?? old.exitCode, null, "the owned child has exited");
  await stopFixtureChild(old);

  // A response on the original IPC channel identifies the unrelated child.
  const reply = once(unrelated, "message");
  unrelated.send("still alive");
  const [message] = await bounded(reply, "unrelated fixture response");
  assert.equal(message, "still alive");
});
