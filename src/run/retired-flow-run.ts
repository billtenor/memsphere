import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { discoverLegacyRuns, type LegacyRoots, type LegacyRunEntry } from "../migration/legacy-flow-run-source.js";

/**
 * The only place that recognizes retired flow Runs.
 *
 * Discovery (both layouts, active and archived roots, and the "under both roots" conflict) is the migration tool's
 * own; this module only adds a summary that any record version can provide, so listings can mark flow Runs as
 * needing migration and every other command can refuse them with one next step. It never depends on the flow Run
 * runtime; the migration tool does not depend on it either.
 */

/** running: continue or abandon with old memsphere first. finished/archived: migrate with `migrate run-flow-graph`. */
export type RetiredFlowRunState = "running" | "finished" | "archived";

export type RetiredFlowRun = {
  id: string;
  state: RetiredFlowRunState;
  /** The recorded status when the record is readable: running, done or abandoned. */
  status?: string;
  name?: string;
  procedureName?: string;
  createdAt?: string;
  updatedAt?: string;
  /** Review ids recorded on the Run, so a Review handle of a flow Run is recognized too. */
  reviewIds: string[];
  entry: LegacyRunEntry;
};

export class RetiredFlowRunError extends Error {
  readonly code = "FLOW_RUN_RETIRED";
  readonly details: { runId: string; state: RetiredFlowRunState };

  constructor(readonly run: Pick<RetiredFlowRun, "id" | "state">) {
    super(run.state === "running"
      ? `Run ${run.id} is a flow Run, which this version cannot continue; finish or abandon it with memsphere 0.1.5 first`
      : `Run ${run.id} is a finished flow Run, which this version cannot read or continue; migrate it with memsphere migrate run-flow-graph`);
    this.name = "RetiredFlowRunError";
    this.details = { runId: run.id, state: run.state };
  }
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

/** A summary of one discovered record; an unreadable record is still listed, as running unless archived. */
async function summarize(entry: LegacyRunEntry): Promise<RetiredFlowRun> {
  let record: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(await readFile(entry.mainPath, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed as Record<string, unknown>;
  } catch { /* Listed without details; the migration tool reports the damage. */ }
  const status = text(record.status);
  const state: RetiredFlowRunState = entry.location === "archived" ? "archived"
    : status === "done" || status === "abandoned" ? "finished" : "running";
  const reviews = Array.isArray(record.artifactReviews) ? record.artifactReviews as unknown[] : [];
  const reviewIds = reviews.flatMap(review => review && typeof review === "object" && text((review as Record<string, unknown>).id) ? [String((review as Record<string, unknown>).id)] : []);
  return {
    id: entry.id, state, status, name: text(record.name), procedureName: text(record.procedureName),
    createdAt: text(record.createdAt), updatedAt: text(record.updatedAt), reviewIds, entry
  };
}

/** Every flow Run under the active and archived runs roots, sorted by id. */
export async function listRetiredFlowRuns(roots: LegacyRoots, location?: LegacyRunEntry["location"]): Promise<RetiredFlowRun[]> {
  const entries = (await discoverLegacyRuns(roots)).filter(entry => !location || entry.location === location);
  return Promise.all(entries.map(summarize));
}

export async function findRetiredFlowRun(roots: LegacyRoots, id: string): Promise<RetiredFlowRun | undefined> {
  const entry = (await discoverLegacyRuns(roots)).find(candidate => candidate.id === id);
  return entry ? summarize(entry) : undefined;
}

/** Throws {@link RetiredFlowRunError} when `id` is a flow Run. */
export async function assertNotRetiredFlowRun(roots: LegacyRoots, id: string): Promise<void> {
  const run = await findRetiredFlowRun(roots, id);
  if (run) throw new RetiredFlowRunError(run);
}

/** The roots of a Project whose runs root is known; the archive root is its sibling `archives`. */
export function retiredFlowRoots(runsRoot: string, archiveRoot = join(dirname(runsRoot), "archives")): LegacyRoots {
  return { runsRoot, archiveRoot };
}

/** Throws {@link RetiredFlowRunError} when `reviewId` belongs to a flow Run. */
export async function assertNotRetiredFlowReview(roots: LegacyRoots, reviewId: string): Promise<void> {
  for (const run of await listRetiredFlowRuns(roots)) {
    if (run.reviewIds.includes(reviewId)) throw new RetiredFlowRunError(run);
  }
}
