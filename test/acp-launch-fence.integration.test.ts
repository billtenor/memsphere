import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import test from "node:test";
import { runAgentReviewAcpSession } from "../src/acp/client.js";
import { claude } from "../src/acp/providers/claude.js";
import { codex } from "../src/acp/providers/codex.js";
import { spawnCommand, terminateProcessTree } from "../src/platform-process.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

test("ACP attributes a launcher error after stdout EOF to the original spawn failure",{timeout:5000},async()=>{
 const provider=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),pid:undefined,exitCode:null as number|null,signalCode:null,kill:()=>true});
 let lateErrorObserved=false;
 provider.stdout.once("end",()=>setImmediate(()=>{
  lateErrorObserved=true;provider.emit("error",new Error("ENOENT controlled launcher failure"));provider.exitCode=-1;provider.emit("exit",-1,null);provider.emit("close",-1,null);
 }));
 await assert.rejects(runAgentReviewAcpSession({
  launch:{provider:"test",command:"controlled-launcher",args:[],cwd:tmpdir(),env:process.env,startupTimeoutMs:1000,idleTimeoutMs:null,maxRuntimeMs:null,promptVersion:"artifact-review-v1", runtime: { permissionControl: "unrestricted" }},
  prompt:"review",reminder:"submit",workspaceRoot:tmpdir(),isSubmitted:async()=>false,onSession:async()=>assert.fail("failed launcher connected")
 },{spawn:()=>{queueMicrotask(()=>{provider.emit("spawn");provider.stdout.end();});return provider as unknown as ChildProcessWithoutNullStreams;}}),/agent_process_spawn: ENOENT controlled launcher failure/);
 assert.equal(lateErrorObserved,true);
});

// Invalidation before spawn must never start a Provider.
test("ACP launch fence rejects invalidation at check 1 and leaves no provider", { timeout: 15000 }, async t => {
  let checks = 0;
  let provider: ChildProcessWithoutNullStreams | undefined;
  t.after(async () => { if (provider?.pid) await terminateProcessTree(provider.pid).catch(() => undefined); });
  await assert.rejects(runAgentReviewAcpSession({
    launch: { provider: "test", command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"],
      cwd: tmpdir(), env: process.env, startupTimeoutMs: 5000, idleTimeoutMs: null,
      maxRuntimeMs: null, promptVersion: "artifact-review-v1", runtime: { permissionControl: "unrestricted" } },
    prompt: "review", reminder: "submit", workspaceRoot: tmpdir(),
    isSubmitted: async () => false, onSession: async () => assert.fail("stale provider connected"),
    assertLaunchValid: async () => {
      if (++checks === 1) throw Error("attempt invalidated");
    }
  }, { spawn: launch => {
    provider = spawn(launch.command, launch.args, { stdio: "pipe", env: launch.env });
    return provider;
  } }), /attempt invalidated/);
  assert.equal(checks, 1);
  assert.equal(provider, undefined);
});

// A Provider that exits after its first request keeps its own diagnostics even when capture fails.
test("ACP preserves provider-exited diagnostics when lifecycle capture also fails", { timeout:15000 }, async () => {
  let captured = false;
  let closed:Promise<void>|undefined;
  // Let the initial write finish before the deliberate Provider failure.
  const exitAfterRequest = String.raw`
let request = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", function receive(chunk) {
  request += chunk;
  const end = request.indexOf("\n");
  if (end < 0) return;
  process.stdin.off("data", receive);
  JSON.parse(request.slice(0, end));
  process.stderr.write("provider configuration rejected\n", () => process.exit(7));
});`;
  await assert.rejects(runAgentReviewAcpSession({
    launch:{provider:"test",command:process.execPath,args:["-e",exitAfterRequest],cwd:tmpdir(),env:process.env,startupTimeoutMs:5000,idleTimeoutMs:null,maxRuntimeMs:null,promptVersion:"artifact-review-v1", runtime: { permissionControl: "unrestricted" }},
    prompt:"review",reminder:"submit",workspaceRoot:tmpdir(),isSubmitted:async()=>false,onSession:async()=>assert.fail("failed provider connected"),
    onBeforeStop:async()=>{captured=true;throw Error("capture unavailable");}
  },{spawn:launch=>{
    const provider=spawnCommand(launch.command,launch.args,{cwd:launch.cwd,env:launch.env,stdio:"pipe"}) as ChildProcessWithoutNullStreams;
    closed=new Promise<void>(resolve=>provider.once("close",()=>resolve()));return provider;
  }}), (error:unknown)=>{
    assert.ok(error instanceof AggregateError);
    assert.match(error.message,/agent_process_exit:|agent_connection_closed:/);
    assert.match(error.message,/capture unavailable/);
    assert.equal(error.errors.length,2);
    assert.match(error.message,/provider configuration rejected/);
    assert.match(error.errors[0].message,/provider configuration rejected/);
    assert.equal(error.cause,error.errors[0]);
    return true;
  });
  await closed; // All OS/wrapper events must still belong to this test/session.
  assert.equal(captured,true);
});

