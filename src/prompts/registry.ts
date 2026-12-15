import { dataReadPrompt, dataReadContentPrompt } from "./data-read.js";
import { z } from "zod";
import type { PromptInputMap, PromptTemplateId } from "./models.js";
import { cliContinueSchema, cliErrorPromptSchema, cliHelpSchema, cliNotificationSchema, cliResultPromptSchema, cliRunBindingPromptSchema } from "./cli-output.js";

export type PromptAudience = "runner" | "acp_reviewer" | "human" | "shared";
export type PromptPurpose =
  | "instruction"
  | "receipt"
  | "summary"
  | "next_action"
  | "remediation"
  | "localized_content";

export type PromptDefinition<K extends PromptTemplateId> = {
  path: string;
  schema: z.ZodType<PromptInputMap[K]>;
  audience: PromptAudience;
  purpose: PromptPurpose;
};

const permissionSchema = z.object({
  id: z.string(),
  description: z.string()
}).strict();

const acpArtifactReviewPromptSchema = z.object({
  unrestricted: z.boolean(),
  rolePrompts: z.array(z.string()),
  contract: z.object({
    actionInstruction: z.string(),
    procedureAsserts: z.array(z.string()),
    actionAsserts: z.array(z.string()),
    suggestions: z.array(z.string()),
    details: z.array(z.string()),
    artifact: z.object({
      name: z.string(),
      type: z.string(),
      format: z.string(),
      schema: z.string(),
      modelTarget: z.object({ storeId: z.string(), modelRef: z.string(), dataId: z.string().optional() }).strict().optional(),
      final: z.boolean(),
      reviewPolicy: z.string()
    }).strict()
  }).strict(),
  earlierArtifacts: z.array(z.object({
    stepId: z.string(),
    artifactName: z.string()
  }).strict()),
  permissions: z.array(permissionSchema)
}).strict();

const permissionGuidanceSchema = z.object({
  locale: z.enum(["zh-CN", "en"]),
  artifactScope: z.string(),
  actorId: z.string(),
  decision: z.object({
    allowed: z.boolean(),
    permission: z.string()
  }).strict().optional(),
  permissions: z.array(permissionSchema)
}).strict();

const reviewParticipantSchema = z.object({
  actorName: z.string(),
  binding: z.string(),
  vote: z.string(),
  decisionIntent: z.string().optional(),
  comments: z.array(z.object({
    severity: z.string(),
    body: z.string()
  }).strict())
}).strict();

const reviewDecisionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("awaiting_runner"),
    approved: z.number().int().nonnegative(),
    decisionTotal: z.number().int().nonnegative(),
    advisoryTotal: z.number().int().nonnegative(),
    advisoryRequestChanges: z.number().int().nonnegative()
  }).strict(),
  z.object({
    kind: z.literal("result"),
    passed: z.boolean(),
    approved: z.number().int().nonnegative(),
    decisionTotal: z.number().int().nonnegative(),
    advisoryTotal: z.number().int().nonnegative()
  }).strict(),
  z.object({
    kind: z.literal("failed"),
    failedAssignments: z.number().int().nonnegative()
  }).strict(),
  z.object({
    kind: z.literal("pending"),
    remaining: z.number().int().nonnegative()
  }).strict(),
  z.object({
    kind: z.literal("cancelled")
  }).strict()
]);

const reviewSummarySchema = z.object({
  reviewId: z.string(),
  roundId: z.string(),
  round: z.number().int().positive(),
  status: z.string(),
  submitted: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  decisionReady: z.boolean(),
  advisory: z.object({
    blocking: z.number().int().nonnegative(),
    risk: z.number().int().nonnegative(),
    suggestion: z.number().int().nonnegative(),
    unresolvedBlocking: z.number().int().nonnegative()
  }).strict(),
  earlierArtifacts: z.number().int().nonnegative(),
  repeatedAdvisories: z.array(z.object({
    severity: z.string(),
    count: z.number().int().positive(),
    rounds: z.string(),
    body: z.string()
  }).strict()),
  participants: z.array(reviewParticipantSchema),
  decision: reviewDecisionSchema
}).strict();

const reviewNextActionSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("wait"),
    reviewId: z.string()
  }).strict(),
  z.object({
    kind: z.literal("human_vote"),
    runId: z.string(),
    reviewId: z.string(),
    roundId: z.string(),
    assignments: z.array(z.object({
      assignmentId: z.string(),
      actorId: z.string(),
      actorName: z.string()
    }).strict()).min(1)
  }).strict(),
  z.object({
    kind: z.literal("runner_vote"),
    reviewId: z.string(),
    roundId: z.string()
  }).strict(),
  z.object({
    kind: z.literal("runner_self_check"),
    runId: z.string(),
    reviewId: z.string(),
    roundId: z.string()
  }).strict(),
  z.object({
    kind: z.literal("revision"),
    runId: z.string()
  }).strict(),
  z.object({
    kind: z.literal("none")
  }).strict()
]);

const schemaProgressSchema = z.object({
  field: z.string(),
  completed: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
  remaining: z.number().int().nonnegative(),
  pendingRepeatControls: z.number().int().nonnegative(),
  contract: z.object({
    type: z.string(),
    format: z.string()
  }).strict(),
  defines: z.array(z.string()),
  asserts: z.array(z.string()),
  suggests: z.array(z.string()),
  draftPath: z.string().optional()
}).strict();

const currentStepContentSchema = z.object({
  actor: z.enum(["human", "agent"]),
  instruction: z.string(),
  asserts: z.array(z.string()),
  suggests: z.array(z.string()),
  details: z.array(z.string()),
  artifact: z.object({
    name: z.string(),
    type: z.string(),
    format: z.string(),
    modelTarget: z.object({ storeId: z.string(), modelRef: z.string(), dataId: z.string().optional() }).strict().optional()
  }).strict(),
  next: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("revision") }).strict(),
    z.object({ kind: z.literal("inline_schema") }).strict(),
    z.object({
      kind: z.literal("external_schema"),
      schemaName: z.string()
    }).strict(),
    z.object({
      kind: z.literal("report"),
      optional: z.boolean()
    }).strict()
  ])
});

const runCurrentStepSchema = z.object({
  runId: z.string(),
  runName: z.string(),
  procedureName: z.string(),
  memorySource: z.object({
    changeId: z.string(),
    checkpointDigest: z.string(),
    snapshot: z.boolean()
  }).strict().optional(),
  procedureAsserts: z.array(z.string()),
  step: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("schema_finalization"),
      stepRefArgument: z.string(),
      artifactName: z.string(),
      completed: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      draftPath: z.string(),
      draftPathArgument: z.string(),
      validation: z.object({
        status: z.string(),
        issues: z.array(z.string())
      }).strict().optional()
    }).strict(),
    z.object({
      kind: z.literal("repeat"),
      instruction: z.string(),
      min: z.number().int().nonnegative(),
      max: z.number().int().nonnegative().optional(),
      bodyFields: z.number().int().nonnegative()
    }).strict(),
    currentStepContentSchema.extend({
      kind: z.literal("action")
    }).strict(),
    currentStepContentSchema.extend({
      kind: z.literal("schema_current_field"),
      schemaWriting: z.object({
        procedureName: z.string(),
        actionInstruction: z.string(),
        actionAsserts: z.array(z.string()),
        actionSuggests: z.array(z.string()),
        artifactName: z.string()
      }).strict(),
      progress: schemaProgressSchema
    }).strict()
  ])
}).strict();

const runCompletedSchema = z.object({
  runId: z.string(),
  runName: z.string(),
  procedureName: z.string(),
  memorySource: z.object({
    changeId: z.string(),
    checkpointDigest: z.string()
  }).strict().optional(),
  procedureAsserts: z.array(z.string()),
  finalArtifacts: z.array(z.object({
    name: z.string(),
    path: z.string().optional()
  }).strict())
}).strict();

const runAbandonedSchema = z.object({
  runId: z.string(),
  runName: z.string(),
  procedureName: z.string(),
  abandonedAt: z.string(),
  initiator: z.string(),
  reason: z.string().optional(),
  currentStep: z.string().optional(),
  artifactCount: z.number().int().nonnegative()
}).strict();

const runReportReceiptSchema = z.object({
  dataId: z.string().optional(),
  runId: z.string(),
  artifactName: z.string(),
  review: z.object({
    reviewId: z.string(),
    roundId: z.string(),
    round: z.number().int().positive()
  }).strict().optional()
}).strict();

