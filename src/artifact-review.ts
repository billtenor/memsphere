import type { ReviewNodes, reviewNodeProgress } from "./review-nodes.js";
import {
  authorizeArtifactOperation,
  type ArtifactControlPlane,
  type AuthorizationDecision
} from "./control-plane/index.js";
import type { PermissionId } from "./control-plane/catalog.js";

export const artifactReviewVoteValues = ["approve", "request_changes", "abstain"] as const;
export type ArtifactReviewVoteValue = (typeof artifactReviewVoteValues)[number];
export const artifactReviewSeverityValues = ["blocking", "risk", "suggestion"] as const;
export type ArtifactReviewSeverity = (typeof artifactReviewSeverityValues)[number];
export const artifactReviewDispositionValues = [
  "accepted-fixed",
  "accepted-followup",
  "rejected-out-of-scope",
  "rejected-not-blocking",
  "rejected-invalid"
] as const;
export type ArtifactReviewDispositionValue = (typeof artifactReviewDispositionValues)[number];
export type ArtifactReviewBinding = "decision" | "advisory";
export type ArtifactReviewStatus = "pending" | "awaiting_runner_vote" | "awaiting_revision" | "passed" | "cancelled";
export type ArtifactReviewRoundStatus = "pending" | "awaiting_runner_vote" | "passed" | "changes_requested" | "cancelled";

export type ArtifactReviewAnchor = {
  submissionId: string;
  target: string;
  location?: string;
  sourceHash: string;
  context?: string;
  /** Native graph material identity retained by the application projection. */
  targetRef?: { kind: "artifact" | "external"; id: string };
};

export type ArtifactReviewComment = {
  commentId?: string;
  id?: string;
  body: string;
  severity?: ArtifactReviewSeverity;
  anchor?: ArtifactReviewAnchor;
  createdAt: string;
  updatedAt: string;
};

export type ArtifactReviewDraft = {
  comments: ArtifactReviewComment[];
  vote?: ArtifactReviewVoteValue;
  updatedAt?: string;
};

export type ArtifactReviewSubmittedOpinion = {
  comments: ArtifactReviewComment[];
  vote: ArtifactReviewVoteValue;
  summary?: string;
  submittedAt: string;
  authorization: AuthorizationDecision;
  delegation?: {
    kind: "runner";
    runId: string;
    humanActorId: string;
    authorizationNote: string;
    authorization: AuthorizationDecision;
  };
};

export type ArtifactReviewAgentAttemptStatus = "queued" | "running" | "submitted" | "failed" | "cancelled";

export type ArtifactReviewAgentFailure = {
  stage: "spawn" | "initialize" | "auth" | "session" | "mode" | "cli" | "prompt" | "permission" | "timeout" | "protocol" | "process";
  code: string;
  message: string;
  category?: "environment" | "provider" | "reviewer" | "unknown";
};

export function artifactReviewFailureCategory(
  failure: ArtifactReviewAgentFailure
): NonNullable<ArtifactReviewAgentFailure["category"]> {
  if (failure.category) return failure.category;
  if (/listen EPERM|EACCES|ENOENT|timeout/i.test(failure.message)) return "environment";
  if (failure.stage === "spawn" || failure.stage === "initialize" || failure.stage === "protocol") return "provider";
  if (failure.stage === "cli" || failure.stage === "prompt" || failure.stage === "permission") return "reviewer";
  return "unknown";
}

export type ArtifactReviewCommentDisposition = {
  commentId: string;
  disposition: ArtifactReviewDispositionValue;
  note?: string;
  validationSummary?: string;
  updatedAt: string;
};

export type ArtifactReviewContextArtifact<TArtifact = unknown> = {
  artifactId?: string;
  stepId: string;
  artifact: TArtifact;
};

export type ArtifactReviewAgentAttempt = {
  id: string;
  sequence: number;
  status: ArtifactReviewAgentAttemptStatus;
  provider: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  workerPid?: number;
  cliReadyAt?: string;
  sessionId?: string;
  protocolVersion?: number;
  agentName?: string;
  agentVersion?: string;
  model?: string;
  stopReason?: string;
  failure?: ArtifactReviewAgentFailure;
  /** A running Attempt queued for its participant's continuous session, and the review holding that session. */
  waitingForSession?: { holder: { stepId: string; reviewHandle: string; roundId: string; stepName?: string; roundNumber?: number }; since: string };
};

