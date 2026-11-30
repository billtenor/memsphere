import { failure } from "./errors.js";
import type { PurposeAuditEntry, Run, RunOrigin } from "./types.js";

/** Purposes accepted by every Run creation entry and by explicit backfill. */
export const RUN_PURPOSES = ["business", "eval-authoring", "eval-replay", "eval-judging"] as const;
export type RunPurpose = typeof RUN_PURPOSES[number];
/** The purpose a reader sees: stored values outside RUN_PURPOSES read as uncategorized. */
export type RunPurposeView = RunPurpose | "uncategorized";
/** Filter groups shared by CLI, API, View, counts and export. */
export const RUN_PURPOSE_GROUPS = ["business", "eval", "uncategorized", "all"] as const;
export type RunPurposeGroup = typeof RUN_PURPOSE_GROUPS[number];
export const MAX_RUN_TAGS = 16;
const TAG_LENGTH = 64;

export type RunClassificationInput = { purpose?: string; tags?: string[]; origin?: Omit<RunOrigin, "snapshot"> };
export type RunClassification = { purpose?: RunPurpose; tags?: string[]; origin?: RunOrigin };

export function isRunPurpose(value: unknown): value is RunPurpose {
  return typeof value === "string" && (RUN_PURPOSES as readonly string[]).includes(value);
}

/** Creation-time validation: omitted means uncategorized, unknown values are rejected. */
export function parseRunClassification(input: RunClassificationInput): RunClassification {
  const result: RunClassification = {};
  if (input.purpose !== undefined) {
    if (!isRunPurpose(input.purpose)) throw failure("INVALID_ARGUMENT", `Unsupported Run purpose: ${input.purpose}; use one of ${RUN_PURPOSES.join(", ")}`);
    result.purpose = input.purpose;
  }
  if (input.tags !== undefined && input.tags.length) result.tags = parseRunTags(input.tags);
  const origin = input.origin && Object.fromEntries(Object.entries(input.origin).filter(([, value]) => value !== undefined));
  if (origin && Object.keys(origin).length) {
    for (const [key, value] of Object.entries(origin)) {
      if (!["batchId", "taskId", "parentRunId"].includes(key) || typeof value !== "string" || !value.trim()) throw failure("INVALID_ARGUMENT", `Run origin ${key} must be a nonblank string`);
    }
    result.origin = origin as RunOrigin;
  }
  return result;
}

export function parseRunTags(tags: string[]): string[] {
  if (tags.length > MAX_RUN_TAGS) throw failure("INVALID_ARGUMENT", `A Run accepts at most ${MAX_RUN_TAGS} tags`);
  for (const tag of tags) if (typeof tag !== "string" || !tag.trim() || tag !== tag.trim() || tag.length > TAG_LENGTH) throw failure("INVALID_ARGUMENT", `Run tags must be 1-${TAG_LENGTH} characters without surrounding spaces: ${JSON.stringify(tag)}`);
  if (new Set(tags).size !== tags.length) throw failure("INVALID_ARGUMENT", "Run tags must be distinct");
  return [...tags];
}

export function runPurposeView(run: Pick<Run, "purpose">): RunPurposeView {
  return isRunPurpose(run.purpose) ? run.purpose : "uncategorized";
}

export function purposeMatchesGroup(purpose: RunPurposeView, group: RunPurposeGroup | RunPurpose): boolean {
  if (group === "all") return true;
  if (group === "eval") return purpose.startsWith("eval-");
  return purpose === group;
}

export function parsePurposeFilter(value: string | undefined): RunPurposeGroup | RunPurpose | undefined {
  if (value === undefined) return undefined;
  if ((RUN_PURPOSE_GROUPS as readonly string[]).includes(value) || isRunPurpose(value)) return value as RunPurposeGroup | RunPurpose;
  throw failure("INVALID_ARGUMENT", `Unsupported purpose filter: ${value}; use ${[...RUN_PURPOSE_GROUPS, ...RUN_PURPOSES].join(", ")}`);
}

/**
 * Explicit backfill: the purpose and its audit entry change in one Run value.
 * Returns undefined when the value is unchanged, so no audit is written.
 */
export function applyPurposeBackfill(run: Run, input: { purpose: string; reason: string; at: string; entry: PurposeAuditEntry["entry"]; auth: PurposeAuditEntry["auth"]; operator: string; note?: string }): Run | undefined {
  if (!isRunPurpose(input.purpose)) throw failure("INVALID_ARGUMENT", `Unsupported Run purpose: ${input.purpose}; use one of ${RUN_PURPOSES.join(", ")}`);
  if (!input.reason.trim()) throw failure("INVALID_ARGUMENT", "Purpose backfill requires a nonblank reason");
  if (!input.operator.trim()) throw failure("INVALID_ARGUMENT", "Purpose backfill requires an operator");
  if (input.note !== undefined && !input.note.trim()) throw failure("INVALID_ARGUMENT", "Operator note must be nonblank when provided");
  if (run.purpose === input.purpose) return undefined;
  const entry: PurposeAuditEntry = {
    at: input.at, entry: input.entry, auth: input.auth, operator: input.operator,
    ...(input.note ? { note: input.note } : {}),
    ...(run.purpose !== undefined ? { from: run.purpose } : {}),
    to: input.purpose, reason: input.reason
  };
  return { ...structuredClone(run), purpose: input.purpose, purposeAudit: [...(run.purposeAudit ?? []), entry] };
}
