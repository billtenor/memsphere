import { failure } from "../context_control/errors.js";
import { projectGraphRound } from "../context_control/graph-review.js";
import type { Arrival, Artifact, External, GraphRewind, GraphTrigger, Review, ReviewRound, Run, Step } from "../context_control/types.js";
import type { GraphProcedureMemory } from "../memory/ast.js";
import { parseMemoryEntity } from "../memory/store.js";
import { parseMemoryYaml } from "../memory/yaml.js";

/**
 * Snapshot selection (pure). The caller names Artifact versions to cut at; the
 * snapshot carries what those versions actually depended on when they were
 * submitted (never "the latest upstream"), copies every carried record as it
 * is, and reports anything it cannot carry faithfully as an error.
 */

export type SnapshotMode = "full" | "direct";
export const SNAPSHOT_MODES: readonly SnapshotMode[] = ["full", "direct"];
export type CutStage = "submitted" | "reviewed";
export const CUT_STAGES: readonly CutStage[] = ["submitted", "reviewed"];
export type SnapshotCut = { artifactId: string; stage: CutStage };

export type SourceRecords = { run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] };

/** How one carried Step instance is rebuilt. History holds the carried Rounds and their Reviews, in source order. */
export type StepPlan =
  | { kind: "accepted"; artifactId: string; rounds: ReviewRound[]; reviews: Review[] }
  | { kind: "collect" }
  | { kind: "review"; artifactId: string; rounds: ReviewRound[]; reviews: Review[] }
  | { kind: "revise"; artifactId: string; rounds: ReviewRound[]; reviews: Review[] }
  /** Replaced by a rewind that is carried too: kept as the source left it, only as the origin of earlier versions. */
  | { kind: "superseded"; rounds: ReviewRound[]; reviews: Review[] };

export type SelectionPlan = {
  kind: "graph" | "exploration";
  mode: SnapshotMode;
  cuts: SnapshotCut[];
  /** Carried Step instances in source creation order. */
  steps: Step[];
  /** Graph only: how each carried Step instance is rebuilt. */
  plans: Record<string, StepPlan>;
  /** Graph only: the creation trigger of each carried Step, plus collect member triggers that never became a Step. */
  triggers: GraphTrigger[];
  /** Graph only: source rewinds whose target and replacement are both carried; they keep superseded instances superseded. */
  rewinds: GraphRewind[];
  /** Outputs a join of several sources dropped in the source Run (a later output replaced them before it fired). */
  dropped: Array<{ stepId: string; actionId: string; dependencyIndex: number }>;
  artifacts: Artifact[];
  externals: External[];
  reviews: Review[];
};

export function isGraphSource(run: Run): boolean { return Boolean(run.frames?.some(frame => frame.type === "graph")); }

const invalid = (message: string) => failure("SNAPSHOT_CUT_INVALID", message);
const corrupt = (message: string) => failure("SNAPSHOT_SOURCE_CORRUPT", message);

/** Parse the cut list shared by the CLI and the View: a non-empty list of {artifactId, stage}, no other fields, no repeats. */
export function parseCuts(value: unknown): SnapshotCut[] {
  if (!Array.isArray(value) || !value.length) throw invalid("--snapshot-at must be a non-empty JSON list, for example [{\"artifactId\":\"artifact-…\",\"stage\":\"reviewed\"}]");
  const seen = new Set<string>();
  return value.map((item, i) => {
    const v = item as Record<string, unknown>;
    if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid(`Cut ${i + 1} must be a JSON object`);
    const extra = Object.keys(v).filter(k => k !== "artifactId" && k !== "stage");
    if (extra.length) throw invalid(`Cut ${i + 1} has unknown fields: ${extra.join(", ")}`);
    if (typeof v.artifactId !== "string" || !v.artifactId.trim()) throw invalid(`Cut ${i + 1} requires artifactId`);
    if (typeof v.stage !== "string" || !CUT_STAGES.includes(v.stage as CutStage)) throw invalid(`Cut ${i + 1} requires stage "submitted" or "reviewed"`);
    if (seen.has(v.artifactId)) throw invalid(`Artifact ${v.artifactId} is listed more than once`);
    seen.add(v.artifactId);
    return { artifactId: v.artifactId, stage: v.stage as CutStage };
  });
}