export type ArtifactReviewAssignment = {
  nodeTree?: ReviewNodes["nodeTree"];
  nodeStates?: ReviewNodes["nodeStates"];
  id?: string;
  actorId: string;
  actorName: string;
  actorKind?: "human" | "agent";
  slotIds: string[];
  permissions: PermissionId[];
  binding: ArtifactReviewBinding;
  status: "draft" | "queued" | "running" | "submitted" | "failed" | "cancelled";
  draft: ArtifactReviewDraft;
  attempts?: ArtifactReviewAgentAttempt[];
  submitted?: ArtifactReviewSubmittedOpinion;
};

/**
 * Progress of a Runner self-check in a graph round whose Slot binds the Runner.
 * The self-check vote itself is the Runner decision vote in `votes`; this only
 * projects who is checking which Slots and how far the node judgments are.
 * `cancelled` is derived when the round reached a result before the Runner submitted.
 */
export type ArtifactReviewRunnerSelfCheck = {
  id: string;
  slotIds: string[];
  status: "running" | "submitted" | "cancelled";
  reviewProgress?: ReturnType<typeof reviewNodeProgress>;
  nodeTree?: ReviewNodes["nodeTree"];
  nodeStates?: ReviewNodes["nodeStates"];
};

export type ArtifactReviewVote = {
  id: string;
  subject: { kind: "runner" } | { kind: "actor"; actorId: string };
  binding: ArtifactReviewBinding;
  value: ArtifactReviewVoteValue;
  automatic: boolean;
  comment?: string;
  authorization: AuthorizationDecision;
  submittedAt: string;
};

export type ArtifactReviewRevisionSummary = {
  body: string;
  digest: string;
  createdAt: string;
  previousSubmissionId: string;
};

export type ArtifactReviewSubmission<TArtifact = unknown> = {
  id: string;
  digest: string;
  createdAt: string;
  artifact: TArtifact;
  contextArtifacts: ArtifactReviewContextArtifact<TArtifact>[];
  /** Transient graph evidence references, never a new persisted domain entity. */
  contextExternals?: Array<{ externalId: string; source: string; capturedAt: string }>;
  revisionSummary?: ArtifactReviewRevisionSummary;
};

export type ArtifactReviewRoundResult = {
  status: "passed" | "changes_requested";
  completedAt: string;
  submitted: number;
  total: number;
  decisionApprove: number;
  decisionTotal: number;
  advisoryTotal: number;
};

export type ArtifactReviewRound = {
  id: string;
  sequence: number;
  submissionId: string;
  status: ArtifactReviewRoundStatus;
  revision: number;
  createdAt: string;
  controlPlane?: ArtifactControlPlane;
  bindingSource?: {
    resolvedAt: string;
    slots: Record<string, {
      kind: "run-start" | "run-update";
      changeId?: string;
    }>;
  };
  assignments: ArtifactReviewAssignment[];
  reviewProgress?: ReturnType<typeof reviewNodeProgress>;
  runnerOpinion?: ArtifactReviewSubmittedOpinion;
  runnerSelfCheck?: ArtifactReviewRunnerSelfCheck;
  votes: ArtifactReviewVote[];
  commentDispositions?: ArtifactReviewCommentDisposition[];
  result?: ArtifactReviewRoundResult;
};

export function artifactReviewRoundControlPlane<TArtifact>(
  review: ArtifactReview<TArtifact>,
  round: ArtifactReviewRound
): ArtifactControlPlane {
  return round.controlPlane ?? review.controlPlane;
}

export type ArtifactReviewOutcome = {
  status: "passed";
  submissionId: string;
  roundId: string;
  completedAt: string;
};

