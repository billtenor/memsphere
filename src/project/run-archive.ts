import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { failure, runNotFound } from "../context_control/errors.js";
import { WRITE_TRIES, publishImportedRun, type ImportedRunRecords, type PublishErrors } from "../context_control/import-publish.js";
import { ENTITIES, type Entity } from "../context_control/model-assets.js";
import { Records } from "../context_control/records.js";
import { runConcurrently } from "../context_control/run-concurrently.js";
import { runStoreQuery } from "../context_control/run-store-query.js";
import type { ContextControl, Stores } from "../context_control/service.js";
import type { Run } from "../context_control/types.js";
import type { StoredValue, ValueStore } from "../data/api/value-store.js";
import { withNativeFileLock } from "../file-lock.js";
import { isStorageUnavailable, isTransientFailure } from "./archive-availability.js";
import { withContextControlAccess } from "./context-control-access.js";
import { contextControlBindingsUnchanged, openContextControl, openContextControlArchive } from "./context-control.js";

/**
 * Archiving a Run moves its records from the current Stores to the archive Stores when the Project configures them;
 * otherwise only the archived mark changes. There is no transaction across the two, so every step keeps two facts true:
 * the Run is marked archived for as long as a move is unfinished, and a side that holds the Run record holds all of the
 * Run (children are written before it and removed after it). Repeating the same operation finishes an interrupted one.
 * Archived reads use the archive Stores alone, so a Run appears there once its record has been copied.
 */
export type RunArchive = {
  current?: ContextControl;
  /** Undefined when the Project configures no archive Stores. */
  archive?: ContextControl;
  /** Throws STORE_CHANGED when either group of Stores is no longer the configured one. */
  assertUnchanged(): Promise<void>;
  /** One operation at a time per Run; a held lock is refused, never waited for. */
  exclusive<T>(runId: string, action: () => Promise<T>): Promise<T>;
};
export type LocatedRun = { service: ContextControl; run: Run };
export type ArchiveMigration = { movedCount: number; remainingCount: number; failures?: Array<{ runId: string; reason: string }> };

type ChildEntity = Exclude<Entity, "run">;
type Child = { entity: ChildEntity; row: StoredValue };
const CHILDREN = ENTITIES.filter((entity): entity is ChildEntity => entity !== "run");
const errorCode = (error: unknown) => (error as { code?: string } | undefined)?.code;
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function openRunArchive(root: string): Promise<RunArchive> {
  const archive = await openContextControlArchive(root);
  const current = await openContextControl(root);
  return {
    current, archive,
    async assertUnchanged() {
      for (const service of [current, archive])
        if (service && !await contextControlBindingsUnchanged(root, service)) throw failure("STORE_CHANGED", "The Run Stores were switched while this operation was running; rerun the command");
    },
    exclusive: (runId, action) => withContextControlAccess(root, () => exclusiveRun(root, runId, action))
  };
}

/** The lock file stays: removing it could let two processes lock different files. The system releases the lock on any exit. */
async function exclusiveRun<T>(root: string, runId: string, action: () => Promise<T>): Promise<T> {
  const directory = join(await realpath(root), ".runtime", "run-archive-locks");
  await mkdir(directory, { recursive: true });
  let entered = false;
  try { return await withNativeFileLock(join(directory, `${encodeURIComponent(runId)}.lock`), () => { entered = true; return action(); }, { timeoutMs: 0 }); }
  catch (error) {
    if (entered || errorCode(error) !== "LOCK_TIMEOUT") throw error;
    throw failure("ARCHIVE_RUN_BUSY", `Run ${runId} is being archived, restored or tagged by another command; nothing was changed, retry shortly`);
  }
}

/**
 * Find a Run on the side the caller names. Nothing looks on the other side or hints at it. Archived Runs are read from
 * the archive Stores when the Project configures them; those still in the current Stores appear once they are moved.
 */
export async function locateRun(root: string, runId: string, archived: boolean): Promise<LocatedRun | undefined> {
  const archive = archived ? await openContextControlArchive(root) : undefined;
  if (archive) {
    const run = await archive.findRun(runId);
    return run && { service: archive, run };
  }
  const current = await openContextControl(root);
  const run = await current?.findRun(runId);
  return run && Boolean(run.archived) === archived ? { service: current!, run } : undefined;
}

export async function archiveRunRecords(access: RunArchive, runId: string): Promise<{ moved: boolean }> {
  return { moved: await access.exclusive(runId, () => moveToArchive(access, runId, false)) === "moved" };
}

