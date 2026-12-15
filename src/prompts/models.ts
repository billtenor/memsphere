import type { DataReadPrompt } from "./data-read.js";
import type { PromptLocale } from "./locale.js";
import type { CliContinuePrompt, CliErrorPrompt, CliHelpPrompt, CliNotification, CliResultPrompt } from "./cli-output.js";

/** `unrestricted`: the Provider approves every operation; `permissionDenied`: the previous turn had a request denied. */
export type ReviewerPermissionPromptModel = { unrestricted: boolean; permissionDenied: boolean };
/** Next step of a CLI receipt: what kind of action it is and the commands to run. */
export type ReviewPromptAction = { kind: "command" | "choose" | "wait" | "human_confirmation"; commands: string[] };
export type ReviewPromptComment = {
  id?: string; body: string; severity?: string; rulePath?: string; result?: "not_satisfied" | "undetermined";
  /** The single comment explaining why the node does not apply. */
  reason: boolean; location?: string;
};
export type ReviewPromptRule = { rulePath: string; text: string; result?: "not_satisfied" | "undetermined" };
export type ReviewNodePromptNode = {
  id: string; name: string; path?: string; depth: number; open: boolean; current: boolean; needsReport: boolean;
  state: "pending" | "draft" | "reported" | "not_applicable"; incomplete: boolean; source?: string;
  defines: string[]; asserts: ReviewPromptRule[]; suggests: ReviewPromptRule[]; ruleCount: number; commentCount: number; comments: ReviewPromptComment[];
};
/** A review node view in reading order. Internal flags become node state; raw view JSON never reaches the text. */
export type ReviewNodePromptModel = {
  open: boolean; hasNode: boolean; progress?: { phase: string; processed: number; total: number };
  node?: ReviewNodePromptNode; nodes: ReviewNodePromptNode[]; hasIncomplete: boolean; tree: ReviewNodePromptNode[]; comments: ReviewPromptComment[];
  guidance?: string; vote?: { value: string; summary?: string }; summary?: string;
  saved?: { operation: string; nodeId?: string; commentId?: string; commentIds: string[]; keptRule?: { rulePath: string; result: string }; reasonMissing?: boolean };
  action?: ReviewPromptAction;
};
export type ReviewNodePromptId = "acp.review-v3.node" | "acp.review-v3.summary" | "acp.review-v3.edit-receipt" | "acp.review-v3.submit-receipt" | "acp.review-v3.list" | "acp.review-v3.results";
export type ReviewerArtifactPromptModel = {
  id?: string; name: string; format?: string; contentType?: string; fileName?: string; content?: string;
  business?: string; businessValue?: string;
};
/** run review assignment show: the reviewer's own binding, the fixed materials and how to read each. */
export type ReviewerAssignmentPromptModel = {
  materials: Array<{ kind: string; id: string; confirmation?: string; source?: string; via: string[]; artifactId?: string; readCommand?: string }>;
  memoryRunId?: string; progress?: { phase: string; processed: number; total: number };
  comments: ReviewPromptComment[]; vote?: string; summary?: string;
};
/** run artifact show without a selector: the candidate with its fixed premises and confirmations. */
export type ReviewerCandidatePromptModel = {
  candidate: ReviewerArtifactPromptModel; premiseCount: number;
  revision?: { body: string };
};
/** One selected Artifact or External: preview, binary location or export receipt. */
export type ReviewerFixedMaterialPromptModel = {
  kind: "artifact" | "external"; runId?: string; id?: string; contentType?: string; source?: string; via: string[];
  out?: string; content?: string; truncated: boolean; business?: string; businessValue?: string; businessTruncated?: boolean;
  action?: ReviewPromptAction;
};
/** One line of a rule tree in reading order; indent carries the nesting under references and sections. */
export type ReviewerRuleLine = { indent: string; kind: "rule" | "suggest" | "reference" | "section" | "define"; text: string };
/** run artifact contract show: the frozen contract of the selected Artifact, rules listed line by line. */
export type ReviewerContractPromptModel = {
  procedure?: string; procedureRules: ReviewerRuleLine[]; instruction: string; asserts: ReviewerRuleLine[]; suggests: ReviewerRuleLine[];
  notes: string[]; model?: { definedBy: string; reference?: string; definition?: string };
  artifact: { name: string; type?: string; format?: string; final: boolean; review?: string; target?: string };
  artifactRules: ReviewerRuleLine[]; schema?: string;
};
/** Session-level Reviewer instructions: the Actor's role prompts and the fixed review boundaries. */
/** `continuous`: a new continuous session, whose directory is kept for the session's later reviews. */
export type ReviewerSystemPromptModel = { rolePrompts: string[]; unrestricted: boolean; continuous?: boolean };
/** 5a: a resumed session enters a later round of a review it saw before. */
export type ReviewerFollowUpRoundPromptModel = {
  round: { sequence: number; version: number };
  subject: { name: string; format: string; readCommand: string; contractCommand: string };
  revision?: string;
  previous: {
    sequence: number;
    vote?: string; summary?: string;
    /** Display names of the participants who requested changes; never their comments. */
    requestChanges: string[];
    runnerDecision?: string;
    /** Up to the listing limit every comment is listed; above it only counts and the read command. */
    comments: { total: number; listed: Array<{ summary: string; disposition?: string; note?: string; validation?: string }>; counts: Array<{ disposition: string; count: number }>; readCommand: string };
  };
};
/** `run review show --round`: the Reviewer's own earlier round of this review, with each comment's disposition. */
export type ReviewerEarlierRoundPromptModel = {
  roundId: string; sequence: number; vote?: string; summary?: string; requestChanges: string[]; runnerDecision?: string;
  comments: Array<{ id?: string; body: string; severity?: string; disposition?: string; note?: string; validation?: string }>;
};
/** 5b: the same round enters its session again after an interrupted Attempt. */
export type ReviewerFollowUpRetryPromptModel = { progress: { phase: string; processed: number; total: number } };
/** First message: task and method, the item under review, its premises, then the current node. */
export type ReviewerInitialPromptModel = ReviewNodePromptModel & {
  permissions: Array<{ id: string; description: string }>;
  subject: { name: string; format: string; readCommand: string; contractCommand: string; revised: boolean; revisionCommand: string };
  /** Premises are listed by one command; the message itself carries no per-item details. */
  premises: { present: boolean; command: string };
  /** Run whose frozen Memory snapshot can be read explicitly; absent when the Run has none. */
  memoryRunId?: string;
};

