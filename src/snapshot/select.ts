import { createHash } from "node:crypto";
import { failure } from "../context_control/errors.js";
import { graphReviewId, projectGraphRound } from "../context_control/graph-review.js";
import type { Artifact, External, Ref, Review, Run, Step } from "../context_control/types.js";

/**
 * Snapshot selection (pure). By Human decision the snapshot does not
 * reconstruct a point in time: content is the target task's actual dependency
 * closure, identified by versions; records inside it are exported as they are now.
 */

export type SnapshotTier = "full" | "no-review" | "structure";
export const SNAPSHOT_TIERS: readonly SnapshotTier[] = ["full", "no-review", "structure"];

export type SnapshotLocator =
  | { kind: "step"; stepId: string; attempt: "first" | { rework: string } }
  | { kind: "review"; reviewId: string }
  | { kind: "artifact"; artifactId: string };

export type SourceRecords = { run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] };

export type ItemStatus = "included" | "trimmed" | "skipped_content_ref" | "missing" | "confirmed_empty" | "not_frozen_by_source";
export type ManifestItem = {
  kind: "step" | "artifact" | "external" | "review" | "memory" | "trigger";
  id: string; status: ItemStatus;
  stepId?: string; actionId?: string;
  contentType?: string; bytes?: number; sha256?: string;
  reason?: string;
  /** Set for records the snapshot Run created itself rather than copied from the source. */
  generated?: "scheduled" | "review_round";
};
/** One actual dependency or control edge, in the order the task received it. */
export type ManifestEdge = { to: { kind: "step" | "artifact"; id: string }; from: { kind: "step" | "artifact" | "external"; id: string }; group: string; order: number; relation: "input" | "dependency" | "control" };

export type StartPoint =
  | { mode: "first"; stepId: string }
  | { mode: "rework"; stepId: string; candidateId: string; roundId: string }
  | { mode: "review"; stepId: string; candidateId: string; roundId: string; actorId: string; reviewId: string }
  | { mode: "artifact-review"; stepId: string; candidateId: string; roundId: string }
  | { mode: "artifact-accepted"; stepId: string; candidateId: string }
  | { mode: "exploration-artifact"; artifactId: string }
  | { mode: "exploration-review"; artifactId: string; reviewId: string };

export type SelectionPlan = {
  kind: "graph" | "exploration";
  start: StartPoint;
  tier: SnapshotTier;
  /** Predecessor Step instances in source completion order, then the target Step (graph only). */
  steps: Step[];
  /** Predecessor Step ID → accepted Artifact to import; absent for Steps that stay pending. */
  accepted: Record<string, string>;
  artifacts: Artifact[];
  externals: External[];
  /** Review records to import as history (already filtered by tier). */
  reviews: Review[];
  items: ManifestItem[];
  edges: ManifestEdge[];
  completeness: { result: "complete" | "trimmed_only" | "incomplete"; counts: Record<ItemStatus, number> };
};

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const own = <T extends object>(value: T, key: PropertyKey) => Object.hasOwn(value, key);

export function isGraphSource(run: Run): boolean { return Boolean(run.frames?.some(frame => frame.type === "graph")); }

export function parseLocator(value: unknown): SnapshotLocator {
  const v = value as Record<string, unknown>;
  if (!v || typeof v !== "object") throw failure("INVALID_ARGUMENT", "Locator must be a JSON object");
  const text = (key: string) => { if (typeof v[key] !== "string" || !(v[key] as string).trim()) throw failure("INVALID_ARGUMENT", `Locator ${String(v.kind)} requires ${key}`); return v[key] as string; };
  if (v.kind === "step") {
    const attempt = v.attempt ?? "first";
    if (attempt === "first") return { kind: "step", stepId: text("stepId"), attempt };
    const rework = (attempt as { rework?: unknown })?.rework;
    if (typeof rework !== "string" || !rework.trim()) throw failure("INVALID_ARGUMENT", "Locator attempt must be \"first\" or {\"rework\": \"<roundId>\"}");
    return { kind: "step", stepId: text("stepId"), attempt: { rework } };
  }
  if (v.kind === "review") return { kind: "review", reviewId: text("reviewId") };
  if (v.kind === "artifact") return { kind: "artifact", artifactId: text("artifactId") };
  throw failure("INVALID_ARGUMENT", "Locator kind must be step, review or artifact");
}