/** Move every archived Run still in the current Stores, oldest change first so the archive keeps their order. */
export async function migrateArchivedRuns(access: RunArchive): Promise<ArchiveMigration> {
  const { current, archive } = access;
  if (!archive) throw failure("ARCHIVE_STORE_INACTIVE", "This Project has no archive Stores to move archived Runs to; activate them first, for example: memsphere data store-set activate context_control_archive-local --dry-run");
  const pending: string[] = [];
  if (current) for (const { id } of (await runStoreQuery(current.stores.run).byLastChange()).reverse()) {
    // A damaged record says nothing about being archived, and Run lists report it. A storage failure stops here, before
    // anything moves: skipping the Run would report it as moved while no archived read finds it.
    const row = await current.stores.run.get({}, id).catch(error => {
      if (isStorageUnavailable(error)) throw Object.assign(failure("ARCHIVE_MOVE_INCOMPLETE", `No Run was moved: Run ${id} cannot be read from the current Stores: ${reasonOf(error)}`),
        { cause: error, details: { runId: id, operation: "migrate" } });
      return undefined;
    });
    if ((row?.value as Run | undefined)?.archived) pending.push(id);
  }
  const failures: NonNullable<ArchiveMigration["failures"]> = [];
  let movedCount = 0, attempted = 0;
  for (const runId of pending) {
    attempted++;
    try { if (await access.exclusive(runId, () => moveToArchive(access, runId, true)) === "moved") movedCount++; }
    catch (error) {
      const unreachable = errorCode(error) === "ARCHIVE_STORE_UNAVAILABLE";
      if (errorCode(error) === "STORE_CHANGED" || unreachable && !movedCount && !failures.length) throw error;
      // Only the cause: what finishes the migration is running it again, not the command for this one Run.
      failures.push({ runId, reason: reasonOf(errorCode(error) === "ARCHIVE_MOVE_INCOMPLETE" ? (error as Error).cause : error) });
      if (unreachable) break;
    }
  }
  return { movedCount, remainingCount: failures.length + pending.length - attempted, ...(failures.length ? { failures } : {}) };
}

/** Under the Run's lock. `onlyArchived` leaves a Run alone that was restored or moved since it was listed. */
async function moveToArchive({ current, archive, assertUnchanged }: RunArchive, runId: string, onlyArchived: boolean): Promise<"moved" | "in_place"> {
  if (!current) throw runNotFound(runId);
  if (!archive) { await current.archive(runId); return "in_place"; }
  // Read first: an unreachable archive stops here, before anything changes.
  const archived = await runRow(archive.stores, runId);
  let row = await runRow(current.stores, runId);
  if (!row) {
    if (archived) return unfinished(runId, "archive", () => clearLeftovers(current.stores, archive.stores, runId));
    if (onlyArchived) return "in_place";
    throw runNotFound(runId);
  }
  if (row.value.status === "running") throw failure("RUN_RUNNING", "Finish or abandon the Run before archiving");
  if (onlyArchived && !row.value.archived) return "in_place";
  await assertUnchanged();
  // Compared before the mark changes: a different Run already in the archive must not take this one's place.
  const verified = archived && await unfinished(runId, "archive", () => assertSameRun(current.stores, row!, archive.stores, archived));
  if (!row.value.archived) row = await markArchived(current.stores, row, true);
  return unfinished(runId, "archive", async (): Promise<"moved"> => {
    const children = verified ?? await copyRun(current.stores, archive.stores, row!.value, assertUnchanged);
    await assertUnchanged();
    await removeRun(current.stores, row!, children);
    return "moved";
  });
}

export async function restoreRunRecords(access: RunArchive, runId: string): Promise<{ moved: boolean }> {
  const { current, archive, assertUnchanged } = access;
  if (!current) throw runNotFound(runId);
  return access.exclusive(runId, async () => {
    if (!archive) { await current.archive(runId, false); return { moved: false }; }
    const archived = await runRow(archive.stores, runId);
    let row = await runRow(current.stores, runId);
    if (!archived) {
      if (!row) throw runNotFound(runId);
      if (!row.value.archived) return { moved: false };
      const cleared = await unfinished(runId, "restore", () => clearLeftovers(archive.stores, current.stores, runId));
      await markArchived(current.stores, row, false);
      return { moved: cleared === "moved" };
    }
    await assertUnchanged();
    return unfinished(runId, "restore", async () => {
      let children: Child[];
      if (row) {
        children = await assertSameRun(archive.stores, archived, current.stores, row);
        // Tags changed while the move was unfinished were written to the archive's record.
        if (!isDeepStrictEqual(row.value.tags, archived.value.tags)) row = await updateRun(current.stores, row, archived.value);
      } else children = await copyRun(archive.stores, current.stores, archived.value, assertUnchanged);
      await assertUnchanged();
      await removeRun(archive.stores, archived, children);
      const restored = await runRow(current.stores, runId);
      if (restored?.value.archived) await markArchived(current.stores, restored, false);
      return { moved: true };
    });
  });
}

/** Tag an archived Run. It takes the same lock as a move, so a tag is never written to a copy about to be removed. */
export async function setArchivedRunTags(access: RunArchive, runId: string, change: { add?: string[]; remove?: string[] }) {
  return access.exclusive(runId, async () => {
    const service = access.archive ?? access.current;
    if (!service) throw runNotFound(runId);
    return service.setTags(runId, change, true);
  });
}