export type PromptInputMap = {
  "cli.data.read.metadata": DataReadPrompt;
  "cli.data.read.content": DataReadPrompt & { body: string };
  "cli.result": CliResultPrompt;
  "cli.run-binding": import("./cli-output.js").CliRunBindingPrompt;
  "cli.error": CliErrorPrompt;
  "cli.help": CliHelpPrompt;
  "cli.continue": CliContinuePrompt;
  "cli.notification": CliNotification;
  "acp.review-v3.system": ReviewerSystemPromptModel;
  "acp.review-v3.initial": ReviewerInitialPromptModel;
  "acp.review-v3.node": ReviewNodePromptModel;
  "acp.review-v3.vote-guidance": Record<string, never>;
  "acp.review-v3.summary": ReviewNodePromptModel;
  "acp.review-v3.edit-receipt": ReviewNodePromptModel;
  "acp.review-v3.submit-receipt": ReviewNodePromptModel;
  "acp.review-v3.list": ReviewNodePromptModel;
  "acp.review-v3.results": ReviewNodePromptModel;
  "acp.review-v3.assignment": ReviewerAssignmentPromptModel;
  "acp.review-v3.candidate": ReviewerCandidatePromptModel;
  "acp.review-v3.material": ReviewerFixedMaterialPromptModel;
  "acp.review-v3.contract": ReviewerContractPromptModel;
  "acp.review-v3.reminder": Pick<ReviewerPermissionPromptModel, "permissionDenied">;
  "acp.review-v3.follow-up-round": ReviewerFollowUpRoundPromptModel;
  "acp.review-v3.follow-up-retry": ReviewerFollowUpRetryPromptModel;
  "acp.review-v3.follow-up-step": ReviewerInitialPromptModel;
  "acp.review-v3.round": ReviewerEarlierRoundPromptModel;

  "run.async-wait": { taskId: string };
  "run.graph-selection": { runId: string; steps: Array<{ id: string; description: string; actor: string; artifact: string }>; command: string };
  "run.graph-waiting": { runId: string; message: string; command: string };
  "run.graph-step": { runId: string; stepId: string; instruction: string; human: boolean; rules: string; materials: string; artifact: string; command: string };
  "acp.artifact-review.initial": AcpArtifactReviewPromptModel;
  "acp.artifact-review.reminder": Pick<ReviewerPermissionPromptModel, "permissionDenied">;
  "acp.artifact-review.initial-v2": AcpArtifactReviewPromptModel;
  "acp.artifact-review.reminder-v2": Pick<ReviewerPermissionPromptModel, "permissionDenied">;
  "control-plane.permission-guidance": PermissionGuidancePromptModel;
  "control-plane.permission-description": PermissionDescriptionPromptModel;
  "run.current-step": RunCurrentStepPromptModel;
  "run.completed": RunCompletedPromptModel;
  "run.abandoned": RunAbandonedPromptModel;
  "run.report-receipt": RunReportReceiptPromptModel;
  "run.review-vote-receipt": RunReviewVoteReceiptPromptModel;
  "run.review-human-submit-receipt": RunReviewHumanSubmitReceiptPromptModel;
  "run.review-summary": ArtifactReviewSummaryPromptModel;
  "run.exploration-review-result": ExplorationReviewResultPromptModel;
  "run.schema-overview": SchemaOverviewPromptModel;
  "run.review-next-action": ReviewNextActionPromptModel;
  "run.runner-self-check-guidance": Record<string, never>;
  "run.review-configuration-required": ReviewConfigurationRequiredPromptModel;
};

