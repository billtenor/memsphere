import assert from "node:assert/strict";
import test from "node:test";
import {
  evaluateArtifactReviewRound,
  repeatedArtifactReviewAdvisories,
  type ArtifactReview,
  type ArtifactReviewRound
} from "../src/artifact-review.js";
import {
  createControlPlaneSnapshot,
  parseControlPlaneConfig,
  resolveArtifactControlPlane,
} from "../src/control-plane/index.js";
import { parseRunnerDelegatedComments } from "../src/commands/run.js";
import { publicCommandError } from "../src/commands/cli-errors.js";

function fixture(input?: { runnerDecides?: boolean; humanDecides?: boolean }) {
  const config = parseControlPlaneConfig({
    runner: {
      permissions: ["artifact.read", "artifact.submit", ...(input?.runnerDecides === false ? [] : ["decision.decide"] as const)]
    },
    actors: {
      alice: {
        kind: "human",
        name: "Alice",
        permissions: ["artifact.read", "decision.assess", ...(input?.humanDecides === false ? [] : ["decision.decide"] as const)]
      },
      bot: {
        kind: "agent",
        name: "Bot",
        permissions: ["artifact.read", "decision.assess"],
        agent: { provider: "traex" }
      }
    }
  });
  const snapshot = createControlPlaneSnapshot(config);
  const controlPlane = resolveArtifactControlPlane({
    snapshot,
    slotBindings: {
      "fixture::reader": { actorIds: ["alice", "bot"], source: "run:fixture::reader" },
      "fixture::reviewer": { actorIds: ["alice", "bot"], source: "run:fixture::reviewer" }
    },
    artifactScope: "fixture#flow[1]",
    policyId: "artifact_acceptance.unanimous"
  });
  return { snapshot, controlPlane };
}

test("unanimous waits for all Humans and ignores advisory rejection", () => {
  const round: ArtifactReviewRound = {
    id: "round-1",
    sequence: 1,
    submissionId: "submission-1",
    status: "pending",
    revision: 1,
    createdAt: "2026-07-21T00:00:00.000Z",
    assignments: [{
      actorId: "advisor",
      actorName: "Advisor",
      slotIds: ["advisor"],
      permissions: ["artifact.read", "decision.assess"],
      binding: "advisory",
      status: "submitted",
      draft: { comments: [] },
      submitted: {
        comments: [],
        vote: "request_changes",
        submittedAt: "2026-07-21T00:01:00.000Z",
        authorization: {} as never
      }
    }],
    votes: [{
      id: "vote-runner",
      subject: { kind: "runner" },
      binding: "decision",
      value: "approve",
      automatic: true,
      authorization: {} as never,
      submittedAt: "2026-07-21T00:00:00.000Z"
    }, {
      id: "vote-advisor",
      subject: { kind: "actor", actorId: "advisor" },
      binding: "advisory",
      value: "request_changes",
      automatic: false,
      authorization: {} as never,
      submittedAt: "2026-07-21T00:01:00.000Z"
    }]
  };
  assert.equal(evaluateArtifactReviewRound(round, "2026-07-21T00:02:00.000Z")?.status, "passed");

  round.assignments.push({
    actorId: "decider",
    actorName: "Decider",
    slotIds: ["decider"],
    permissions: ["artifact.read", "decision.decide"],
    binding: "decision",
    status: "draft",
    draft: { comments: [], vote: "approve" }
  });
  assert.equal(evaluateArtifactReviewRound(round, "2026-07-21T00:03:00.000Z"), undefined);
});

test("unanimous fails when a Human decider requests changes", () => {
  const round: ArtifactReviewRound = {
    id: "round-1",
    sequence: 1,
    submissionId: "submission-1",
    status: "pending",
    revision: 1,
    createdAt: "2026-07-21T00:00:00.000Z",
    assignments: [],
    votes: [{
      id: "vote-runner",
      subject: { kind: "runner" },
      binding: "decision",
      value: "approve",
      automatic: true,
      authorization: {} as never,
      submittedAt: "2026-07-21T00:00:00.000Z"
    }, {
      id: "vote-human",
      subject: { kind: "actor", actorId: "human" },
      binding: "decision",
      value: "request_changes",
      automatic: false,
      authorization: {} as never,
      submittedAt: "2026-07-21T00:01:00.000Z"
    }]
  };
  assert.equal(evaluateArtifactReviewRound(round, "2026-07-21T00:02:00.000Z")?.status, "changes_requested");
});

