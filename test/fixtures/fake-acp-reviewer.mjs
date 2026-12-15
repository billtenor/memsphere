#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { processGate } from './process-gates.mjs';
import crossSpawn from "cross-spawn";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { access, appendFile, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";

const mode = process.argv[2] || "approve";
const sessions = new Set();
const lost = new Set();

const app = acp
  .agent({ name: "memsphere-fake-reviewer" })
  .onRequest(acp.methods.agent.initialize, async ({ params }) => {
    if (mode === "slow-start") await delay(1_500);
    return {
      protocolVersion: mode === "protocol-mismatch" ? params.protocolVersion + 1 : acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        // Same advertisement shape as claude-agent-acp: declaring the capability accepts append.
        // FAKE_ACP_RESUME declares session/resume, as the verified claude, codex, kimi and qwen adapters do.
        ...(process.env.FAKE_ACP_SYSTEM_PROMPT || process.env.FAKE_ACP_RESUME ? { sessionCapabilities: {
          ...(process.env.FAKE_ACP_SYSTEM_PROMPT ? { systemPrompt: { mode: { override: {} } } } : {}),
          ...(process.env.FAKE_ACP_RESUME ? { resume: {} } : {})
        } } : {})
      },
      agentInfo: { name: "memsphere-fake-reviewer", version: "1.0.0" }
    };
  })
  .onRequest(acp.methods.agent.session.new, async ({ params }) => {
    if (process.env.MEMSPHERE_WORKSPACE_ROOT) {
      assert.equal(realpathSync(params.cwd), realpathSync(process.cwd()));
      assert.equal(params.cwd, process.env.MEMSPHERE_WORKSPACE_ROOT);
      for (const name of ["TMPDIR", "TMP", "TEMP"]) assert.equal(process.env[name], params.cwd);
    }
    const sessionId = `fake-${randomUUID()}`;
    sessions.add(sessionId);
    await persistSession(sessionId, params.cwd);
    if (process.env.EXPLORATION_TEST_LAUNCHES) await appendFile(process.env.EXPLORATION_TEST_LAUNCHES, `${sessionId}\n`);
    // Some callers launch this fixture through the codex adapter, which
    // requires the session to run in codex-acp's `agent` (Auto review) mode.
    // FAKE_MODEL_SET advertises DeepSeek Harness-shaped model options and
    // selects how session/set_config_option answers: ok | reject | internal | auth | ignore | hang.
    const modes = { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent" }] };
    return process.env.FAKE_MODEL_SET ? { sessionId, modes, configOptions: fakeModelOptions(fakeModelValue("flash")) } : { sessionId, modes };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, async ({ params, signal }) => {
    const behavior = process.env.FAKE_MODEL_SET;
    // Watch for cancellation before the request becomes observable in the log.
    const cancelled = new Promise(resolve => {
      if (signal.aborted) resolve(undefined);
      else signal.addEventListener("abort", resolve, { once: true });
    });
    await recordModelEvent(`set ${params.configId}=${params.value}`);
    if (behavior === "reject") throw acp.RequestError.invalidParams({ value: params.value }, "unknown model option");
    if (behavior === "internal") throw acp.RequestError.internalError(undefined, "invalid model registry state");
    if (behavior === "auth") throw acp.RequestError.authRequired();
    if (behavior === "hang") {
      // Outlive the termination grace period and answer the cancellation with
      // a result, so the client must not treat a late answer as startup success.
      process.on("SIGTERM", () => undefined);
      await cancelled;
      await recordModelEvent("cancelled");
    }
    return { configOptions: fakeModelOptions(behavior === "ignore" ? fakeModelValue("flash") : params.value) };
  })
  // FAKE_ACP_SESSIONS persists session ids with their cwd across processes, as a real Provider keeps its
  // transcripts; FAKE_ACP_RESUME_FAIL makes every resume fail as if the Provider lost the session.
  .onRequest(acp.methods.agent.session.resume, async ({ params }) => {
    const known = await persistedSessions();
    if (process.env.FAKE_ACP_RESUME_FAIL || known[params.sessionId] === undefined) throw acp.RequestError.resourceNotFound(params.sessionId);
    // FAKE_ACP_RESUME_LOST accepts the resume but fails the first prompt, as codex-acp does when its rollout is gone:
    // `before-output` fails at once, `after-output` after one message chunk.
    if (process.env.FAKE_ACP_RESUME_LOST) lost.add(params.sessionId);
    assert.equal(params.cwd, known[params.sessionId]);
    sessions.add(params.sessionId);
    // FAKE_ACP_RESUME_MODE resumes in another mode, so the Client has to set the required mode again.
    const current = process.env.FAKE_ACP_RESUME_MODE || "agent";
    return { modes: { currentModeId: current, availableModes: [{ id: "agent", name: "Agent" }, ...(current === "agent" ? [] : [{ id: current, name: current }])] } };
  })
  .onRequest(acp.methods.agent.session.setMode, async ({ params }) => {
    if (process.env.FAKE_ACP_TRANSCRIPT) await appendFile(process.env.FAKE_ACP_TRANSCRIPT, JSON.stringify({ method: "session/set_mode", params }) + "\n");
    return {};
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client, signal }) => {
    if (!sessions.has(params.sessionId)) throw new Error(`unknown session: ${params.sessionId}`);
    await recordModelEvent("prompt");
    if (lost.has(params.sessionId)) {
      if (process.env.FAKE_ACP_RESUME_LOST === "after-output") await sendProgress(client, params.sessionId, 0);
      throw new Error(`thread not found: ${params.sessionId}`);
    }
    if (mode === "exit-zero") process.exit(0);
    if (mode === "exit-error") process.exit(7);
    if (mode === "exit-signal") process.kill(process.pid, "SIGTERM");
    if (mode === "internal-error") {
      process.stderr.write("provider diagnostic: reconnecting\n");
      throw new Error("synthetic provider failure");
    }
    if (mode === "silent-prompt") await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    if (mode === "idle") await delay(1_500);
    if (mode === "progress") {
      for (let index = 0; index < 8; index += 1) {
        await delay(15);
        await sendProgress(client, params.sessionId, index);
      }
    }
    if (mode === "progress-hang") {
      let index = 0;
      while (!signal.aborted) {
        await delay(15);
        await sendProgress(client, params.sessionId, index++);
      }
    }
    if (mode === "rewind-gated") {
      // Test teardown addresses this owned fixture through its unique gate,
      // never through a potentially recycled Provider PID.
      void processGate(process.env.REVIEW_TEST_GATES,'wait',`release-provider:${process.env.REVIEW_TEST_READY}`,undefined,undefined,true)
        .then(()=>process.exit(0), error=>{ console.error(error); process.exitCode=1; });
      await processGate(process.env.REVIEW_TEST_GATES,'publish',`provider-launched:${process.env.REVIEW_TEST_READY}`);
      if(process.env.REVIEW_TEST_RESISTANT){process.on("SIGTERM",()=>{});process.on("SIGUSR1",()=>process.removeAllListeners("SIGTERM"));}
      if (process.env.REVIEW_TEST_SETUP_API) {
        // These cancellation tests target OS/ACP lifecycle, not CLI dispatch.
        const {mutateBoundReviewNode} = await import('../../dist/acp/review-session.js');
        await mutateBoundReviewNode({operation:'report',artifact:{applicable:true}});
      } else {
        await invoke(process.env.MEMSPHERE_CLI,["run","artifact","show","--assignment",process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID,"--output","json"]);
        await invoke(process.env.MEMSPHERE_CLI,["continue","report","--artifact",JSON.stringify({applicable:true}),"--output","json"]);
      }
      const child = spawn(process.execPath,[fileURLToPath(new URL('./rewind-provider-child.mjs', import.meta.url))],{stdio:["ignore","ignore","ignore","ipc"]});
      await new Promise(resolve=>child.once("message",resolve));
      if (process.env.REVIEW_TEST_SUBMITTED) await completeReview("approve", client, params.sessionId, true);
      await processGate(process.env.REVIEW_TEST_GATES,'publish',process.env.REVIEW_TEST_READY,{providerPid:process.pid,childPid:child.pid});
      if (process.env.REVIEW_TEST_COMPLETE) {
        await processGate(process.env.REVIEW_TEST_GATES,'wait',`finish-review:${process.env.REVIEW_TEST_READY}`,undefined,signal);
      } else if (!signal.aborted) {
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      }
    }
    if (mode === "gated-approve") {
      while (!signal.aborted) {
        try { await access(process.env.REVIEW_TEST_GATE); break; }
        catch { await delay(25); }
      }
    }
    if (mode === "approve" || mode === "request_changes" || mode === "gated-approve") {
      try {
        await sendReviewActivity(client, params.sessionId);
        await completeReview(mode === "gated-approve" ? "approve" : mode, client, params.sessionId);
      } catch (error) {
        process.stderr.write(`fake reviewer completion failed: ${error?.stack || error}\n`);
        throw error;
      }
    }
    return { stopReason: "end_turn" };
  })
  .onNotification(acp.methods.agent.session.cancel, () => undefined);

const inbound = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin)
);
// FAKE_ACP_TRANSCRIPT records the raw session/new, session/resume and session/prompt requests as received on the
// wire, before SDK parsing, so tests observe exactly what the Client sent.
app.connect(process.env.FAKE_ACP_TRANSCRIPT ? {
  writable: inbound.writable,
  readable: inbound.readable.pipeThrough(new TransformStream({
    async transform(message, controller) {
      if (message.method === "session/new" || message.method === "session/resume" || message.method === "session/prompt") {
        await appendFile(process.env.FAKE_ACP_TRANSCRIPT, JSON.stringify({ method: message.method, params: message.params }) + "\n");
      }
      controller.enqueue(message);
    }
  }))
} : inbound);