/** Select the records to carry. Throws on any cut the snapshot cannot carry faithfully. */
export function selectSnapshot(source: SourceRecords, cuts: SnapshotCut[], mode: SnapshotMode): SelectionPlan {
  if (!SNAPSHOT_MODES.includes(mode)) throw failure("INVALID_ARGUMENT", `--mode must be one of ${SNAPSHOT_MODES.join(", ")}`);
  return isGraphSource(source.run) ? selectGraph(source, cuts, mode) : selectExploration(source, cuts, mode);
}

function index(source: SourceRecords) {
  const steps = new Map(source.steps.map(s => [s.id, s]));
  const artifacts = new Map(source.artifacts.map(a => [a.id, a]));
  const externals = new Map(source.externals.map(e => [e.id, e]));
  const step = (id: string, via: string) => { const s = steps.get(id); if (!s) throw corrupt(`${via} references a missing Step: ${id}`); return s; };
  const artifact = (id: string, via: string) => { const a = artifacts.get(id); if (!a) throw corrupt(`${via} references a missing Artifact: ${id}`); return a; };
  const external = (id: string, via: string) => { if (!externals.has(id)) throw corrupt(`${via} references a missing External: ${id}`); return id; };
  return { steps, artifacts, externals, step, artifact, external };
}
type Index = ReturnType<typeof index>;

/** Common checks of every cut: present in the source, submitted, not inside another cut's closure, business rule. */
function checkCuts(idx: Index, cuts: SnapshotCut[], closureOf: (seed: string) => Set<string>, accepted: (a: Artifact) => boolean) {
  for (const cut of cuts) {
    const artifact = idx.artifacts.get(cut.artifactId);
    if (!artifact) throw invalid(`Artifact ${cut.artifactId} is not in the source Run`);
    if (artifact.status !== "submitted") throw invalid(`Artifact ${cut.artifactId} is a draft; cut at a submitted version`);
    // A business write happens when a candidate is accepted. Only an accepted version cut after its review
    // stays accepted in the snapshot; anything else would write business data again from the new Run.
    if (artifact.business && !(cut.stage === "reviewed" && accepted(artifact)))
      throw invalid(`Artifact ${cut.artifactId} writes business data when accepted; cut it only at "reviewed" after it was accepted`);
  }
  for (const cut of cuts) {
    const closure = closureOf(cut.artifactId);
    const inside = cuts.find(other => other !== cut && closure.has(other.artifactId));
    if (inside) throw invalid(`Artifact ${inside.artifactId} is already a dependency of ${cut.artifactId}; list only ${cut.artifactId}`);
  }
}

/** Two current versions of one task: the same Step instance, or one revising the other (also across a rewind). */
function checkCurrent(idx: Index, current: Set<string>) {
  const byStep = new Map<string, string>();
  for (const id of current) {
    const a = idx.artifacts.get(id)!;
    const other = byStep.get(a.stepId);
    if (other) throw invalid(`Artifacts ${other} and ${id} are two current versions of the same task`);
    byStep.set(a.stepId, id);
    for (let p = a.revisedFrom; p; p = idx.artifacts.get(p)?.revisedFrom)
      if (current.has(p)) throw invalid(`Artifacts ${p} and ${id} are two current versions of the same task (${id} revises ${p})`);
  }
}

function requireBodies(artifacts: Artifact[], externals: External[]) {
  for (const record of [...artifacts, ...externals]) if (!record.content)
    throw failure("SNAPSHOT_CONTENT_REF_UNSUPPORTED", `${"stepId" in record ? "Artifact" : "External"} ${record.id} ${record.contentRef ? "keeps its body outside the Store (contentRef)" : "has no body"}; snapshots only carry inline bodies`);
}

function frozenProcedure(source: SourceRecords): GraphProcedureMemory {
  const raw = source.run.memorySnapshot?.memories[source.run.memoryRef ?? ""];
  if (!raw) throw corrupt("Graph source Run has no frozen Procedure");
  return parseMemoryEntity("procedures", parseMemoryYaml(raw.payload.content)) as GraphProcedureMemory;
}

const sameIds = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/**
 * Triggers written by older runtimes carry no arrivals; their consumed inputs are on the created Step (or on the
 * trigger itself when no Step was created). Rebuild the arrivals from those recorded inputs, so the snapshot knows
 * which outputs were consumed. A collect source is the finished collect whose members are exactly the recorded
 * inputs. A trigger whose record does not identify one output or one collect stays unresolved; it fails the
 * snapshot only when the snapshot actually needs it (see `need`), so an unrelated branch never blocks a cut.
 */
