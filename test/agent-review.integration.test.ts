import assert from "node:assert/strict";
import crossSpawn from "cross-spawn";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { artifactReviewAssignmentId } from "../src/artifact-review.js";
import { readConfig } from "../src/config.js";
import { abandonRun, appendArtifactReviewAgentComment, claimArtifactReviewAgentAssignment, currentArtifactReview, failArtifactReviewAgentAssignment, markArtifactReviewAgentCliReady, readRun, reportRun, retryArtifactReviewAgentAssignment, startRun, submitArtifactReviewAssignment, submitArtifactReviewAgentAssignment, updateArtifactReviewDraft, updateRunSlotBinding } from "../src/run/store.js";
import { tryRunArtifactReviewAgents } from "../src/acp/debug.js";
import { resolveReviewStorageDirectories } from "../src/project/review-storage-paths.js";
import { dispatchArtifactReviewAgents } from "../src/acp/dispatcher.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { reviewConfiguration } from "./helpers/review.js";
import { runGit } from "../src/git.js";
import { type AgentReviewProviderLaunch, getAgentReviewProvider, type AgentReviewProvider } from "../src/acp/provider.js";
import { runAgentReviewAcpSession } from "../src/acp/client.js";
import { runArtifactReviewAgentWorker } from "../src/acp/review-worker.js";
import { agentActivityRawPath } from "../src/acp/activity.js";
import { cliShell, formatCliLauncher } from "../src/prompts/cli-command.js";

const testDirectory = fileURLToPath(new URL("./", import.meta.url));
const fakeCli = join(testDirectory, "fixtures", "fake-review-cli.mjs");

const fakeAgentReviewProvider: AgentReviewProvider = {
  id: "traex",
  buildLaunch({ actor, workspaceRoot, sessionEnv }) {
    return {
      provider: "fake-test-provider",
      command: actor.agent.command,
      args: [...actor.agent.args],
      cwd: workspaceRoot,
      env: launcherEnv({ MEMSPHERE_HOME: process.env.MEMSPHERE_HOME, ...sessionEnv }),
      startupTimeoutMs: actor.agent.startupTimeoutMs,
      idleTimeoutMs: actor.agent.idleTimeoutMs,
      maxRuntimeMs: actor.agent.maxRuntimeMs,
      promptVersion: "artifact-review-v1", runtime: { permissionControl: "unrestricted" },
      model: actor.agent.model
    };
  }
};

function resolveFakeProvider(provider: string | undefined): AgentReviewProvider {
  assert.equal(provider, "traex");
  return fakeAgentReviewProvider;
}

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
    promptVersion: "artifact-review-v1", runtime: { permissionControl: "unrestricted" },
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