function bodyInfo(record: Artifact | External): { status: ItemStatus; contentType?: string; bytes?: number; sha256?: string } {
  if (record.content) {
    const bytes = Buffer.byteLength(record.content.payload.content, "utf8");
    return { status: "included", contentType: record.content.payload.contentType, bytes, sha256: sha256(record.content.payload.content) };
  }
  if (record.contentRef) return { status: "skipped_content_ref", sha256: record.contentRef.sha256 };
  return { status: "missing" };
}

/** Select a snapshot plan from the current source records. Throws on corrupt or ambiguous sources. */
export function selectSnapshot(source: SourceRecords, locator: SnapshotLocator, tier: SnapshotTier): SelectionPlan {
  if (!SNAPSHOT_TIERS.includes(tier)) throw failure("INVALID_ARGUMENT", `Unsupported snapshot tier: ${tier}`);
  return isGraphSource(source.run) ? selectGraph(source, locator, tier) : selectExploration(source, locator, tier);
}

function index(source: SourceRecords) {
  const steps = new Map(source.steps.map(s => [s.id, s]));
  const artifacts = new Map(source.artifacts.map(a => [a.id, a]));
  const externals = new Map(source.externals.map(e => [e.id, e]));
  const requireStep = (id: string, via: string) => { const s = steps.get(id); if (!s) throw failure("SNAPSHOT_SOURCE_CORRUPT", `${via} references a missing Step: ${id}`); return s; };
  const requireArtifact = (id: string, via: string) => { const a = artifacts.get(id); if (!a) throw failure("SNAPSHOT_SOURCE_CORRUPT", `${via} references a missing Artifact: ${id}`); return a; };
  const requireExternal = (id: string, via: string) => { const e = externals.get(id); if (!e) throw failure("SNAPSHOT_SOURCE_CORRUPT", `${via} references a missing External: ${id}`); return e; };
  return { steps, artifacts, externals, requireStep, requireArtifact, requireExternal };
}

function resolveGraphStart(source: SourceRecords, locator: SnapshotLocator, idx: ReturnType<typeof index>): StartPoint {
  if (locator.kind === "step") {
    const step = idx.requireStep(locator.stepId, "Locator");
    if (locator.attempt === "first") return { mode: "first", stepId: step.id };
    const roundId = locator.attempt.rework;
    const round = step.reviewRounds?.find(r => r.id === roundId);
    if (!round) throw failure("SNAPSHOT_LOCATOR_INVALID", `Step ${step.id} has no Review Round ${roundId}`);
    // The Round's formal decision, not any single (possibly advisory) vote, makes it a rework start.
    if (projectGraphRound(source.run, step, round, source.reviews).status !== "changes_requested") throw failure("SNAPSHOT_LOCATOR_INVALID", `Round ${roundId} was not decided as changes requested; it is not a rework start`);
    requireNonBusiness(idx.requireArtifact(round.artifactId, `Round ${roundId}`), "rework");
    return { mode: "rework", stepId: step.id, candidateId: round.artifactId, roundId };
  }
  if (locator.kind === "review") {
    const review = source.reviews.find(r => r.id === locator.reviewId);
    if (!review) throw failure("SNAPSHOT_LOCATOR_INVALID", `Review not found: ${locator.reviewId}`);
    if (!review.roundId || review.reviewer.role !== "reviewer" || !review.reviewer.actorId) throw failure("SNAPSHOT_LOCATOR_INVALID", `Review ${review.id} is not a formal Reviewer assignment`);
    const step = source.steps.find(s => s.reviewRounds?.some(r => r.id === review.roundId));
    if (!step) throw failure("SNAPSHOT_SOURCE_CORRUPT", `Review ${review.id} references a missing Round ${review.roundId}`);
    requireNonBusiness(idx.requireArtifact(review.artifactId, `Review ${review.id}`), "Reviewer");
    return { mode: "review", stepId: step.id, candidateId: review.artifactId, roundId: review.roundId, actorId: review.reviewer.actorId, reviewId: review.id };
  }
  const artifact = idx.requireArtifact(locator.artifactId, "Locator");
  if (artifact.status !== "submitted") throw failure("SNAPSHOT_LOCATOR_INVALID", `Artifact ${artifact.id} is a draft`);
  const step = idx.requireStep(artifact.stepId, `Artifact ${artifact.id}`);
  const round = step.reviewRounds?.find(r => r.artifactId === artifact.id);
  if (round) requireNonBusiness(artifact, "Reviewer");
  return round ? { mode: "artifact-review", stepId: step.id, candidateId: artifact.id, roundId: round.id } : { mode: "artifact-accepted", stepId: step.id, candidateId: artifact.id };
}