function withArrivals(source: SourceRecords, procedure: GraphProcedureMemory, triggers: GraphTrigger[]) {
  const unresolved = new Map<string, Error>();
  const need = (t: GraphTrigger) => { const error = unresolved.get(t.id); if (error) throw error; return t; };
  if (triggers.every(t => t.arrivals)) return { triggers, need };
  const steps = new Map(source.steps.map(s => [s.id, s]));
  const owner = new Map(source.artifacts.map(a => [a.id, a.stepId]));
  const rebuilt = triggers.map(t => {
    if (t.arrivals) return t;
    try { return { ...t, arrivals: rebuild(t) }; } catch (error) { unresolved.set(t.id, error as Error); return t; }
  });
  return { triggers: rebuilt, need };
  function rebuild(t: GraphTrigger): Record<string, Arrival> {
    const dep = procedure.actions.find(a => a.id === t.actionId)?.dependencies[t.dependencyIndex];
    if (!dep) throw corrupt(`Trigger ${t.id} does not match the frozen Procedure`);
    const inputs = t.stepId ? steps.get(t.stepId)?.inputs : t.inputs;
    const ids = (key: string) => inputs?.[key]?.filter(r => r.kind === "artifact").map(r => r.id);
    const arrivals: Record<string, Arrival> = {};
    for (const from of typeof dep.from === "string" ? [dep.from] : dep.from) {
      if (from === "START") { arrivals[from] = { kind: "start" }; continue; }
      if (procedure.actions.find(a => a.id === from)?.collect) {
        const matches = source.steps.filter(c => c.source?.actionId === from && c.status === "done" && c.artifact?.mode === "collect"
          && Object.entries(c.artifact.items).every(([key, members]) => sameIds(ids(key) ?? [], members)));
        if (matches.length !== 1 || matches[0].artifact?.mode !== "collect")
          throw corrupt(`Trigger ${t.id} (older format) does not identify which ${from} collect it consumed (${matches.length} match its recorded inputs)`);
        arrivals[from] = { kind: "collect", items: structuredClone(matches[0].artifact.items), stepId: matches[0].id };
        continue;
      }
      const refs = inputs?.[from];
      const stepId = refs?.length === 1 && refs[0].kind === "artifact" ? owner.get(refs[0].id) : undefined;
      if (!stepId) throw corrupt(`Trigger ${t.id} (older format) does not record which ${from} output it consumed`);
      arrivals[from] = { kind: "artifact", id: refs![0].id, stepId };
    }
    return arrivals;
  }
}

/**
 * Outputs that a join of several sources dropped in the source Run: the output was dispatched, no live trigger of
 * that join consumed it and the join does not hold it now, so a later output of the same Action replaced it before
 * the join fired. It counts as dropped only when that later output is carried too; otherwise, at the cut, the join
 * still held this output. Single-source dependencies fire once per output and never drop one.
 */
function droppedArrivals(source: SourceRecords, procedure: GraphProcedureMemory, frame: { triggers: GraphTrigger[]; joins: { actionId: string; dependencyIndex: number; arrivals: Record<string, Arrival> }[]; processedStepIds: string[]; rewinds?: GraphRewind[] }, carried: Iterable<string>, need: (t: GraphTrigger) => GraphTrigger) {
  const retired = new Set(frame.rewinds?.flatMap(r => r.affectedTriggerIds) ?? []);
  const live = frame.triggers.filter(t => !retired.has(t.id));
  const dropped: Array<{ stepId: string; actionId: string; dependencyIndex: number }> = [];
  const carriedSet = new Set(carried);
  const sequence = new Map(source.steps.map(s => [s.id, s.completionSequence ?? -1]));
  for (const stepId of carriedSet) {
    const step = source.steps.find(s => s.id === stepId);
    const from = step?.source?.actionId;
    if (!step || step.status !== "done" || !from || !frame.processedStepIds.includes(stepId)) continue;
    for (const action of procedure.actions) for (const [dependencyIndex, dep] of action.dependencies.entries()) {
      const sources = typeof dep.from === "string" ? [dep.from] : dep.from;
      if (sources.length < 2 || !sources.includes(from)) continue;
      const holds = (arrivals?: Record<string, Arrival>) => { const a = arrivals?.[from]; return !!a && a.kind !== "start" && a.stepId === stepId; };
      // This join's triggers are evidence here: each must be readable.
      for (const t of live) if (t.actionId === action.id && t.dependencyIndex === dependencyIndex) need(t);
      if (live.some(t => t.actionId === action.id && t.dependencyIndex === dependencyIndex && holds(t.arrivals))) continue;
      if (frame.joins.some(j => j.actionId === action.id && j.dependencyIndex === dependencyIndex && holds(j.arrivals))) continue;
      const later = [...live.filter(t => t.actionId === action.id && t.dependencyIndex === dependencyIndex).map(t => t.arrivals),
        ...frame.joins.filter(j => j.actionId === action.id && j.dependencyIndex === dependencyIndex).map(j => j.arrivals)]
        .map(arrivals => arrivals?.[from]).flatMap(a => a && a.kind !== "start" && a.stepId ? [a.stepId] : [])
        .filter(id => (sequence.get(id) ?? -1) > (step.completionSequence ?? -1));
      if (later.some(id => carriedSet.has(id))) dropped.push({ stepId, actionId: action.id, dependencyIndex });
    }
  }
  return dropped;
}

