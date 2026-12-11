import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import test from "node:test";
import { spawnCommand, terminateProcessTree } from "../../../src/platform-process.js";
import { runAgentReviewAcpSession } from "../../../src/acp/client.js";

// The fence check after spawn must stop the real Provider process it just launched.
test("ACP launch fence rejects invalidation at check 2 and leaves no provider", { timeout: 15000 }, async t => {
  let checks = 0;
  let provider: ChildProcessWithoutNullStreams | undefined;
  let exited: Promise<unknown> | undefined;
  t.after(async () => { if (provider?.pid) await terminateProcessTree(provider.pid).catch(() => undefined); });
  await assert.rejects(runAgentReviewAcpSession({
    launch: { provider: "test", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"],
      cwd: tmpdir(), env: process.env, startupTimeoutMs: 5000, idleTimeoutMs: null,
      maxRuntimeMs: null, promptVersion: "artifact-review-v1", runtime: { permissionControl: "unrestricted" } },
    prompt: "review", reminder: "submit", workspaceRoot: tmpdir(),
    isSubmitted: async () => false, onSession: async () => assert.fail("stale provider connected"),
    assertLaunchValid: async () => {
      if (++checks === 2) throw Error("attempt invalidated");
    }
  }, { spawn: launch => {
    provider = spawn(launch.command, launch.args, { stdio: "pipe", env: launch.env });
    exited = once(provider, "exit", { signal: t.signal });
    return provider;
  } }), /attempt invalidated/);
  assert.equal(checks, 2);
  assert.ok(provider);
  await exited;
  assert.ok(provider.exitCode !== null || provider.signalCode !== null);
});

// A missing executable fails to spawn differently per platform (no PID on POSIX).
test("ACP preserves missing-executable diagnostics when lifecycle capture also fails", { timeout:15000 }, async () => {
  let captured = false;
  let closed:Promise<void>|undefined;
  await assert.rejects(runAgentReviewAcpSession({
    launch:{provider:"test",command:`missing-provider-${process.pid}`,args:[],cwd:tmpdir(),env:process.env,startupTimeoutMs:5000,idleTimeoutMs:null,maxRuntimeMs:null,promptVersion:"artifact-review-v1", runtime: { permissionControl: "unrestricted" }},
    prompt:"review",reminder:"submit",workspaceRoot:tmpdir(),isSubmitted:async()=>false,onSession:async()=>assert.fail("failed provider connected"),
    onBeforeStop:async pid=>{captured=true;assert.equal(typeof pid,process.platform==="win32"?"number":"undefined");throw Error("capture unavailable");}
  },{spawn:launch=>{
    const provider=spawnCommand(launch.command,launch.args,{cwd:launch.cwd,env:launch.env,stdio:"pipe"}) as ChildProcessWithoutNullStreams;
    closed=new Promise<void>(resolve=>provider.once("close",()=>resolve()));return provider;
  }}), (error:unknown)=>{
    assert.ok(error instanceof AggregateError);
    assert.match(error.message,/agent_process_spawn:/);
    assert.match(error.message,/capture unavailable/);
    assert.equal(error.errors.length,2);
    return true;
  });
  await closed; // All OS/wrapper events must still belong to this test/session.
  assert.equal(captured,true);
});
