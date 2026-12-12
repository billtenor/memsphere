import type { DataReadPrompt } from "./data-read.js";
import type { PromptLocale } from "./locale.js";
import type { CliContinuePrompt, CliErrorPrompt, CliHelpPrompt, CliNotification, CliResultPrompt } from "./cli-output.js";

/** `unrestricted`: the Provider approves every operation; `permissionDenied`: the previous turn had a request denied. */
export type ReviewerPermissionPromptModel = { unrestricted: boolean; permissionDenied: boolean };
export type ReviewNodePromptModel = { data: string; open: boolean; hasNode: boolean };
export type ReviewNodePromptId = "acp.review-v3.node" | "acp.review-v3.summary" | "acp.review-v3.edit-receipt" | "acp.review-v3.submit-receipt" | "acp.review-v3.list" | "acp.review-v3.results";
/** Session-level Reviewer instructions: the Actor's role prompts and the fixed review boundaries. */
export type ReviewerSystemPromptModel = { rolePrompts: string[]; unrestricted: boolean };
/** A material the Reviewer can open: display name, where it comes from, and the exact read command. */
export type ReviewerMaterialPromptModel = { name: string; source: string; readCommand: string };
/** First message: task and method, the item under review, its premises, then the current node. */
export type ReviewerInitialPromptModel = ReviewNodePromptModel & {
  permissions: Array<{ id: string; description: string }>;
  subject: { name: string; format: string; readCommand: string; contractCommand: string; revised: boolean; assignmentCommand: string };
  premises: ReviewerMaterialPromptModel[];
  /** Run whose frozen Memory snapshot can be read explicitly; absent when the Run has none. */
  memoryRunId?: string;
};

export type PromptInputMap = {
  "cli.data.read.metadata": DataReadPrompt;
  "cli.data.read.content": DataReadPrompt & { body: string };
  "cli.result": CliResultPrompt;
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
  "acp.review-v3.reminder": Pick<ReviewerPermissionPromptModel, "permissionDenied">;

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
