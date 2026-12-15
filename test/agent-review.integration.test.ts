import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import type { AgentReviewProviderLaunch } from "../src/acp/provider.js";
import { runAgentReviewAcpSession } from "../src/acp/client.js";
import { classifyAgentFailure } from "../src/acp/review-worker.js";

const testDirectory = fileURLToPath(new URL("./", import.meta.url));

function fakeClientLaunch(
  mode: string,
  timeouts: Pick<AgentReviewProviderLaunch, "startupTimeoutMs" | "idleTimeoutMs" | "maxRuntimeMs">
): AgentReviewProviderLaunch {
  return {
    provider: "fake-test-provider",
    command: process.execPath,
    args: [fakeReviewer, mode],
    cwd: tmpdir(),
    env: launcherEnv(),
    runtime: { permissionControl: "unrestricted" },
    ...timeouts
  };
}

const fakeReviewer = join(testDirectory, "fixtures", "fake-acp-reviewer.mjs");

/** Keep fake launchers independent of the ACP Session running this test suite. */
function launcherEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("MEMSPHERE_")) delete env[name];
  return { ...env, ...overrides };
}

/** Runs one unsubmitted Session (initial turn + reminder) against the fake Agent and returns what crossed the wire. */
async function deliverSystemPrompt(t: test.TestContext, input: { declaresSystemPrompt: boolean; providerRequest?: boolean }) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-system-prompt-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const transcript = join(root, "transcript.jsonl");
  const prompts: Array<{ kind: string; text: string }> = [];
  const diagnostics: Array<{ kind: string; message: string }> = [];
  const launch = fakeClientLaunch("record-only", { startupTimeoutMs: 10_000, idleTimeoutMs: 10_000, maxRuntimeMs: null });
  launch.env = launcherEnv({ FAKE_ACP_TRANSCRIPT: transcript, ...(input.declaresSystemPrompt ? { FAKE_ACP_SYSTEM_PROMPT: "1" } : {}) });
  if (input.providerRequest) {
    // Provider-built session/new requests (claude) keep their own fields alongside the system prompt.
    launch.runtime = { permissionControl: "provider_enforced", session: { newSessionRequest: cwd => ({ cwd, mcpServers: [], _meta: { provider: "kept" } }) } };
  }
  await assert.rejects(runAgentReviewAcpSession({
    launch,
    systemPrompt: "SYSTEM: role and boundaries",
    prompt: "FIRST: review the candidate",
    reminder: "REMINDER: submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined,
    onPrompt: (kind, text) => { prompts.push({ kind, text }); },
    onDiagnostic: (kind, message) => { diagnostics.push({ kind, message }); }
  }), /agent_submission_missing/);
  const wire = (await readFile(transcript, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method: string; params: Record<string, any> });
  const sessionNew = wire.filter(message => message.method === "session/new");
  const turns = wire.filter(message => message.method === "session/prompt").map(message => (message.params.prompt as Array<{ text: string }>).map(block => block.text).join(""));
  return { sessionNew, turns, prompts, diagnostics };
}

for (const providerRequest of [false, true]) test(`ACP Client delivers the system prompt once through session/new when the Agent declares support${providerRequest ? " (Provider-built request)" : ""}`, async t => {
  const { sessionNew, turns, prompts, diagnostics } = await deliverSystemPrompt(t, { declaresSystemPrompt: true, providerRequest });
  assert.equal(sessionNew.length, 1);
  assert.deepEqual(sessionNew[0].params.systemPrompt, { mode: "append", content: [{ type: "text", text: "SYSTEM: role and boundaries" }] });
  if (providerRequest) assert.deepEqual(sessionNew[0].params._meta, { provider: "kept" });
  assert.deepEqual(turns, ["FIRST: review the candidate", "REMINDER: submit"]);
  assert.deepEqual(prompts.map(prompt => prompt.kind), ["system", "initial", "reminder"]);
  assert.equal(prompts[0].text, "SYSTEM: role and boundaries");
  assert.deepEqual(diagnostics.filter(d => d.kind === "system_prompt").map(d => d.message), ["Delivered as the ACP session system prompt"]);
});

