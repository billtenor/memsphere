import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { bounded, stopFixtureChild, untilFixture } from "./helpers/fixture-process.js";
import { captureProcessGroup, captureProcessIdentity, stopRewindWorker } from "../src/context_control/review-process.js";
import { enqueueTicket, ReviewSessionRegistry, reviewSessionKey } from "../src/acp/review-session-registry.js";
import { leaveReviewSession } from "../src/acp/review-session-entry.js";
import { readAgentActivitySnapshot } from "../src/acp/activity.js";
import { graphReviewId } from "../src/context_control/graph-review.js";
import { runArtifactReviewAgentWorker } from "../src/acp/review-worker.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { openContextControl } from "../src/project/context-control.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import * as reviews from "../src/context_control/review-repository.js";

const fake = fileURLToPath(new URL("./fixtures/fake-acp-reviewer.mjs", import.meta.url));
const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["continuity"], defines: ["Continuity"], goals: [], actions: [{ tag: "!action", id: "A", description: "Deliver", dependencies: [{ tag: "!dependency", from: "START" }], artifact: { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["approval"] } }] };

// A review-mode participant: the first Attempt's Provider dies mid-review, the retry resumes the same session with
// the retry follow-up, and the session directory goes when the Run ends. Real worker, real Session CLI, fake ACP.
test("a review-mode retry resumes its session, continues from saved progress, and the session is cleaned with the Run", { timeout: 120000 }, async t => {
  const f = await initializedContextFixture(t);
  const service = (await openContextControl(f.root))!;
  const scratch = await mkdtemp(join(tmpdir(), "memsphere-continuity-system-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const transcript = join(scratch, "transcript.jsonl"), sessions = join(scratch, "sessions.json");
  const actor = { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: { provider: "claude", providerType: "claude" as const, command: process.execPath, args: [fake], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null } };
  const result = await service.withGraph(async g => {
    const start = await g.start({ name: "continuity", procedure, controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: actor }, acpProviders: {} },
      reviewConfiguration: { reviews: { "continuity#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "continuity::approval": { actorIds: ["reviewer"] } }, participants: { reviewer: { contextContinuity: "review" } } } });
    await g.enter(start.run.id, start.steps[0].id); return g.report(start.run.id, start.steps[0].id, { text: "# Candidate" });
  });
  const input = { runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(result.snapshot.run.id, result.step.id), roundId: result.step.reviewRounds![0].id, actorId: "reviewer" };
  const worker = async (mode: string) => {
    const initial = await reviews.readArtifactReviewForActor(input);
    await runArtifactReviewAgentWorker({ signal: t.signal, config: join(f.root, "config.json"), review: input.reviewId, round: input.roundId, assignment: initial.assignment.id!, workspaceRoot: f.root,
      nodeExecutable: process.execPath, cliEntrypoint: fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      providerResolver: () => ({ id: "claude", buildLaunch: ({ workspaceRoot, sessionEnv }) => ({ provider: "fake-test-provider", command: process.execPath, args: [fake, mode], cwd: workspaceRoot,
        env: { ...process.env, MEMSPHERE_HOME: f.home, ...sessionEnv, FAKE_ACP_RESUME: "1", FAKE_ACP_SESSIONS: sessions, FAKE_ACP_TRANSCRIPT: transcript },
        startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null, runtime: { permissionControl: "unrestricted" } }) }) });
  };
  const oldHome = process.env.MEMSPHERE_HOME; process.env.MEMSPHERE_HOME = f.home;
  try {
    await worker("exit-error");
    const failed = await reviews.readArtifactReviewForActor(input);
    assert.equal(failed.assignment.status, "failed");
    await reviews.retryArtifactReviewAgentAssignment(input);
    await worker("approve");
    const done = await reviews.readArtifactReviewForActor(input);
    assert.equal(done.assignment.status, "submitted", JSON.stringify(done.assignment.attempts));

    const requests = (await readFile(transcript, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method: string; params: Record<string, any> });
    const created = requests.filter(r => r.method === "session/new"), resumed = requests.filter(r => r.method === "session/resume");
    assert.equal(created.length, 1);
    assert.equal(resumed.length, 1);
    const prompts = requests.filter(r => r.method === "session/prompt");
    const resumedId = resumed[0].params.sessionId as string;
    assert.ok(prompts.every(p => p.params.sessionId === resumedId));
    assert.equal(resumed[0].params.cwd, created[0].params.cwd);
    // The retry's first message is the short retry follow-up, not the task again.
    const retryText = JSON.stringify(prompts.at(-1)!.params.prompt);
    assert.match(retryText, /interrupted|中断/);
    assert.doesNotMatch(retryText, /## (?:Task and method|任务与方法)/);
    const directory = created[0].params.cwd as string;
    assert.ok((await stat(directory)).isDirectory());

    // The Run ends: its sessions end and their directories and the Run's registry go.
    await service.withGraph(g => g.abandon(result.snapshot.run.id, "done testing"));
    await assert.rejects(stat(directory), { code: "ENOENT" });
    const registry = join(f.root, ".runtime", "review-sessions");
    assert.deepEqual(await readdir(registry).catch(() => []), []);
  } finally { if (oldHome === undefined) delete process.env.MEMSPHERE_HOME; else process.env.MEMSPHERE_HOME = oldHome; }
});

// Only the default review may fall back when the adapter lacks resume.
for (const [provider, explicit] of [["claude", false], ["claude", true], ["traex", false], ["traex", true]] as const)
test(`${provider} without resume ${explicit ? "fails an explicit review" : "uses round for the default"}`, { timeout: 120000 }, async t => {
  const f = await initializedContextFixture(t);
  const service = (await openContextControl(f.root))!;
  const scratch = await mkdtemp(join(tmpdir(), "memsphere-continuity-system-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const transcript = join(scratch, "transcript.jsonl");
  const actor = { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: { provider, providerType: provider, command: process.execPath, args: [fake], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null } };
  const result = await service.withGraph(async g => {
    const start = await g.start({ name: "fallback", procedure, controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: actor }, acpProviders: {} },
      reviewConfiguration: { reviews: { "continuity#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "continuity::approval": { actorIds: ["reviewer"] } }, ...(explicit ? { participants: { reviewer: { contextContinuity: "review" as const } } } : {}) } });
    await g.enter(start.run.id, start.steps[0].id); return g.report(start.run.id, start.steps[0].id, { text: "# Candidate" });
  });
  assert.equal(result.step.reviewRounds![0].reviewConfig.reviewers.reviewer.contextContinuity, "review");
  const input = { runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(result.snapshot.run.id, result.step.id), roundId: result.step.reviewRounds![0].id, actorId: "reviewer" };
  const oldHome = process.env.MEMSPHERE_HOME; process.env.MEMSPHERE_HOME = f.home;
  try {
    const initial = await reviews.readArtifactReviewForActor(input);
    await runArtifactReviewAgentWorker({ signal: t.signal, config: join(f.root, "config.json"), review: input.reviewId, round: input.roundId, assignment: initial.assignment.id!, workspaceRoot: f.root,
      nodeExecutable: process.execPath, cliEntrypoint: fileURLToPath(new URL("../dist/cli.js", import.meta.url)),
      // No FAKE_ACP_RESUME: the fake Agent does not declare session resume.
      providerResolver: () => ({ id: provider, buildLaunch: ({ workspaceRoot, sessionEnv }) => ({ provider: "fake-test-provider", command: process.execPath, args: [fake, "approve"], cwd: workspaceRoot,
        env: { ...process.env, MEMSPHERE_HOME: f.home, ...sessionEnv, FAKE_ACP_TRANSCRIPT: transcript },
        startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null, runtime: { permissionControl: "unrestricted" } }) }) });
    const done = await reviews.readArtifactReviewForActor(input);
    const attempt = done.assignment.attempts!.at(-1)!;
    const registry = join(f.root, ".runtime", "review-sessions");
    if (explicit) {
      assert.equal(done.assignment.status, "failed");
      assert.match(JSON.stringify(done.assignment), /agent_session_resume_unsupported/);
      return;
    }
    assert.equal(done.assignment.status, "submitted", JSON.stringify(done.assignment.attempts));
    // The Attempt ran as round: no continuous mode on it, one new session in a fresh directory, no registered session.
    assert.equal(attempt.session?.continuity, undefined);
    const requests = (await readFile(transcript, "utf8")).trim().split("\n").map(line => JSON.parse(line) as { method: string; params: Record<string, any> });
    const created = requests.filter(r => r.method === "session/new");
    assert.equal(created.length, 1);
    assert.match(basename(created[0].params.cwd as string), /^memsphere-review-/);
    // The round prompt, not the continuous one.
    assert.doesNotMatch(JSON.stringify(requests.find(r => r.method === "session/prompt")!.params.prompt), /kept for the later reviews of this session|在本会话后续的评审中保留/);
    for (const key of await readdir(registry).catch(() => [] as string[])) assert.doesNotMatch(await readFile(join(registry, key), "utf8").catch(() => ""), /"localId"/);
  } finally { if (oldHome === undefined) delete process.env.MEMSPHERE_HOME; else process.env.MEMSPHERE_HOME = oldHome; }
});

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const workerFixture = fileURLToPath(new URL("./fixtures/continuity-review-worker.mjs", import.meta.url));
const action = (id: string) => ({ tag: "!action" as const, id, description: `Deliver ${id}`, dependencies: [{ tag: "!dependency" as const, from: "START" }], artifact: { name: `Result ${id}`, model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["approval"] } });
type Wire = { method: string; params: Record<string, any> };

/**
 * One graph Run per call with one Agent participant `reviewer`, real workers and Session CLI against fake ACP, and the
 * real CLI for Runner commands. Every fake Provider carries this harness's marker so leftover processes can be found.
 */
async function harness(t: test.TestContext, input: { actions: string[]; continuity: "review" | "run"; archive?: boolean }) {
  const f = await initializedContextFixture(t);
  const service = (await openContextControl(f.root))!;
  // Business fixture cleanup waits for consumers before removing this scratch directory.
  const scratch = await mkdtemp(join(f.directory, "memsphere-continuity-system-"));
  const marker = `marker-${basename(scratch)}`;
  const transcript = join(scratch, "transcript.jsonl"), sessions = join(scratch, "sessions.json");
  const provider = input.archive ? "codex" : "claude";
  const archiveEnv = { FAKE_ACP_RESUME: "1", FAKE_ACP_ARCHIVE: "active", FAKE_ACP_SESSIONS: sessions, FAKE_ACP_TRANSCRIPT: transcript };
  if (input.archive) {
    const config = join(f.root, "config.json");
    await writeFile(config, JSON.stringify({ ...JSON.parse(await readFile(config, "utf8")), control_plane: {
      runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
      actors: { reviewer: { kind: "agent", permissions: ["artifact.read", "decision.assess"], agent: { provider } } }
    } }));
    await writeFile(join(f.home, "config.json"), JSON.stringify({ acp_providers: { codex: { env: archiveEnv } } }));
    const path = process.env.PATH, oldCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = scratch;
    t.after(() => { if (oldCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome; });
    await writeFile(join(scratch, "codex-acp"), '#!/usr/bin/env node\nimport(' + JSON.stringify(new URL("./fixtures/fake-acp-reviewer.mjs", import.meta.url).href) + ');\n', { mode: 0o755 });
    process.env.PATH = scratch + delimiter + path;
    t.after(() => { process.env.PATH = path; });
  }
  const actor = { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: {
    provider, providerType: provider, command: input.archive ? "codex-acp" : process.execPath, args: input.archive ? [] : [fake],
    env: input.archive ? archiveEnv : {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000, maxRuntimeMs: null } };
  const name = "continuity";
  const start = await service.withGraph(g => g.start({ name, procedure: { ...procedure, actions: input.actions.map(action) },
    controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: actor }, acpProviders: {} },
    reviewConfiguration: { reviews: Object.fromEntries(input.actions.map(id => [`continuity#actions[${id}]`, { policy: "artifact_acceptance.unanimous" }])),
      slots: { "continuity::approval": { actorIds: ["reviewer"] } }, participants: { reviewer: { contextContinuity: input.continuity } } } }));
  const runId = start.run.id;
  const stepOf = (actionId: string) => start.steps.find(step => step.source?.actionId === actionId)!.id;
  const report = (actionId: string) => service.withGraph(async g => { await g.enter(runId, stepOf(actionId)); return g.report(runId, stepOf(actionId), { text: `# Candidate ${actionId}` }); });
  const target = (stepId: string, roundId: string) => ({ runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, stepId), roundId, actorId: "reviewer" });
  const worker = async (stepId: string, roundId: string, mode: string, env: NodeJS.ProcessEnv = {}, idleTimeoutMs = 10000) => {
    const input = target(stepId, roundId), initial = await reviews.readArtifactReviewForActor(input);
    await runArtifactReviewAgentWorker({ signal: t.signal, config: join(f.root, "config.json"), review: input.reviewId, round: roundId, assignment: initial.assignment.id!, workspaceRoot: f.root,
      nodeExecutable: process.execPath, cliEntrypoint: cli,
      providerResolver: () => ({ id: "claude", buildLaunch: ({ workspaceRoot, sessionEnv }) => ({ provider: "fake-test-provider", command: process.execPath, args: [fake, mode, marker], cwd: workspaceRoot,
        env: { ...process.env, MEMSPHERE_HOME: f.home, ...sessionEnv, FAKE_ACP_RESUME: "1", FAKE_ACP_SESSIONS: sessions, FAKE_ACP_TRANSCRIPT: transcript, ...env },
        startupTimeoutMs: 10000, idleTimeoutMs, maxRuntimeMs: null, runtime: { permissionControl: "unrestricted" } }) }) });
    return reviews.readArtifactReviewForActor(input);
  };
  // The worker in its own detached process group, as the real dispatcher starts it: a rewind may then stop the
  // Attempt's recorded worker, which it refuses to do for the test process itself.
  const inputArchive = input.archive;
  const detachedWorker = async (stepId: string, roundId: string, mode: string, scenario = "active", extra: NodeJS.ProcessEnv = {}) => {
    const input = target(stepId, roundId), initial = await reviews.readArtifactReviewForActor(input);
    const file = join(scratch, `worker-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(file, JSON.stringify({ config: join(f.root, "config.json"), review: input.reviewId, round: roundId, assignment: initial.assignment.id!, workspaceRoot: f.root,
      cliEntrypoint: cli, providerArgs: [fake, mode, marker], idleTimeoutMs: mode === "gated-approve" ? 120000 : 10000,
      providerEnv: { ...extra, ...(inputArchive ? { FAKE_ACP_ARCHIVE: scenario } : {}), MEMSPHERE_HOME: f.home, FAKE_ACP_RESUME: "1", FAKE_ACP_SESSIONS: sessions, FAKE_ACP_TRANSCRIPT: transcript } }));
    const child = spawn(process.execPath, [workerFixture, file], { detached: true, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, MEMSPHERE_HOME: f.home } });
    const exited = once(child, "exit");
    let errors = ""; child.stderr!.on("data", chunk => { errors += chunk; });
    const pid = child.pid!;
    const identity = captureProcessIdentity(pid);
    f.beforeCleanup(async () => {
      if (extra.REVIEW_TEST_GATE) await writeFile(extra.REVIEW_TEST_GATE, "");
      const owner = await identity;
      if (child.exitCode === null && child.signalCode === null) {
        if (owner) await stopRewindWorker({ pid, identity: owner, reviewId: input.reviewId, attemptId: initial.assignment.id! });
        else await stopFixtureChild(child);
        await bounded(exited, "detached Worker exit");
      }
      if (owner) await untilFixture(async () => !(await captureProcessGroup(pid)).length, "detached Provider exit");
    });
    const [code] = await exited;
    assert.equal(code, 0, errors);
    return reviews.readArtifactReviewForActor(input);
  };
  const wire = async () => (await readFile(transcript, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Wire);
  const runCli = async (...args: string[]) => {
    const { stdout } = await exec(process.execPath, [cli, "--project", "test-project", ...args, "--output", "json"], { cwd: f.root, env: { ...process.env, MEMSPHERE_HOME: f.home, CODEX_THREAD_ID: "", TRAECLI_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" } });
    return JSON.parse(stdout);
  };
  // No fake Provider of this harness may outlive its worker.
  const leftoverProviders = async () => process.platform === "win32" ? []
    : (await exec("ps", ["-eo", "args"])).stdout.split("\n").filter(line => line.includes(marker));
  const oldHome = process.env.MEMSPHERE_HOME; process.env.MEMSPHERE_HOME = f.home;
  t.after(() => { if (oldHome === undefined) delete process.env.MEMSPHERE_HOME; else process.env.MEMSPHERE_HOME = oldHome; });
  return { f, service, scratch, runId, stepOf, report, target, worker, detachedWorker, wire, runCli, leftoverProviders };
}

async function until<T>(read: () => Promise<T | undefined>, what: string, timeoutMs = 60000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// Two parallel Steps in run mode share one session: the second review queues behind the first, `run status` shows
// the queue through the real CLI, and once the first review leaves the session the second resumes it with 5c.
test("run mode queues a parallel review for the session, run status shows it, and the queued review gets the new-item follow-up", { timeout: 180000 }, async t => {
  const archive = process.platform !== "win32";
  const h = await harness(t, { actions: ["A", "B"], continuity: "run", archive });
  const a = await h.report("A"), b = await h.report("B");
  const gate = join(h.scratch, "release-a");
  // The first review holds the session until the gate opens; a long idle timeout keeps it alive meanwhile.
  const first = archive ? h.detachedWorker(a.step.id, a.step.reviewRounds![0].id, "gated-approve", "active", { REVIEW_TEST_GATE: gate }) : h.worker(a.step.id, a.step.reviewRounds![0].id, "gated-approve", { REVIEW_TEST_GATE: gate }, 120000);
  first.catch(() => undefined);
  await until(async () => (await h.wire()).some(r => r.method === "session/prompt") || undefined, "the first review's prompt");
  const second = (archive ? h.detachedWorker : h.worker)(b.step.id, b.step.reviewRounds![0].id, "approve");
  second.catch(() => undefined);
  const waiting = await until(async () => {
    const status = await h.runCli("run", "status", "--run", h.runId);
    return status.waitingForSession?.length ? status : undefined;
  }, "run status to show the queued review");
  assert.equal(waiting.waitingReviews, 2);
  assert.deepEqual(waiting.waitingForSession.map((w: Record<string, any>) => ({ actorId: w.actorId, stepId: w.stepId, reviewHandle: w.reviewHandle, holder: w.holder.stepId })),
    [{ actorId: "reviewer", stepId: b.step.id, reviewHandle: reviews.graphReviewHandle(h.runId, b.step.id), holder: a.step.id }]);

  assert.ok(!(await h.wire()).some(r => r.method === "_session/archive"));
  await writeFile(gate, "");
  assert.equal((await first).assignment.status, "submitted");
  assert.equal((await second).assignment.status, "submitted");
  const requests = await h.wire();
  assert.equal(requests.filter(r => r.method === "session/new").length, 1);
  const resumed = requests.filter(r => r.method === "session/resume");
  assert.equal(resumed.length, 1);
  const created = requests.find(r => r.method === "session/new")!;
  assert.equal(resumed[0].params.cwd, created.params.cwd);
  // The queued review's first message is the new-item follow-up (5c), sent in the resumed session.
  const followUp = requests.slice(requests.indexOf(resumed[0])).find(r => r.method === "session/prompt")!;
  assert.match(JSON.stringify(followUp.params.prompt), /# A new item under review|# 新的评审对象/);
  assert.deepEqual(await h.leftoverProviders(), []);
  assert.ok(!requests.some(r => r.method === "_session/archive"));
  if (archive) {
    await h.service.withGraph(g => g.rewind(h.runId, b.step.id, "revise the second candidate"));
    assert.deepEqual(await archiveIds(h), []);
    assert.ok((await stat(created.params.cwd)).isDirectory());
  }
  await h.service.withGraph(g => g.abandon(h.runId, "done testing"));
  if (archive) assert.deepEqual(await archiveIds(h), [resumed[0].params.sessionId]);
});

async function archiveIds(h: Awaited<ReturnType<typeof harness>>) {
  return (await h.wire()).filter(r => r.method === "_session/archive").map(r => r.params.sessionId);
}

// Each way a session's scope can end removes its directory, and no fake Provider process is left behind:
// a review-mode review superseded by a rewind, and a run-mode session at abandon and at finish.
test("a session directory goes at rewind, abandon and finish, with no Provider process left behind", { timeout: 240000 }, async t => {
  const sessionDirectory = async (h: Awaited<ReturnType<typeof harness>>) => (await h.wire()).find(r => r.method === "session/new")!.params.cwd as string;

  const archive = process.platform !== "win32";
  const rewound = await harness(t, { actions: ["A"], continuity: "review", archive });
  const a = await rewound.report("A");
  assert.equal((await rewound.detachedWorker(a.step.id, a.step.reviewRounds![0].id, "approve")).assignment.status, "submitted");
  const reviewDirectory = await sessionDirectory(rewound);
  assert.ok((await stat(reviewDirectory)).isDirectory());
  await rewound.service.withGraph(g => g.rewind(rewound.runId, a.step.id, "replace the candidate"));
  if (archive) assert.deepEqual(await archiveIds(rewound), [(await rewound.wire()).find(r => r.method === "session/prompt")!.params.sessionId]);
  await assert.rejects(stat(reviewDirectory), { code: "ENOENT" });
  assert.deepEqual(await rewound.leftoverProviders(), []);
  await rewound.service.withGraph(g => g.abandon(rewound.runId, "done testing"));

  for (const end of ["abandon", "finish"] as const) {
    const h = await harness(t, { actions: ["A"], continuity: "run", archive });
    const reported = await h.report("A");
    const roundId = reported.step.reviewRounds![0].id;
    assert.equal((await (archive ? h.detachedWorker : h.worker)(reported.step.id, roundId, "approve")).assignment.status, "submitted");
    const directory = await sessionDirectory(h);
    await reviews.submitArtifactReviewRunnerVote({ ...h.target(reported.step.id, roundId), vote: "approve" });
    await h.service.withGraph(g => g.advance(h.runId));
    // A run-mode session outlives the passed review; it ends with the Run.
    assert.ok((await stat(directory)).isDirectory(), end);
    assert.deepEqual(await archiveIds(h), []);
    await h.service.withGraph(g => end === "abandon" ? g.abandon(h.runId, "done testing") : g.finish(h.runId));
    if (archive) assert.deepEqual(await archiveIds(h), [(await h.wire()).find(r => r.method === "session/prompt")!.params.sessionId]);
    await assert.rejects(stat(directory), { code: "ENOENT" }, end);
    assert.deepEqual(await readdir(join(h.f.root, ".runtime", "review-sessions")).catch(() => []), [], end);
    assert.deepEqual(await h.leftoverProviders(), [], end);
  }
});

// A participant switched to round through the real CLI retries in a new session; the old session's directory goes.
test("after switching to round, a retry completes in a new session", { timeout: 180000 }, async t => {
  const archive = process.platform !== "win32";
  const h = await harness(t, { actions: ["A"], continuity: "review", archive });
  const worker = archive ? h.detachedWorker : h.worker;
  const a = await h.report("A");
  const roundId = a.step.reviewRounds![0].id;
  assert.equal((await worker(a.step.id, roundId, "exit-error")).assignment.status, "failed");
  const oldDirectory = (await h.wire()).find(r => r.method === "session/new")!.params.cwd as string;
  const switched = await h.runCli("run", "binding", "continuity", "--run", h.runId, "--actor", "reviewer", "--mode", "round");
  assert.equal(switched.participants.reviewer, "round");
  await reviews.retryArtifactReviewAgentAssignment(h.target(a.step.id, roundId));
  assert.equal((await worker(a.step.id, roundId, "approve")).assignment.status, "submitted");
  const requests = await h.wire();
  const created = requests.filter(r => r.method === "session/new");
  assert.equal(created.length, 2);
  if (archive) {
    const targets = requests.filter(r => r.method === "_session/archive").map(r => r.params.sessionId);
    assert.deepEqual(targets, requests.filter(r => r.method === "session/prompt").map(r => r.params.sessionId));
    assert.equal(new Set(targets).size, 2);
  }
  assert.equal(requests.filter(r => r.method === "session/resume").length, 0);
  assert.notEqual(created[1].params.cwd, oldDirectory);
  await assert.rejects(stat(oldDirectory), { code: "ENOENT" });
  assert.deepEqual(await h.leftoverProviders(), []);
  await h.service.withGraph(g => g.abandon(h.runId, "done testing"));
});

// A detached POSIX worker has a verifiable process group even after it exits.
test("a manual archive between attempts is recovered once and the CLI releases the same ID on abandon",
  { timeout: 120000, skip: process.platform === "win32" }, async t => {
    const h = await harness(t, { actions: ["A"], continuity: "review", archive: true });
    const a = await h.report("A");
    const round = a.step.reviewRounds![0].id;
    const early = await h.detachedWorker(a.step.id, round, "initialize-error");
    assert.equal(early.assignment.status, "failed");
    assert.equal(early.assignment.attempts![0].sessionId, undefined);
    await reviews.retryArtifactReviewAgentAssignment(h.target(a.step.id, round));
    const failed = await h.detachedWorker(a.step.id, round, "exit-error");
    assert.equal(failed.assignment.status, "failed");
    const id = failed.assignment.attempts!.at(-1)!.sessionId;
    assert.ok(id);
    await reviews.retryArtifactReviewAgentAssignment(h.target(a.step.id, round));
    const retried = await h.detachedWorker(a.step.id, round, "approve", "archived");
    assert.equal(retried.assignment.status, "submitted", JSON.stringify(retried.assignment.attempts));
    const before = await h.wire();
    assert.deepEqual(before.filter(r => r.method === "session/resume").map(r => r.params.sessionId), [id, id]);
    assert.deepEqual(before.filter(r => r.method === "_session/unarchive").map(r => r.params.sessionId), [id]);
    assert.ok(!before.some(r => r.method === "_session/archive"));
    await h.runCli("run", "abandon", "--run", h.runId, "--reason", "done testing");
    await h.runCli("run", "status", "--run", h.runId);
    assert.deepEqual((await h.wire()).filter(r => r.method === "_session/archive").map(r => r.params.sessionId), [id]);
  });

test("a changed history root blocks management even when a copy has the same ID and cwd",
  { timeout: 60000, skip: process.platform === "win32" }, async t => {
    const h = await harness(t, { actions: ["A"], continuity: "review", archive: true });
    const a = await h.report("A");
    const failed = await h.detachedWorker(a.step.id, a.step.reviewRounds![0].id, "exit-error");
    assert.ok(failed.assignment.attempts![0].sessionId);
    const cwd = (await h.wire()).find(r => r.method === "session/new")!.params.cwd;
    process.env.CODEX_HOME = h.f.home;
    await h.service.withGraph(g => g.abandon(h.runId, "different history"));
    assert.deepEqual((await h.wire()).filter(r => r.method.startsWith("_session/")), []);
    await assert.rejects(stat(cwd), { code: "ENOENT" });
  });

for (const stale of [false, true]) test(`a ${stale ? "stale" : "departing"} Resume holder with an unregistered live descendant prevents archive`,
  { timeout: 90000, skip: process.platform === "win32" }, async t => {
    const h = await harness(t, { actions: ["A"], continuity: "review", archive: true });
    const { step } = await h.report("A");
    const roundId = step.reviewRounds![0].id;
    const failed = await h.detachedWorker(step.id, roundId, "exit-error");
    const attempt = failed.assignment.attempts![0];
    assert.ok(attempt.sessionId);

    // Reproduce the gap after taking the ticket but before onSession. Keep a real same-group
    // descendant alive even when its Worker exits, and snapshot the group before orphaning it.
    const wrapper = spawn(process.execPath, ["-e", `
      const child = require("node:child_process").spawn(process.execPath, ["-e",
        "process.send(process.pid); setTimeout(() => process.exit(), 60000)"], {stdio:["ignore","ignore","ignore","ipc"]});
      child.on("message", pid => process.send(pid));
    `], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
    const pid = wrapper.pid!;
    const reviewId = reviews.graphReviewHandle(h.runId, step.id);
    const attemptId = "unregistered";
    const ready = once(wrapper, "message");
    const owner = captureProcessIdentity(pid);
    let members: Awaited<ReturnType<typeof captureProcessGroup>> = [];
    h.f.beforeCleanup(async () => {
      const identity = await owner;
      if (identity) await stopRewindWorker({ pid, identity, members, reviewId, attemptId });
      else await stopFixtureChild(wrapper);
    });
    const [descendant] = await bounded(ready, "Resume child ready");
    const identity = await owner;
    members = await captureProcessGroup(pid);
    assert.ok(identity && members.some(m => m.pid === descendant));
    const registry = new ReviewSessionRegistry(h.f.root);
    const key = reviewSessionKey({ runId: h.runId, stepId: step.id, actorId: "reviewer" }, "review");
    await registry.update(key, record => enqueueTicket(record, { attemptId, roundId, stepId: step.id,
      reviewHandle: reviewId, pid, identity, enqueuedAt: new Date().toISOString() }));
    assert.ok((await registry.read(key))!.queue[0].session);
    if (stale) await stopFixtureChild(wrapper);
    else await leaveReviewSession(registry, key, attemptId, async () => ({ runRunning: true, openStepIds: [step.id], attemptEndedAt: {} }));
    await h.service.withGraph(g => g.abandon(h.runId, "end while Resume is interrupted"));
    assert.ok((await captureProcessGroup(pid)).some(m => m.pid === descendant));
    assert.deepEqual(await archiveIds(h), []);
    const activity = await readAgentActivitySnapshot({ runsRoot: join(h.f.root, "runs"), runId: h.runId,
      reviewId, roundId, assignmentId: graphReviewId(roundId, "reviewer"), attemptId: attempt.id });
    assert.ok(activity.events.some(e => e.status === "session_archive" && e.title.includes("shutdown unconfirmed")));
  });