test("dispatcher only launches the rebound Agent in the next Round and is idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-agent-handoff-"));
  const previousHome = process.env.MEMSPHERE_HOME;
  try {
    const home = join(root, "home");
    const projectRoot = join(home, "projects", "handoff-fixture");
    const memoryRoot = join(projectRoot, "memory");
    const runsRoot = join(projectRoot, "runs");
    const configPath = join(projectRoot, "config.json");
    process.env.MEMSPHERE_HOME = home;
    await mkdir(join(memoryRoot, "procedures"), { recursive: true });
    await runGit(["init", "-b", "master"], { cwd: projectRoot });
    await writeFile(join(memoryRoot, "procedures", "handoff.yaml"), withCurrentMemorySyntax(`!procedure
name: agent-handoff-fixture
flow:
  - !action
    action: Review and revise the candidate.
    artifact: !artifact
      name: reviewed result
      review: [reviewer]
`));
    await writeFile(join(projectRoot, "project.json"), `${JSON.stringify({
      format_version: 1,
      name: "handoff-fixture",
      created_at: new Date().toISOString()
    }, null, 2)}\n`);
    await writeFile(join(home, "registry.json"), `${JSON.stringify({
      format_version: 1,
      projects: { "handoff-fixture": { root: projectRoot } },
      workspaces: {}
    }, null, 2)}\n`);
    await writeFile(join(home, "config.json"), `${JSON.stringify({
      language: "en",
      acp_providers: { traex: {} }
    }, null, 2)}\n`);
    await writeFile(configPath, `${JSON.stringify({
      store: { type: "embedded", repository_path: projectRoot, memory_path: "memory" },
      control_plane: {
        runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
        actors: {
          human: {
            kind: "human",
            name: "Human",
            permissions: ["artifact.read", "decision.decide"]
          },
          agent: {
            kind: "agent",
            name: "Agent",
            permissions: ["artifact.read", "decision.assess"],
            agent: { provider: "traex" }
          }
        }
      }
    }, null, 2)}\n`);
    const config = await readConfig(configPath);
    const started = await startRun({
      name: "Human to Agent handoff",
      memoryRoot: config.memoryRoot,
      runsRoot: config.runsRoot,
      language: config.language,
      procedureName: "agent-handoff-fixture",
      controlPlane: config.controlPlane,
      reviewConfiguration: reviewConfiguration({
        procedure: "agent-handoff-fixture",
        slots: { reviewer: ["human"] }
      })
    });
    const firstPending = await reportRun({
      runsRoot,
      runId: started.id,
      artifact: { kind: "inline", value: "first" }
    });
    const review = currentArtifactReview(firstPending);
    assert(review);
    const firstRound = review.rounds[0];
    const drafted = await updateArtifactReviewDraft({
      runsRoot,
      reviewId: review.id,
      roundId: firstRound.id,
      actorId: "human",
      expectedRevision: firstRound.revision,
      draft: { vote: "request_changes", comments: [{ body: "Please revise." }] }
    });
    await submitArtifactReviewAssignment({
      runsRoot,
      reviewId: review.id,
      roundId: firstRound.id,
      actorId: "human",
      expectedRevision: drafted.round.revision
    });
    await updateRunSlotBinding({
      runsRoot,
      runId: started.id,
      slot: "agent-handoff-fixture::reviewer",
      actorIds: ["agent"]
    });
    const revised = await reportRun({
      runsRoot,
      runId: started.id,
      artifact: { kind: "inline", value: "second" },
      revisionSummary: "Addressed the Human feedback."
    });
    const secondReview = currentArtifactReview(revised);
    assert(secondReview);
    assert.equal(secondReview.id, review.id);
    const secondRound = secondReview.rounds[1];
    const launched: Array<{ reviewId: string; roundId: string; assignmentId: string }> = [];
    const launchWorker = async (assignment: { reviewId: string; roundId: string; assignmentId: string }) => {
      launched.push(assignment);
      const claimed = await claimArtifactReviewAgentAssignment({
        runsRoot,
        reviewId: assignment.reviewId,
        roundId: assignment.roundId,
        actorId: assignment.assignmentId,
        workerPid: 4242
      });
      assert(claimed);
    };

    assert.equal(await dispatchArtifactReviewAgents({ config, run: revised, launchWorker }), 1);
    assert.equal(await dispatchArtifactReviewAgents({ config, run: revised, launchWorker }), 0);
    assert.deepEqual(launched, [{
      reviewId: review.id,
      roundId: secondRound.id,
      assignmentId: artifactReviewAssignmentId(secondRound.assignments[0])
    }]);

    const persisted = currentArtifactReview(await readRun(runsRoot, started.id));
    assert(persisted);
    assert.equal(persisted.rounds[0].assignments[0].actorId, "human");
    assert.deepEqual(persisted.rounds[0].assignments[0].attempts ?? [], []);
    assert.equal(persisted.rounds[1].assignments[0].actorId, "agent");
    assert.equal(persisted.rounds[1].assignments[0].status, "running");
    assert.equal(persisted.rounds[1].assignments[0].attempts?.length, 1);
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
});