test("repeated advisory comments aggregate across review rounds", () => {
  const advisory = (sequence: number): ArtifactReviewRound => ({
    id: `round-${sequence}`,
    sequence,
    submissionId: `submission-${sequence}`,
    status: "changes_requested",
    revision: 1,
    createdAt: "2026-07-21T00:00:00.000Z",
    assignments: [{
      actorId: "advisor",
      actorName: "Advisor",
      slotIds: ["advisor"],
      permissions: ["artifact.read", "decision.assess"],
      binding: "advisory",
      status: "submitted",
      draft: { comments: [] },
      submitted: {
        comments: [{
          id: `comment-${sequence}`,
          body: sequence === 1 ? "Validate the retry path." : "  validate   the retry path. ",
          severity: "risk",
          createdAt: "2026-07-21T00:00:00.000Z",
          updatedAt: "2026-07-21T00:00:00.000Z"
        }],
        vote: "request_changes",
        submittedAt: "2026-07-21T00:00:00.000Z",
        authorization: {} as never
      }
    }],
    votes: []
  });
  const review = { rounds: [advisory(1), advisory(2)] } as ArtifactReview;
  assert.deepEqual(repeatedArtifactReviewAdvisories(review), [{
    severity: "risk",
    body: "Validate the retry path.",
    count: 2,
    rounds: [1, 2]
  }]);
});

test("Runner delegated comments file parser accepts only the strict public shape", () => {
  assert.deepEqual(parseRunnerDelegatedComments([{
    body: "Please update this section.",
    severity: "blocking",
    anchor: {
      submissionId: "submission-1",
      target: "markdown:h2:1",
      sourceHash: "sha256:abc",
      location: "section 1",
      context: "Current wording"
    }
  }]), [{
    body: "Please update this section.",
    severity: "blocking",
    anchor: {
      submissionId: "submission-1",
      target: "markdown:h2:1",
      sourceHash: "sha256:abc",
      location: "section 1",
      context: "Current wording"
    }
  }]);
  assert.deepEqual(parseRunnerDelegatedComments([]), []);
  assert.throws(() => parseRunnerDelegatedComments({}), /JSON array/);
  assert.throws(() => parseRunnerDelegatedComments([{ body: "ok", extra: true }]), /not allowed/);
  assert.throws(() => parseRunnerDelegatedComments([{ body: " " }]), /non-empty/);
  assert.throws(() => parseRunnerDelegatedComments([{ body: "ok", anchor: { target: "x" } }]), /submissionId/);
});

test("sync and async wait readiness ignores every Human assignment state", async () => {
  const { artifactReviewWaitReady } = await import("../src/artifact-review.js");
  const assignment = (actorId: string, actorKind: "human" | "agent") => ({ id: `assignment-${actorId}`, actorId, actorName: actorId, actorKind, slotIds: ["reviewer"], permissions: [], binding: actorKind === "human" ? "decider" : "advisory", status: "draft", draft: { comments: [] } }) as unknown as ArtifactReviewRound["assignments"][number];
  const assignments = [assignment("alice", "human"), assignment("bot", "agent")];
  const round: ArtifactReviewRound = { id: "independent-lines", sequence: 1, submissionId: "candidate", status: "pending", revision: 1, createdAt: "2026-10-30T00:00:00.000Z", assignments, votes: [] };
  const human = assignments.find(a => a.actorKind === "human")!, agent = assignments.find(a => a.actorKind === "agent")!;
  for (const humanStatus of ["draft", "submitted", "cancelled"] as const) {
    human.status = humanStatus;
    for (const agentStatus of ["queued", "running", "failed", "submitted"] as const) {
      agent.status = agentStatus;
      assert.equal(artifactReviewWaitReady({ status: "pending" }, round), ["failed", "submitted"].includes(agentStatus), `${humanStatus}/${agentStatus}`);
    }
  }
  round.assignments = [human];
  assert.equal(artifactReviewWaitReady({ status: "pending" }, round), true);
});

test("an invalid Runner delegated comments file is a caller error that names the field", () => {
  const rejected = (value: unknown) => {
    try { parseRunnerDelegatedComments(value); } catch (error) { return publicCommandError(error); }
    assert.fail("expected the comments file to be rejected");
  };
  assert.deepEqual(rejected([{ body: "ok", severity: "major" }]), { code: "INVALID_ARGUMENT", details: { diagnostics: [
    { code: "invalid_enum_value", path: ["comments", "0", "severity"], allowed: ["blocking", "risk", "suggestion"] }] } });
  // Structural mistakes keep their own diagnostic code; the contract is the public code and the field path.
  for (const [value, path] of [
    [{}, ["comments"]],
    [[{ body: "ok", extra: true }], ["comments", "0"]],
    [[{ body: " " }], ["comments", "0", "body"]],
    [[{ body: "ok", anchor: { target: "x" } }], ["comments", "0", "anchor", "submissionId"]]
  ] as const) {
    const error = rejected(value);
    assert.equal(error.code, "INVALID_ARGUMENT");
    assert.deepEqual(error.details?.diagnostics?.map(d => d.path), [path]);
  }
});