test("Claude ACP accepts compatible adapter releases and requires effective auto mode before prompting", { timeout: 30000 }, async t => {
  const traceDir = await mkdtemp(join(tmpdir(), "memsphere-claude-acp-trace-"));
  t.after(() => rm(traceDir, { recursive: true, force: true }));
  const fixture = String.raw`
const assert = require("node:assert/strict");
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const [fixtureMode, version, tracePath] = process.argv.slice(1);
let permissionMode = "default";
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  appendFileSync(tracePath, method + "\n");
  let result, error;
  if (method === "initialize") {
    result = {
      protocolVersion: fixtureMode === "wrong-protocol" ? 2 : 1, agentCapabilities: {}, agentInfo: {
        name: fixtureMode === "wrong-adapter" ? "other-adapter" : "@agentclientprotocol/claude-agent-acp",
        version
      }
    };
  } else if (method === "session/new") {
    assert.deepEqual(params.mcpServers, []);
    const options = params._meta.claudeCode.options;
    assert.equal(Object.hasOwn(options, "settingSources"), false);
    assert.equal(options.tools, undefined);
    assert.equal(options.settings, undefined);
    assert.equal(options.model, "fixture-claude-model");
    assert.equal(options.allowDangerouslySkipPermissions, false);
    result = { sessionId: "fixture", modes: {
      currentModeId: permissionMode,
      availableModes: fixtureMode === "missing-mode" ? [{ id: "default", name: "Default" }]
        : [{ id: "auto", name: "Auto" }, { id: "default", name: "Default" }]
    } };
  } else if (method === "session/set_mode") {
    assert.equal(params.sessionId, "fixture");
    assert.equal(params.modeId, "auto");
    if (fixtureMode === "mode-rejected") error = { code: -32603, message: "Mode change rejected" };
    else if (fixtureMode === "mode-downgraded") {
      // claude-agent-acp 0.109.1 reports the downgrade before answering set_mode;
      // both go out in one write so the client reads them back to back.
      permissionMode = "acceptEdits";
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: {
        sessionId: "fixture", update: { sessionUpdate: "current_mode_update", currentModeId: "acceptEdits" }
      } }) + "\n" + JSON.stringify({ jsonrpc: "2.0", id, result: {} }) + "\n");
      return;
    } else { permissionMode = "auto"; result = {}; }
  } else if (method === "session/prompt") {
    assert.equal(permissionMode, "auto");
    result = { stopReason: "end_turn" };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result, error }) + "\n");
});
`;
  const tracePath = (mode: string, version: string) => join(traceDir, `${mode}-${version}`);
  const readTrace = async (mode: string, version: string) =>
    (await readFile(tracePath(mode, version), "utf8")).trimEnd().split("\n");
  const run = (mode: string, version: string) => runAgentReviewAcpSession({
    launch: {
      provider: "claude", command: process.execPath, args: ["-e", fixture, mode, version, tracePath(mode, version)], cwd: tmpdir(),
      env: process.env, startupTimeoutMs: 5000, idleTimeoutMs: 5000, maxRuntimeMs: null,
      promptVersion: "artifact-review-v1", model: "fixture-claude-model", runtime: claude
    },
    prompt: "review", reminder: "submit", workspaceRoot: tmpdir(),
    isSubmitted: async () => true, onSession: async () => undefined
  });
  const failures = [
    { mode: "wrong-protocol", error: /acp_protocol_mismatch/, methods: ["initialize"] },
    { mode: "wrong-adapter", error: /agent_provider_unsupported: Claude Reviewer requires the @agentclientprotocol\/claude-agent-acp adapter/, methods: ["initialize"] },
    { mode: "missing-mode", error: /permission mode 'auto' is unavailable/, methods: ["initialize", "session/new"] },
    { mode: "mode-rejected", error: /Mode change rejected/, methods: ["initialize", "session/new", "session/set_mode"] },
    { mode: "mode-downgraded", error: /permission mode 'auto' is unavailable.*effective mode: acceptEdits/, methods: ["initialize", "session/new", "session/set_mode"] }
  ];
  for (const { mode, error, methods } of failures) {
    await assert.rejects(run(mode, "0.113.0"), error);
    assert.deepEqual(await readTrace(mode, "0.113.0"), methods);
  }
  for (const version of ["0.109.1", "0.113.0"]) {
    const result = await run("ready", version);
    assert.equal(result.stopReason, "end_turn");
    assert.equal(result.agentVersion, version);
    assert.deepEqual(await readTrace("ready", version), ["initialize", "session/new", "session/set_mode", "session/prompt"]);
  }
});