async function persistedSessions() {
  if (!process.env.FAKE_ACP_SESSIONS) return {};
  try { return JSON.parse(await readFile(process.env.FAKE_ACP_SESSIONS, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}

async function persistSession(sessionId, cwd) {
  if (!process.env.FAKE_ACP_SESSIONS) return;
  await writeFile(process.env.FAKE_ACP_SESSIONS, JSON.stringify({ ...await persistedSessions(), [sessionId]: cwd }));
}

async function completeReview(vote, client, sessionId, graphAlreadyRead = false) {
  if (mode === 'rewind-gated' && process.env.REVIEW_TEST_SETUP_API) {
    assert.equal(vote,'approve');
    const {boundReviewNodeView,mutateBoundReviewNode,submitBoundReviewNodes} = await import('../../dist/acp/review-session.js');
    let view=await boundReviewNodeView();
    while(view.node)view=await mutateBoundReviewNode({operation:'report',artifact:{applicable:true}});
    await submitBoundReviewNodes({vote:'approve',summary:'Fake ACP review completed'});
    return;
  }
  const cli = process.env.MEMSPHERE_CLI;
  const assignment = process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID;
  if (!cli || !assignment) throw new Error("fake reviewer is missing Memsphere Session environment");
  let commandIndex = 0;
  const invokeReviewCli = async (args) => {
    // Report actual work boundaries so a busy fixture does not look idle between CLI calls.
    await sendProgress(client, sessionId, `cli-${++commandIndex}`);
    const receipt = await invoke(cli, args);
    if (process.env.REVIEW_TEST_CLI_TRANSCRIPT) {
      await appendFile(process.env.REVIEW_TEST_CLI_TRANSCRIPT, JSON.stringify({ args, receipt }) + "\n");
    }
    return receipt;
  };
  let graph = graphAlreadyRead;
  if (!graph) {
    await invokeReviewCli(["run", "artifact", "show", "--assignment", assignment, "--output", "json"]);
    await invokeReviewCli(["run", "artifact", "contract", "show", "--assignment", assignment, "--output", "json"]);
    const detail = JSON.parse(await invokeReviewCli(["run", "review", "assignment", "show", "--assignment", assignment, "--output", "json"]));
    graph = Boolean(detail.reviewProgress);
  }
  if (graph) {
    const reportNode = () => invokeReviewCli(["continue", "report", "--artifact", JSON.stringify({applicable:true}), "--output", "json"]);
    let view = JSON.parse(await invokeReviewCli(["continue", "show", "--output", "json"]));
    while (view.progress.phase === "reviewing") {
      if (vote === "request_changes" && view.node?.kind === "open_review") await invokeReviewCli(["continue", "comment", "add", "--artifact", JSON.stringify({body:"Fake blocking finding",severity:"blocking"}), "--output", "json"]);
      const saved = JSON.parse(await reportNode());
      if (saved.progress.phase !== "reviewing") break;
      // Only a reviewer adding comments needs the next node's body.
      view = vote === "request_changes" ? JSON.parse(await invokeReviewCli([...saved.nextAction.args, "--output", "json"])) : saved;
    }
    await invokeReviewCli(["continue", "submit", "--artifact", JSON.stringify({vote:vote === "request_changes" ? "request_changes" : "approve",summary:"Fake ACP review completed"}), "--output", "json"]);
    return;
  }
  if (vote === "request_changes") {
    await invokeReviewCli(["run", "review", "comment", "--assignment", assignment, "--severity", "blocking", "--body", "Fake blocking finding", "--output", "json"]);
  }
  await invokeReviewCli([
    "run", "review", "submit", "--assignment", assignment,
    "--vote", vote === "request_changes" ? "request_changes" : "approve",
    "--summary", "Fake ACP review completed", "--output", "json"
  ]);
}

async function invoke(command, args) {
  // CLI tools are real child processes. Keep the ACP event loop available so
  // queued progress and cancellation traffic can be delivered during execution.
  const child = crossSpawn(command, args, { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = [], errors = [];
  const limit = 1024 * 1024; // Preserve spawnSync's default output bound.
  let outputBytes = 0, errorBytes = 0;
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.stdout.on('data', chunk => {
      output.push(chunk); outputBytes += chunk.length;
      if (outputBytes > limit) { child.kill(); reject(new Error('fake reviewer CLI stdout exceeded maxBuffer')); }
    });
    child.stderr.on('data', chunk => {
      errors.push(chunk); errorBytes += chunk.length;
      if (errorBytes > limit) { child.kill(); reject(new Error('fake reviewer CLI stderr exceeded maxBuffer')); }
    });
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`fake reviewer CLI ${args.slice(0, args.findIndex(arg => arg.startsWith("-"))).join(" ")} failed: ${Buffer.concat(errors).toString() || Buffer.concat(output).toString()}`)));
  });
  return Buffer.concat(output).toString().trim();
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function sendProgress(client, sessionId, index) {
  try {
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `progress-${index}` }
      }
    });
  } catch (error) {
    process.stderr.write(`progress update failed: ${error?.stack || error}\n`);
    throw error;
  }
}

