import type { BusinessDestination, BusinessReceipt, BusinessTarget } from "./business-artifact.js";
import type { ReviewNodes } from "../review-nodes.js";
import type { GraphArtifactSpec, GraphProcedureMemory } from "../memory/ast.js";
import type { ContextContinuity, ControlPlaneActor, DecisionPolicyDefinitionSnapshot, PermissionId, RunReviewConfiguration, SessionContinuity } from "../control-plane/index.js";
import type { EffectiveRuleTree } from "../memory/rules.js";
import type { AppOwnership } from "../app/ownership.js";

export type Ref = { kind: "artifact" | "external"; id: string };
export type Content = { model: { definedBy: string; definition: string }; payload: { contentType: string; content: string } };
export type ContentRef = { storeId: string; dataId: string; sha256: string };
export type Body = { content?: Content; contentRef?: ContentRef };
export type Run = {
  id: string; name: string; status: "running" | "done" | "abandoned"; createdAt: string; language: "zh-CN" | "en";
  outputOverrides?: { addedArtifactIds: string[]; removedArtifactIds: string[] }; endedAt?: string; archived?: boolean;
  abandonment?: { source: "cli" | "view"; reason?: string };
  businessTargets?: Record<string, BusinessTarget>;
  schemaContracts?: Record<string, import("./schema-contract.js").FrozenSchemaContract>;
  memoryRef?: string;
  memorySnapshot?: { memories: Record<string, { memoryRef: string; payload: { contentType: string; content: string }; app?: AppOwnership[string] }> };
  memorySource?: { kind: "changeset"; project: string; changeId: string; checkpointDigest: string; baseRevision: string };
  permissionConfig?: {
    revision: string; permissionDescriptions: Record<string, { id: string; description: string }>;
    decisionPolicies: Record<string, Omit<DecisionPolicyDefinitionSnapshot, "version">>;
    runner: { permissions: PermissionId[] }; actors: Record<string, ControlPlaneActor>;
  };
  reviewConfig?: {
    reviewPolicies: RunReviewConfiguration["reviews"]; reviewBindings: RunReviewConfiguration["slots"];
    /** Context continuity each Agent participant uses from the next round on; frozen at start, adjustable while running. Absent means `round`. */
    participants?: Record<string, { contextContinuity: ContextContinuity }>;
  };
  frames?: Array<{ id: string; type: "graph"; graphFrame: GraphFrame }>;
  /** Free-form caller tags; Memsphere does not interpret them. */
  tags?: string[];
  origin?: RunOrigin;
};
export type RunOrigin = {
  snapshot?: {
    sourceProject: string; sourceStoreSet: string; sourceRunId: string; sourceStores: Record<string, string>;
    /** The requested cut list (JSON, sorted by Artifact ID) and the snapshot mode. */
    at: string; mode: "full" | "direct";
    claimExternalId: string; claimDigest: string; requestDigest: string;
  };
};
export type StepResult = { mode: "produce"; id: string } | { mode: "collect"; items: Record<string, string[]> };
export type StepReviewConfiguration = {
  asserts?: string[]; suggests?: string[]; reviewer?: string;
  inheritedFrom?: { stepId: string; artifactId: string };
  edited?: Array<"asserts" | "suggests" | "reviewer">;
};
export type Step = {
  id: string; runId: string; createdAt: string; status: "pending" | "running" | "awaiting_review" | "done" | "failed" | "cancelled";
  startedAt?: string; endedAt?: string; completionSequence?: number;
  source?: { memoryRef: string; actionId: string };
  inputs?: Record<string, Ref[]>; artifact?: StepResult;
  reviewRounds?: ReviewRound[];
  validation?: { draftRevision?: string; sha256?: string; artifactId?: string; checkedAt: string; status: "passed" | "failed"; issues: Array<{ message: string; path?: string }> };
  businessReceipt?: BusinessReceipt & { artifactId: string };
  frames?: Array<{ id: string; type: "submission"; submissionFrame: SubmissionFrame }>;
  writing?: { draftId: string; baseSubmittedArtifactId?: string };
  reviewConfiguration?: StepReviewConfiguration;
  reads?: Record<string, { readAt: string }>;
};
export type Artifact = Body & { business?: { destination: BusinessDestination; valueJson: string; sha256: string }; writing?: import("./schema-writing.js").SchemaWriting; schemaContract?: import("./schema-contract.js").FrozenSchemaContract; initialStepReviewConfiguration?: StepReviewConfiguration; id: string; stepId: string; name: string; status: "draft" | "submitted"; tags: string[]; dependencies: Ref[]; revisedFrom?: string; revisedSummary?: string };
export type External = Body & { id: string; runId: string; source: string; capturedAt: string };
export type ReviewComment = { commentId?: string; id?: string; body: string; createdAt: string; severity?: "blocking" | "risk" | "suggestion"; anchor?: { targetRef?: Ref; location: string; context?: string } };
/** New writes have one canonical identity; ReviewComment also reads historical id records. */
export type NewReviewComment = Omit<ReviewComment, "id" | "commentId"> & { commentId: string; id?: never };
export type Review = {
  exploration?: {
    runId: string; stepId: string; fingerprint: string;
    configuration: Pick<StepReviewConfiguration, "asserts" | "suggests" | "reviewer">;
    materials: Array<Ref & { sha256: string; contentType: string }>;
    permissions: NonNullable<Run["permissionConfig"]>;
  };
  nodeTree?: ReviewNodes["nodeTree"];
  nodeStates?: ReviewNodes["nodeStates"];
  id: string; roundId?: string; artifactId: string;
  reviewer: { role: "reviewer" | "runner"; source?: "human" | "agent"; actorId?: string };
  status: "pending" | "running" | "submitted" | "cancelled";
  comments: ReviewComment[]; vote?: { value: "approve" | "request_changes" | "abstain"; summary?: string; delegationNote?: string };
  attempts?: ReviewAttempt[]; createdAt: string; startedAt?: string; endedAt?: string;
};
export type ReviewAttempt = {
  id: string; createdAt: string; startedAt?: string; workerPid?: number; cliReadyAt?: string; promptVersion?: string;
  workerIdentity?: { pid: number; started: string; group: number };
  workerMembers?: Array<{ pid: number; started: string; group: number }>;
  /** `continuity` is the continuous mode this Attempt runs in; absent means `round`. */
  session?: { provider?: string; id?: string; protocolVersion?: number; agentName?: string; agentVersion?: string; model?: string; continuity?: SessionContinuity };
  /** The Attempt waits for its continuous session, which another review currently holds. */
  /** `stepName` and `roundNumber` name the holding review as the Run shows it; they are captured when the wait is saved. */
  sessionWait?: { since: string; holder: { stepId: string; roundId: string; stepName?: string; roundNumber?: number } };
  completion?: { at: string; kind: "completed" | "failed" | "cancelled"; stopReason?: string; failure?: { stage: string; code: string; message: string; category?: string } };
};
export type ReviewRound = {
  id: string; artifactId: string; createdAt: string;
  reviewConfig: {
    policy: Omit<DecisionPolicyDefinitionSnapshot, "version">;
    bindings: Record<string, { actorIds: string[]; skipped?: boolean }>;
    /** `contextContinuity` is frozen when the round opens; absent means `round`. */
    reviewers: Record<string, { id: string; kind: "human" | "agent"; name: string; permissions: PermissionId[]; contextContinuity?: SessionContinuity }>;
    runner: { permissions: PermissionId[] };
  };
  resolutionSummary?: string;
  resolutions?: Array<{ reviewId: string; commentId: string; value: import("../artifact-review.js").ArtifactReviewDispositionValue; note: string; validationSummary?: string; updatedAt: string }>;
};
export type Arrival = ({ kind: "artifact"; id: string } | { kind: "collect"; items: Record<string, string[]> }) & { stepId?: string } | { kind: "start" };
export type GraphTrigger = { id: string; actionId: string; dependencyIndex: number; stepId?: string; inputs?: Record<string, Ref[]>; arrivals?: Record<string, Arrival>; collection?: { items: Record<string, string[]>; triggerIds: string[] } };
export type GraphJoin = { actionId: string; dependencyIndex: number; arrivals: Record<string, Arrival> };
export type GraphRewind = { id: string; createdAt: string; reason: string; targetStepId: string; replacementStepId: string; affectedStepIds: string[]; affectedTriggerIds: string[] };
export type DeferredCollect = { rewindId: string; triggerId: string; actionId: string; dependencyIndex: number; arrivals: Record<string, Arrival>; memberStepIds: string[]; memberSourceStepIds: string[]; waits: Array<{ rootStepId: string; waitActionIds: string[] }> };
export type RewindWorker = { reviewId: string; attemptId: string; pid: number; identity?: { pid: number; started: string; group: number }; members?: Array<{ pid: number; started: string; group: number }> };
export type GraphFrame = {
  memoryRef: string; triggers: GraphTrigger[]; pendingSteps: Step[]; joins: GraphJoin[];
  processedStepIds: string[]; nextCompletionSequence: number;
  rewinds?: GraphRewind[]; pendingRewind?: { id: string; workers: RewindWorker[] }; deferredCollects?: DeferredCollect[];
};
export type SubmissionFrame = { businessAttempt?: { state: "attempted" | "uncertain" | "failed"; message?: string }; businessReceipt?: BusinessReceipt; draft?: { id: string; token: string }; artifact: Artifact; nextStatus: "awaiting_review" | "done"; round?: ReviewRound; completionSequence?: number; endedAt?: string };
export type GraphContract = { procedure: GraphProcedureMemory; artifactSpecs: Record<string, GraphArtifactSpec>; rules: Record<string, { asserts: EffectiveRuleTree; suggests: EffectiveRuleTree }> };
export type Snapshot = { artifactRevisions?: Record<string, string>; run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[]; completeIds: string[]; historicalCompleteIds?: string[]; outputArtifactIds: string[] };
export type ReportInput = Body & { target?: string; name?: string; revisedFrom?: string; revisedSummary?: string; tags?: string[]; dependencies?: Ref[]; dependsOn?: string[] };
export const textContent = (content: string, contentType = "text/plain"): Content => ({ model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType, content } });
