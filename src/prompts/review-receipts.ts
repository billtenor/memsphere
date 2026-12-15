import { z } from "zod";
import { cliCommandSchema, nextAction } from "./cli-output.js";

const actor = z.object({
  assignmentId: z.string(),
  actorId: z.string(),
  name: z.string(),
  kind: z.enum(["agent", "human", "runner"]),
  binding: z.enum(["advisory", "decision"]),
  status: z.string(),
  vote: z.string().optional(),
  summary: z.string().optional(),
  progress: z.object({ phase: z.string(), processed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict().optional(),
  failureCode: z.string().optional(),
  waitingForSession: z.lazy(() => sessionWait).optional()
}).strict();

const sessionHolder = z.object({ stepId: z.string(), reviewHandle: z.string(), roundId: z.string(), stepName: z.string().optional(), roundNumber: z.number().int().positive().optional() }).strict();
const sessionWait = z.object({ holder: sessionHolder, since: z.string() }).strict();
/** Participants queued for their continuous session, each with the review currently holding it. */
export const sessionWaits = z.array(z.object({ actorId: z.string(), holder: sessionHolder, since: z.string() }).strict()).optional();

/** Assignments whose continuous session could not be resumed, with the failure code, so a wait offering retries says why. */
const failedAssignments = z.array(z.object({ actorId: z.string(), failureCode: z.string() }).strict()).optional();

const comment = z.object({
  commentId: z.string(),
  actorId: z.string(),
  severity: z.string().optional(),
  body: z.string(),
  disposition: z.string().optional(),
  truncated: z.boolean().optional()
}).strict();

const roundSummary = z.object({
  runId: z.string(),
  stepId: z.string(),
  reviewId: z.string(),
  roundId: z.string(),
  candidateId: z.string(),
  scope: z.enum(["decision", "opinion"]),
  status: z.string(),
  roundStatus: z.string(),
  outcome: z.string().optional(),
  assignmentCount: z.number().int().nonnegative(),
  commentCount: z.number().int().nonnegative(),
  details: cliCommandSchema.optional(),
  nextAction
}).strict();

export const reviewReceipts = {
  "run review show": roundSummary.extend({ assignments: z.array(actor), comments: z.array(comment) }),
  "run review wait": roundSummary.extend({ waitingForSession: sessionWaits, failedAssignments }),
  "run review vote": roundSummary.extend({ vote: z.string() }),
  "run review retry": roundSummary.extend({ assignmentId: z.string().optional() }),
  "run review submit-for-human": roundSummary.extend({ assignmentId: z.string(), vote: z.string() }),
  /** Graph Runner self-check submission: its vote is the round's Runner decision vote. */
  "run review submit": roundSummary.extend({
    vote: z.string(),
    summary: z.string().optional(),
    progress: z.object({ phase: z.string(), processed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict(),
    decisionVote: z.literal("included")
  })
};

export const registeredWait = roundSummary.omit({ outcome: true }).extend({
  waitingForSession: sessionWaits,
  taskId: z.string(),
  nextAction: z.object({ kind: z.literal("wait"), resume: cliCommandSchema }).strict()
});

export type ReviewReceiptCommand = keyof typeof reviewReceipts;
