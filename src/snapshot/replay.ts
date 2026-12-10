import { MemoryValueStore } from "../data/memory-value-store.js";
import { failure } from "../context_control/errors.js";
import { ContextControl, type Stores } from "../context_control/service.js";
import { ENTITIES, modelId, storeId, type Entity } from "../context_control/model-assets.js";
import type { Artifact, External, Review, Run, Step } from "../context_control/types.js";
import type { SelectionPlan, SourceRecords } from "./select.js";

/** All records of one new Run, keyed by entity, as the replay produced them. */
export type RunRecords = { run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] };

const noContentReader = async () => { throw failure("SNAPSHOT_CONTENT_REF_UNSUPPORTED", "Snapshots only carry inline content"); };

function memoryStores(): Stores {
  return Object.fromEntries(ENTITIES.map(entity => [entity, new MemoryValueStore(storeId(entity), modelId(entity))])) as unknown as Stores;
}

async function readAll(stores: Stores, runId: string): Promise<RunRecords> {
  const rows = async <T>(entity: Entity): Promise<T[]> => {
    const out: T[] = []; let cursor: string | undefined;
    do {
      const page = await stores[entity].list({}, { limit: 1000, cursor });
      for (const item of page.items) if (entity === "run" ? item.id === runId : item.id.startsWith(`${runId}/`)) out.push((await stores[entity].get({}, item.id))!.value as T);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  };
  const [run] = await rows<Run>("run");
  if (!run) throw failure("INVALID_STATE", "Replay produced no Run");
  return { run, steps: await rows("step"), artifacts: await rows("artifact"), externals: await rows("external"), reviews: await rows("review") };
}

/** Build the new Run in memory through the runtime's import operations and return its records. */
export async function replaySnapshot(input: { source: SourceRecords; plan: SelectionPlan; runId: string; name: string; createdAt: string; extra: Pick<Run, "tags" | "origin"> }): Promise<RunRecords> {
  const { source, plan, runId } = input;
  const stores = memoryStores();
  const service = new ContextControl(stores, noContentReader);
  if (plan.kind === "exploration") {
    const run: Run = { id: runId, name: input.name, status: "running", language: source.run.language, createdAt: input.createdAt, ...structuredClone(input.extra) };
    await service.importExploration({ run, steps: plan.steps, artifacts: plan.artifacts, externals: plan.externals, reviews: plan.reviews });
    await service.snapshot(runId);
    return readAll(stores, runId);
  }
  if (!source.run.memorySnapshot || !source.run.memoryRef) throw failure("SNAPSHOT_SOURCE_CORRUPT", "Graph source Run has no frozen Memory snapshot");
  const triggerOf = new Map(plan.triggers.filter(t => t.stepId).map(t => [t.stepId!, t]));
  const artifact = new Map(plan.artifacts.map(a => [a.id, a]));
  const importedTriggers = new Set(plan.triggers.map(t => t.id));

  await service.withGraph(async graph => {
    await graph.importRun({ id: runId, name: input.name, language: source.run.language, createdAt: input.createdAt, memoryRef: source.run.memoryRef!, memorySnapshot: source.run.memorySnapshot!,
      permissionConfig: source.run.permissionConfig, reviewConfig: source.run.reviewConfig, schemaContracts: source.run.schemaContracts, extra: input.extra });
    for (const external of plan.externals) await graph.importExternal(runId, external);
    for (const trigger of plan.triggers) if (!trigger.stepId) await graph.importTrigger(runId, trigger);
    // Steps are created in source creation order; finished Steps then complete in source completion order,
    // so the completion sequence that later dispatch follows matches the source.
    const importedSteps = new Set<string>(), created = new Set<string>();
    for (const step of plan.steps) {
      await graph.importStep(runId, { step, trigger: triggerOf.get(step.id)!, importedStepIds: importedSteps, importedTriggerIds: importedTriggers });
      importedSteps.add(step.id);
    }
    const finished = plan.steps.filter(s => plan.plans[s.id].kind === "accepted" || plan.plans[s.id].kind === "collect")
      .sort((a, b) => (a.completionSequence ?? Infinity) - (b.completionSequence ?? Infinity));
    const open = plan.steps.filter(s => !finished.includes(s));
    for (const step of [...finished, ...open]) {
      const how = plan.plans[step.id];
      if (how.kind === "collect") { await graph.importCollect(runId, step.id, (step.artifact as { items: Record<string, string[]> }).items, step.endedAt); continue; }
      if (how.kind === "superseded") { await graph.importSuperseded(runId, step.id, { step, history: { rounds: how.rounds, reviews: how.reviews } }); continue; }
      const history = { rounds: how.rounds, reviews: how.reviews };
      if (how.kind === "accepted") await graph.importAccepted(runId, step.id, { artifact: artifact.get(how.artifactId)!, history, startedAt: step.startedAt, endedAt: step.endedAt,
        ...(step.businessReceipt?.artifactId === how.artifactId ? { businessReceipt: step.businessReceipt } : {}) });
      else await graph.importCandidate(runId, step.id, { artifact: artifact.get(how.artifactId)!, history, next: how.kind, startedAt: step.startedAt, endedAt: step.endedAt });
      created.add(how.artifactId);
    }
    // Earlier versions that are no Step's current result.
    for (const version of plan.artifacts) if (!created.has(version.id)) await graph.importArtifact(runId, version);
    await graph.importRewinds(runId, plan.rewinds);
    await graph.finishImport(runId, plan.dropped);
    await graph.snapshot(runId);
  });
  return readAll(stores, runId);
}

/** The replay must hold every carried Artifact and External exactly as the source holds it (an External only changes its Run). */
export function verifyReplay(plan: SelectionPlan, run: RunRecords): void {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const artifacts = new Map(run.artifacts.map(a => [a.id, a])), externals = new Map(run.externals.map(e => [e.id, e]));
  if (artifacts.size !== plan.artifacts.length || plan.artifacts.some(a => !same(artifacts.get(a.id), a))) throw failure("INVALID_STATE", "Replay did not carry the selected Artifacts as they are");
  if (externals.size !== plan.externals.length || plan.externals.some(e => !same(externals.get(e.id), { ...e, runId: run.run.id }))) throw failure("INVALID_STATE", "Replay did not carry the selected Externals as they are");
}
