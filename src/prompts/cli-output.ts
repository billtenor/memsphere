import { z } from "zod";

export const cliCommandSchema = z.object({
  kind: z.literal("command"),
  launcher: z.enum(["memsphere", "reviewer"]),
  args: z.array(z.string())
}).strict();

const cliActionSchema = z.discriminatedUnion("kind", [
  cliCommandSchema,
  z.object({ kind: z.literal("choose"), choices: z.array(cliCommandSchema.extend({ label: z.string().min(1).optional() })).max(10), more: cliCommandSchema.optional() }).strict(),
  z.object({ kind: z.literal("wait"), resume: cliCommandSchema.optional() }).strict(),
  z.object({ kind: z.literal("human_confirmation"), resume: cliCommandSchema.optional() }).strict()
]);

export const nextAction = cliActionSchema.optional();
export type CliAction = z.infer<typeof cliActionSchema>;

export const cliResultPromptSchema = z.object({
  command: z.string(),
  facts: z.array(z.object({ label: z.string(), value: z.string() }).strict()),
  items: z.array(z.string()),
  content: z.string().optional(),
  /** The result lists Memories or Runs that still use the retired flow mode. */
  retiredFlow: z.boolean().optional(),
  /** The list matched only the Runs read for this page. */
  searchedPage: z.boolean().optional(),
  /** The Project has no archive Stores and is told how to enable them. */
  archiveStoresInactive: z.boolean().optional(),
  /** The issue code of Memory without a declared syntax, when the result lists such issues. */
  startSyntaxRetired: z.string().optional(),
  /** The result is blocked by flow Memories it changes (FLOW_MEMORY_RETIRED issues). */
  flowMemoryBlocked: z.boolean().optional(),
  /** Failed assignments, each rendered with what its failure code means. */
  failures: z.array(z.object({ actorId: z.string(), code: z.string() }).strict()).optional(),
  action: z.object({
    kind: z.enum(["command", "choose", "wait", "human_confirmation"]),
    commands: z.array(z.string())
  }).strict().optional()
}).strict();

export const cliErrorPromptSchema = z.object({
  code: z.string(),
  facts: z.array(z.object({ label: z.string(), value: z.string() }).strict()),
  /** Selects one remediation text of a code whose next step depends on its details. */
  variant: z.string().optional(),
  action: z.string().optional()
}).strict();

export type CliResultPrompt = z.infer<typeof cliResultPromptSchema>;

/** Run binding receipts: participants' context continuity is worded, so an unsupported Provider reads as such. */
const continuityEntries = z.array(z.object({ actorId: z.string(), mode: z.string() }).strict());
export const cliRunBindingPromptSchema = cliResultPromptSchema.omit({ items: true, content: true }).extend({
  rounds: z.array(z.object({ stepId: z.string(), roundId: z.string(), bindings: z.string(), participants: continuityEntries }).strict()),
  participants: continuityEntries
}).strict();
export type CliRunBindingPrompt = z.infer<typeof cliRunBindingPromptSchema>;
export type CliErrorPrompt = z.infer<typeof cliErrorPromptSchema>;

export const cliNotificationSchema = z.object({ command: z.string() }).strict();
export type CliNotification = z.infer<typeof cliNotificationSchema>;

export const cliContinueSchema = z.object({
  project: z.string(),
  runId: z.string(),
  stepId: z.string().optional(),
  reviewId: z.string().optional(),
  status: z.string(),
  available: z.boolean(),
  commands: z.array(z.string()),
  usage: z.string().optional()
}).strict();
export type CliContinuePrompt = z.infer<typeof cliContinueSchema>;

export const cliHelpSchema = z.object({
  topic: z.enum(["project-repair", "validate", "reviewer-protocol", "review-report", "review-update", "review-comment-add", "review-comment-update", "review-comment-delete", "review-submit", "store-set-change", "store-set-migrate", "project-upgrade"])
}).strict();
export type CliHelpPrompt = z.infer<typeof cliHelpSchema>;