export type PromptTemplateId = keyof PromptInputMap;

export type ExplorationReviewResultPromptModel = {
  reviewId: string;
  roundId: string;
  actorName?: string;
  status: string;
  progress?: { processed: number; total: number };
  opinion?: { vote: string; summary?: string; comments: Array<{ severity: string; body: string }> };
  failed?: { attemptId?: string; failure?: { stage: string; code: string; message: string }; command: string };
};

export type AcpArtifactReviewPromptModel = {
  unrestricted: boolean;
  rolePrompts: string[];
  contract: {
    actionInstruction: string;
    procedureAsserts: string[];
    actionAsserts: string[];
    suggestions: string[];
    details: string[];
    artifact: {
      name: string;
      type: string;
      format: string;
      schema: string;
      modelTarget?: { storeId: string; modelRef: string; dataId?: string };
      final: boolean;
      reviewPolicy: string;
    };
  };
  earlierArtifacts: Array<{
    stepId: string;
    artifactName: string;
  }>;
  permissions: Array<{
    id: string;
    description: string;
  }>;
};

export type PermissionGuidancePromptModel = {
  locale: PromptLocale;
  artifactScope: string;
  actorId: string;
  decision?: {
    allowed: boolean;
    permission: string;
  };
  permissions: Array<{
    id: string;
    description: string;
  }>;
};

export type PermissionDescriptionPromptModel = {
  id: string;
};

export type RunReviewVoteReceiptPromptModel = {
  vote: string;
  requiresRevision: boolean;
};

export type RunReviewHumanSubmitReceiptPromptModel = {
  runId: string;
  reviewId: string;
  roundId: string;
  assignmentId: string;
  actorId: string;
  vote: string;
  commentCount: number;
  summaryPresent: boolean;
  delegatedBy: string;
  authorizationNote: string;
  reviewStatus: string;
  roundStatus: string;
};

export type ArtifactReviewSummaryPromptModel = {
  reviewId: string;
  roundId: string;
  round: number;
  status: string;
  submitted: number;
  total: number;
  decisionReady: boolean;
  advisory: {
    blocking: number;
    risk: number;
    suggestion: number;
    unresolvedBlocking: number;
  };
  earlierArtifacts: number;
  repeatedAdvisories: Array<{
    severity: string;
    count: number;
    rounds: string;
    body: string;
  }>;
  participants: Array<{
    actorName: string;
    binding: string;
    vote: string;
    decisionIntent?: string;
    comments: Array<{
      severity: string;
      body: string;
    }>;
  }>;
  decision:
    | {
        kind: "awaiting_runner";
        approved: number;
        decisionTotal: number;
        advisoryTotal: number;
        advisoryRequestChanges: number;
      }
    | {
        kind: "result";
        passed: boolean;
        approved: number;
        decisionTotal: number;
        advisoryTotal: number;
      }
    | {
        kind: "failed";
        failedAssignments: number;
      }
    | {
        kind: "pending";
        remaining: number;
      }
    | {
        kind: "cancelled";
      };
};

