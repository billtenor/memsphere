import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { captureProcessIdentity } from "../../../src/context_control/review-process.js";
import { archiveSession } from "../../../src/acp/session-archive.js";
import { providerIdentity } from "../../../src/acp/review-archive.js";
import { codex } from "../../../src/acp/providers/codex.js";

test("management timeout reaps a detached group after the launcher exits with an inherited pipe",
  { skip: process.platform === "win32", timeout: 15000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), "memsphere-wrapper-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const marker = join(root, "child");
    // The marker proves the child held stdout before the wrapper exited. Bound its life even if cleanup regresses.
    const script = `
      const wrapper = process.pid;
      const child = require('node:child_process').spawn(process.execPath, ['-e',
        "process.send(process.pid);setTimeout(() => process.exit(), 10000)"
      ], {stdio:['ignore','inherit','ignore','ipc']});
      child.on('message', pid => {
        require('node:fs').writeFileSync(process.env.MARKER, JSON.stringify({wrapper,pid,cwd:process.cwd()}));
        process.exit(0);
      });`;
    const result = await archiveSession({ provider: "codex", command: process.execPath, args: ["-e", script],
      cwd: root, env: { MARKER: marker }, startupTimeoutMs: 3000, idleTimeoutMs: null, maxRuntimeMs: null, runtime: codex
    }, { sessionId: "owned", cwd: root, version: "1.0.0" });
    const { wrapper, pid, cwd } = JSON.parse(await readFile(marker, "utf8"));
    assert.equal(result, "timeout");
    assert.equal(await captureProcessIdentity(wrapper), undefined);
    assert.equal(await captureProcessIdentity(pid), undefined);
    await assert.rejects(realpath(cwd), { code: "ENOENT" });
  });

test("Provider identity follows the executable and history root independently of the workspace", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "memsphere-origin-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const launch = { provider: "codex", command: process.execPath, args: [], cwd: root,
    env: { HOME: root, CODEX_HOME: root }, startupTimeoutMs: 5000, idleTimeoutMs: null, maxRuntimeMs: null, runtime: codex };
  const id = await providerIdentity(launch);
  assert.ok(id);
  assert.equal(await providerIdentity({ ...launch, cwd: tmpdir() }), id);
  assert.notEqual(await providerIdentity({ ...launch, env: { ...launch.env, CODEX_HOME: tmpdir() } }), id);
  assert.notEqual(await providerIdentity({ ...launch, command: "missing-provider" }), id);
});

for (const [code, outcome] of [[0, "archived"], [1, "archive outcome unknown"]] as const)
  test(`a replaced management directory survives cleanup and preserves the ${outcome} result`,
  { skip: process.platform === "win32" }, async t => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "memsphere-management-")));
    const previous = process.env.TMPDIR;
    t.after(async () => {
      if (previous === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = previous;
      await rm(root, { recursive: true, force: true });
    });
    process.env.TMPDIR = root;
    const marker = join(root, "path");
    const script = `
      const fs = require('node:fs'), original = process.cwd();
      fs.writeFileSync(process.env.MARKER, original);
      fs.renameSync(original, original + '-original');
      fs.mkdirSync(original);
      fs.writeFileSync(original + '/keep', 'other owner');
      process.exitCode = ${code};
    `;
    const archive = { agent: "test", native: { version: "1", args: () => ["-e", script] } };
    const result = await archiveSession({ provider: "test", command: process.execPath, args: [], cwd: root,
      env: { MARKER: marker }, startupTimeoutMs: 5000, idleTimeoutMs: null, maxRuntimeMs: null,
      runtime: { permissionControl: "unrestricted", session: { archive } } }, { sessionId: "owned", cwd: root, version: "1" });
    assert.equal(result, `${outcome}, management directory cleanup failed`);
    assert.equal(await readFile(join(await readFile(marker, "utf8"), "keep"), "utf8"), "other owner");
  });
