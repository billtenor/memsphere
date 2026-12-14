/** Run application types shared by graph and free exploration Run projections.
 * Graph and exploration Runs are model-backed; these DTOs are transient application views and are never persisted.
 */
import type {
  ArtifactReview,
  ArtifactReviewAgentAnchorInput,
  ArtifactReviewAgentFailure,
  ArtifactReviewDispositionValue,
  ArtifactReviewAgentAttempt,
  ArtifactReviewAnchor,
  ArtifactReviewAssignment,
  ArtifactReviewRound,
  ArtifactReviewVoteValue
} from "../artifact-review.js";
import { artifactReviewRoundControlPlane, authorizeArtifactReviewActor, artifactReviewSeverityValues } from "../artifact-review.js";
import type { ArtifactReportSource, ArtifactValidationResult } from "../artifact-validation.js";
import type { AuthorizationDecision, ControlPlaneSnapshot, RunReviewConfiguration } from "../control-plane/index.js";
import type { ModelArtifactCandidateTarget, ModelArtifactReceipt, ModelArtifactTarget } from "../project/model-artifact.js";
import type { AppOwnership } from "../app/ownership.js";
import type { MemorySyntaxVersion } from "../memory/syntax.js";
import type { EffectiveRuleTree } from "../memory/rules.js";
import type { PromptLocale } from "../prompts/locale.js";
import type { ArtifactFormatSpec, StepActor } from "../memory/ast.js";
import type { RunProcedureTemplate, RunReviewPreflight, RunSchemaContract, RunSchemaNode, RunStep, SchemaConstraintSource, SchemaStepContext } from "../procedure-steps/types.js";
export { registerArtifactValidator } from "../context_control/schema-steps.js";
export { RunReviewConfigurationRequired } from "../control-plane/review-preflight.js";
export type { ArtifactFormatSpec, ArtifactReportSource, StepActor };
export type { RunProcedureTemplate, RunReviewPreflight, RunSchemaContract, RunSchemaNode, RunStep, SchemaConstraintSource, SchemaStepContext };

export class ArtifactAuthorizationFailure extends Error {
  constructor(
    readonly decision: AuthorizationDecision,
    readonly guidance: string[]
  ) {
    super([
      `Artifact authorization denied: ${decision.permission} for ${decision.artifactScope}`,
      ...guidance
    ].join("\n"));
    this.name = "ArtifactAuthorizationFailure";
  }
}

export type RunStatus = "running" | "done" | "abandoned";
export type FrameType = "procedure" | "schema";

export type RunAbandonment = {
  abandonedAt: string;
  reason?: string;
  initiator: {
    kind: "human";
    actorId?: string;
    name?: string;
    source: "cli" | "view";
  };
  current?: {
    frame: FrameType;
    memoryName: string;
    stepId: string;
  };
};



export type SchemaDraftState = {
  stepId: string;
  schemaName: string;
  status: "writing" | "awaiting_finalization" | "submitted" | "accepted";
  path: string;
  fileName: string;
  contentType: "text/markdown";
  completed: number;
  total: number;
  pendingRepeatControls?: number;
  assembledDigest?: string;
  submittedDigest?: string;
  validation?: ArtifactValidationResult;
  acceptedArtifactPath?: string;
  updatedAt: string;
};

export type RunFrame = {
  type: FrameType;
  memoryName: string;
  asserts?: string[];
  /** Frozen authority; asserts is derived from this tree. */
  assertTree?: EffectiveRuleTree;
  steps: RunStep[];
  index: number;
  returnTo?: string;
  sourceStepId?: string;
  eventStartIndex?: number;
};




export type RunEvent = {
  at: string;
  frame: FrameType;
  stepId: string;
  artifact: {
    business?: { destination: import("../context_control/business-artifact.js").BusinessDestination; value: unknown };
    modelData?: ModelArtifactReceipt;
    modelTarget?: ModelArtifactCandidateTarget;
    name: string;
    type: string;
    format: ArtifactFormatSpec;
    fields?: Record<string, unknown>;
    schema?: RunSchemaContract;
    validation?: ArtifactValidationResult;
    final?: boolean;
    storage?: "inline" | "file";
    value?: unknown;
    path?: string;
    fileName?: string;
    contentType?: string;
    authorization?: AuthorizationDecision;
  };
};


export type RunSlotBindingValue =
  | { actorIds: string[] }
  | { skip: true };

export type RunBindingChange = {
  id: string;
  changedAt: string;
  subject: "runner";
  slot: string;
  before: RunSlotBindingValue;
  after: RunSlotBindingValue;
  affectedReviewScopes: string[];
  preservedReviewIds: string[];
  affectedReviews?: Array<{
    reviewId: string;
    artifactScope: string;
    effectiveFromRoundSequence: number;
    preservedRoundIds: string[];
  }>;
};

