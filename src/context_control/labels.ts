import { failure } from "./errors.js";
import type { Run } from "./types.js";

/** Generic Run labels: free-form tags the caller chooses. Memsphere does not interpret them. */
export const MAX_RUN_TAGS = 16;
const TAG_LENGTH = 64;

export type RunClassification = { tags?: string[] };

export function parseRunClassification(input: { tags?: string[] }): RunClassification {
  const tags = input.tags === undefined ? [] : parseRunTags(input.tags);
  return tags.length ? { tags } : {};
}

export function parseRunTags(tags: string[]): string[] {
  if (!Array.isArray(tags)) throw failure("INVALID_ARGUMENT", "Run tags must be a list of strings");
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
