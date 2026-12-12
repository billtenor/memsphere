import { failure } from "./errors.js";
import type { Entity } from "./model-assets.js";
import { Records } from "./records.js";
import type { Artifact, External, Review, Run, Step } from "./types.js";
import type { ValueStore } from "../data/api/value-store.js";

export type RunRecordSet = { run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] };

async function readOnce(stores: Record<Entity, ValueStore>, runId: string, missing: () => Error): Promise<{ records: RunRecordSet; revisions: string }> {
  const records = new Records(stores);
  const run = await records.get<Run>("run", runId, runId);
  if (!run) throw missing();
  const [steps, artifacts, externals, reviews] = await Promise.all([
    records.listRows<Step>("step", runId), records.listRows<Artifact>("artifact", runId), records.listRows<External>("external", runId), records.listRows<Review>("review", runId)
  ]);
  const revisions = JSON.stringify([run.revision, ...[steps, artifacts, externals, reviews].flatMap(rows => (rows as Array<{ value: { id: string }; revision: string }>).map(r => [r.value.id, r.revision]))]);
  return { records: { run: run.value, steps: steps.map(r => r.value), artifacts: artifacts.map(r => r.value), externals: externals.map(r => r.value), reviews: reviews.map(r => r.value) }, revisions };
}

/**
 * Read one Run and all its records from a group of Run Stores. Two consecutive reads must
 * see the same record revisions; a Run that keeps changing is reported, never mixed.
 */
export async function readStableRun(stores: Record<Entity, ValueStore>, runId: string, missing: () => Error): Promise<RunRecordSet> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await readOnce(stores, runId, missing);
    const second = await readOnce(stores, runId, missing);
    if (first.revisions === second.revisions) return first.records;
  }
  throw failure("RUN_CHANGING", `Run ${runId} kept changing while it was read; retry when it is idle`);
}