export type RunState = {
  /** Transient application projection for a model-backed Run; never persisted by the flow writer. */
  frozenMemoryRunId?: string;
  modelProjectRoot?: string;
  modelTargets?: Record<string, ModelArtifactTarget>;
  contractVersion: 1 | 2 | 3;
  language?: PromptLocale;
  readOnly?: boolean;
  memorySyntax?: MemorySyntaxVersion;
  id: string;
  name?: string;
  status: RunStatus;
  procedureName: string;
  asserts?: string[];
  /** Frozen authority; asserts is derived from this tree. */
  assertTree?: EffectiveRuleTree;
  memoryRoot: string;
  memoryProjects?: {
    primary: { name: string; revision: string };
    mounted: Array<{ name: string; revision: string }>;
  };
  memorySource?: {
    kind: "changeset";
    project: string;
    changeId: string;
    checkpointDigest: string;
    baseRevision: string;
  };
  appSources?: Array<{ reference: string; id: string; version: string; assetKey: string; packageDigest: string }>;
  memorySnapshot?: {
    path: "memory";
    appOwnership?: AppOwnership;
    files?: string[];
  };
  createdAt: string;
  updatedAt: string;
  abandonment?: RunAbandonment;
  plan?: RunStep[];
  stack: RunFrame[];
  events: RunEvent[];
  controlPlane?: ControlPlaneSnapshot;
  reviewConfiguration?: RunReviewConfiguration;
  procedureSnapshots?: Record<string, RunProcedureTemplate>;
  artifactReviews?: ArtifactReview<RunEvent["artifact"]>[];
  bindingChanges?: RunBindingChange[];
  schemaDrafts?: Record<string, SchemaDraftState>;
};

export type RunListSummary = {
  id: string;
  name?: string;
  status: RunStatus;
  procedureName: string;
  createdAt: string;
  updatedAt: string;
  readOnly: boolean;
  eventCount: number;
  reviewProgress?: {
    id: string;
    status: string;
    currentRoundId: string;
    updatedAt: string;
    submitted: number;
    total: number;
  };
};

export type RunBindingSnapshot = {
  runId: string;
  status: RunStatus;
  readOnly: boolean;
  actors: Array<{
    id: string;
    name: string;
    kind: "human" | "agent";
    permissions: string[];
  }>;
  slots: Array<{
    key: string;
    binding: RunSlotBindingValue;
    reviewScopes: string[];
    reviewIds: string[];
    activeReviews?: Array<{
      reviewId: string;
      artifactScope: string;
      currentRoundId: string;
      currentRoundSequence: number;
      currentBinding: RunSlotBindingValue;
      nextBinding: RunSlotBindingValue;
      effectiveFromRoundSequence: number;
    }>;
  }>;
  changes: RunBindingChange[];
};

export type ArtifactReviewDraftInput = {
  vote?: ArtifactReviewVoteValue;
  comments: Array<{
    id?: string;
    commentId?: string;
    body: string;
    severity?: (typeof artifactReviewSeverityValues)[number];
    anchor?: ArtifactReviewAnchor;
  }>;
};

export type ArtifactReviewContext = {
  run: RunState;
  review: ArtifactReview<RunEvent["artifact"]>;
  round: ArtifactReviewRound;
  assignment: ArtifactReviewAssignment;
};

export type ArtifactReviewAgentContext = ArtifactReviewContext & {
  attempt: ArtifactReviewAgentAttempt;
};

export function currentArtifactReview(run: RunState): ArtifactReview<RunEvent["artifact"]> | undefined {
  return run.artifactReviews?.find((review) => (
    review.status !== "passed" && review.status !== "cancelled" && currentStep(run)?.id === review.stepId
  ));
}

export function artifactReviewForActor(input: {
  run: RunState;
  review: ArtifactReview<RunEvent["artifact"]>;
  roundId: string;
  actorId: string;
}): ArtifactReviewContext {
  const { run, review } = input;
  const round = review.rounds.find((candidate) => candidate.id === input.roundId);
  if (!round) throw new Error(`Artifact Review Round not found: ${input.roundId}`);
  const assignment = round.assignments.find((candidate) => candidate.actorId === input.actorId);
  if (!assignment) throw new Error(`Actor is not assigned to Artifact Review Round: ${input.actorId}`);
  const authorization = authorizeArtifactReviewActor({
    controlPlane: artifactReviewRoundControlPlane(review, round),
    assignment,
    permission: "artifact.read"
  });
  if (!authorization.allowed) throw new ArtifactAuthorizationFailure(authorization, []);
  return { run, review, round, assignment };
}

export class ArtifactReviewConflictError extends Error {
  constructor(readonly roundId: string, readonly actualRevision: number) {
    super(`Artifact Review Round revision conflict: ${roundId}; current revision is ${actualRevision}`);
    this.name = "ArtifactReviewConflictError";
  }
}

export class ArtifactReviewSubmissionConflictError extends Error {
  readonly code = "artifact_review_submission_conflict";

  constructor(readonly assignmentId: string, detail: string) {
    super(`Artifact Review submission conflict for ${assignmentId}: ${detail}`);
    this.name = "ArtifactReviewSubmissionConflictError";
  }
}

export function currentStep(run: RunState): RunStep | undefined {
  if (run.status !== "running") return undefined;
  const frame = currentFrame(run);
  return frame ? frame.steps[frame.index] : undefined;
}

export function currentFrame(run: RunState): RunFrame | undefined {
  return run.stack.at(-1);
}

