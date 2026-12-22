import { listArchived } from "../archive/store.js";
import type { MemsphereConfig } from "../config.js";
import { failure } from "../context_control/errors.js";
import { filterRuns, type RunListFilter, type RunListRow } from "../context_control/run-query.js";
import { newestFirst, runStoreQuery } from "../context_control/run-store-query.js";
import type { ContextControl } from "../context_control/service.js";
import type { Run } from "../context_control/types.js";
import { listRetiredFlowRuns, retiredFlowRoots } from "../run/retired-flow-run.js";
import { isStorageUnavailable } from "./archive-availability.js";

/** Position of a row in an archive list: newest change first, then ID. */
export type ArchivePosition = { at: number; id: string };
/** One possible row. Its content is read only when a page reaches it; nothing is returned for a row that is not archived. */
export type ArchiveCandidate<T> = ArchivePosition & { read: () => Promise<T | undefined> };
export type ArchivedRunRow = RunListRow & {
  archived: true;
  run?: Run;
  /** Still in the current Stores although the Project configures archive Stores. */
  unmigrated?: true;
  unavailable?: true;
  error?: string;
};
export type ArchivedRunSides = { current?: ContextControl; archive?: ContextControl };
type ArchiveConfig = Pick<MemsphereConfig, "runsRoot" | "archiveRoot">;

const READS = 8;
const RUN_ID = /^run-[A-Za-z0-9_-]+$/;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const order = (a: ArchivePosition, b: ArchivePosition) => newestFirst({ id: a.id, modifiedAt: a.at }, { id: b.id, modifiedAt: b.at });

export const encodeArchivePosition = ({ at, id }: ArchivePosition) => JSON.stringify([at, id]);
export function decodeArchivePosition(position: string | undefined): ArchivePosition | undefined {
  if (position === undefined) return undefined;
  const [at, id] = JSON.parse(position) as [number, string];
  return { at, id };
}

/** Read candidates in order until the page is full and it is known whether another row follows; never more than that. */
export async function readArchivePage<T>(candidates: Array<ArchiveCandidate<T>>, limit: number, after?: ArchivePosition): Promise<{ rows: T[]; next?: ArchivePosition }> {
  const pending = candidates.filter(item => !after || order(after, item) < 0).sort(order);
  const found: Array<{ item: ArchivePosition; row: T }> = [];
  for (let start = 0; start < pending.length && found.length <= limit;) {
    const batch = pending.slice(start, start + Math.min(READS, limit + 1 - found.length));
    start += batch.length;
    const rows = await Promise.all(batch.map(item => item.read()));
    rows.forEach((row, index) => { if (row !== undefined) found.push({ item: batch[index], row }); });
  }
  const page = found.slice(0, limit);
  return { rows: page.map(entry => entry.row), ...(found.length > limit ? { next: { at: page.at(-1)!.item.at, id: page.at(-1)!.item.id } } : {}) };
}

const runRow = (run: Run): ArchivedRunRow => ({ id: run.id, name: run.name, status: run.status, createdAt: run.createdAt, archived: true, ...(run.tags?.length ? { tags: run.tags } : {}), run });

/** The archive's own copy. A damaged record is still listed, so it is not mistaken for a missing one. */
async function readArchived(archive: ContextControl, id: string): Promise<ArchivedRunRow | undefined> {
  try {
    const run = await archive.findRun(id);
    return run && runRow(run);
  } catch (error) {
    if ((error as { code?: string }).code === "ARCHIVE_STORE_UNAVAILABLE") throw error;
    return { id, name: id, status: "unavailable", createdAt: "", archived: true, unavailable: true, error: messageOf(error) };
  }
}

/** An archived Run in the current Stores. After an interrupted move both sides hold it; the archive's record is the one listed. */
async function readUnmoved({ current, archive }: ArchivedRunSides, id: string): Promise<ArchivedRunRow | undefined> {
  let run: Run | undefined;
  try { run = await current!.findRun(id); }
  catch (error) {
    if (isStorageUnavailable(error)) throw error;
    return undefined; // Nothing says this damaged record is archived; the list of current Runs reports it.
  }
  if (!run?.archived || archive && await archive.stores.run.has({}, id)) return undefined;
  return { ...runRow(run), ...(archive ? { unmigrated: true as const } : {}) };
}

/** Every record that may be an archived Run: the archive Stores, the current Stores and archived flow Runs. No Run is read yet. */
export async function archivedRunCandidates(config: ArchiveConfig, sides: ArchivedRunSides): Promise<Array<ArchiveCandidate<ArchivedRunRow>>> {
  const { current, archive } = sides;
  const [inArchive, inCurrent, retired, files] = await Promise.all([
    archive ? runStoreQuery(archive.stores.run).byLastChange() : [],
    current ? runStoreQuery(current.stores.run).byLastChange() : [],
    listRetiredFlowRuns(retiredFlowRoots(config.runsRoot, config.archiveRoot)),
    listArchived({ archiveRoot: config.archiveRoot, kind: "runs" })
  ]);
  const retiredIds = new Set(retired.map(run => run.id));
  if ([...inArchive, ...inCurrent].some(({ id }) => retiredIds.has(id))) throw failure("AMBIGUOUS_RUN", "Run ID exists in both storage sources");
  const archivedAt = new Map(files.map(file => [file.id, file.archivedAt]));
  return [
    ...inArchive.map(({ id, modifiedAt }) => ({ id, at: modifiedAt, read: () => readArchived(archive!, id) })),
    ...inCurrent.map(({ id, modifiedAt }) => ({ id, at: modifiedAt, read: () => readUnmoved(sides, id) })),
    ...retired.filter(run => run.state === "archived").map(run => ({
      id: run.id, at: Date.parse(archivedAt.get(run.id) ?? run.updatedAt ?? run.createdAt ?? "") || 0,
      read: async (): Promise<ArchivedRunRow> => ({ id: run.id, name: run.name ?? run.procedureName ?? run.id, status: run.status ?? "unknown", createdAt: run.createdAt ?? "", archived: true, retiredFlow: true })
    }))
  ];
}

/**
 * One page of archived Runs, last changed first. A complete Run ID is looked up directly among all of them; any other
 * search or tag filter applies to the Runs of this page only, and `searchScope` says so.
 */
export async function listArchivedRuns(config: ArchiveConfig, sides: ArchivedRunSides, filter: RunListFilter, limit: number, after?: ArchivePosition):
  Promise<{ rows: ArchivedRunRow[]; next?: ArchivePosition; searchScope?: "page"; unmigrated: boolean }> {
  const search = filter.search;
  if (search && !after && RUN_ID.test(search)) {
    const row = sides.archive && await readArchived(sides.archive, search) || sides.current && await readUnmoved(sides, search);
    if (row) return { rows: filterRuns([row], filter), unmigrated: Boolean(row.unmigrated) };
  }
  const candidates = await archivedRunCandidates(config, sides);
  if (search && !after) {
    // Only an archived flow Run can still match exactly; the Stores were asked above.
    const row = await candidates.find(item => item.id === search)?.read();
    if (row?.retiredFlow) return { rows: filterRuns([row], filter), unmigrated: false };
  }
  const page = await readArchivePage(candidates, limit, after);
  return {
    rows: filterRuns(page.rows, filter), ...(page.next ? { next: page.next } : {}),
    ...(search || filter.tags || filter.status ? { searchScope: "page" as const } : {}),
    unmigrated: page.rows.some(row => row.unmigrated)
  };
}