/**
 * A business candidate under review or rework writes to a business target that
 * only its own Run froze; the snapshot cannot continue it. Accepted business
 * Artifacts of predecessors are ordinary history and stay exportable.
 */
function requireNonBusiness(candidate: Artifact, start: string) {
  if (candidate.business) throw failure("SNAPSHOT_START_UNSUPPORTED", `Artifact ${candidate.id} is a business Artifact; a ${start} start cannot continue a business write in a snapshot`);
}

function selectGraph(source: SourceRecords, locator: SnapshotLocator, tier: SnapshotTier): SelectionPlan {
  const idx = index(source);
  const start = resolveGraphStart(source, locator, idx);
  if (!("stepId" in start)) throw failure("INVALID_STATE", "Graph start point has no Step");
  const target = idx.requireStep(start.stepId, "Start point");
  const frame = source.run.frames!.find(f => f.type === "graph")!.graphFrame;
  const triggerOf = new Map(frame.triggers.filter(t => t.stepId).map(t => [t.stepId!, t]));
  const controlGaps: Array<{ collect: string; triggerId: string; actionId?: string }> = [];

  const closureSteps = new Set<string>();
  const accepted: Record<string, string> = {};
  const artifactIds = new Set<string>(), externalIds = new Set<string>();
  const edges: ManifestEdge[] = [];
  const visitArtifact = (id: string, via: string) => {
    const artifact = idx.requireArtifact(id, via);
    if (artifactIds.has(id)) return;
    artifactIds.add(id);
    artifact.dependencies.forEach((ref, order) => {
      edges.push({ to: { kind: "artifact", id }, from: ref, group: "dependencies", order, relation: "dependency" });
      if (ref.kind === "external") { idx.requireExternal(ref.id, `Artifact ${id}`); externalIds.add(ref.id); }
      else visitArtifact(ref.id, `Artifact ${id}`);
    });
    if (artifact.stepId !== target.id) visitStep(artifact.stepId, `Artifact ${id}`, id);
  };
  const visitStep = (id: string, via: string, acceptedId?: string) => {
    const step = idx.requireStep(id, via);
    if (acceptedId && id !== target.id) {
      if (step.status !== "done" || step.artifact?.mode !== "produce" || step.artifact.id !== acceptedId) throw failure("SNAPSHOT_SOURCE_CORRUPT", `Step ${id} is not the accepted producer of ${acceptedId}`);
      accepted[id] = acceptedId;
    }
    if (closureSteps.has(id)) return;
    closureSteps.add(id);
    for (const [group, refs] of Object.entries(step.inputs ?? {})) refs.forEach((ref: Ref, order) => {
      edges.push({ to: { kind: "step", id }, from: ref, group, order, relation: "input" });
      if (ref.kind === "artifact") visitArtifact(ref.id, `Step ${id}`);
      else { idx.requireExternal(ref.id, `Step ${id}`); externalIds.add(ref.id); }
    });
    // Control sources (collect results, including empty ones) may carry no Artifact reference.
    const trigger = triggerOf.get(id);
    if (!trigger) throw failure("SNAPSHOT_SOURCE_CORRUPT", `Step ${id} has no creation trigger`);
    Object.entries(trigger.arrivals ?? {}).forEach(([group, arrival], order) => {
      if (arrival.kind === "start" || !arrival.stepId) return;
      edges.push({ to: { kind: "step", id }, from: { kind: "step", id: arrival.stepId }, group, order, relation: "control" });
      const sourceStep = idx.requireStep(arrival.stepId, `Trigger of ${id}`);
      if (sourceStep.artifact?.mode === "collect") { if (!closureSteps.has(sourceStep.id)) { closureSteps.add(sourceStep.id); visitControl(sourceStep); } }
      else if (arrival.kind === "artifact") visitArtifact(arrival.id, `Trigger of ${id}`);
    });
  };
  const visitControl = (collect: Step) => {
    // A collect's members and its own arrivals are recorded as edges, in their groups and order.
    for (const [group, ids] of Object.entries(collect.artifact?.mode === "collect" ? collect.artifact.items : {})) ids.forEach((id, order) => {
      edges.push({ to: { kind: "step", id: collect.id }, from: { kind: "artifact", id }, group: `collect:${group}`, order, relation: "input" });
      visitArtifact(id, `Collect ${collect.id}`);
    });
    const trigger = triggerOf.get(collect.id);
    Object.entries(trigger?.arrivals ?? {}).forEach(([group, arrival], order) => {
      if (arrival.kind !== "start" && arrival.stepId) edges.push({ to: { kind: "step", id: collect.id }, from: { kind: "step", id: arrival.stepId }, group, order, relation: "control" });
    });
    // Control triggers that never became a Step (a dependency whose condition was false) are evidence the
    // collect relied on; the snapshot cannot rebuild them, so each one is reported as a gap.
    for (const triggerId of trigger?.collection?.triggerIds ?? []) {
      const member = frame.triggers.find(t => t.id === triggerId);
      if (!member?.stepId) controlGaps.push({ collect: collect.id, triggerId, actionId: member?.actionId });
    }
    for (const arrival of Object.values(trigger?.arrivals ?? {})) if (arrival.kind !== "start" && arrival.stepId) {
      const sourceStep = idx.requireStep(arrival.stepId, `Trigger of ${collect.id}`);
      if (sourceStep.artifact?.mode === "collect") { if (!closureSteps.has(sourceStep.id)) { closureSteps.add(sourceStep.id); visitControl(sourceStep); } }
      else if (arrival.kind === "artifact") visitArtifact(arrival.id, `Trigger of ${collect.id}`);
    }
  };
  visitStep(target.id, "Start point");
  if ("candidateId" in start) visitArtifact(start.candidateId, "Start point");

  // Review history: all Reviews of included Artifacts, except the target Round for a Reviewer start
  // when the tier removes Reviews; later rounds on the same candidate are excluded by round order.
  const candidateId = "candidateId" in start ? start.candidateId : undefined;
  const roundOrder = new Map<string, number>();
  for (const step of source.steps) (step.reviewRounds ?? []).forEach((round, i) => roundOrder.set(round.id, i));
  const startRoundIndex = "roundId" in start ? roundOrder.get(start.roundId) ?? Number.POSITIVE_INFINITY : Number.POSITIVE_INFINITY;
  const targetRounds = new Set((target.reviewRounds ?? []).map(r => r.id));
  const reviewKeep = (review: Review) => {
    if (!artifactIds.has(review.artifactId)) return false;
    if (review.roundId && targetRounds.has(review.roundId) && (roundOrder.get(review.roundId) ?? 0) > startRoundIndex) return false;
    if (start.mode === "first" && review.artifactId && idx.artifacts.get(review.artifactId)?.stepId === target.id) return false;
    return true;
  };

  // Body status and propagation: a skipped or missing object makes its dependents skipped.
  const status = new Map<string, ItemStatus>();
  const items: ManifestItem[] = [];
  const blockedBy = new Map<string, string>();
  for (const id of externalIds) { const info = bodyInfo(idx.externals.get(id)!); status.set(`external:${id}`, info.status); }
  for (const id of artifactIds) { const info = bodyInfo(idx.artifacts.get(id)!); status.set(`artifact:${id}`, info.status); }
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of artifactIds) {
      if (status.get(`artifact:${id}`) !== "included") continue;
      const bad = idx.artifacts.get(id)!.dependencies.find(ref => status.get(`${ref.kind}:${ref.id}`) !== "included");
      if (bad) { status.set(`artifact:${id}`, "skipped_content_ref"); blockedBy.set(id, `${bad.kind}:${bad.id}`); changed = true; }
    }
  }
  if (candidateId && status.get(`artifact:${candidateId}`) !== "included" && tier !== "structure")
    throw failure("SNAPSHOT_TARGET_SKIPPED", `Start candidate ${candidateId} cannot be exported with its body (contentRef or skipped dependency); use --tier structure`);

  // Steps whose accepted Artifact cannot be imported stay pending, and so does everything after them.
  const importable = (stepId: string): boolean => {
    const step = idx.steps.get(stepId)!;
    if (tier === "structure") return false;
    if (step.artifact?.mode === "collect") return Object.values(step.artifact.items).flat().every(id => importable(idx.artifacts.get(id)!.stepId));
    const id = accepted[stepId];
    return Boolean(id) && status.get(`artifact:${id}`) === "included" && Object.values(step.inputs ?? {}).flat().every(ref => ref.kind === "artifact" ? importable(idx.artifacts.get(ref.id)!.stepId) : status.get(`external:${ref.id}`) === "included");
  };
  const ordered = [...closureSteps].filter(id => id !== target.id).map(id => idx.steps.get(id)!)
    .sort((a, b) => (a.completionSequence ?? 0) - (b.completionSequence ?? 0) || a.id.localeCompare(b.id));
  const importedAccepted: Record<string, string> = {};
  for (const step of ordered) if (step.artifact?.mode === "produce" && importable(step.id)) importedAccepted[step.id] = accepted[step.id];

  const keptArtifacts = tier === "structure" ? [] : source.artifacts.filter(a => artifactIds.has(a.id) && status.get(`artifact:${a.id}`) === "included"
    && (a.stepId === target.id ? a.id === candidateId : Object.values(importedAccepted).includes(a.id) || ordered.some(s => s.artifact?.mode === "collect" && Object.values(s.artifact.items).flat().includes(a.id))));
  const keptIds = new Set(keptArtifacts.map(a => a.id));
  const keptExternals = tier === "structure" ? [] : source.externals.filter(e => externalIds.has(e.id) && status.get(`external:${e.id}`) === "included");
  const reworkRound = start.mode === "rework" ? start.roundId : undefined;
  const keptReviews = source.reviews.filter(r => keptIds.has(r.artifactId) && reviewKeep(r) && (tier === "full" || (reworkRound !== undefined && r.roundId === reworkRound)));

  for (const step of [...ordered, target]) items.push({ kind: "step", id: step.id, status: "included", actionId: step.source?.actionId });
  for (const id of externalIds) {
    const e = idx.externals.get(id)!, info = bodyInfo(e);
    items.push({ kind: "external", id, ...info, status: tier === "structure" ? "trimmed" : status.get(`external:${id}`)! });
  }
  for (const id of artifactIds) {
    const a = idx.artifacts.get(id)!, info = bodyInfo(a);
    const st = status.get(`artifact:${id}`)!;
    items.push({ kind: "artifact", id, stepId: a.stepId, ...info, status: tier === "structure" && st === "included" ? "trimmed" : st, ...(blockedBy.has(id) ? { reason: `depends on ${blockedBy.get(id)}, which cannot be exported with its body` } : {}) });
  }
  for (const review of source.reviews.filter(r => artifactIds.has(r.artifactId) && reviewKeep(r)))
    items.push({ kind: "review", id: review.id, status: keptReviews.includes(review) ? "included" : "trimmed" });
  for (const gap of controlGaps) items.push({ kind: "trigger", id: gap.triggerId, stepId: gap.collect, ...(gap.actionId ? { actionId: gap.actionId } : {}), status: "missing",
    reason: `collect ${gap.collect} relied on a control trigger${gap.actionId ? ` of ${gap.actionId}` : ""} that has no Step instance; the snapshot cannot rebuild it` });
  // Each exported Round froze its assignments; a Review row the source lost is a gap, named per assignment.
  const present = new Set(source.reviews.map(r => r.id));
  for (const step of [...ordered, target]) for (const round of step.reviewRounds ?? []) {
    if (!reviewKeep({ artifactId: round.artifactId, roundId: round.id } as Review)) continue;
    for (const actorId of Object.keys(round.reviewConfig.reviewers)) {
      const id = graphReviewId(round.id, actorId);
      if (!present.has(id)) items.push({ kind: "review", id, status: "missing", reason: `Round ${round.id} assigned ${actorId}, but the source has no Review record for it` });
    }
  }
  if (!externalIds.size) items.push({ kind: "external", id: "*", status: "confirmed_empty" });
  if (!source.run.memorySnapshot) items.push({ kind: "memory", id: "*", status: "not_frozen_by_source" });

  return { kind: "graph", start, tier, steps: [...ordered, target], accepted: importedAccepted, artifacts: keptArtifacts, externals: keptExternals, reviews: keptReviews, items, edges, completeness: completeness(items) };
}

