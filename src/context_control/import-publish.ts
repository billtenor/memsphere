import { createHash } from "node:crypto";
import type { ValueStore } from "../data/api/value-store.js";
import type { Entity } from "./model-assets.js";
import { runConcurrently } from "./run-concurrently.js";
import type { Artifact, External, Review, Run, Step } from "./types.js";

/**
 * Publication of a graph Run that was built elsewhere (in memory) with fixed identities.
 *
 * The contract shared by every importer (run snapshot, flow Run migration):
 * - every child record is written with an idempotent ensure (create, else read back and compare), several at a time and
 *   in no particular order; after a failure the writes already started settle before it is reported;
 * - right before the publication point every planned child record must read back exactly as planned (only the planned
 *   keys are read);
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
  /** The target holds something other than the plan under a planned key. */
  conflict: (message: string) => Error;
  /**
   * A write failed and reading back could not tell whether it happened. `operation` describes the write;
   * `runRecord` is true when it was the Run record, i.e. whether the Run may now be published is unknown.
   */
  unknown: (operation: string, cause: unknown, effect: { runRecord: boolean }) => Error;
  /** Whether a failed write of a child record may pass by itself; it is then written again, up to WRITE_TRIES times. */
  transient?: (cause: unknown) => boolean;
};

export const recordKey = (entity: Entity, runId: string, id: string) => entity === "run" ? id : `${runId}/${id}`;
/** Content JSON keeps key order: map order is delivered to readers, so it is part of the content. */
export const recordDigest = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
const errorCode = (error: unknown) => (error as { code?: string } | undefined)?.code;
/** How often one child record is written while its Store fails for a moment. */
export const WRITE_TRIES = 3;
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
export async function ensureRecord(stores: ImportStores, entity: Entity, runId: string, value: { id: string }, errors: PublishErrors, tries = WRITE_TRIES): Promise<"created" | "existing"> {
  const key = recordKey(entity, runId, value.id);
  let failed: unknown;
  try { await stores[entity].create({}, key, value); return "created"; }
  catch (error) { failed = error; }
  // Whatever the error said, the key is read back: an identical value means the write happened.
  const existing = await stores[entity].get({}, key).catch(() => undefined);
  if (existing && JSON.stringify(existing.value) === JSON.stringify(value)) return "existing";
  if (!["ALREADY_EXISTS", "EEXIST"].includes(errorCode(failed) ?? "")) {
    if (DEFINITIVE.includes(errorCode(failed) ?? "")) throw failed;
    // create never replaces a record, so writing again is safe even if the failed write still arrives.
    if (tries > 1 && errors.transient?.(failed)) return ensureRecord(stores, entity, runId, value, errors, tries - 1);
    throw errors.unknown(`writing ${entity} ${value.id}`, failed, { runRecord: false });
  }
  throw errors.conflict(`Target already holds a different ${entity} ${value.id}`);
}

/**
 * Publish one imported Run. `extra` lists child records the caller wrote itself under this Run (its claim);
 * they are checked at the publication point together with the planned records.
 * Returns "existing" when an identical Run record was already published.
 */
export async function publishImportedRun(stores: ImportStores, records: ImportedRunRecords, options: {
  errors: PublishErrors; extra?: PlannedRecord[]; beforePublish?: () => Promise<void>;
}): Promise<"created" | "existing"> {
  const runId = records.run.id;
  await runConcurrently(childRecords(records), ({ entity, value }) => ensureRecord(stores, entity, runId, value, options.errors));
  await runConcurrently([...recordPlan(records).filter(r => r.entity !== "run"), ...(options.extra ?? [])], async planned => {
    const row = await stores[planned.entity].get({}, recordKey(planned.entity, runId, planned.id));
    if (!row || recordDigest(row.value) !== planned.digest)
      throw options.errors.conflict(`Target returned a different ${planned.entity} ${planned.id} than planned for Run ${runId}`);
  });
  await options.beforePublish?.();
  try { await stores.run.create({}, runId, records.run); return "created"; }
  catch (error) {
    let existing: { value: unknown } | undefined;
    try { existing = await stores.run.get({}, runId); }
    catch (readError) { throw options.errors.unknown("publishing the Run record", readError, { runRecord: true }); }
    if (existing && JSON.stringify(existing.value) === JSON.stringify(records.run)) return "existing";
    if (existing) throw options.errors.conflict(`Run ${runId} already exists with different content`);
    if (DEFINITIVE.includes(errorCode(error) ?? "")) throw error;
    throw options.errors.unknown("publishing the Run record", error, { runRecord: true });
  }
}