test("provider-enforced sessions require the declared mode, deny human confirmations and tell the reminder about the denial", { timeout: 30000 }, async t => {
  const traceDir = await mkdtemp(join(tmpdir(), "memsphere-enforced-acp-trace-"));
  t.after(() => rm(traceDir, { recursive: true, force: true }));
  // Mirrors codex-acp 2.12.1: the initial mode comes from INITIAL_AGENT_MODE
  // and silently falls back when unavailable; a file-change confirmation only
  // offers `cancel`, which ends the turn.
  const fixture = String.raw`
const { appendFileSync } = require("node:fs");
const { createInterface } = require("node:readline");
const [fixtureMode, tracePath] = process.argv.slice(1);
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
let prompts = 0, pendingPrompt;
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    appendFileSync(tracePath, "permission:" + (message.result.outcome.optionId ?? message.result.outcome.outcome) + "\n");
    send({ method: "session/update", params: { sessionId: "fixture", update: { sessionUpdate: "current_mode_update", currentModeId: "read-only" } } });
    send({ id: pendingPrompt, result: { stopReason: "end_turn" } });
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  appendFileSync(tracePath, method + "\n");
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "codex-acp", version: "2.12.1" } } });
  } else if (method === "session/new") {
    const available = fixtureMode === "no-agent" ? ["read-only", "workspace-write"] : ["read-only", "agent"];
    send({ id, result: { sessionId: "fixture", modes: { currentModeId: available.includes("agent") ? "agent" : "read-only",
      availableModes: available.map(mode => ({ id: mode, name: mode })) } } });
  } else if (method === "session/prompt") {
    prompts += 1;
    appendFileSync(tracePath, "prompt:" + params.prompt[0].text + "\n");
    if (prompts > 1) return send({ id, result: { stopReason: "end_turn" } });
    pendingPrompt = id;
    send({ id: "perm-other", method: "session/request_permission", params: { sessionId: "other", toolCall: { toolCallId: "x" },
      options: [{ optionId: "allow_once", name: "Yes", kind: "allow_once" }] } });
    send({ id: "perm", method: "session/request_permission", params: { sessionId: "fixture", toolCall: { toolCallId: "edit", title: "Edit /outside" },
      options: [{ optionId: "allow_once", name: "Yes", kind: "allow_once" }, { optionId: "cancel", name: "No, and tell Codex", kind: "reject_once" }] } });
  }
});
`;
  const tracePath = (mode: string) => join(traceDir, mode);
  const readTrace = async (mode: string) => (await readFile(tracePath(mode), "utf8")).trimEnd().split("\n");
  const run = (mode: string, diagnostics: string[] = [], submittedAfter = 1) => {
    let checks = 0;
    return runAgentReviewAcpSession({
      launch: {
        provider: "codex", command: process.execPath, args: ["-e", fixture, mode, tracePath(mode)], cwd: tmpdir(),
        env: process.env, startupTimeoutMs: 5000, idleTimeoutMs: 5000, maxRuntimeMs: null,
        promptVersion: "artifact-review-v1", runtime: codex
      },
      prompt: "review",
      reminder: ({ permissionDenied }) => permissionDenied ? "submit-after-denial" : "submit",
      workspaceRoot: tmpdir(),
      isSubmitted: async () => ++checks > submittedAfter,
      onSession: async () => undefined,
      onDiagnostic: (kind, message) => { diagnostics.push(`${kind}: ${message}`); }
    });
  };

  await assert.rejects(run("no-agent"), /agent_provider_unsupported: codex Reviewer permission mode 'agent' is unavailable \(effective mode: read-only\)/);
  assert.deepEqual(await readTrace("no-agent"), ["initialize", "session/new"]);

  const diagnostics: string[] = [];
  const result = await run("deny", diagnostics);
  assert.equal(result.stopReason, "end_turn");
  const trace = await readTrace("deny");
  assert.deepEqual(trace.filter(entry => entry.startsWith("permission:")), ["permission:cancelled", "permission:cancel"]);
  assert.deepEqual(trace.filter(entry => entry.startsWith("prompt:")), ["prompt:review", "prompt:submit-after-denial"]);
  assert.ok(diagnostics.includes("agent: ACP adapter codex-acp 2.12.1"), diagnostics.join("\n"));
  assert.ok(diagnostics.includes("permission_denied: Permission request for 'Edit /outside' denied with option 'cancel'"), diagnostics.join("\n"));
  // A mode change while reviewing is recorded, not fatal.
  assert.ok(diagnostics.includes("mode_changed: Provider session switched to permission mode 'read-only'"), diagnostics.join("\n"));

  await assert.rejects(run("unsubmitted", [], 99), /agent_submission_missing: ACP Agent ended with end_turn without run review submit/);
});

// A launch that declares no Provider permission control is refused before any process starts.
test("ACP launch without a declared permission control fails before spawning", async () => {
  let spawned = false;
  const launch = { provider: "test", command: process.execPath, args: [], cwd: tmpdir(), env: process.env, startupTimeoutMs: 1000,
    idleTimeoutMs: null, maxRuntimeMs: null, promptVersion: "artifact-review-v1" } as unknown as Parameters<typeof runAgentReviewAcpSession>[0]["launch"];
  await assert.rejects(runAgentReviewAcpSession({
    launch, prompt: "review", reminder: "submit", workspaceRoot: tmpdir(),
    isSubmitted: async () => false, onSession: async () => assert.fail("undeclared provider connected")
  }, { spawn: () => { spawned = true; throw new Error("spawned"); } }), /agent_provider_runtime_missing/);
  assert.equal(spawned, false);
});
