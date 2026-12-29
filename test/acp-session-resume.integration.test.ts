import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { runAgentReviewAcpSession, type AgentReviewContinuity } from "../src/acp/client.js";
import type { AgentReviewProviderLaunch } from "../src/acp/provider.js";
import { codex } from "../src/acp/providers/codex.js";
import { archiveSession } from "../src/acp/session-archive.js";
import { classifyAgentFailure } from "../src/acp/review-worker.js";

const fakeReviewer = fileURLToPath(new URL("./fixtures/fake-acp-reviewer.mjs", import.meta.url));

function launcherEnv(overrides: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("MEMSPHERE_") || name.startsWith("FAKE_ACP_")) delete env[name];
  return { ...env, ...overrides };
}

type Wire = { method: string; params: Record<string, any> };

/** One Provider process: one unsubmitted turn plus the reminder, against a fake Agent whose sessions outlive the process. */
async function enter(root: string, input: { assertResumeOwner?(): Promise<void>; continuity?: AgentReviewContinuity; env?: NodeJS.ProcessEnv; runtime?: AgentReviewProviderLaunch["runtime"] }) {
  const transcript = join(root, `transcript-${Math.random().toString(36).slice(2)}.jsonl`);
  const prompts: string[] = [];
  let sessionId: string | undefined;
  const launch: AgentReviewProviderLaunch = {
    provider: "fake-test-provider", command: process.execPath, args: [fakeReviewer, "record-only"], cwd: root,
    env: launcherEnv({ FAKE_ACP_TRANSCRIPT: transcript, FAKE_ACP_SESSIONS: join(root, "sessions.json"), FAKE_ACP_SYSTEM_PROMPT: "1", ...input.env }),
    startupTimeoutMs: 10_000, idleTimeoutMs: 10_000, maxRuntimeMs: null,
    runtime: input.runtime ?? { permissionControl: "unrestricted" }
  };
  const outcome = await runAgentReviewAcpSession({
    launch, systemPrompt: "SYSTEM", prompt: input.continuity?.resume ? "FOLLOW-UP" : "FIRST", reminder: "REMINDER",
    assertResumeOwner: input.assertResumeOwner, workspaceRoot: root, continuity: input.continuity, isSubmitted: async () => false,
    onSession: async metadata => { sessionId = metadata.sessionId; },
    onPrompt: kind => { prompts.push(kind); }
  }).then(() => undefined, (error: Error) => error);
  const wire = await readFile(transcript, "utf8").then(text => text.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Wire), () => [] as Wire[]);
  return { outcome, sessionId, prompts, wire };
}

test("a continuous session is created once and resumed by the next Provider process with the same id", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await enter(root, { continuity: { mode: "review" }, env: { FAKE_ACP_RESUME: "1" } });
  assert.match(first.outcome!.message, /agent_submission_missing/);
  assert.deepEqual(first.wire.map(message => message.method), ["session/new", "session/prompt", "session/prompt"]);
  assert.ok(first.wire[0].params.systemPrompt);
  assert.deepEqual(first.prompts, ["system", "initial", "reminder"]);

  const second = await enter(root, { continuity: { mode: "review", resume: { sessionId: first.sessionId! } }, env: { FAKE_ACP_RESUME: "1" } });
  assert.match(second.outcome!.message, /agent_submission_missing/);
  assert.equal(second.sessionId, first.sessionId);
  assert.deepEqual(second.wire.map(message => message.method), ["session/resume", "session/prompt", "session/prompt"]);
  assert.deepEqual({ sessionId: second.wire[0].params.sessionId, cwd: second.wire[0].params.cwd }, { sessionId: first.sessionId, cwd: root });
  // The system prompt belongs to the session's creation only.
  assert.equal(JSON.stringify(second.wire).includes("SYSTEM"), false);
  assert.deepEqual(second.prompts, ["follow-up", "reminder"]);
  assert.deepEqual(second.wire[1].params.prompt, [{ type: "text", text: "FOLLOW-UP" }]);
});

test("a continuous Attempt fails before session/new when the Agent does not declare session resume", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entered = await enter(root, { continuity: { mode: "run" } });
  assert.match(entered.outcome!.message, /^agent_session_resume_unsupported:/);
  assert.deepEqual(entered.wire, []);
  // Round mode does not need the capability.
  const round = await enter(root, {});
  assert.match(round.outcome!.message, /agent_submission_missing/);
});

test("a resume the Provider rejects fails the Attempt instead of opening a new session", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entered = await enter(root, { continuity: { mode: "review", resume: { sessionId: "fake-unknown" } }, env: { FAKE_ACP_RESUME: "1" } });
  assert.match(entered.outcome!.message, /^agent_session_resume_failed: the Provider could not resume session fake-unknown/);
  assert.deepEqual(entered.wire.map(message => message.method), ["session/resume"]);
});