export type ArtifactReview<TArtifact = unknown> = {
  id: string;
  stepId: string;
  artifactName: string;
  policyId: string;
  controlPlane: ArtifactControlPlane;
  status: ArtifactReviewStatus;
  currentRoundId: string;
  createdAt: string;
  updatedAt: string;
  submissions: ArtifactReviewSubmission<TArtifact>[];
  rounds: ArtifactReviewRound[];
  outcome?: ArtifactReviewOutcome;
};

export type ArtifactReviewRepeatedAdvisory = {
  severity: ArtifactReviewSeverity | "unspecified";
  body: string;
  count: number;
  rounds: number[];
};

export function repeatedArtifactReviewAdvisories<TArtifact>(
  review: ArtifactReview<TArtifact>
): ArtifactReviewRepeatedAdvisory[] {
  const groups = new Map<string, ArtifactReviewRepeatedAdvisory & { roundSet: Set<number> }>();
  for (const round of review.rounds) {
    for (const assignment of round.assignments) {
      if (assignment.binding !== "advisory") continue;
      for (const comment of assignment.submitted?.comments ?? []) {
        const body = comment.body.trim();
        const normalizedBody = body.replace(/\s+/g, " ").toLocaleLowerCase();
        if (!normalizedBody) continue;
        const severity = comment.severity ?? "unspecified";
        const key = `${severity}\u0000${normalizedBody}`;
        const group = groups.get(key) ?? {
          severity,
          body,
          count: 0,
          rounds: [],
          roundSet: new Set<number>()
        };
        group.count += 1;
        group.roundSet.add(round.sequence);
        groups.set(key, group);
      }
    }
  }
  return [...groups.values()]
    .filter((group) => group.count > 1)
    .map(({ roundSet, ...group }) => ({ ...group, rounds: [...roundSet].sort((left, right) => left - right) }))
    .sort((left, right) => right.count - left.count || left.body.localeCompare(right.body));
}

export function authorizeArtifactReviewActor(input: {
  controlPlane: ArtifactControlPlane;
  assignment: ArtifactReviewAssignment;
  permission: "artifact.read" | "decision.assess" | "decision.decide";
}): AuthorizationDecision {
  return authorizeArtifactOperation({
    controlPlane: input.controlPlane,
    subject: { kind: "actor", actorId: input.assignment.actorId },
    permission: input.permission
  });
}

/** Human participation is independent of the Agent execution/waiting line. */
export function artifactReviewAgentsSubmitted(round: ArtifactReviewRound): boolean {
  return round.assignments.every(a => a.actorKind !== "agent" || a.status === "submitted");
}

export function artifactReviewWaitReady(review: Pick<ArtifactReview<unknown>, "status">, round: ArtifactReviewRound): boolean {
  return review.status !== "pending" || artifactReviewAgentsSubmitted(round)
    || round.assignments.some(a => a.actorKind === "agent" && a.status === "failed");
}

export function evaluateArtifactReviewRound(round: ArtifactReviewRound, now: string): ArtifactReviewRoundResult | undefined {
  const submitted = round.assignments.filter((assignment) => assignment.status === "submitted");
  // Runner revisions can proceed without waiting for Human acceptance of a rejected candidate.
  const runnerRejected = artifactReviewAgentsSubmitted(round)
    && round.votes.some(v => v.subject.kind === "runner" && v.binding === "decision" && v.value === "request_changes");
  if (submitted.length !== round.assignments.length && !runnerRejected) return undefined;

  const decisionVotes = round.votes.filter((vote) => vote.binding === "decision");
  const advisoryVotes = round.votes.filter((vote) => vote.binding === "advisory");
  if (decisionVotes.length === 0) throw new Error("Artifact Review Round has no decision votes");
  const passed = decisionVotes.every((vote) => vote.value === "approve");
  return {
    status: passed ? "passed" : "changes_requested",
    completedAt: now,
    submitted: submitted.length,
    total: round.assignments.length,
    decisionApprove: decisionVotes.filter((vote) => vote.value === "approve").length,
    decisionTotal: decisionVotes.length,
    advisoryTotal: advisoryVotes.length
  };
}

export function artifactReviewAssignmentId(assignment: ArtifactReviewAssignment): string {
  return assignment.id ?? assignment.actorId;
}