function selectGraph(source: SourceRecords, cuts: SnapshotCut[], mode: SnapshotMode): SelectionPlan {
  const idx = index(source);
  const stored = source.run.frames!.find(f => f.type === "graph")!.graphFrame;
  const procedure = frozenProcedure(source);
  const { triggers: rebuilt, need } = withArrivals(source, procedure, stored.triggers);
  const frame = { ...stored, triggers: rebuilt };
  const triggerOf = new Map(frame.triggers.filter(t => t.stepId).map(t => [t.stepId!, t]));
  const triggerById = new Map(frame.triggers.map(t => [t.id, t]));
  const accepted = (a: Artifact) => { const s = idx.steps.get(a.stepId); return s?.status === "done" && s.artifact?.mode === "produce" && s.artifact.id === a.id; };

  /** Actual dependency closure: Artifact dependencies, the producing Step's inputs and control arrivals, collect members; full also follows revisedFrom. */
  const close = (seeds: string[], history: boolean) => {
    const artifacts = new Set<string>(), steps = new Set<string>(), externals = new Set<string>(), looseTriggers = new Set<string>();
    const visitArtifact = (id: string, via: string) => {
      if (artifacts.has(id)) return;
      const a = idx.artifact(id, via); artifacts.add(id);
      for (const ref of a.dependencies) ref.kind === "external" ? externals.add(idx.external(ref.id, `Artifact ${id}`)) : visitArtifact(ref.id, `Artifact ${id}`);
      visitStep(a.stepId, `Artifact ${id}`);
      if (history && a.revisedFrom) {
        if (!idx.artifacts.has(a.revisedFrom)) throw invalid(`The source Run lacks ${a.revisedFrom}, the earlier version of ${id} (the source may itself be a direct snapshot); use --mode direct`);
        visitArtifact(a.revisedFrom, `Artifact ${id}`);
      }
    };
    // Control arrivals of a trigger, with or without a Step: the outputs that fired it.
    const visitArrivals = (trigger: GraphTrigger, via: string) => {
      for (const arrival of Object.values(need(trigger).arrivals ?? {})) {
        if (arrival.kind === "artifact") visitArtifact(arrival.id, via);
        else if (arrival.kind === "collect" && arrival.stepId) visitStep(arrival.stepId, via);
      }
    };
    const visitStep = (id: string, via: string) => {
      if (steps.has(id)) return;
      const step = idx.step(id, via); steps.add(id);
      for (const refs of Object.values(step.inputs ?? {})) for (const ref of refs) ref.kind === "external" ? externals.add(idx.external(ref.id, `Step ${id}`)) : visitArtifact(ref.id, `Step ${id}`);
      const trigger = triggerOf.get(id);
      if (!trigger) throw corrupt(`Step ${id} has no creation trigger`);
      visitArrivals(trigger, `Trigger of ${id}`);
      if (step.artifact?.mode === "collect") for (const ids of Object.values(step.artifact.items)) for (const member of ids) visitArtifact(member, `Collect ${id}`);
      for (const memberTrigger of trigger.collection?.triggerIds ?? []) {
        const t = triggerById.get(memberTrigger);
        if (!t) throw corrupt(`Collect ${id} references a missing trigger: ${memberTrigger}`);
        if (t.stepId) visitStep(t.stepId, `Collect ${id}`);
        else { looseTriggers.add(t.id); visitArrivals(t, `Collect ${id}`); for (const refs of Object.values(t.inputs ?? {})) for (const ref of refs) ref.kind === "external" ? externals.add(idx.external(ref.id, `Collect ${id}`)) : visitArtifact(ref.id, `Collect ${id}`); }
      }
    };
    for (const seed of seeds) visitArtifact(seed, "Cut");
    return { artifacts, steps, externals, looseTriggers };
  };

  checkCuts(idx, cuts, seed => close([seed], false).artifacts, accepted);
  const current = close(cuts.map(c => c.artifactId), false);
  checkCurrent(idx, current.artifacts);
  const carried = mode === "full" ? close(cuts.map(c => c.artifactId), true) : current;

  const cutOf = new Map(cuts.map(c => [c.artifactId, c]));
  const reviewsOf = (rounds: ReviewRound[]) => source.reviews.filter(r => r.roundId && rounds.some(round => round.id === r.roundId));
  const plans: Record<string, StepPlan> = {};
  const replaced = new Set((frame.rewinds ?? []).filter(r => carried.steps.has(r.targetStepId) && carried.steps.has(r.replacementStepId)).flatMap(r => r.affectedStepIds));
  /** How one carried Step is recreated: the cut decides its stage; every other carried Step is copied as accepted (or superseded across a rewind). */
  const planStep = (stepId: string): StepPlan => {
    const step = idx.steps.get(stepId)!;
    if (step.artifact?.mode === "collect") {
      if (step.status !== "done") throw corrupt(`Collect ${stepId} is used as a control source but has not finished`);
      return { kind: "collect" };
    }
    const carriedVersions = [...carried.artifacts].filter(id => idx.artifacts.get(id)!.stepId === stepId);
    const currentVersion = carriedVersions.find(id => current.artifacts.has(id));
    const cut = currentVersion ? cutOf.get(currentVersion) : undefined;
    const rounds = (step.reviewRounds ?? []).filter(r => carriedVersions.includes(r.artifactId));
    if (cut) {
      const firstCutRound = rounds.findIndex(r => r.artifactId === cut.artifactId);
      const roundsBeforeCut = firstCutRound < 0 ? rounds : rounds.slice(0, firstCutRound);
      if (cut.stage === "submitted") return { kind: "review", artifactId: cut.artifactId, rounds: roundsBeforeCut, reviews: reviewsOf(roundsBeforeCut) };
      const lastCutRound = rounds.filter(r => r.artifactId === cut.artifactId).at(-1);
      const roundsThroughCut = lastCutRound ? rounds.slice(0, rounds.indexOf(lastCutRound) + 1) : roundsBeforeCut;
      const status = lastCutRound ? projectGraphRound(source.run, step, lastCutRound, source.reviews).status : undefined;
      if (status === "passed" || (!lastCutRound && accepted(idx.artifacts.get(cut.artifactId)!))) return { kind: "accepted", artifactId: cut.artifactId, rounds: roundsThroughCut, reviews: reviewsOf(roundsThroughCut) };
      if (status === "changes_requested") return { kind: "revise", artifactId: cut.artifactId, rounds: roundsThroughCut, reviews: reviewsOf(roundsThroughCut) };
      throw invalid(`The review of ${cut.artifactId} has not finished; wait for it to finish or cut at "submitted"`);
    }
    // Every other carried instance holds a version something depended on, so it was accepted: copy that state.
    const result = step.artifact?.mode === "produce" ? step.artifact.id : undefined;
    const acceptedProducer = step.status === "done" && !!result && carriedVersions.includes(result);
    // full reaches earlier versions across rewinds: the replaced instance comes along as the source left it.
    if (!acceptedProducer && replaced.has(stepId)) { const all = step.reviewRounds ?? []; return { kind: "superseded", rounds: all, reviews: reviewsOf(all) }; }
    if (!acceptedProducer || !result) throw corrupt(`Step ${stepId} is not the accepted producer of ${carriedVersions.join(", ")}`);
    return { kind: "accepted", artifactId: result, rounds, reviews: reviewsOf(rounds) };
  };
  for (const stepId of carried.steps) plans[stepId] = planStep(stepId);

  // Rewinds stay only when both ends are carried; a rewind whose replacement is not carried happened after the cut.
  const carriedTriggers = new Set([...carried.steps].map(id => triggerOf.get(id)!.id).concat([...carried.looseTriggers]));
  const cutDependencyHolders = new Set([...current.artifacts].map(id => idx.artifacts.get(id)!.stepId));
  const rewinds = (frame.rewinds ?? []).filter(r => carried.steps.has(r.targetStepId) && carried.steps.has(r.replacementStepId)).map(r => {
    const kept = { ...structuredClone(r), affectedStepIds: r.affectedStepIds.filter(id => carried.steps.has(id)), affectedTriggerIds: r.affectedTriggerIds.filter(id => carriedTriggers.has(id)) };
    const superseded = kept.affectedStepIds.find(id => cutDependencyHolders.has(id));
    if (superseded) throw invalid(`Step ${superseded} holds a cut-point dependency but was replaced by rewind ${r.id} inside the snapshot`);
    return kept;
  });

  const order = new Map(frame.triggers.map((t, i) => [t.id, i]));
  const steps = [...carried.steps].map(id => idx.steps.get(id)!).sort((a, b) => order.get(triggerOf.get(a.id)!.id)! - order.get(triggerOf.get(b.id)!.id)!);
  const triggers = frame.triggers.filter(t => carriedTriggers.has(t.id)).map(t => structuredClone(t));
  const artifacts = source.artifacts.filter(a => carried.artifacts.has(a.id));
  const externals = source.externals.filter(e => carried.externals.has(e.id));
  requireBodies(artifacts, externals);
  const reviews = Object.values(plans).flatMap(p => "reviews" in p ? p.reviews : []);
  return { kind: "graph", mode, cuts, steps, plans, triggers, rewinds, artifacts, externals, reviews, dropped: droppedArrivals(source, procedure, frame, carried.steps, need) };
}