function selectExploration(source: SourceRecords, locator: SnapshotLocator, tier: SnapshotTier): SelectionPlan {
  const idx = index(source);
  let start: StartPoint, rootArtifact: string, located: Review | undefined;
  if (locator.kind === "artifact") {
    if (idx.requireArtifact(locator.artifactId, "Locator").status !== "submitted") throw failure("SNAPSHOT_LOCATOR_INVALID", `Artifact ${locator.artifactId} is a draft`);
    start = { mode: "exploration-artifact", artifactId: locator.artifactId }; rootArtifact = locator.artifactId;
  }
  else if (locator.kind === "review") {
    located = source.reviews.find(r => r.id === locator.reviewId);
    if (!located) throw failure("SNAPSHOT_LOCATOR_INVALID", `Review not found: ${locator.reviewId}`);
    start = { mode: "exploration-review", artifactId: located.artifactId, reviewId: located.id }; rootArtifact = located.artifactId;
  } else throw failure("SNAPSHOT_LOCATOR_INVALID", "Free exploration Runs are located by artifact or review");
  const artifactIds = new Set<string>(), externalIds = new Set<string>(), edges: ManifestEdge[] = [];
  const visit = (id: string, via: string) => {
    const artifact = idx.requireArtifact(id, via);
    if (artifactIds.has(id)) return; artifactIds.add(id);
    artifact.dependencies.forEach((ref, order) => {
      edges.push({ to: { kind: "artifact", id }, from: ref, group: "dependencies", order, relation: "dependency" });
      if (ref.kind === "external") { idx.requireExternal(ref.id, `Artifact ${id}`); externalIds.add(ref.id); } else visit(ref.id, `Artifact ${id}`);
    });
  };
  const visitMaterials = (review: Review) => (review.exploration?.materials ?? []).forEach((material, order) => {
    edges.push({ to: { kind: "artifact", id: review.artifactId }, from: material, group: `review:${review.id}`, order, relation: "input" });
    if (material.kind === "external") { idx.requireExternal(material.id, `Review ${review.id}`); externalIds.add(material.id); } else visit(material.id, `Review ${review.id}`);
  });
  visit(rootArtifact, "Start point");
  // Every Review of a closure Artifact is exported as it is now; the locator only chooses the start role.
  // The located Review's frozen materials are its assignment's input and stay in every tier with bodies;
  // in the full tier the materials of every exported Review join the closure too.
  if (located) visitMaterials(located);
  const reviewed = new Set<string>();
  for (let grew = true; grew && tier === "full";) {
    grew = false;
    for (const review of source.reviews) if (artifactIds.has(review.artifactId) && !reviewed.has(review.id)) { reviewed.add(review.id); visitMaterials(review); grew = true; }
  }
  const relevant = source.reviews.filter(r => artifactIds.has(r.artifactId));
  const status = new Map<string, ItemStatus>();
  for (const id of externalIds) status.set(`external:${id}`, bodyInfo(idx.externals.get(id)!).status);
  for (const id of artifactIds) status.set(`artifact:${id}`, bodyInfo(idx.artifacts.get(id)!).status);
  let changed = true;
  while (changed) { changed = false; for (const id of artifactIds) if (status.get(`artifact:${id}`) === "included" && idx.artifacts.get(id)!.dependencies.some(ref => status.get(`${ref.kind}:${ref.id}`) !== "included")) { status.set(`artifact:${id}`, "skipped_content_ref"); changed = true; } }
  if (status.get(`artifact:${rootArtifact}`) !== "included" && tier !== "structure") throw failure("SNAPSHOT_TARGET_SKIPPED", `Start Artifact ${rootArtifact} cannot be exported with its body; use --tier structure`);
  const keptArtifacts = tier === "structure" ? [] : source.artifacts.filter(a => artifactIds.has(a.id) && status.get(`artifact:${a.id}`) === "included");
  const keptIds = new Set(keptArtifacts.map(a => a.id));
  // Structure keeps the task records (whole, as they are) while their results are trimmed.
  const stepIds = new Set((tier === "structure" ? [...artifactIds].map(id => idx.artifacts.get(id)!) : keptArtifacts).map(a => a.stepId));
  const steps = [...stepIds].map(id => idx.requireStep(id, "Artifact"));
  const keptExternals = tier === "structure" ? [] : source.externals.filter(e => externalIds.has(e.id) && status.get(`external:${e.id}`) === "included");
  const materialsKept = (review: Review) => (review.exploration?.materials ?? []).every(m => status.get(`${m.kind}:${m.id}`) === "included");
  const keptReviews = tier === "full" ? relevant.filter(r => keptIds.has(r.artifactId) && materialsKept(r)) : [];
  const stepOf = new Map([...artifactIds].map(id => [idx.artifacts.get(id)!.stepId, id]));
  const items: ManifestItem[] = [
    ...[...stepOf.keys()].map(id => ({ kind: "step" as const, id, status: stepIds.has(id) ? "included" as const : "trimmed" as const })),
    ...[...artifactIds].map(id => { const a = idx.artifacts.get(id)!, info = bodyInfo(a), st = status.get(`artifact:${id}`)!; return { kind: "artifact" as const, id, stepId: a.stepId, ...info, status: tier === "structure" && st === "included" ? "trimmed" as const : st }; }),
    ...[...externalIds].map(id => { const info = bodyInfo(idx.externals.get(id)!); return { kind: "external" as const, id, ...info, status: tier === "structure" ? "trimmed" as const : status.get(`external:${id}`)! }; }),
    ...relevant.map(r => ({ kind: "review" as const, id: r.id, status: keptReviews.includes(r) ? "included" as const : "trimmed" as const,
      ...(tier === "full" && !keptReviews.includes(r) ? { reason: "a frozen material of this Review cannot be exported with its body" } : {}) })),
    ...(externalIds.size ? [] : [{ kind: "external" as const, id: "*", status: "confirmed_empty" as const }]),
    { kind: "memory", id: "*", status: "not_frozen_by_source", reason: "Free exploration Runs have no frozen Memory snapshot" }
  ];
  return { kind: "exploration", start, tier, steps, accepted: {}, artifacts: keptArtifacts, externals: keptExternals, reviews: keptReviews, items, edges, completeness: completeness(items) };
}