test("ACP Client places the system prompt ahead of the first message once when the Agent does not declare support", async t => {
  const { sessionNew, turns, prompts, diagnostics } = await deliverSystemPrompt(t, { declaresSystemPrompt: false });
  assert.equal(sessionNew.length, 1);
  assert.equal("systemPrompt" in sessionNew[0].params, false);
  assert.deepEqual(turns, ["SYSTEM: role and boundaries\n\nFIRST: review the candidate", "REMINDER: submit"]);
  assert.deepEqual(prompts.map(prompt => prompt.kind), ["initial", "reminder"]);
  assert.match(diagnostics.find(d => d.kind === "system_prompt")!.message, /ahead of the first message/);
});

test("ACP Client preserves Provider stderr when a Session request fails", async () => {
  await assert.rejects(runAgentReviewAcpSession({
    launch: {
      provider: "fake-test-provider",
      command: process.execPath,
      args: [fakeReviewer, "internal-error"],
      cwd: tmpdir(),
      env: launcherEnv(),
      startupTimeoutMs: 2_000,
      idleTimeoutMs: 2_000,
      maxRuntimeMs: 2_000,
      runtime: { permissionControl: "unrestricted" }
    },
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /Internal error/);
    assert.match(error.message, /Agent stderr:\nprovider diagnostic: reconnecting/);
    return true;
  });
});

test("ACP Client separates startup, idle, and maximum runtime timeouts", async () => {
  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("slow-start", {
      startupTimeoutMs: 500,
      idleTimeoutMs: 1_000,
      maxRuntimeMs: null
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), /agent_startup_timeout: startup exceeded 500ms/);

  let idleSessionReady = false;
  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("silent-prompt", {
      startupTimeoutMs: 10_000,
      idleTimeoutMs: 500,
      maxRuntimeMs: null
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => { idleSessionReady = true; }
  }), /agent_idle_timeout: no ACP activity for 500ms/);
  assert.equal(idleSessionReady, true, "idle expiration follows the completed ACP handshake");

  const progressUpdates: string[] = [];
  const activeWithoutMaximum = await runAgentReviewAcpSession({
    launch: fakeClientLaunch("progress", {
      startupTimeoutMs: 10_000,
      idleTimeoutMs: 500,
      maxRuntimeMs: null
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => true,
    onSession: async () => undefined,
    onUpdate: (update) => progressUpdates.push(update.sessionUpdate)
  });
  assert.equal(activeWithoutMaximum.stopReason, "end_turn");
  assert.equal(progressUpdates.length, 8);
  assert.equal(progressUpdates.every((update) => update === "agent_message_chunk"), true);

  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("progress-hang", {
      startupTimeoutMs: 1_000,
      idleTimeoutMs: 500,
      maxRuntimeMs: 100
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), /agent_max_runtime_timeout: total runtime exceeded 100ms/);
});

async function runModelSelectionSession(behavior: string, options: { model?: string; startupTimeoutMs?: number; cancelAfterRequest?: boolean } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "memsphere-session-model-"));
  const log = join(directory, "model.log");
  const selected: string[] = [];
  const launch = {
    ...fakeClientLaunch("progress", { startupTimeoutMs: options.startupTimeoutMs ?? 10_000, idleTimeoutMs: 10_000, maxRuntimeMs: null }),
    env: launcherEnv({ FAKE_MODEL_SET: behavior, FAKE_MODEL_LOG: log }),
    modelSelection: "session_config_option" as const,
    ...(options.model ? { model: options.model } : {})
  };
  const cancellation = new AbortController();
  // Cancel the Attempt from outside once the model request has reached the Provider.
  const watcher = options.cancelAfterRequest ? setInterval(() => {
    void readFile(log, "utf8").then(text => { if (text.includes("set model=")) cancellation.abort(new Error("attempt cancelled")); }, () => undefined);
  }, 25) : undefined;
  try {
    const outcome = await runAgentReviewAcpSession({
      signal: cancellation.signal,
      launch,
      prompt: "Review",
      reminder: "Submit",
      workspaceRoot: tmpdir(),
      isSubmitted: async () => true,
      onSession: async () => undefined,
      onModelSelected: (choice) => { selected.push(choice.label); }
    }).then(value => ({ value }), (error: unknown) => ({ error: error instanceof Error ? error : new Error(String(error)) }));
    const events = (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
    return { ...outcome, events, selected };
  } finally {
    if (watcher) clearInterval(watcher);
    await rm(directory, { recursive: true, force: true });
  }
}

test("ACP Client selects the configured session model before the first prompt", async () => {
  const result = await runModelSelectionSession("ok", { model: "deepseek-v4-pro" });
  assert.equal("error" in result ? result.error.message : undefined, undefined);
  assert.deepEqual(result.events, ["set model=[\"volc-coding\",\"deepseek-v4-pro\"]", "prompt"]);
  assert.deepEqual(result.selected, ["volc-coding/deepseek-v4-pro"]);
});