function selectExploration(source: SourceRecords, cuts: SnapshotCut[], mode: SnapshotMode): SelectionPlan {
  const idx = index(source);
  const close = (seeds: string[], history: boolean) => {
    const artifacts = new Set<string>(), externals = new Set<string>();
    const visit = (id: string, via: string) => {
      if (artifacts.has(id)) return;
      const a = idx.artifact(id, via); artifacts.add(id);
      for (const ref of a.dependencies) ref.kind === "external" ? externals.add(idx.external(ref.id, `Artifact ${id}`)) : visit(ref.id, `Artifact ${id}`);
      if (history && a.revisedFrom) {
        if (!idx.artifacts.has(a.revisedFrom)) throw invalid(`The source Run lacks ${a.revisedFrom}, the earlier version of ${id} (the source may itself be a direct snapshot); use --mode direct`);
        visit(a.revisedFrom, `Artifact ${id}`);
      }
    };
    for (const seed of seeds) visit(seed, "Cut");
    return { artifacts, externals };
  };
  checkCuts(idx, cuts, seed => close([seed], false).artifacts, () => true);
  const current = close(cuts.map(c => c.artifactId), false);
  checkCurrent(idx, current.artifacts);
  const carried = mode === "full" ? close(cuts.map(c => c.artifactId), true) : current;
  const cutOf = new Map(cuts.map(c => [c.artifactId, c]));
  const reviews = source.reviews.filter(r => carried.artifacts.has(r.artifactId) && cutOf.get(r.artifactId)?.stage !== "submitted");
  for (const cut of cuts) if (cut.stage === "reviewed" && source.reviews.some(r => r.artifactId === cut.artifactId && r.status !== "submitted" && r.status !== "cancelled"))
    throw invalid(`The review of ${cut.artifactId} has not finished; wait for it to finish or cut at "submitted"`);
  for (const review of reviews) for (const material of review.exploration?.materials ?? []) {
    if (material.kind === "external") carried.externals.add(idx.external(material.id, `Review ${review.id}`));
    else if (!carried.artifacts.has(material.id)) throw invalid(`Review ${review.id} refers to Artifact ${material.id}, which the snapshot does not carry; add it to --snapshot-at`);
  }
  const artifacts = source.artifacts.filter(a => carried.artifacts.has(a.id));
  const externals = source.externals.filter(e => carried.externals.has(e.id));
  requireBodies(artifacts, externals);
  const stepIds = new Set(artifacts.map(a => a.stepId));
  const steps = [...stepIds].map(id => idx.step(id, "Artifact"));
  return { kind: "exploration", mode, cuts, steps, plans: {}, triggers: [], rewinds: [], artifacts, externals, reviews, dropped: [] };
}