export type RunCurrentStepPromptModel = {
  runId: string;
  runName: string;
  procedureName: string;
  memorySource?: {
    changeId: string;
    checkpointDigest: string;
    snapshot: boolean;
  };
  procedureAsserts: string[];
  step:
    | {
        kind: "schema_finalization";
        stepRefArgument: string;
        artifactName: string;
        completed: number;
        total: number;
        draftPath: string;
        draftPathArgument: string;
        validation?: {
          status: string;
          issues: string[];
        };
      }
    | {
        kind: "repeat";
        instruction: string;
        min: number;
        max?: number;
        bodyFields: number;
      }
    | {
        kind: "action";
        actor: "human" | "agent";
        instruction: string;
        asserts: string[];
        suggests: string[];
        details: string[];
        artifact: {
          name: string;
          type: string;
          format: string;
          modelTarget?: { storeId: string; modelRef: string; dataId?: string };
        };
        next:
          | { kind: "revision" }
          | { kind: "inline_schema" }
          | { kind: "external_schema"; schemaName: string }
          | { kind: "report"; optional: boolean };
      }
    | {
        kind: "schema_current_field";
        actor: "human" | "agent";
        instruction: string;
        asserts: string[];
        suggests: string[];
        details: string[];
        schemaWriting: {
          procedureName: string;
          actionInstruction: string;
          actionAsserts: string[];
          actionSuggests: string[];
          artifactName: string;
        };
        progress: {
          field: string;
          completed: number;
          total: number;
          remaining: number;
          pendingRepeatControls: number;
          contract: {
            type: string;
            format: string;
          };
          defines: string[];
          asserts: string[];
          suggests: string[];
          draftPath?: string;
        };
        artifact: {
          name: string;
          type: string;
          format: string;
        };
        next:
          | { kind: "revision" }
          | { kind: "inline_schema" }
          | { kind: "external_schema"; schemaName: string }
          | { kind: "report"; optional: boolean };
      };
};

export type RunCompletedPromptModel = {
  runId: string;
  runName: string;
  procedureName: string;
  memorySource?: {
    changeId: string;
    checkpointDigest: string;
  };
  procedureAsserts: string[];
  finalArtifacts: Array<{ name: string; path?: string }>;
};

export type RunAbandonedPromptModel = {
  runId: string;
  runName: string;
  procedureName: string;
  abandonedAt: string;
  initiator: string;
  reason?: string;
  currentStep?: string;
  artifactCount: number;
};

export type RunReportReceiptPromptModel = {
  dataId?: string;
  runId: string;
  artifactName: string;
  review?: {
    reviewId: string;
    roundId: string;
    round: number;
  };
};

export type SchemaOverviewPromptModel = {
  procedureName: string;
  action: {
    instruction: string;
    asserts: string[];
    suggests: string[];
  };
  artifact: {
    name: string;
    type?: string;
    format?: string;
    schema?: string;
    final: boolean;
  };
  progress: {
    completed: number;
    total: number;
    pendingRepeatControls: number;
    fields: Array<{ path: string; status: string }>;
  };
  draft?: {
    status: string;
    filePath: string;
    validationStatus?: string;
  };
};

export type ReviewNextActionPromptModel =
  | { kind: "wait"; reviewId: string }
  | {
      kind: "human_vote";
      runId: string;
      reviewId: string;
      roundId: string;
      assignments: Array<{
        assignmentId: string;
        actorId: string;
        actorName: string;
      }>;
    }
  | { kind: "runner_vote"; reviewId: string; roundId: string }
  | { kind: "runner_self_check"; runId: string; reviewId: string; roundId: string }
  | { kind: "revision"; runId: string }
  | { kind: "none" };

export type ReviewConfigurationRequiredPromptModel = {
  preflightJson: string;
};