test("abandoning a Run cancels running Agent Review work and preserves the terminal state when termination fails", async () => {
  await withAgentReviewFixture("approve", async ({ configPath, runsRoot, runId }) => {
    const config = await readConfig(configPath);
    const before = await readRun(runsRoot, runId);
    const review = currentArtifactReview(before);
    assert(review);
    const assignment = review.rounds[0].assignments[0];
    assignment.status = "running";
    assert(assignment.attempts?.[0]);
    assignment.attempts[0].status = "running";
    assignment.attempts[0].workerPid = 4242;
    await writeFile(join(runsRoot, runId, `${runId}.json`), `${JSON.stringify(before, null, 2)}\n`);
    const terminated: number[] = [];

    const result = await abandonRun({
      runsRoot,
      runId,
      source: "view",
      reason: "Human stopped the Run",
      terminateWorker: async (pid) => {
        terminated.push(pid);
        throw new Error("simulated termination failure");
      }
    });
    const cancelled = result.run.artifactReviews?.find((candidate) => candidate.id === review.id);
    assert.equal(result.run.status, "abandoned");
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(cancelled?.rounds[0]?.status, "cancelled");
    assert.equal(cancelled?.rounds[0]?.assignments[0]?.status, "cancelled");
    assert.equal(cancelled?.rounds[0]?.assignments[0]?.attempts?.[0]?.status, "cancelled");
    assert.deepEqual(terminated, [4242]);
    assert.match(result.terminationWarnings[0] ?? "", /4242.*simulated termination failure/);
    assert.equal((await readRun(runsRoot, runId)).status, "abandoned");
    assert.equal(currentArtifactReview(result.run), undefined);
    assert.equal(await dispatchArtifactReviewAgents({ config, run: result.run }), 0);
    const lateInput = {
      runsRoot,
      reviewId: review.id,
      roundId: review.rounds[0].id,
      actorId: assignment.actorId,
      attemptId: assignment.attempts[0].id
    };
    await assert.rejects(markArtifactReviewAgentCliReady(lateInput), /Run is not running.*abandoned/);
    await assert.rejects(appendArtifactReviewAgentComment({
      ...lateInput,
      body: "late comment",
      severity: "blocking"
    }), /read-only|not running|cancelled/);
    await assert.rejects(submitArtifactReviewAgentAssignment({
      ...lateInput,
      vote: "approve",
      summary: "late submit"
    }), /Run is not running.*abandoned/);
    await assert.rejects(failArtifactReviewAgentAssignment({
      ...lateInput,
      failure: { stage: "session", code: "late_failure", message: "late failure" }
    }), /Run is not running.*abandoned/);
    await assert.rejects(retryArtifactReviewAgentAssignment({
      runsRoot,
      reviewId: review.id,
      roundId: review.rounds[0].id,
      actorId: assignment.actorId
    }), /Run is not running.*abandoned/);
  });
});