const schemaOverviewSchema = z.object({
  procedureName: z.string(),
  action: z.object({
    instruction: z.string(),
    asserts: z.array(z.string()),
    suggests: z.array(z.string())
  }).strict(),
  artifact: z.object({
    name: z.string(),
    type: z.string().optional(),
    format: z.string().optional(),
    schema: z.string().optional(),
    final: z.boolean()
  }).strict(),
  progress: z.object({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
    pendingRepeatControls: z.number().int().nonnegative(),
    fields: z.array(z.object({
      path: z.string(),
      status: z.string()
    }).strict())
  }).strict(),
  draft: z.object({
    status: z.string(),
    filePath: z.string(),
    validationStatus: z.string().optional()
  }).strict().optional()
}).strict();

const reviewPromptAction = z.object({ kind: z.enum(["command", "choose", "wait", "human_confirmation"]), commands: z.array(z.string()) }).strict();
const reviewPromptResult = z.enum(["not_satisfied", "undetermined"]);
const reviewPromptComment = z.object({
  id: z.string().optional(), body: z.string(), severity: z.string().optional(), rulePath: z.string().optional(),
  result: reviewPromptResult.optional(), reason: z.boolean(), location: z.string().optional()
}).strict();
const reviewPromptRule = z.object({ rulePath: z.string(), text: z.string(), result: reviewPromptResult.optional() }).strict();
const reviewPromptProgress = z.object({ phase: z.string(), processed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict();
const reviewPromptVote = z.object({ value: z.string(), summary: z.string().optional() }).strict();
const reviewPromptNode = z.object({
  id: z.string(), name: z.string(), path: z.string().optional(), depth: z.number().int().nonnegative(), open: z.boolean(),
  current: z.boolean(), needsReport: z.boolean(), state: z.enum(["pending", "draft", "reported", "not_applicable"]),
  incomplete: z.boolean(), source: z.string().optional(), defines: z.array(z.string()), asserts: z.array(reviewPromptRule),
  suggests: z.array(reviewPromptRule), ruleCount: z.number().int().nonnegative(), commentCount: z.number().int().nonnegative(), comments: z.array(reviewPromptComment)
}).strict();
const reviewNodePromptSchema = z.object({
  open: z.boolean(), hasNode: z.boolean(), progress: reviewPromptProgress.optional(), node: reviewPromptNode.optional(),
  nodes: z.array(reviewPromptNode), tree: z.array(reviewPromptNode), comments: z.array(reviewPromptComment),
  guidance: z.string().optional(), vote: reviewPromptVote.optional(), summary: z.string().optional(),
  hasIncomplete: z.boolean(),
  saved: z.object({ operation: z.string(), nodeId: z.string().optional(), commentId: z.string().optional(), commentIds: z.array(z.string()),
    keptRule: z.object({ rulePath: z.string(), result: z.string() }).strict().optional(), reasonMissing: z.boolean().optional() }).strict().optional(),
  action: reviewPromptAction.optional()
}).strict();
const reviewerArtifactPrompt = z.object({
  id: z.string().optional(), name: z.string(), format: z.string().optional(), contentType: z.string().optional(), fileName: z.string().optional(),
  content: z.string().optional(), business: z.string().optional(), businessValue: z.string().optional()
}).strict();
const reviewerAssignmentPromptSchema = z.object({
  materials: z.array(z.object({
    kind: z.string(), id: z.string(), confirmation: z.string().optional(), source: z.string().optional(), via: z.array(z.string()),
    artifactId: z.string().optional(), readCommand: z.string().optional()
  }).strict()),
  memoryRunId: z.string().optional(), progress: reviewPromptProgress.optional(),
  comments: z.array(reviewPromptComment), vote: z.string().optional(), summary: z.string().optional()
}).strict();
const reviewerCandidatePromptSchema = z.object({
  candidate: reviewerArtifactPrompt, premiseCount: z.number().int().nonnegative(),
  revision: z.object({ body: z.string() }).strict().optional()
}).strict();
const reviewerRuleLine = z.object({ indent: z.string().regex(/^( {2})*$/), kind: z.enum(["rule", "suggest", "reference", "section", "define"]), text: z.string() }).strict();
const reviewerContractPromptSchema = z.object({
  procedure: z.string().optional(), procedureRules: z.array(reviewerRuleLine), instruction: z.string(),
  asserts: z.array(reviewerRuleLine), suggests: z.array(reviewerRuleLine), notes: z.array(z.string()),
  model: z.object({ definedBy: z.string(), reference: z.string().optional(), definition: z.string().optional() }).strict().optional(),
  artifact: z.object({ name: z.string(), type: z.string().optional(), format: z.string().optional(), final: z.boolean(), review: z.string().optional(), target: z.string().optional() }).strict(),
  artifactRules: z.array(reviewerRuleLine), schema: z.string().optional()
}).strict();
const reviewerMaterialPromptSchema = z.object({
  kind: z.enum(["artifact", "external"]), runId: z.string().optional(), id: z.string().optional(), contentType: z.string().optional(),
  source: z.string().optional(), via: z.array(z.string()), out: z.string().optional(), content: z.string().optional(),
  truncated: z.boolean(), business: z.string().optional(), businessValue: z.string().optional(), businessTruncated: z.boolean().optional(),
  action: reviewPromptAction.optional()
}).strict();
const reviewerSystemPromptSchema = z.object({ rolePrompts: z.array(z.string()), unrestricted: z.boolean(), continuous: z.boolean().optional() }).strict();
const reviewerFollowUpRoundPromptSchema = z.object({
  round: z.object({ sequence: z.number().int().positive(), version: z.number().int().positive() }).strict(),
  subject: z.object({ name: z.string(), format: z.string(), readCommand: z.string(), contractCommand: z.string() }).strict(),
  revision: z.string().optional(),
  previous: z.object({
    sequence: z.number().int().positive(),
    vote: z.string().optional(), summary: z.string().optional(),
    requestChanges: z.array(z.string()), runnerDecision: z.string().optional(),
    comments: z.object({
      total: z.number().int().nonnegative(),
      listed: z.array(z.object({ summary: z.string(), disposition: z.string().optional(), note: z.string().optional(), validation: z.string().optional() }).strict()),
      counts: z.array(z.object({ disposition: z.string(), count: z.number().int().positive() }).strict()),
      readCommand: z.string()
    }).strict()
  }).strict()
}).strict();
const reviewerEarlierRoundPromptSchema = z.object({
  roundId: z.string(), sequence: z.number().int().positive(), vote: z.string().optional(), summary: z.string().optional(),
  requestChanges: z.array(z.string()), runnerDecision: z.string().optional(),
  comments: z.array(z.object({ id: z.string().optional(), body: z.string(), severity: z.string().optional(), disposition: z.string().optional(), note: z.string().optional(), validation: z.string().optional() }).strict())
}).strict();
const reviewerInitialPromptSchema = reviewNodePromptSchema.extend({
  permissions: z.array(permissionSchema),
  subject: z.object({ name: z.string(), format: z.string(), readCommand: z.string(), contractCommand: z.string(), revised: z.boolean(), revisionCommand: z.string() }).strict(),
  premises: z.object({ present: z.boolean(), command: z.string() }).strict(),
  memoryRunId: z.string().optional()
}).strict();
const reviewerReminderPromptSchema = z.object({ permissionDenied: z.boolean() }).strict();

const definitions = {
  "cli.data.read.metadata": { path: "cli/data-read-metadata.hbs", schema: dataReadPrompt, audience: "shared", purpose: "receipt" },
  "cli.data.read.content": { path: "cli/data-read-content.hbs", schema: dataReadContentPrompt, audience: "shared", purpose: "receipt" },
  "cli.result": { path: "cli/result.hbs", schema: cliResultPromptSchema, audience: "shared", purpose: "receipt" },
  "cli.run-binding": { path: "cli/run-binding.hbs", schema: cliRunBindingPromptSchema, audience: "runner", purpose: "receipt" },
  "cli.continue": { path: "cli/continue.hbs", schema: cliContinueSchema, audience: "shared", purpose: "remediation" },
  "cli.notification": { path: "cli/notification.hbs", schema: cliNotificationSchema, audience: "shared", purpose: "remediation" },
  "cli.help": { path: "cli/help.hbs", schema: cliHelpSchema, audience: "shared", purpose: "remediation" },
  "cli.error": { path: "cli/error.hbs", schema: cliErrorPromptSchema, audience: "shared", purpose: "remediation" },
  "acp.review-v3.system": { path: "acp-review-v3/system.hbs", schema: reviewerSystemPromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.initial": { path: "acp-review-v3/initial.hbs", schema: reviewerInitialPromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.node": { path: "acp-review-v3/node.hbs", schema: reviewNodePromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.summary": { path: "acp-review-v3/summary.hbs", schema: reviewNodePromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.edit-receipt": { path: "acp-review-v3/edit-receipt.hbs", schema: reviewNodePromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.submit-receipt": { path: "acp-review-v3/submit-receipt.hbs", schema: reviewNodePromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.list": { path: "acp-review-v3/list.hbs", schema: reviewNodePromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.results": { path: "acp-review-v3/results.hbs", schema: reviewNodePromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.assignment": { path: "acp-review-v3/assignment.hbs", schema: reviewerAssignmentPromptSchema, audience: "acp_reviewer", purpose: "receipt" },
  "acp.review-v3.candidate": { path: "acp-review-v3/candidate.hbs", schema: reviewerCandidatePromptSchema, audience: "acp_reviewer", purpose: "receipt" },
  "acp.review-v3.material": { path: "acp-review-v3/material.hbs", schema: reviewerMaterialPromptSchema, audience: "acp_reviewer", purpose: "receipt" },
  "acp.review-v3.contract": { path: "acp-review-v3/contract.hbs", schema: reviewerContractPromptSchema, audience: "acp_reviewer", purpose: "receipt" },
  "acp.review-v3.vote-guidance": { path: "acp-review-v3/vote-guidance.hbs", schema: z.object({}).strict(), audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.reminder": { path: "acp-review-v3/reminder.hbs", schema: reviewerReminderPromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.follow-up-round": { path: "acp-review-v3/follow-up-round.hbs", schema: reviewerFollowUpRoundPromptSchema, audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.follow-up-retry": { path: "acp-review-v3/follow-up-retry.hbs", schema: z.object({ progress: reviewPromptProgress }).strict(), audience: "acp_reviewer", purpose: "instruction" },
  "acp.review-v3.round": { path: "acp-review-v3/round.hbs", schema: reviewerEarlierRoundPromptSchema, audience: "acp_reviewer", purpose: "receipt" },
  "acp.review-v3.follow-up-step": { path: "acp-review-v3/follow-up-step.hbs", schema: reviewerInitialPromptSchema, audience: "acp_reviewer", purpose: "instruction" },

  "run.async-wait": { path: "run/async-wait.hbs", schema: z.object({ taskId: z.string() }).strict(), audience: "runner", purpose: "receipt" },
  "run.graph-selection": { path: "run/graph-selection.hbs", schema: z.object({ runId: z.string(), steps: z.array(z.object({ id: z.string(), description: z.string(), actor: z.string(), artifact: z.string() }).strict()), command: z.string() }).strict(), audience: "runner", purpose: "next_action" },
  "run.graph-waiting": { path: "run/graph-waiting.hbs", schema: z.object({ runId: z.string(), message: z.string(), command: z.string() }).strict(), audience: "runner", purpose: "next_action" },
  "run.graph-step": { path: "run/graph-step.hbs", schema: z.object({ runId: z.string(), stepId: z.string(), instruction: z.string(), human: z.boolean(), rules: z.string(), materials: z.string(), artifact: z.string(), command: z.string() }).strict(), audience: "runner", purpose: "instruction" },
  "acp.artifact-review.initial": {
    path: "acp-review/initial.hbs",
    audience: "acp_reviewer",
    purpose: "instruction",
    schema: acpArtifactReviewPromptSchema
  },
  "acp.artifact-review.reminder": {
    path: "acp-review/reminder.hbs",
    audience: "acp_reviewer",
    purpose: "next_action",
    schema: z.object({ permissionDenied: z.boolean() }).strict()
  },
  "acp.artifact-review.initial-v2": {
    path: "acp-review-v2/initial.hbs",
    audience: "acp_reviewer",
    purpose: "instruction",
    schema: acpArtifactReviewPromptSchema
  },
  "acp.artifact-review.reminder-v2": {
    path: "acp-review-v2/reminder.hbs",
    audience: "acp_reviewer",
    purpose: "next_action",
    schema: z.object({ permissionDenied: z.boolean() }).strict()
  },
  "control-plane.permission-guidance": {
    path: "control-plane/partials/permission-guidance.hbs",
    audience: "shared",
    purpose: "instruction",
    schema: permissionGuidanceSchema
  },
  "control-plane.permission-description": {
    path: "control-plane/permission-description.hbs",
    audience: "shared",
    purpose: "localized_content",
    schema: z.object({
      id: z.string()
    }).strict()
  },
  "run.current-step": {
    path: "run/current-step.hbs",
    audience: "runner",
    purpose: "instruction",
    schema: runCurrentStepSchema
  },
  "run.completed": {
    path: "run/completed.hbs",
    audience: "runner",
    purpose: "summary",
    schema: runCompletedSchema
  },
  "run.abandoned": {
    path: "run/abandoned.hbs",
    audience: "runner",
    purpose: "summary",
    schema: runAbandonedSchema
  },
  "run.report-receipt": {
    path: "run/report-receipt.hbs",
    audience: "runner",
    purpose: "receipt",
    schema: runReportReceiptSchema
  },
  "run.review-vote-receipt": {
    path: "run/review-vote-receipt.hbs",
    audience: "runner",
    purpose: "receipt",
    schema: z.object({
      vote: z.string(),
      requiresRevision: z.boolean()
    }).strict()
  },
  "run.review-human-submit-receipt": {
    path: "run/review-human-submit-receipt.hbs",
    audience: "runner",
    purpose: "receipt",
    schema: z.object({
      runId: z.string(),
      reviewId: z.string(),
      roundId: z.string(),
      assignmentId: z.string(),
      actorId: z.string(),
      vote: z.string(),
      commentCount: z.number().int().nonnegative(),
      summaryPresent: z.boolean(),
      delegatedBy: z.string(),
      authorizationNote: z.string(),
      reviewStatus: z.string(),
      roundStatus: z.string()
    }).strict()
  },
  "run.review-summary": {
    path: "run/review-summary.hbs",
    audience: "runner",
    purpose: "summary",
    schema: reviewSummarySchema
  },
  "run.exploration-review-result": {
    path: "run/exploration-review-result.hbs",
    audience: "runner",
    purpose: "summary",
    schema: z.object({
      reviewId: z.string(),
      roundId: z.string(),
      actorName: z.string().optional(),
      status: z.string(),
      progress: z.object({ processed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict().optional(),
      opinion: z.object({
        vote: z.string(),
        summary: z.string().optional(),
        comments: z.array(z.object({ severity: z.string(), body: z.string() }).strict())
      }).strict().optional(),
      failed: z.object({
        attemptId: z.string().optional(),
        failure: z.object({ stage: z.string(), code: z.string(), message: z.string() }).strict().optional(),
        command: z.string()
      }).strict().optional()
    }).strict()
  },
  "run.schema-overview": {
    path: "run/schema-overview.hbs",
    audience: "runner",
    purpose: "summary",
    schema: schemaOverviewSchema
  },
  "run.review-next-action": {
    path: "run/review-next-action.hbs",
    audience: "runner",
    purpose: "next_action",
    schema: reviewNextActionSchema
  },
  "run.runner-self-check-guidance": {
    path: "run/runner-self-check-guidance.hbs",
    audience: "runner",
    purpose: "receipt",
    schema: z.object({}).strict()
  },
  "run.review-configuration-required": {
    path: "run/review-configuration-required.hbs",
    audience: "human",
    purpose: "remediation",
    schema: z.object({
      preflightJson: z.string()
    }).strict()
  }
} satisfies { [K in PromptTemplateId]: PromptDefinition<K> };

export function promptDefinition<K extends PromptTemplateId>(id: K): PromptDefinition<K> {
  return definitions[id] as unknown as PromptDefinition<K>;
}

export function listPromptTemplateIds(): PromptTemplateId[] {
  return Object.keys(definitions) as PromptTemplateId[];
}