test("a resumed session whose first prompt fails before any output is a failed resume, never a new session", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await enter(root, { continuity: { mode: "review" }, env: { FAKE_ACP_RESUME: "1" } });
  const lost = await enter(root, { continuity: { mode: "review", resume: { sessionId: first.sessionId! } }, env: { FAKE_ACP_RESUME: "1", FAKE_ACP_RESUME_LOST: "before-output" } });
  assert.match(lost.outcome!.message, new RegExp(`^agent_session_resume_failed: the Provider could not continue resumed session ${first.sessionId}: `));
  // The Provider's own error is kept.
  assert.match(lost.outcome!.message, /thread not found/);
  assert.equal(classifyAgentFailure(lost.outcome).code, "agent_session_resume_failed");
  assert.deepEqual(lost.wire.map(message => message.method), ["session/resume", "session/prompt"]);

  // Once the turn has produced output, a failure is an ordinary session failure.
  const later = await enter(root, { continuity: { mode: "review", resume: { sessionId: first.sessionId! } }, env: { FAKE_ACP_RESUME: "1", FAKE_ACP_RESUME_LOST: "after-output" } });
  assert.doesNotMatch(later.outcome!.message, /agent_session_resume_failed/);
  assert.equal(classifyAgentFailure(later.outcome).code, "agent_session_failed");
});

test("a resumed session gets the Provider's required permission mode again", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-resume-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtime: AgentReviewProviderLaunch["runtime"] = { permissionControl: "provider_enforced", session: { requiredMode: "agent" } };
  const first = await enter(root, { continuity: { mode: "review" }, env: { FAKE_ACP_RESUME: "1" }, runtime });
  const second = await enter(root, { continuity: { mode: "review", resume: { sessionId: first.sessionId! } }, env: { FAKE_ACP_RESUME: "1", FAKE_ACP_RESUME_MODE: "plan" }, runtime });
  assert.deepEqual(second.wire.slice(0, 2).map(message => message.method), ["session/resume", "session/set_mode"]);
  assert.deepEqual(second.wire[1].params, { sessionId: first.sessionId, modeId: "agent" });
});

test("only a verified archived Resume is restored and retried, with a single follow-up", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-recover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await enter(root, { continuity: { mode: "review" }, env: { FAKE_ACP_RESUME: "1" } });
  const sessionId = first.sessionId!;
  for (const scenario of ["active", "archived", "wrong-id", "message", "reject", "repeat", "cancelled", "no-state", "empty-state"]) {
    let checks = 0;
    const { outcome, wire, prompts } = await enter(root, {
      continuity: { mode: "review", resume: { sessionId } }, runtime: codex,
      assertResumeOwner: async () => { checks++; if (scenario === "cancelled") throw new Error("lost ticket"); },
      env: { FAKE_ACP_RESUME: "1", FAKE_ACP_ARCHIVE: scenario }
    });
    const retry = ["archived", "repeat"].includes(scenario);
    const restore = retry || scenario === "reject";
    const success = ["active", "archived"].includes(scenario);
    const resumes = wire.filter(r => r.method === "session/resume");
    assert.equal(resumes.length, retry ? 2 : 1, scenario);
    if (retry) assert.deepEqual(resumes[1], resumes[0]);
    assert.equal(wire.some(r => r.method === "session/new"), false);
    assert.deepEqual(wire.filter(r => r.method === "_session/unarchive").map(r => r.params.sessionId), restore ? [sessionId] : []);
    assert.equal(checks, retry ? 2 : restore || scenario === "cancelled" ? 1 : 0);
    assert.deepEqual(prompts, success ? ["follow-up", "reminder"] : []);
    assert.match(outcome!.message, success ? /agent_submission_missing/ : /agent_session_resume_failed/, scenario);
    assert.doesNotMatch(outcome!.message, /sensitive payload/);
  }
});

test("management checks exact cwd and capability, never starts a turn, and bounds a stalled request", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = await enter(root, { env: { FAKE_ACP_RESUME: "1" } });
  const sessionId = first.sessionId!;
  for (const [scenario, expected] of Object.entries({ active: "archived", archived: "archived", "wrong-cwd": "unverified", "": "unsupported", hang: "timeout", "no-state": "session not idle", "empty-state": "session not idle", "archive-error": "archive outcome unknown" })) {
    const transcript = join(root, scenario + ".jsonl");
    const result = await archiveSession({
      provider: "codex", command: process.execPath, args: [fakeReviewer], cwd: root,
      env: launcherEnv({ FAKE_ACP_ARCHIVE: scenario, FAKE_ACP_TRANSCRIPT: transcript, FAKE_ACP_SESSIONS: join(root, "sessions.json") }),
      startupTimeoutMs: scenario === "hang" ? 800 : 10000, idleTimeoutMs: null, maxRuntimeMs: null, runtime: codex
    }, { cwd: root, sessionId, version: "1.0.0" });
    assert.equal(result, expected, scenario);
    const wire = (await readFile(transcript, "utf8").catch(() => "")).split("\n").filter(Boolean).map(line => JSON.parse(line) as Wire);
    if (scenario !== "hang") assert.deepEqual(wire.map(r => r.method), !scenario ? [] : ["active", "archive-error"].includes(scenario) ? ["_session/batch_get", "_session/archive"] : ["_session/batch_get"]);
    if (scenario === "active") assert.deepEqual(wire[1].params, { sessionId });
  }
});