async function sendReviewActivity(client, sessionId) {
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "agent_message_chunk",
      messageId: "fake-review-message",
      content: { type: "text", text: "Reviewing implementation evidence." }
    }
  });
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "fake-test-tool",
      title: "Run focused tests",
      kind: "execute",
      status: "in_progress",
      rawInput: { private: true }
    }
  });
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "tool_call_update",
      toolCallId: "fake-test-tool",
      status: "completed",
      rawOutput: { private: true }
    }
  });
  await client.notify(acp.methods.client.session.update, {
    sessionId,
    update: {
      sessionUpdate: "plan",
      entries: [{ content: "Inspect and submit", priority: "high", status: "completed" }]
    }
  });
  for (let index = 0; index < 36; index += 1) {
    await client.notify(acp.methods.client.session.update, {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        messageId: `fake-detail-${index}`,
        content: { type: "text", text: `Inspected implementation detail ${index}.` }
      }
    });
  }
}

function fakeModelValue(model) {
  return JSON.stringify(["volc-coding", `deepseek-v4-${model}`]);
}

function fakeModelOptions(currentValue) {
  return [{
    id: "model", name: "Model", category: "model", type: "select", currentValue,
    options: [{ group: "volc-coding", name: "Volcengine Ark Coding Plan", options: [
      { value: fakeModelValue("flash"), name: "deepseek-v4-flash" },
      { value: fakeModelValue("pro"), name: "deepseek-v4-pro" }
    ] }]
  }];
}

async function recordModelEvent(event) {
  if (process.env.FAKE_MODEL_LOG) await appendFile(process.env.FAKE_MODEL_LOG, `${event}\n`);
}
