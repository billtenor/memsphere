import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { processGates } from "../../fixtures/process-gates.mjs";
import { stopDaemon } from "../../../src/daemon/service.js";

const gateModule = new URL("../../fixtures/process-gates.mjs", import.meta.url).href;

// The real daemon removes its state file during shutdown, before its process
// exits. This stand-in holds that window open: it answers stop, removes the
// state file and then exits only when the test releases it.
const daemonSource = `
import { createServer } from "node:net";
import { rm, writeFile } from "node:fs/promises";
import { processGate } from ${JSON.stringify(gateModule)};
const [statePath, endpoint, gates] = process.argv.slice(2);
const server = createServer(socket => {
  let input = "";
  socket.on("data", async chunk => {
    input += chunk;
    if (!input.includes("\\n")) return;
    const request = JSON.parse(input.slice(0, input.indexOf("\\n")));
    socket.end(JSON.stringify({ running: false }) + "\\n");
    if (request.command !== "stop") return;
    server.close();
    await rm(statePath);
    await processGate(gates, "publish", "state-removed");
    await processGate(gates, "wait", "exit");
  });
});
server.listen(endpoint, async () => {
  await writeFile(statePath, JSON.stringify({ protocol: 1, pid: process.pid, instanceId: "fixture", token: "fixture", endpoint }));
  await processGate(gates, "publish", "ready");
});
`;

test("daemon stop returns only after the daemon process exits, so its working directory can be removed", { timeout: 30_000 }, async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "memsphere-daemon-stop-")));
  const home = join(directory, "home");
  await mkdir(join(home, ".runtime"), { recursive: true });
  const script = join(directory, "daemon.mjs");
  await writeFile(script, daemonSource);
  const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\memsphere-daemon-stop-${randomUUID()}` : join(directory, "daemon.sock");
  const gates = await processGates(t.signal);
  const daemon = spawn(process.execPath, [script, join(home, ".runtime", "daemon.json"), endpoint, String(gates.endpoint)], { cwd: directory, stdio: "ignore" });
  const exited = once(daemon, "exit");
  t.after(async () => {
    gates.publish("exit");
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill();
    await exited;
    await gates.close();
    await rm(directory, { recursive: true, force: true });
  });
  await gates.wait("ready");

  // stopDaemon probes the process before each check. Observe those probes so
  // the test knows when a poll has run after the state file disappeared.
  const kill = process.kill.bind(process);
  const probes = new EventEmitter();
  t.mock.method(process, "kill", (pid: number, signal?: string | number) => {
    const result = kill(pid, signal);
    if (pid === daemon.pid && signal === 0) probes.emit("probe");
    return result;
  });
  const stopping = stopDaemon(home);
  await gates.wait("state-removed");
  // A stop that trusted the missing state file would return right after its
  // first probe here. Two probes while the process is still alive prove that
  // the wait continues until the process exits.
  const polling = (async () => { await once(probes, "probe"); await once(probes, "probe"); return "polling"; })();
  assert.equal(await Promise.race([stopping.then(() => "stopped"), polling]), "polling");
  assert.equal(daemon.exitCode, null);

  gates.publish("exit");
  await stopping;
  assert.throws(() => process.kill(daemon.pid!, 0), { code: "ESRCH" });
  // The process held this directory as its working directory. On Windows it
  // can be removed only after that process has exited.
  await rm(directory, { recursive: true });
  await assert.rejects(stat(directory), { code: "ENOENT" });
  await exited;
  assert.equal(daemon.exitCode, 0);
});