export function activeProcedureAssertTrees(run: RunState): EffectiveRuleTree[] {
  const trees = [
    run.assertTree,
    ...run.stack
      .filter((frame) => frame.type === "procedure")
      .map((frame) => frame.assertTree)
  ].filter((tree): tree is EffectiveRuleTree => Boolean(tree));
  const seen = new Set<string>();
  return trees.filter((tree) => {
    const key = JSON.stringify(tree);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Render a frozen rule tree without exposing internal rule ids or YAML paths.
 * Each returned string is one Markdown list block; references and sections stay
 * nested so their names continue to carry emphasis in prompts.
 */
export function renderEffectiveRuleTree(
  tree: EffectiveRuleTree | undefined,
  locale: PromptLocale = "en"
): string[] {
  if (!tree) return [];
  const sourceLabel = locale === "zh-CN" ? "来自" : "From";
  const sectionLabel = locale === "zh-CN" ? "章节" : "Section";
  const contextLabel = locale === "zh-CN" ? "上下文" : "Context";
  const rulesLabel = locale === "zh-CN" ? "规则" : "Rules";
  const indent = (blocks: string[]): string => blocks
    .map((block) => block.split("\n").map((line) => `  ${line}`).join("\n"))
    .join("\n");
  const renderParts = (
    entries: EffectiveRuleTree["entries"],
    sections: EffectiveRuleTree["sections"]
  ): string[] => {
    const blocks = entries.map((entry) => {
      if (entry.kind === "rule") return entry.text;
      const nested = renderParts(entry.entries, entry.sections);
      return nested.length
        ? `${sourceLabel} ${entry.target}\n${indent(nested.map((value) => `- ${value}`))}`
        : `${sourceLabel} ${entry.target}`;
    });
    for (const section of sections) {
      const nested = renderParts(section.entries, section.sections);
      const groups: string[] = [];
      if (section.defines.length) {
        groups.push(`${contextLabel}:\n${indent(section.defines.map((value) => `- ${value}`))}`);
      }
      if (nested.length) {
        groups.push(`${rulesLabel}:\n${indent(nested.map((value) => `- ${value}`))}`);
      }
      blocks.push(groups.length
        ? `${sectionLabel} ${section.name}\n${indent(groups)}`
        : `${sectionLabel} ${section.name}`);
    }
    return blocks;
  };
  return renderParts(tree.entries, tree.sections);
}

/** Inputs of the Review application protocol; graph and exploration Reviews implement them. */
export type AppendArtifactReviewAgentCommentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  attemptId: string;
  body: string;
  severity: (typeof artifactReviewSeverityValues)[number];
  anchor?: ArtifactReviewAgentAnchorInput;
};

export type ClaimArtifactReviewAgentAssignmentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  workerPid: number;
};

export type FailArtifactReviewAgentAssignmentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  attemptId: string;
  failure: ArtifactReviewAgentFailure;
  stopReason?: string;
};

export type FindArtifactReviewInput = {
  runsRoot: string;
  reviewId: string;
};

export type MarkArtifactReviewAgentCliReadyInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  attemptId: string;
  protocolVersion?: number;
  sessionId?: string;
  agentName?: string;
  agentVersion?: string;
};

export type ReadArtifactReviewForActorInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
};

export type ReadArtifactReviewForRunnerInput = {
  runsRoot: string;
  reviewId: string;
};

export type RecordArtifactReviewAgentSessionInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  attemptId: string;
  protocolVersion: number;
  sessionId: string;
  agentName?: string;
  agentVersion?: string;
};

export type RecordArtifactReviewAgentStopInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  attemptId: string;
  stopReason: string;
};

export type ResolveArtifactReviewCommentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  commentId: string;
  disposition: ArtifactReviewDispositionValue;
  note?: string;
  validationSummary?: string;
};

export type RetryArtifactReviewAgentAssignmentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
};

export type SubmitArtifactReviewAgentAssignmentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  attemptId: string;
  vote: ArtifactReviewVoteValue;
  summary?: string;
};

export type SubmitArtifactReviewAssignmentInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  expectedRevision: number;
};

export type SubmitArtifactReviewHumanAssignmentForRunnerInput = {
  runsRoot: string;
  runId: string;
  reviewId: string;
  roundId: string;
  assignmentId: string;
  vote: ArtifactReviewVoteValue;
  comments: ArtifactReviewDraftInput["comments"];
  summary?: string;
  authorizationNote: string;
};

export type SubmitArtifactReviewRunnerVoteInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  vote: "approve" | "request_changes";
  comment?: string;
};

export type UpdateArtifactReviewDraftInput = {
  runsRoot: string;
  reviewId: string;
  roundId: string;
  actorId: string;
  expectedRevision: number;
  draft: ArtifactReviewDraftInput;
};

export type WaitForArtifactReviewInput = {
  runsRoot: string;
  reviewId: string;
  pollIntervalMs?: number;
  signal?: AbortSignal;
};

export function normalizeRunName(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("run name is required");
  }
  const name = value.trim();
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(name)) {
    throw new Error("run name must not contain control characters");
  }
  return name;
}
