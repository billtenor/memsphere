import { MemoryValueStore } from "../data/memory-value-store.js";
import { failure } from "../context_control/errors.js";
import { ContextControl, type Stores } from "../context_control/service.js";
import { ENTITIES, modelId, storeId, type Entity } from "../context_control/model-assets.js";
import type { Artifact, External, Review, ReviewRound, Run, Step } from "../context_control/types.js";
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

/**
 * Slot bindings for the new review Round only. A Reviewer start assigns the
 * located Actor; if neither that Actor nor the Runner can decide, the original
 * deciders stay (also in the Actor's own Slot) so the frozen policy keeps a
 * decision-maker. No permission is copied or widened.
 */
export function restartBindings(round: ReviewRound, actorId?: string): NonNullable<Run["reviewConfig"]>["reviewBindings"] {
  const reviewers = round.reviewConfig.reviewers;
  const decides = (id: string) => reviewers[id]?.permissions.includes("decision.decide") ?? false;
  const runnerDecides = round.reviewConfig.runner.permissions.includes("decision.decide");
  const out: NonNullable<Run["reviewConfig"]>["reviewBindings"] = {};
  for (const [slot, binding] of Object.entries(round.reviewConfig.bindings)) {
    if (binding.skipped || !binding.actorIds.length) { out[slot] = { skip: true }; continue; }
    if (!actorId) { out[slot] = { actorIds: [...binding.actorIds] }; continue; }
    // Deciders stay in every Slot, including the located Actor's own Slot, when
    // neither that Actor nor the Runner can decide.
    const deciders = !decides(actorId) && !runnerDecides ? binding.actorIds.filter(id => id !== actorId && decides(id)) : [];
    const kept = [...(binding.actorIds.includes(actorId) ? [actorId] : []), ...deciders];
    out[slot] = kept.length ? { actorIds: kept } : { skip: true };
  }
  return out;
}

/** Build the new Run in memory through the runtime's import operations and return its records. */
export async function replaySnapshot(input: { source: SourceRecords; plan: SelectionPlan; runId: string; name: string; createdAt: string; extra: Pick<Run, "purpose" | "tags" | "origin"> }): Promise<RunRecords> {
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
  const frame = source.run.frames!.find(f => f.type === "graph")!.graphFrame;
  const triggerOf = new Map(frame.triggers.filter(t => t.stepId).map(t => [t.stepId!, t]));
  const artifact = new Map(plan.artifacts.map(a => [a.id, a]));
  const reviewsOf = (artifactId: string) => plan.reviews.filter(r => r.artifactId === artifactId);
  const roundsOf = (step: Step, until?: string) => {
    const rounds: ReviewRound[] = [];
    for (const round of step.reviewRounds ?? []) {
      if (artifact.has(round.artifactId) && plan.reviews.some(r => r.roundId === round.id)) rounds.push(round);
      if (round.id === until) break;
    }
    return rounds;
  };

  await service.withGraph(async graph => {
    await graph.importRun({ id: runId, name: input.name, language: source.run.language, createdAt: input.createdAt, memoryRef: source.run.memoryRef!, memorySnapshot: source.run.memorySnapshot!,
      permissionConfig: source.run.permissionConfig, reviewConfig: source.run.reviewConfig, schemaContracts: source.run.schemaContracts, extra: input.extra });
    for (const external of plan.externals) await graph.importExternal(runId, external);
    const target = plan.steps.at(-1)!;
    const importedSteps = new Set<string>(), done = new Set<string>();
    const importedTriggers = new Set(plan.steps.flatMap(s => triggerOf.get(s.id) ? [triggerOf.get(s.id)!.id] : []));
    for (const step of plan.steps) {
      const trigger = triggerOf.get(step.id);
      if (!trigger) throw failure("SNAPSHOT_SOURCE_CORRUPT", `Step ${step.id} has no creation trigger`);
      // A Step is imported only when every arrival it was created from is a completed imported Step.
      const ready = Object.values(trigger.arrivals ?? {}).every(a => a.kind === "start" || !a.stepId || done.has(a.stepId));
      if (!ready) continue;
      await graph.importStep(runId, { step, trigger, importedStepIds: importedSteps, importedTriggerIds: importedTriggers });
      importedSteps.add(step.id);
      if (step.id === target.id) break;
      if (step.artifact?.mode === "collect") {
        const members = Object.values(step.artifact.items).flat();
        if (plan.tier !== "structure" && members.every(id => artifact.has(id) && done.has(artifact.get(id)!.stepId))) { await graph.importCollect(runId, step.id, step.artifact.items, step.endedAt); done.add(step.id); }
        continue;
      }
      const acceptedId = plan.accepted[step.id];
      if (!acceptedId || !artifact.has(acceptedId)) continue; // stays pending: its result was trimmed or skipped
      await graph.importAccepted(runId, step.id, { artifact: artifact.get(acceptedId)!, startedAt: step.startedAt, endedAt: step.endedAt,
        ...(plan.tier === "full" ? { history: { rounds: roundsOf(step), reviews: reviewsOf(acceptedId) } } : {}) });
      done.add(step.id);
    }
    if (importedSteps.has(target.id) && plan.tier !== "structure") {
      const start = plan.start;
      if (start.mode === "rework") {
        await graph.importCandidate(runId, target.id, { artifact: artifact.get(start.candidateId)!, next: "revise",
          history: { rounds: roundsOf(target, start.roundId), reviews: plan.reviews.filter(r => artifact.get(r.artifactId)?.stepId === target.id) } });
      } else if (start.mode === "review" || start.mode === "artifact-review") {
        const round = target.reviewRounds!.find(r => r.id === start.roundId)!;
        const history = plan.tier === "full" ? roundsOf(target, start.roundId) : [];
        await graph.importCandidate(runId, target.id, { artifact: artifact.get(start.candidateId)!, next: "review",
          bindings: restartBindings(round, start.mode === "review" ? start.actorId : undefined),
          history: { rounds: history, reviews: plan.reviews.filter(r => history.some(h => h.id === r.roundId)) } });
      } else if (start.mode === "artifact-accepted") {
        await graph.importAccepted(runId, target.id, { artifact: artifact.get(start.candidateId)!, startedAt: target.startedAt, endedAt: target.endedAt });
      }
    }
    await graph.finishImport(runId);
    await graph.snapshot(runId);
  });
  return readAll(stores, runId);
}
