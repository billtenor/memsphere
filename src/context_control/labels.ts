import { failure } from "./errors.js";
import type { Run, RunOrigin } from "./types.js";

/**
 * Generic Run labels: free-form tags the caller chooses, plus caller-provided origin
 * facts. Memsphere does not interpret either.
 */
export const MAX_RUN_TAGS = 16;
const TAG_LENGTH = 64;

export type RunClassificationInput = { tags?: string[]; origin?: Omit<RunOrigin, "snapshot"> };
export type RunClassification = { tags?: string[]; origin?: RunOrigin };

export function parseRunClassification(input: RunClassificationInput): RunClassification {
  const result: RunClassification = {};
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

/** Add and remove tags; returns undefined when the tag set does not change. */
export function applyTagChange(run: Run, change: { add?: string[]; remove?: string[] }): Run | undefined {
  const add = change.add ?? [], remove = change.remove ?? [];
  if (!add.length && !remove.length) throw failure("INVALID_ARGUMENT", "Give at least one tag to add or remove");
  parseRunTags([...new Set([...add, ...remove])]);
  const current = run.tags ?? [];
  const next = [...current.filter(tag => !remove.includes(tag)), ...add.filter(tag => !current.includes(tag) && !remove.includes(tag))];
  if (next.length === current.length && next.every((tag, i) => tag === current[i])) return undefined;
  parseRunTags(next);
  const value = structuredClone(run);
  if (next.length) value.tags = next; else delete value.tags;
  return value;
}
