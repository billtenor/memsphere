import { z } from "zod";
import { cliCommandSchema, nextAction } from "../prompts/cli-output.js";

export const runSummarySchema = z.object({
  runId: z.string(),
  name: z.string(),
  status: z.string(),
  /** A retired flow Run: listed only so it can be migrated with memsphere migrate run-flow-graph. */
  retiredFlow: z.literal(true).optional()
}).strict();

export const runPageSchema = z.object({
  runs: z.array(runSummarySchema),
  total: z.number().int().nonnegative().optional(),
  nextCursor: z.string().optional(),
  /** Archived Runs with --search or --tag: only the Runs read for this page were matched. */
  searchScope: z.literal("page").optional(),
  nextAction: nextAction.optional()
}).strict();

/** Where a snapshot Run came from; present only for Runs created by run snapshot create. */
export const runSnapshotSourceSchema = z.object({
  sourceProject: z.string(), sourceStoreSet: z.string(), sourceRunId: z.string(),
  at: z.array(z.object({ artifactId: z.string(), stage: z.string() }).strict()), mode: z.string()
}).strict();
export function runSnapshotSource(run: { origin?: { snapshot?: { sourceProject: string; sourceStoreSet: string; sourceRunId: string; at: string; mode: string } } }) {
  const s = run.origin?.snapshot;
  return s ? { snapshot: { sourceProject: s.sourceProject, sourceStoreSet: s.sourceStoreSet, sourceRunId: s.sourceRunId, at: JSON.parse(s.at) as Array<{ artifactId: string; stage: string }>, mode: s.mode } } : {};
}

export const runOverviewSchema = z.object({
  run: z.object({ id: z.string(), name: z.string(), status: z.string(), snapshot: runSnapshotSourceSchema.optional() }).strict(),
  steps: z.array(z.object({
    id: z.string(), status: z.string(), actionId: z.string().optional(),
    artifactId: z.string().optional(), effective: z.boolean().optional()
  }).strict()),
  stepCount: z.number().int().nonnegative(),
  outputArtifactIds: z.array(z.string()),
  outputArtifactCount: z.number().int().nonnegative(),
  nextCursor: z.string().optional()
}).strict();

export const runEvidenceSchema = z.object({
  kind: z.enum(["artifact", "external"]),
  id: z.string(),
  group: z.string().optional(), read: cliCommandSchema.optional()
}).strict();

export const runProgressSchema = runSummarySchema.extend({
  stepId: z.string().optional(),
  stepStatus: z.string().optional(),
  reviewId: z.string().optional(),
  roundId: z.string().optional(),
  vote: z.string().optional(),
  instruction: z.string().optional(),
  actor: z.enum(["agent", "human"]).optional(),
  artifactId: z.string().optional(),
  artifactName: z.string().optional(),
  contentType: z.string().optional(),
  model: z.string().optional(),
  artifactFormat: z.string().optional(),
  dataId: z.string().optional(),
  receipt: z.object({ artifactName: z.string(), dataId: z.string().optional() }).strict().optional(),
  schemaPhase: z.string().optional(),
  schemaField: z.string().optional(),
  completedFields: z.number().int().nonnegative().optional(),
  totalFields: z.number().int().nonnegative().optional(),
  minimumCount: z.number().int().nonnegative().optional(),
  maximumCount: z.number().int().nonnegative().optional(),
  reason: z.string().optional(),
  completedSteps: z.number().int().nonnegative().optional(),
  eligibleSteps: z.number().int().nonnegative().optional(),
  waitingReviews: z.number().int().nonnegative().optional(),
  /**
   * run status only: participants queued for their continuous session in the awaited round; with several reviews
   * awaited at once, each entry also names the waiting review's step and review.
   */
  waitingForSession: z.array(z.object({ actorId: z.string(), stepId: z.string().optional(), reviewHandle: z.string().optional(), holder: z.object({ stepId: z.string(), reviewHandle: z.string(), roundId: z.string(), stepName: z.string().optional(), roundNumber: z.number().int().positive().optional() }).strict(), since: z.string() }).strict()).optional(),
  warningCount: z.number().int().nonnegative().optional(),
  ruleCount: z.number().int().nonnegative().optional(),
  memoryRun: z.string().optional(),
  rules: z.array(z.object({ scope: z.string(), text: z.string() }).strict()).optional(),
  rulesTruncated: z.literal(true).optional(), materialCount: z.number().int().nonnegative().optional(),
  materials: z.array(runEvidenceSchema).optional(),
  details: cliCommandSchema.optional(),
  nextAction
}).strict();

export type RunProgress = z.infer<typeof runProgressSchema>;