/**
 * Align the manifest with what the replay actually wrote. Selected objects the
 * Run did not materialize (a predecessor stayed pending, or the tier trimmed
 * them) are reported as trimmed with the reason; an Artifact or External in the
 * Run that the manifest does not list as included is a broken invariant; Steps
 * and Reviews the runtime generated are listed with their origin.
 */
export function reconcileManifest(items: ManifestItem[], records: { steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] }): Pick<SelectionPlan, "items" | "completeness"> {
  const present = {
    step: new Set(records.steps.map(s => s.id)), artifact: new Set(records.artifacts.map(a => a.id)),
    external: new Set(records.externals.map(e => e.id)), review: new Set(records.reviews.map(r => r.id))
  };
  const out = items.map(item => item.kind !== "memory" && item.kind !== "trigger" && item.id !== "*" && item.status === "included" && !present[item.kind].has(item.id)
    ? { ...item, status: "trimmed" as const, reason: item.kind === "step" ? "not materialized: a predecessor result was trimmed or skipped" : "not materialized in the snapshot Run" }
    : item);
  for (const kind of ["artifact", "external"] as const) for (const id of present[kind])
    if (!out.some(item => item.kind === kind && item.id === id && item.status === "included")) throw failure("INVALID_STATE", `Snapshot ${kind} ${id} is not listed as included in the manifest`);
  // Steps and Reviews the runtime created while taking the imported state over (new pending tasks
  // scheduled from imported results, the new Round of a Reviewer start) are listed as generated, so
  // the manifest and the Run's records name the same objects.
  const listed = (kind: "step" | "review", id: string) => out.some(item => item.kind === kind && item.id === id);
  for (const step of records.steps) if (!listed("step", step.id))
    out.push({ kind: "step", id: step.id, status: "included", actionId: step.source?.actionId, generated: "scheduled", reason: "new task scheduled from imported results; it has no source content" });
  for (const review of records.reviews) if (!listed("review", review.id))
    out.push({ kind: "review", id: review.id, status: "included", generated: "review_round", reason: "assignment of the Round opened by the snapshot start" });
  return { items: out, completeness: completeness(out) };
}

export function completeness(items: ManifestItem[]): SelectionPlan["completeness"] {
  const counts = { included: 0, trimmed: 0, skipped_content_ref: 0, missing: 0, confirmed_empty: 0, not_frozen_by_source: 0 } satisfies Record<ItemStatus, number>;
  for (const item of items) counts[item.status]++;
  const result = counts.missing || counts.skipped_content_ref || counts.not_frozen_by_source ? "incomplete" : counts.trimmed ? "trimmed_only" : "complete";
  return { result, counts };
}

export { own as hasOwn };