test("ACP Client keeps the Provider default model when no model is configured", async () => {
  const result = await runModelSelectionSession("ok");
  assert.equal("error" in result ? result.error.message : undefined, undefined);
  assert.deepEqual(result.events, ["prompt"]);
});

test("ACP Client fails model selection without prompting when the model cannot be applied", async () => {
  for (const [behavior, model, message, attempted] of [
    ["ok", "deepseek-v9", /^agent_provider_model_invalid: model "deepseek-v9" is not offered/, false],
    ["reject", "deepseek-v4-pro", /^agent_provider_model_invalid: the Provider rejected model volc-coding\/deepseek-v4-pro: .*unknown model option/, true],
    ["ignore", "deepseek-v4-pro", /^agent_provider_model_invalid: the Provider kept model .* instead of volc-coding\/deepseek-v4-pro/, true]
  ] as const) {
    const result = await runModelSelectionSession(behavior, { model });
    assert("error" in result, behavior);
    assert.match(result.error.message, message);
    assert.deepEqual(result.events, attempted ? ["set model=[\"volc-coding\",\"deepseek-v4-pro\"]"] : [], behavior);
    assert.deepEqual(result.selected, []);
  }
});

test("ACP Client keeps a non-rejection model request failure out of the model-invalid class", async () => {
  const result = await runModelSelectionSession("internal", { model: "deepseek-v4-pro" });
  assert("error" in result);
  assert.match(result.error.message, /^agent_session_model_request_failed: .*invalid model registry state/);
  assert.deepEqual(result.events, ["set model=[\"volc-coding\",\"deepseek-v4-pro\"]"]);
  assert.deepEqual(result.selected, []);
});

test("Agent Reviewer files model-selection failures by their cause, not by the Provider's wording", async () => {
  for (const [behavior, model, code] of [
    ["noOption", "deepseek-v4-pro", "agent_provider_model_invalid"],
    ["ok", "deepseek-v9", "agent_provider_model_invalid"],
    ["reject", "deepseek-v4-pro", "agent_provider_model_invalid"],
    // The wording mentions an invalid model, yet the request failed for another reason.
    ["internal", "deepseek-v4-pro", "agent_session_failed"],
    // Other request failures keep the class of their own cause.
    ["auth", "deepseek-v4-pro", "agent_provider_auth_required"]
  ] as const) {
    const result = behavior === "noOption"
      ? await runModelSelectionSession("", { model })
      : await runModelSelectionSession(behavior, { model });
    assert("error" in result, behavior);
    const failure = classifyAgentFailure(result.error);
    assert.equal(failure.code, code, behavior);
    assert.equal(failure.stage, "session", behavior);
    assert.equal(failure.category, "provider", behavior);
    assert.equal(result.events.includes("prompt"), false, behavior);
  }
});

test("ACP Client bounds a pending model selection by the startup timeout and never prompts", async () => {
  const result = await runModelSelectionSession("hang", { model: "deepseek-v4-pro", startupTimeoutMs: 4_000 });
  assert("error" in result);
  assert.match(result.error.message, /^agent_startup_timeout: startup exceeded 4000ms/);
  // The hanging Provider answers the cancellation with the requested model;
  // that late answer must not let the client continue to the prompt. Where the
  // Provider survives SIGTERM's grace period (POSIX) the late answer is certain
  // to be sent; Windows ends the process tree at once, so only no-prompt holds.
  assert.equal(result.events[0], "set model=[\"volc-coding\",\"deepseek-v4-pro\"]");
  if (process.platform !== "win32") assert.deepEqual(result.events.slice(1), ["cancelled"]);
  assert.equal(result.events.includes("prompt"), false);
  assert.deepEqual(result.selected, []);
});

test("ACP Client stops a model selection cancelled with the Attempt and never prompts", async () => {
  const result = await runModelSelectionSession("hang", { model: "deepseek-v4-pro", startupTimeoutMs: 30_000, cancelAfterRequest: true });
  assert("error" in result);
  assert.doesNotMatch(result.error.message, /agent_startup_timeout|agent_provider_model_invalid/);
  assert.equal(result.events[0], "set model=[\"volc-coding\",\"deepseek-v4-pro\"]");
  assert.equal(result.events.includes("prompt"), false);
  assert.deepEqual(result.selected, []);
});

