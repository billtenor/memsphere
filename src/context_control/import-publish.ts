import { createHash } from "node:crypto";
import type { ValueStore } from "../data/api/value-store.js";
import { ENTITIES, type Entity } from "./model-assets.js";
import type { Artifact, External, Review, Run, Step } from "./types.js";

/**
 * Publication of a graph Run that was built elsewhere (in memory) with fixed identities.
 *
 * The contract shared by every importer (run snapshot, flow Run migration):
 * - every child record is written with an idempotent ensure (create, else read back and compare);
 * - right before the publication point the Stores must hold exactly the planned child records of that Run;
 * - the Run record is written last and is the publication point: without it no entry point sees the Run;
 * - when a write reports an error its result is read back before deciding what happened.
 *
 * Request claims, their digests and how a retry finds its plan belong to each caller.
 */

export type ImportedRunRecords = { run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] };
export type ImportStores = Record<Entity, ValueStore>;
/** One planned record: its Store entity, record id and content digest. */
export type PlannedRecord = { entity: Entity; id: string; digest: string };
export type PublishErrors = {
  /** The target already holds something else under a planned key, or records outside the plan. */
  conflict: (message: string) => Error;
  /** A write failed and reading back could not tell whether it happened. */
  unknown: (stage: string, cause: unknown) => Error;
};

export const recordKey = (entity: Entity, runId: string, id: string) => entity === "run" ? id : `${runId}/${id}`;
/** Content JSON keeps key order: map order is delivered to readers, so it is part of the content. */
export const recordDigest = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const errorCode = (error: unknown) => (error as { code?: string } | undefined)?.code;
/** Store errors that prove nothing was written. */
const DEFINITIVE = ["REVISION_CONFLICT", "INVALID_ARGUMENT", "STORE_INCOMPATIBLE", "PERMISSION_DENIED", "EACCES"];

export function childRecords(records: ImportedRunRecords): Array<{ entity: Exclude<Entity, "run">; value: { id: string } }> {
  return [
    ...records.externals.map(value => ({ entity: "external" as const, value })),
    ...records.steps.map(value => ({ entity: "step" as const, value })),
    ...records.artifacts.map(value => ({ entity: "artifact" as const, value })),
    ...records.reviews.map(value => ({ entity: "review" as const, value }))
  ];
}

/** The plan of a Run's records: every child record, then the Run record. */
export function recordPlan(records: ImportedRunRecords): PlannedRecord[] {
  return [...childRecords(records).map(({ entity, value }) => ({ entity, id: value.id, digest: recordDigest(value) })),
    { entity: "run", id: records.run.id, digest: recordDigest(records.run) }];
}

/** create, treating "already exists with identical value" as done; a different value is a conflict. */
export async function ensureRecord(stores: ImportStores, entity: Entity, runId: string, value: { id: string }, errors: PublishErrors): Promise<"created" | "existing"> {
  const key = recordKey(entity, runId, value.id);
  let failed: unknown;
  try { await stores[entity].create({}, key, value); return "created"; }
  catch (error) { failed = error; }
  // Whatever the error said, the key is read back: an identical value means the write happened.
  const existing = await stores[entity].get({}, key).catch(() => undefined);
  if (existing && JSON.stringify(existing.value) === JSON.stringify(value)) return "existing";
  if (!["ALREADY_EXISTS", "EEXIST"].includes(errorCode(failed) ?? "")) {
    if (DEFINITIVE.includes(errorCode(failed) ?? "")) throw failed;
    throw errors.unknown(`writing ${entity} ${value.id}`, failed);
  }
  throw errors.conflict(`Target already holds a different ${entity} ${value.id}`);
}

/** Every child record currently stored under one Run id, with its content digest. */
export async function storedChildRecords(stores: ImportStores, runId: string): Promise<PlannedRecord[]> {
  const found: PlannedRecord[] = [];
  for (const entity of ENTITIES) {
    if (entity === "run") continue;
    let cursor: string | undefined;
    do {
      const page = await stores[entity].list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        if (!item.id.startsWith(`${runId}/`)) continue;
        const row = await stores[entity].get({}, item.id);
        if (row) found.push({ entity, id: item.id.slice(runId.length + 1), digest: recordDigest(row.value) });
      }
      cursor = page.nextCursor;
    } while (cursor);
  }
  return found;
}

/**
 * Publish one imported Run. `extra` lists child records the caller wrote itself under this Run (its claim);
 * together with the records they are the only child records allowed at the publication point.
 * Returns "existing" when an identical Run record was already published.
 */
export async function publishImportedRun(stores: ImportStores, records: ImportedRunRecords, options: {
  errors: PublishErrors; extra?: PlannedRecord[]; beforePublish?: () => Promise<void>;
}): Promise<"created" | "existing"> {
  const runId = records.run.id;
  for (const { entity, value } of childRecords(records)) await ensureRecord(stores, entity, runId, value, options.errors);
  const expected = new Map([...recordPlan(records).filter(r => r.entity !== "run"), ...(options.extra ?? [])].map(r => [`${r.entity}:${r.id}`, r.digest]));
  const stored = await storedChildRecords(stores, runId);
  const outside = stored.filter(r => expected.get(`${r.entity}:${r.id}`) !== r.digest);
  if (outside.length || stored.length !== expected.size)
    throw options.errors.conflict(`Run ${runId} holds records outside its publication plan: ${outside.slice(0, 5).map(r => `${r.entity} ${r.id}`).join(", ") || "missing planned records"}`);
  await options.beforePublish?.();
  try { await stores.run.create({}, runId, records.run); return "created"; }
  catch (error) {
    let existing: { value: unknown } | undefined;
    try { existing = await stores.run.get({}, runId); }
    catch (readError) { throw options.errors.unknown("publishing the Run record", readError); }
    if (existing && JSON.stringify(existing.value) === JSON.stringify(records.run)) return "existing";
    if (existing) throw options.errors.conflict(`Run ${runId} already exists with different content`);
    if (DEFINITIVE.includes(errorCode(error) ?? "")) throw error;
    throw options.errors.unknown("publishing the Run record", error);
  }
}
