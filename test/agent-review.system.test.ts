import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { artifactReviewAssignmentId } from "../src/artifact-review.js";
import { readConfig } from "../src/config.js";
import { currentArtifactReview, readRun, reportRun, retryArtifactReviewAgentAssignment, startRun } from "../src/run/store.js";
import { runArtifactReviewAgentWorker } from "../src/acp/review-worker.js";
import { getAgentReviewProvider, type AgentReviewProvider } from "../src/acp/provider.js";
import { agentActivityRawPath } from "../src/acp/activity.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { reviewConfiguration } from "./helpers/review.js";
import { runGit } from "../src/git.js";

const testDirectory = fileURLToPath(new URL("./", import.meta.url));
const fakeReviewer = join(testDirectory, "fixtures", "fake-acp-reviewer.mjs");
const fakeCli = join(testDirectory, "fixtures", "fake-review-cli.mjs");

/** Keep fake launchers independent of the ACP Session running this test suite. */
function launcherEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("MEMSPHERE_")) delete env[name];
  return { ...env, ...overrides };
}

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
      promptVersion: "artifact-review-v1",
      model: actor.agent.model
    };
  }
};

function resolveFakeProvider(provider: string | undefined): AgentReviewProvider {
  assert.equal(provider, "traex");
  return fakeAgentReviewProvider;
}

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