test("Agent Review try-run explicitly writes launch evidence without starting or claiming the Agent", async () => {
  await withAgentReviewFixture("approve", async ({ configPath, runsRoot, runId }) => {
    const config = await readConfig(configPath);
    const debugRoot = join(dirname(configPath), "debug");
    const debugConfig = { ...config, debug: { agentReview: true, root: debugRoot } };
    const before = await readRun(runsRoot, runId);
    const review = currentArtifactReview(before);
    assert(review);
    const round = review.rounds[0];
    const assignment = round.assignments[0];

    const dispatched = await dispatchArtifactReviewAgents({ config: debugConfig, run: before });

    assert.equal(dispatched, 0);
    const after = await readRun(runsRoot, runId);
    assert.deepEqual(after, before);
    assert.equal(after.artifactReviews?.[0]?.rounds[0]?.assignments[0]?.status, "queued");
    const globalConfigPath = join(config.homeRoot, "config.json");
    const global = JSON.parse(await readFile(globalConfigPath, "utf8"));
    await writeFile(globalConfigPath, JSON.stringify({ ...global, debug: { agent_review: true } }));
    const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
    const result = crossSpawn.sync(process.execPath, [entry, "--project", "review-fixture", "run", "try-run", "--run", runId,
      "--output", "json"], { cwd: dirname(configPath), env: launcherEnv({ MEMSPHERE_HOME: config.homeRoot }), encoding: "utf8", timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
    const receipt = JSON.parse(result.stdout);
    const directory = join(config.debug.root, "agent-review", review.id, round.id, artifactReviewAssignmentId(assignment));
    assert.deepEqual(receipt, { runId, items: [{ assignmentId: artifactReviewAssignmentId(assignment),
      promptPath: join(directory, "prompt.md"), launchPath: join(directory, "launch.json") }] });
    assert.deepEqual(await readRun(runsRoot, runId), before);
    const launch = JSON.parse(await readFile(join(directory, "launch.json"), "utf8")) as Record<string, unknown>;
    const prompt = normalizeNewlines(await readFile(join(directory, "prompt.md"), "utf8"));
    assert.equal(launch.processStarted, false);
    assert.equal(launch.actorId, "reviewer-agent");
    assert.equal(launch.provider, "traex");
    assert.deepEqual((launch.args as string[]).slice(0, 4), ["--sandbox", "workspace-write", "--ask-for-approval", "never"]);
    assert.match(prompt, /# Memsphere progressive Artifact review/);
    // The Actor's role prompt is session-level launch material, not part of the first message.
    assert.match(String(launch.systemPrompt), /^Check the candidate independently\./);
    assert.match(String(launch.systemPrompt), /This task is review-only/);
    assert.doesNotMatch(prompt, /Check the candidate independently|This task is review-only/);
    assert.match(prompt, /within your role/);
    assert.match(prompt, /count as evidence/);
    assert.match(prompt, /- `asserts\[0\]`: Keep the review evidence traceable\./);
    assert.doesNotMatch(prompt, /The candidate must be concrete\./);
    assert.match(prompt, /MEMSPHERE_CLI/);
    assert.match(prompt, /run artifact show/);
    assert.ok(prompt.includes(`${formatCliLauncher("reviewer", cliShell())} continue report`));
    assert.doesNotMatch(prompt, /MEMSPHERE_REVIEW_ENDPOINT|MEMSPHERE_REVIEW_CAPABILITY|bridge\.sock/);
    assert.doesNotMatch(JSON.stringify(launch), /MEMSPHERE_REVIEW_ENDPOINT|MEMSPHERE_REVIEW_CAPABILITY|bridge\.sock/);
    await assert.rejects(
      tryRunArtifactReviewAgents({
        config: { ...config, debug: { agentReview: false, root: debugRoot } },
        run: before
      }),
      /requires debug\.agent_review=true/
    );
  });
});

async function withAgentReviewFixture(
  mode: "approve" | "no-submit",
  run: (fixture: { configPath: string; runsRoot: string; runId: string }) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "memsphere-agent-review-"));
  const previousHome = process.env.MEMSPHERE_HOME;
  try {
    const home = join(root, "home");
    const projectRoot = join(home, "projects", "review-fixture");
    const memoryRoot = join(projectRoot, "memory");
    const runsRoot = join(projectRoot, "runs");
    const configPath = join(projectRoot, "config.json");
    process.env.MEMSPHERE_HOME = home;
    await mkdir(join(memoryRoot, "procedures"), { recursive: true });
    await runGit(["init", "-b", "master"], { cwd: projectRoot });
    await writeFile(join(memoryRoot, "procedures", "agent-review.yaml"), withCurrentMemorySyntax(`!procedure
name: agent-review-fixture
asserts:
  - Keep the review evidence traceable.
flow:
  - !action
    action: Produce prior context.
    artifact: !artifact
      name: prior context
      format: markdown
  - !action
    action: Produce a reviewed Artifact.
    asserts:
      - The candidate must be concrete.
    suggests:
      - Prefer a concise candidate.
    artifact: !artifact
      name: reviewed result
      type: object
      format: json
      schema: !schema
        name: reviewed result contract
        type: object
        format: json
        fields:
          - !schema
            name: summary
            type: string
      review: [reviewer]
`));
    await writeFile(join(projectRoot, "project.json"), `${JSON.stringify({
      format_version: 1,
      name: "review-fixture",
      created_at: new Date().toISOString()
    }, null, 2)}\n`);
    await writeFile(join(home, "registry.json"), `${JSON.stringify({
      format_version: 1,
      projects: { "review-fixture": { root: projectRoot } },
      workspaces: {}
    }, null, 2)}\n`);
    await writeFile(join(home, "config.json"), `${JSON.stringify({
      language: "en",
      acp_providers: { traex: {} }
    }, null, 2)}\n`);
    await writeFile(configPath, `${JSON.stringify({
      store: { type: "embedded", repository_path: projectRoot, memory_path: "memory" },
      control_plane: {
        runner: {
          permissions: ["artifact.read", "artifact.submit", "decision.decide"]
        },
        actors: {
          "reviewer-agent": {
            kind: "agent",
            name: "Fake Reviewer",
            permissions: ["artifact.read", "decision.decide"],
            system_prompt: "Check the candidate independently.",
            agent: { provider: "traex" }
          }
        }
      }
    }, null, 2)}\n`);
    const config = await readConfig(configPath);
    const reviewer = config.controlPlane?.actors["reviewer-agent"];
    if (!reviewer || reviewer.kind !== "agent") throw new Error("missing reviewer fixture");
    reviewer.agent.command = process.execPath;
    reviewer.agent.args = [fakeReviewer, mode];
    reviewer.agent.startupTimeoutMs = 10_000;
    reviewer.agent.idleTimeoutMs = 10_000;
    reviewer.agent.maxRuntimeMs = null;
    const started = await startRun({
      name: "Test run",
      memoryRoot: config.memoryRoot,
      runsRoot: config.runsRoot,
      language: config.language,
      procedureName: "agent-review-fixture",
      controlPlane: config.controlPlane,
      reviewConfiguration: reviewConfiguration({
        procedure: "agent-review-fixture",
        flowIndexes: [2],
        slots: { reviewer: ["reviewer-agent"] }
      })
    });
    await reportRun({
      runsRoot: config.runsRoot,
      runId: started.id,
      artifact: { kind: "inline", value: "# Prior context\nRelevant background." }
    });
    await reportRun({
      runsRoot: config.runsRoot,
      runId: started.id,
      artifact: { kind: "inline", value: JSON.stringify({ summary: "Candidate" }) }
    });
    await run({ configPath, runsRoot, runId: started.id });
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
}

function normalizeNewlines(value: string): string {
  return value.replace(/\r\n/g, "\n");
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
      promptVersion: "artifact-review-v1", runtime: { permissionControl: "unrestricted" }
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

test("ACP Agent Reviewer records each model-selection failure on the formal Attempt without prompting", async () => {
  for (const [behavior, model, code, message, attempted] of [
    [undefined, "deepseek-v4-pro", "agent_provider_model_invalid", /did not expose a model option/, false],
    ["ok", "deepseek-v9", "agent_provider_model_invalid", /Available: volc-coding\/deepseek-v4-flash, volc-coding\/deepseek-v4-pro/, false],
    ["reject", "deepseek-v4-pro", "agent_provider_model_invalid", /rejected model volc-coding\/deepseek-v4-pro: .*unknown model option/, true],
    // The Provider's wording mentions an invalid model, yet the request failed
    // for another reason; it must not be filed as an unavailable model.
    ["internal", "deepseek-v4-pro", "agent_session_failed", /^agent_session_model_request_failed: setting model volc-coding\/deepseek-v4-pro failed: .*invalid model registry state/, true],
    // Other request failures keep the class of their own cause.
    ["auth", "deepseek-v4-pro", "agent_provider_auth_required", /^agent_session_model_request_failed: setting model volc-coding\/deepseek-v4-pro failed: Authentication required/, true]
  ] as const) {
    await withAgentReviewFixture("approve", async ({ configPath, runsRoot, runId }) => {
      const review = currentArtifactReview(await readRun(runsRoot, runId));
      assert(review);
      const round = review.rounds[0];
      const assignment = round.assignments[0];
      const log = join(dirname(configPath), "model.log");
      await runArtifactReviewAgentWorker({
        config: configPath,
        review: review.id,
        round: round.id,
        assignment: artifactReviewAssignmentId(assignment),
        nodeExecutable: process.execPath,
        cliEntrypoint: fakeCli,
        providerResolver: () => ({
          id: "deepseek",
          buildLaunch(input) {
            const launch = fakeAgentReviewProvider.buildLaunch(input);
            return {
              ...launch,
              env: { ...launch.env, FAKE_MODEL_LOG: log, ...(behavior ? { FAKE_MODEL_SET: behavior } : {}) },
              model,
              modelSelection: "session_config_option"
            };
          }
        })
      });
      const failed = currentArtifactReview(await readRun(runsRoot, runId))?.rounds[0].assignments[0];
      const label = `${behavior ?? "no model option"}/${model}`;
      assert.equal(failed?.status, "failed", label);
      assert.equal(failed?.attempts?.[0]?.failure?.code, code, label);
      assert.equal(failed?.attempts?.[0]?.failure?.stage, "session", label);
      assert.equal(failed?.attempts?.[0]?.failure?.category, "provider", label);
      assert.match(failed?.attempts?.[0]?.failure?.message ?? "", message, label);
      const events = (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
      assert.deepEqual(events, attempted ? [`set model=${JSON.stringify(["volc-coding", "deepseek-v4-pro"])}`] : [], label);
    });
  }
});

test("Agent Review try-run shows the DeepSeek Harness launch with the review storage it may write", async () => {
  await withAgentReviewFixture("approve", async ({ configPath, runsRoot, runId }) => {
    const config = await readConfig(configPath);
    const debugConfig = { ...config, debug: { agentReview: true, root: join(dirname(configPath), "debug") } };
    const run = await readRun(runsRoot, runId);
    const actor = run.controlPlane?.actors["reviewer-agent"];
    assert(actor?.kind === "agent");
    actor.agent = { ...actor.agent, provider: "deepseek", providerType: "deepseek", command: "dsh", args: ["--patch", resolve("/home/user/routes.yml")], env: {}, model: "deepseek-v4-pro" };
    const previousKey = process.env.DEEPSEEK_API_KEY;
    process.env.DEEPSEEK_API_KEY = "sk-try-run-secret";
    const [generated] = await tryRunArtifactReviewAgents({ config: debugConfig, run })
      .finally(() => { if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = previousKey; });
    assert(generated);
    const launch = JSON.parse(await readFile(generated.launchPath, "utf8")) as Record<string, any>;
    assert.equal(launch.processStarted, false);
    assert.equal(launch.provider, "deepseek");
    assert.equal(launch.command, "dsh");
    assert.deepEqual(launch.args.slice(0, 5), ["--profile", "acp", "--patch", resolve("/home/user/routes.yml"), "--patch"]);
    assert.match(launch.args[5], /deepseek-reviewer\.patch\.yml$/);
    assert.equal(launch.model, "deepseek-v4-pro");
    assert.equal(launch.modelSelection, "session_config_option");
    assert.equal(launch.env.DEEPSEEK_API_KEY, "<redacted>");
    // Dispatch uses the same resolver; the roots are the review storage only,
    // never the Project root with its config, Memory and archives.
    const roots = JSON.parse(launch.env.MEMSPHERE_DSH_WRITABLE_ROOTS) as string[];
    assert.deepEqual(roots, await resolveReviewStorageDirectories(config));
    const projectRoot = await realpath(config.scopeRoot);
    // This fixture keeps no local context_control Store, so only the runs root
    // and the Project lock directory remain.
    assert.deepEqual(roots, [await realpath(runsRoot), join(projectRoot, ".runtime")]);
    assert.equal(currentArtifactReview(await readRun(runsRoot, runId))?.rounds[0].assignments[0].status, "queued");
  });
});

test("Agent Review try-run of an existing Provider does not resolve or touch review storage", async () => {
  await withAgentReviewFixture("approve", async ({ configPath, runsRoot, runId }) => {
    const config = await readConfig(configPath);
    // Any review-storage resolution would fail on this Project root.
    const debugConfig = { ...config, scopeRoot: join(dirname(configPath), "missing-project"), debug: { agentReview: true, root: join(dirname(configPath), "debug") } };
    const run = await readRun(runsRoot, runId);
    const actor = run.controlPlane?.actors["reviewer-agent"];
    assert(actor?.kind === "agent" && actor.agent.providerType !== "deepseek");
    const [generated] = await tryRunArtifactReviewAgents({ config: debugConfig, run });
    assert(generated);
    const launch = JSON.parse(await readFile(generated.launchPath, "utf8")) as Record<string, any>;
    assert.equal(launch.env.MEMSPHERE_DSH_WRITABLE_ROOTS, undefined);
    assert.equal(launch.modelSelection, undefined);
  });
});

test("ACP Agent Reviewer failure is visible and can be requeued explicitly", async () => {
  await withAgentReviewFixture("no-submit", async ({ configPath, runsRoot, runId }) => {
    const before = await readRun(runsRoot, runId);
    const review = currentArtifactReview(before);
    assert(review);
    const round = review.rounds[0];
    const assignment = round.assignments[0];

    await runArtifactReviewAgentWorker({
      config: configPath,
      review: review.id,
      round: round.id,
      assignment: artifactReviewAssignmentId(assignment),
      nodeExecutable: process.execPath,
      cliEntrypoint: fakeCli,
      providerResolver: resolveFakeProvider
    });

    const failedRun = await readRun(runsRoot, runId);
    const failedReview = currentArtifactReview(failedRun);
    assert(failedReview);
    const failed = failedReview.rounds[0].assignments[0];
    assert.equal(failed.status, "failed");
    assert.equal(failed.attempts?.[0]?.failure?.code, "agent_submission_missing");
    const rawRecords = (await readFile(agentActivityRawPath({
      runsRoot,
      runId,
      reviewId: review.id,
      roundId: round.id,
      assignmentId: artifactReviewAssignmentId(assignment),
      attemptId: failed.attempts?.[0]?.id ?? ""
    }), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { prompt?: { kind: string; text: string } });
    assert.deepEqual(
      rawRecords.filter((record) => record.prompt).map((record) => record.prompt?.kind),
      ["initial", "reminder"]
    );

    const retried = await retryArtifactReviewAgentAssignment({
      runsRoot,
      reviewId: failedReview.id,
      roundId: failedReview.currentRoundId,
      actorId: artifactReviewAssignmentId(failed)
    });
    assert.equal(retried.assignment.status, "queued");
    assert.equal(retried.assignment.attempts?.length, 2);
    assert.equal(retried.attempt.status, "queued");
  });
});

test("ACP Agent Reviewer preserves invalid Provider argument failures", async () => {
  await withAgentReviewFixture("approve", async ({ configPath, runsRoot, runId }) => {
    const before = await readRun(runsRoot, runId);
    const review = currentArtifactReview(before);
    assert(review);
    const round = review.rounds[0];
    const assignment = round.assignments[0];

    await runArtifactReviewAgentWorker({
      config: configPath,
      review: review.id,
      round: round.id,
      assignment: artifactReviewAssignmentId(assignment),
      nodeExecutable: process.execPath,
      cliEntrypoint: fakeCli,
      providerResolver: () => ({
        id: "qwen",
        buildLaunch(input) {
          const actor = structuredClone(input.actor);
          actor.agent.providerType = "qwen";
          actor.agent.command = "qwen";
          actor.agent.args = ["--acp"];
          return getAgentReviewProvider("qwen").buildLaunch({ ...input, actor });
        }
      })
    });

    const failedReview = currentArtifactReview(await readRun(runsRoot, runId));
    assert(failedReview);
    const failed = failedReview.rounds[0].assignments[0];
    assert.equal(failed.status, "failed");
    assert.equal(failed.attempts?.[0]?.failure?.code, "agent_provider_arguments_invalid");
    assert.equal(failed.attempts?.[0]?.failure?.category, "provider");
    assert.match(failed.attempts?.[0]?.failure?.message ?? "", /does not allow managed argument '--acp'/);
  });
});