type RunRow = StoredValue & { value: Run };
const runRow = (stores: Stores, runId: string) => new Records(stores).get<Run>("run", runId, runId);
const updateRun = async (stores: Stores, row: RunRow, value: Run) => await new Records(stores).update("run", value.id, row, value) as RunRow;
const markArchived = (stores: Stores, row: RunRow, archived: boolean) => updateRun(stores, row, { ...row.value, archived });

async function childrenOf(stores: Stores, runId: string): Promise<Child[]> {
  const records = new Records(stores);
  return (await runConcurrently(CHILDREN, async entity => (await records.listRows(entity, runId)).map(row => ({ entity, row })))).flat();
}
const childKey = ({ entity, row }: Child) => `${entity} ${row.id}`;
const content = (child: Child) => JSON.stringify(child.row.value);

/** Every record of `some` must be in `all` with the same content. */
function assertWithin(some: Child[], all: Child[]) {
  const known = new Map(all.map(child => [childKey(child), content(child)]));
  for (const child of some) {
    const key = childKey(child);
    if (known.get(key) !== content(child)) throw failure("ARCHIVE_MOVE_INCOMPLETE", `the two locations hold ${known.has(key) ? "different content for" : "different records:"} ${key}; both are kept`);
  }
}

/**
 * Both sides hold the Run: the records must match one by one before a side is removed. Tags may differ only while the
 * current Run is marked archived, i.e. after an interrupted move; otherwise the archive holds some earlier copy.
 */
async function assertSameRun(from: Stores, fromRow: RunRow, to: Stores, toRow: RunRow): Promise<Child[]> {
  const interrupted = Boolean(fromRow.value.archived && toRow.value.archived);
  const comparable = ({ archived: _archived, tags, ...run }: Run) => ({ ...run, ...(interrupted ? {} : { tags: tags ?? [] }) });
  if (!isDeepStrictEqual(comparable(fromRow.value), comparable(toRow.value))) throw failure("ARCHIVE_MOVE_INCOMPLETE", "the two locations hold different Run records; both are kept");
  const [children, others] = [await childrenOf(from, fromRow.value.id), await childrenOf(to, toRow.value.id)];
  assertWithin(children, others); assertWithin(others, children);
  return children;
}

const publishErrors: PublishErrors = {
  conflict: message => failure("ARCHIVE_MOVE_INCOMPLETE", message),
  unknown: (operation, cause) => Object.assign(failure("ARCHIVE_MOVE_INCOMPLETE", `${operation}: ${reasonOf(cause)}`), { cause }),
  transient: isTransientFailure
};

/** Write the whole Run to `to`, the Run record last. Records an earlier attempt left there are reused only when identical. */
async function copyRun(from: Stores, to: Stores, run: Run, beforePublish: () => Promise<void>): Promise<Child[]> {
  const children = await childrenOf(from, run.id);
  assertWithin(await childrenOf(to, run.id), children);
  const values = (entity: ChildEntity) => children.filter(child => child.entity === entity).map(child => child.row.value);
  await publishImportedRun(to, { run, steps: values("step"), artifacts: values("artifact"), externals: values("external"), reviews: values("review") } as ImportedRunRecords, { errors: publishErrors, beforePublish });
  return children;
}

/** The Run record goes first, so a side never shows a Run with missing records. Changed records are not deleted. */
async function removeRun(stores: Stores, row: RunRow, children: Child[]) {
  await stores.run.delete({}, row.value.id, { expectedRevision: row.revision });
  await removeChildren(stores, children);
}
async function removeChildren(stores: Stores, children: Child[]) {
  await runConcurrently(children, ({ entity, row }) => removeChild(stores[entity], row));
}
/** After a failure that may pass, the record tells whether it was deleted; if not, the same revision is deleted again. */
async function removeChild(store: ValueStore, row: StoredValue, tries = WRITE_TRIES): Promise<void> {
  try { await store.delete({}, row.id, { expectedRevision: row.revision }); }
  catch (error) {
    const passing = isTransientFailure(error);
    if (!passing && tries === WRITE_TRIES) throw error;
    // Also when a repeated delete is refused: the one before it may have arrived meanwhile.
    if (!await store.get({}, row.id)) return;
    if (!passing || tries <= 1) throw error;
    await removeChild(store, row, tries - 1);
  }
}

/** `from` lost its Run record in an earlier move that `to` completed: remove what is left there. */
async function clearLeftovers(from: Stores, to: Stores, runId: string): Promise<"moved" | "in_place"> {
  const leftovers = await childrenOf(from, runId);
  if (!leftovers.length) return "in_place";
  assertWithin(leftovers, await childrenOf(to, runId));
  await removeChildren(from, leftovers);
  return "moved";
}

async function unfinished<T>(runId: string, operation: "archive" | "restore", action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (errorCode(error) === "STORE_CHANGED") throw error;
    throw Object.assign(failure("ARCHIVE_MOVE_INCOMPLETE", `Run ${runId} was not ${operation === "archive" ? "archived" : "restored"} completely: ${reasonOf(error)}. No record was lost; rerun memsphere archive ${operation === "archive" ? "run" : "restore run"} ${runId}`),
      { cause: error, details: { runId, operation } });
  }
}
