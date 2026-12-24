import { AsyncLocalStorage } from "node:async_hooks";
import type { RunClassification } from "./labels.js";
import { parseArtifactWriteOptions, type ModelArtifactWriteOptions } from "../project/model-artifact.js";
import { schemaRuntime } from "./schema-contract.js";
import type { BusinessReceipt, GraphBusinessStores } from "./business-artifact.js";
import { startSchemaWriting, writingPosition, checkWritingPosition, reportSchemaItem, skipSchemaItem, repeatSchemaItem, assembleSchemaDraft } from "./schema-writing.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../memory/schema-model.js";
import { freezeSchemaContract, resolvedArtifact, sameModel, schemaReviewSources, type ResolvedArtifactSpec } from "./schema-contract.js";
import { createReviewNodes, assertReviewNodes, reviewCommentId } from "../review-nodes.js";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import jsonata from "jsonata";
import type { GraphAction, GraphDependency, GraphProcedureMemory, StatementMemory } from "../memory/ast.js";
import { parseMemoryEntity } from "../memory/store.js";
import { parseMemoryYaml } from "../memory/yaml.js";
import { serializeMemoryYaml } from "../memory/serializer.js";
import { resolveRuleParts } from "../memory/rules.js";
import { CONTEXT_CONTINUITY_UNSUPPORTED, CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY, contextContinuityModes, contextContinuityUnsupportedReason, createControlPlaneSnapshot, isContextContinuity, providerSupportsContextContinuity, type ContextContinuity, type ControlPlaneConfig, type PermissionId, type RunReviewConfiguration } from "../control-plane/index.js";
import { buildRunReviewPreflight, validateRunReviewConfiguration } from "../control-plane/review-preflight.js";
import type { RunProcedureTemplate } from "../procedure-steps/types.js";
import type { ArtifactReviewComment, ArtifactReviewVoteValue } from "../artifact-review.js";
import type { ContentReader, Stores } from "./service.js";
import type { Arrival, Artifact, Body, ContentRef, External, GraphFrame, GraphJoin, GraphRewind, GraphTrigger, Ref, Review, ReviewRound, Run, Snapshot, Step, SubmissionFrame } from "./types.js";
import { Records } from "./records.js";
import { failure } from "./errors.js";
import { graphBody, mimeType, decodeGraphContent, validateGraphBody, validateGraphSpec } from "./graph-content.js";
import { createGraphRound, graphPermissionConfig, graphReviewId, graphScope, pendingGraphReviews, projectGraphRound, requireGraphVote, roundRunnerSelfCheck, RUNNER_REVIEWER, sessionHolderNames, storeGraphComments, type SessionHolderNames } from "./graph-review.js";
import { deriveOutputs } from "./outputs.js";
import { assertContextControlRecord } from "./invariants.js";
import { collectMemberTriggerIds, collectReplayReady, effectiveStep, mergeArrivals, planRewind, requireEffectiveStep, triggerArrivals } from "./graph-rewind.js";
import { systemContextRuntime, type ContextRuntime, type ReviewSessionSweepState } from "./runtime.js";
import { tracksProcessIdentity, type stopRewindWorker } from "./review-process.js";
import { graphEvidence, supplementalDependencies } from "./graph-evidence.js";
import { freezeParticipants, participantContinuity, participantUsesDefault, roundContinuity } from "./review-continuity.js";

const newId = (kind: string) => `${kind}-${randomUUID()}`;
const own = (value: object, key: string) => Object.hasOwn(value, key);
export const isGraphRun = (run: Run) => run.frames?.some(frame => frame.type === "graph") === true;
export const graphRunnerActorConflict = "Graph Actor id runner conflicts with the Runner permission identity; use a distinct Actor id";
/** A Project Actor may be valid while its ID is reserved in Graph: drop it and record why. */
/** Agent participants and their continuity as configuration surfaces show it; `unsupported` for a Provider without continuity. */
function participantDisplay(run: Run, actorIds: string[], value: (actorId: string) => ContextContinuity): Record<string, ContextContinuity | typeof CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY> {
  const result: Record<string, ContextContinuity | typeof CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY> = {};
  for (const id of [...actorIds].sort()) {
    const actor = run.permissionConfig?.actors[id];
    if (actor?.kind !== "agent") continue;
    result[id] = providerSupportsContextContinuity(actor.agent.providerType) ? value(id) : CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY;
  }
  return result;
}
export function graphControlPlane(controlPlane: ControlPlaneConfig): ControlPlaneConfig {
  if (!Object.hasOwn(controlPlane.actors, "runner")) return controlPlane;
  const { runner: _reserved, ...actors } = controlPlane.actors;
  const actorErrors = new Map(controlPlane.actorErrors);
  actorErrors.set("runner", graphRunnerActorConflict);
  return { ...controlPlane, actors, actorErrors };
}
/**
 * A snapshot candidate imported before its Round could be staffed: the Step is running with the candidate as its
 * result, but no Round is on it. (A Step reopened by a Review always has the requesting Round on its result.)
 */
const awaitsRound = (step: Step) => step.status === "running" && step.artifact?.mode === "produce" && !step.frames?.length && step.reviewRounds?.at(-1)?.artifactId !== step.artifact.id;
/** Reads the current Project's control plane; a snapshot Run takes its permissions from it. */
export type ControlPlaneSource = () => Promise<ControlPlaneConfig | undefined>;
export type GraphStartInput = {
  name: string; language?: Run["language"]; procedure: GraphProcedureMemory;
  memorySnapshot?: Run["memorySnapshot"]; memorySource?: Run["memorySource"];
  controlPlane?: ControlPlaneConfig; reviewConfiguration?: RunReviewConfiguration;
  classification?: RunClassification;
};
export type GraphReport = { text?: string; content?: Body["content"]; contentRef?: ContentRef; revisionSummary?: string; dependencies?: Ref[]; writeOptions?: ModelArtifactWriteOptions };

/** The materials a fired slot delivers: each arrival's Artifacts under its source Action (or collect member) key. */
export function slotInputs(arrivals: Record<string, Arrival>): Record<string, Ref[]> {
  const inputs: Record<string, Ref[]> = Object.create(null);
  for (const [source, arrival] of Object.entries(arrivals)) {
    const groups = arrival.kind === "start" ? {} : arrival.kind === "artifact" ? { [source]: [arrival.id] } : arrival.items;
    for (const [key, ids] of Object.entries(groups)) {
      if (own(inputs, key)) throw failure("GRAPH_CONTEXT_CONFLICT", `Duplicate material Action key: ${key}`);
      inputs[key] = ids.map(id => ({ kind: "artifact" as const, id }));
    }
  }
  return inputs;
}

/**
 * Decide one complete dependency slot without side effects: bind its inputs and, when it has a `when`,
 * evaluate it over the decoded arrived Artifacts as a strict JSONata boolean. `decode` returns an
 * accepted Artifact's decoded value under its Action's contract. This is the one definition of the
 * slot semantics; the scheduler and importers that rebuild history both use it.
 */
export async function evaluateDependencySlot(actionId: string, dependencyIndex: number, dep: GraphDependency, arrivals: Record<string, Arrival>, decode: (artifactId: string) => Promise<unknown>): Promise<{ inputs: Record<string, Ref[]>; accepted: boolean }> {
  const inputs = slotInputs(arrivals);
  if (dep.when === undefined) return { inputs, accepted: true };
  const artifacts: Record<string, unknown> = Object.create(null);
  for (const [id, material] of Object.entries(arrivals)) {
    if (material.kind === "artifact") artifacts[id] = await decode(material.id);
    else if (material.kind === "collect") for (const [key, ids] of Object.entries(material.items)) artifacts[key] = await Promise.all(ids.map(decode));
  }
  try {
    const result: unknown = await jsonata(dep.when).evaluate({ artifacts });
    if (typeof result !== "boolean") throw failure("GRAPH_CONDITION_TYPE", "JSONata when result must be boolean");
    return { inputs, accepted: result };
  } catch (error) {
    throw Object.assign(failure("GRAPH_CONDITION_FAILED", `Action ${actionId} dependency ${dependencyIndex}: ${error && typeof error === "object" && "message" in error ? error.message : String(error)}`), { details: { actionId, dependencyIndex, inputs } });
  }
}

/** A Review carried into a snapshot is history: a finished vote stays submitted, anything unfinished is closed as cancelled. */
export function historicalReview(review: Review, runId: string): Review {
  const { attempts: _attempts, ...rest } = structuredClone(review);
  const value: Review = { ...rest, status: review.status === "submitted" ? "submitted" : "cancelled", ...(review.status === "submitted" || review.endedAt ? {} : { endedAt: review.createdAt }) };
  if (value.exploration) value.exploration = { ...value.exploration, runId };
  return value;
}

/** Graph persistence uses the same model Stores as exploration, with its own completion/recovery rules. */
export class GraphRuntime {
  readonly records: Records;
  private parsedProcedure?: { reference: string; content: string; value: GraphProcedureMemory };
  private readonly writeLock = new AsyncLocalStorage<{ runId: string; sweep: boolean }>();
  constructor(stores: Stores, private readonly reader: ContentReader, readonly runtime: ContextRuntime = systemContextRuntime, private readonly business?: GraphBusinessStores, private readonly controlPlane?: ControlPlaneSource) { this.records = new Records(stores); }
  private businessStores(): GraphBusinessStores {
    if (!this.business) throw failure("UNSUPPORTED_CAPABILITY", "Graph business Store support is unavailable");
    return this.business;
  }
  private async withBusinessLock<T>(runId: string, action: () => Promise<T>): Promise<T> {
    const lock = { runId, sweep: false };
    try { return await this.businessStores().lock(runId, () => this.writeLock.run(lock, action)); }
    finally { if (lock.sweep) await this.sweepReviewSessions(runId); }
  }
  async stopReviewer(worker: Parameters<typeof stopRewindWorker>[0]): Promise<void> {
    await this.runtime.workers.stop(worker);
  }
  private async run(id: string) {
    const row = await this.records.require<Run>("run", id, id);
    if (!isGraphRun(row.value) || row.value.frames?.length !== 1 || !row.value.frames[0].graphFrame || row.value.frames[0].graphFrame.memoryRef !== row.value.memoryRef) throw failure("INVALID_STATE", `Not a valid graph Run: ${id}`);
    return row;
  }
  private active(run: Run) { if (run.status !== "running" || run.archived) throw failure("RUN_FINISHED", `Run is ${run.status}`); }
  private productionReady(run: Run, cleanedRewind?: GraphFrame["pendingRewind"]) {
    this.active(run);
    if (this.frame(run).pendingRewind && !isDeepStrictEqual(this.frame(run).pendingRewind, cleanedRewind)) throw Object.assign(failure("RECOVERY_REQUIRED", "Reviewer cleanup is pending; recover run status before producing or advancing"), { details: { runId: run.id, recoveryCommand: `memsphere run status --run ${run.id}` } });
  }
  private async productionStep(runId: string, stepId: string, cleanedRewind?: GraphFrame["pendingRewind"]) {
    const run = (await this.run(runId)).value;
    this.productionReady(run, cleanedRewind); requireEffectiveStep(run, stepId);
    return run;
  }

  private frame(run: Run): GraphFrame { return run.frames![0].graphFrame; }
  private procedure(run: Run): GraphProcedureMemory {
    const raw = run.memorySnapshot?.memories[run.memoryRef!];
    if (!raw) throw failure("INVALID_STATE", "Graph Run has no frozen Procedure");
    // Store reads return fresh objects. Reuse only the exact frozen source,
    // checking both reference and bytes so a different Run or changed snapshot
    // cannot inherit another Procedure's parsed actions.
    const cached = this.parsedProcedure;
    if (cached && cached.reference === run.memoryRef && cached.content === raw.payload.content) return structuredClone(cached.value);
    const p = parseMemoryEntity("procedures", parseMemoryYaml(raw.payload.content));
    if (p.tag !== "!procedure" || p.mode !== "graph" || `procedures/${p.names[0]}` !== run.memoryRef) throw failure("INVALID_STATE", "Frozen Procedure identity/mode mismatch");
    this.parsedProcedure = { reference: run.memoryRef!, content: raw.payload.content, value: p };
    return structuredClone(p);
  }
  action(run: Run, step: Step): GraphAction & { artifact?: ResolvedArtifactSpec } {
    if (step.runId !== run.id || step.source?.memoryRef !== run.memoryRef) throw failure("INVALID_STATE", "Step belongs to another Run/Procedure");
    const action = this.procedure(run).actions.find(a => a.id === step.source!.actionId);
    if (!action) throw failure("INVALID_STATE", `Unknown Step Action: ${step.source?.actionId}`);
    return { ...action, ...(action.artifact ? { artifact: resolvedArtifact(run, action.id, action.artifact) } : {}) } as GraphAction & { artifact?: ResolvedArtifactSpec };
  }
  /** Names session holders among `steps` of this Run by their Actions (see `sessionHolderNames`). */
  sessionHolderNames(run: Run, steps: readonly Step[]): SessionHolderNames {
    return sessionHolderNames(steps, step => {
      if (!step.source?.actionId) return undefined;
      try { return this.action(run, step); } catch { return undefined; } // display only: an unresolvable Step keeps its IDs
    });
  }
  /**
   * Holder names for a partial snapshot (one review's Steps): holders of waiting Attempts outside `steps` are read once
   * each, only for display. A holder that cannot be read keeps its IDs; no wait means no extra read.
   */
  async reviewSessionHolderNames(run: Run, steps: readonly Step[], reviews: readonly Review[]): Promise<SessionHolderNames> {
    const missing = new Set(reviews.flatMap(review => {
      const holder = review.attempts?.at(-1)?.sessionWait?.holder;
      return holder && !steps.some(step => step.id === holder.stepId) ? [holder.stepId] : [];
    }));
    const extra = (await Promise.all([...missing].map(id => this.records.get<Step>("step", run.id, id).then(row => row?.value, () => undefined))))
      .filter((step): step is Step => !!step);
    return this.sessionHolderNames(run, [...steps, ...extra]);
  }
  private authorize(run: Run, permission: PermissionId) {
    if (run.permissionConfig && !run.permissionConfig.runner.permissions.includes(permission)) throw failure("PERMISSION_DENIED", `Runner requires ${permission}`);
  }
  private async step(run: Run, stepId: string) {
    const row = await this.records.require<Step>("step", run.id, stepId); this.action(run, row.value);
    if (!["pending", "running", "awaiting_review", "done"].includes(row.value.status)) throw failure("INVALID_STATE", "Invalid graph Step status");
    return row;
  }
  private async saveRun(row: Awaited<ReturnType<GraphRuntime["run"]>>, value: Run) { await this.records.update("run", value.id, row, value); }
  /**
   * A snapshot Run carries no permissions from its source. It freezes the current Project's control plane the first
   * time it is needed, as run start does; while the Project has none, the Run stays without one and Review entries
   * fail as they would for any Run.
   */
  private async ensurePermissions(runId: string): Promise<Run> {
    const row = await this.run(runId);
    if (!row.value.origin?.snapshot || row.value.permissionConfig || !this.controlPlane) return row.value;
    const source = await this.controlPlane();
    if (!source) return row.value;
    const value = { ...structuredClone(row.value), permissionConfig: graphPermissionConfig(graphControlPlane(source), row.value.language) };
    await this.saveRun(row, value);
    return value;
  }
  async start(input: GraphStartInput): Promise<Snapshot> {
    if (!input.name.trim()) throw failure("INVALID_ARGUMENT", "Run name must be nonblank");
    const procedure = parseMemoryEntity("procedures", input.procedure) as GraphProcedureMemory;
    if (procedure.mode !== "graph") throw failure("INVALID_ARGUMENT", "Expected a graph Procedure");
    for (const a of procedure.actions) if (a.artifact && a.artifact.model.definedBy !== MEMSPHERE_SCHEMA_MODEL) await validateGraphSpec(a.artifact);
    const cp = input.controlPlane && createControlPlaneSnapshot(input.controlPlane);
    if (cp && Object.hasOwn(cp.actors, "runner")) throw failure("INVALID_ARGUMENT", graphRunnerActorConflict);
    const template: RunProcedureTemplate = { memoryName: procedure.names[0], steps: procedure.actions.map(a => ({ id: `actions[${a.id}]`, instruction: a.description, artifact: a.artifact?.name, reviewSlots: a.artifact?.review })) };
    const review = validateRunReviewConfiguration(buildRunReviewPreflight({ [procedure.names[0]]: template }, cp, input.controlPlane?.actors ?? {}), input.reviewConfiguration, cp, input.controlPlane?.actorErrors);
    const memoryRef = `procedures/${procedure.names[0]}`;
    const snapshot = structuredClone(input.memorySnapshot ?? { memories: { [memoryRef]: { memoryRef, payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure) } } } });
    for (const memory of Object.values(snapshot.memories)) if (memory.app && !memory.app.enabled) throw failure("APP_DISABLED", `App is disabled: ${memory.app.id}`);
    const run: Run = { id: newId("run"), name: input.name, language: input.language ?? "zh-CN", status: "running", createdAt: this.runtime.now(), memoryRef, memorySnapshot: snapshot,
      ...(input.memorySource ? { memorySource: structuredClone(input.memorySource) } : {}),
      ...structuredClone(input.classification ?? {}),
      ...(input.controlPlane ? { permissionConfig: graphPermissionConfig(input.controlPlane, input.language ?? "zh-CN") } : {}),
      ...(review ? { reviewConfig: { reviewPolicies: review.reviews, reviewBindings: review.slots, ...(input.controlPlane ? { participants: freezeParticipants(input.controlPlane.actors, review.participants) } : {}) } } : {}),
      frames: [{ id: newId("frame"), type: "graph", graphFrame: { memoryRef, triggers: [], pendingSteps: [], joins: [], processedStepIds: [], nextCompletionSequence: 1 } }] };
    for (const [index, action] of procedure.actions.entries()) {
      const spec = action.artifact;
      if (spec?.model.definedBy === MEMSPHERE_SCHEMA_MODEL) {
        (run.schemaContracts ??= {})[action.id] = await freezeSchemaContract(spec, snapshot.memories, { kind: "step", memoryRef, path: `actions[${index}].artifact.model.definition` });
      }
      if (spec?.store) {
        (run.businessTargets ??= Object.create(null))[action.id] =
          await this.businessStores().freeze(spec.store, resolvedArtifact(run, action.id, spec));
      }
    }
    await this.rules(run);
    if (!isDeepStrictEqual(this.procedure(run), procedure)) throw failure("INVALID_STATE", "Procedure differs from its frozen snapshot");
    for (const action of procedure.actions) await this.rules(run, action);
    // Validate permissions before creating any Run or Review records.
    for (const a of procedure.actions) if (a.artifact?.review?.length) createGraphRound(run, procedure, a, "preflight");
    await this.dispatch(run, "START", { kind: "start" });
    await this.records.create("run", run.id, run);
    try { return await this.advance(run.id); }
    catch (error) { throw Object.assign(error as object, { details: { runId: run.id, recoveryCommand: `memsphere run status --run ${run.id}`, message: "Run saved; recover it instead of starting a duplicate" } }); }
  }
  /** Selected review reads must not enumerate other Steps, Artifacts or Reviews. */
  async reviewSnapshot(runId: string, stepId: string, roundId?: string, actorId?: string): Promise<Snapshot> {
    const run = (await this.run(runId)).value, step = (await this.step(run, stepId)).value;
    const selected = roundId === "current" ? step.reviewRounds?.at(-1)?.id : roundId;
    const personalActor = actorId && step.reviewRounds?.find(r => r.id === selected)?.reviewConfig.reviewers[actorId]?.kind === "agent" ? actorId : undefined;
    const rounds = personalActor ? (step.reviewRounds ?? []).filter(r => r.id === selected) : step.reviewRounds ?? [];
    if (actorId && !rounds.some(r => Object.hasOwn(r.reviewConfig.reviewers, actorId))) throw failure("NOT_FOUND", "Review Assignment not found");
    const candidates = await Promise.all(rounds.map(async r => (await this.records.require<Artifact>("artifact", runId, r.artifactId)).value));
    const visibleCandidates = roundId ? candidates.filter(a => a.id === step.reviewRounds?.find(r => r.id === selected)?.artifactId) : candidates;
    const ids = new Set(visibleCandidates.flatMap(a => a.dependencies.filter(r => r.kind === "artifact").map(r => r.id)));
    const artifacts = [...candidates, ...await Promise.all([...ids].filter(id => !candidates.some(a => a.id === id)).map(async id => (await this.records.require<Artifact>("artifact", runId, id)).value))];
    const sources = await Promise.all([...new Set(artifacts.filter(a => a.stepId !== step.id).map(a => a.stepId))].map(async id => (await this.step(run, id)).value));
    const externalIds = new Set([...visibleCandidates, ...artifacts.filter(a => ids.has(a.id))].flatMap(a => a.dependencies.filter(r => r.kind === "external").map(r => r.id)));
    const externals = await Promise.all([...externalIds].map(async id => (await this.records.require<External>("external", runId, id)).value));
    const keys = rounds.filter(r => !roundId || r.id === selected || r.id === step.reviewRounds?.at(-1)?.id).flatMap(r => (personalActor ? [personalActor] : [...Object.keys(r.reviewConfig.reviewers), "runner"]).map(actor => graphReviewId(r.id, actor)));
    const reviews = (await Promise.all(keys.map(id => this.records.get<Review>("review", runId, id)))).flatMap(row => row ? [row.value] : []);
    const accepted = sources.filter(s => s.status === "done" && s.artifact?.mode === "produce").map(s => (s.artifact as { id: string }).id);
    return { run, steps: [step, ...sources], artifacts, externals, reviews, completeIds: accepted.filter(id => effectiveStep(run, artifacts.find(a => a.id === id)!.stepId)), historicalCompleteIds: accepted, outputArtifactIds: [] };
  }

  async snapshot(runId: string): Promise<Snapshot> { return this.snapshotValue(runId); }
  /** The current round's Runner self-check row with its round projection; rounds without a Runner binding have none. */
  async runnerSelfCheck(runId: string, stepId: string) {
    const run = (await this.run(runId)).value, step = (await this.step(run, stepId)).value;
    const round = step.reviewRounds?.at(-1);
    if (!round || !roundRunnerSelfCheck(round)) throw failure("REVIEW_CONFLICT", "This round has no Runner self-check; vote with run review vote");
    const reviews = await this.records.list<Review>("review", runId);
    const review = reviews.find(r => r.id === graphReviewId(round.id, RUNNER_REVIEWER));
    if (!review) throw failure("NOT_FOUND", "Runner self-check is not ready; run memsphere run status");
    return { run, step, round, review, projected: projectGraphRound(run, step, round, reviews) };
  }
  /** Personal Review writes use their own record revision; graph recovery is separate. */
  async mutateReview<T>(runId: string, stepId: string, roundId: string, actor: string, action: (value: Review, run: Run, step: Step) => Promise<T>): Promise<T> {
    const run = (await this.run(runId)).value; this.active(run);
    const step = (await this.step(run, stepId)).value; requireEffectiveStep(run, stepId);
    if (step.status !== "awaiting_review" || step.reviewRounds?.at(-1)?.id !== roundId) throw failure("REVIEW_CONFLICT", "Review Round is no longer active");
    if (actor === RUNNER_REVIEWER && !roundRunnerSelfCheck(step.reviewRounds.at(-1)!)) throw failure("REVIEW_CONFLICT", "This round has no Runner self-check; vote with run review vote");
    const row = await this.records.require<Review>("review", runId, graphReviewId(roundId, actor));
    const owner = row.value.reviewer.role === "runner" ? RUNNER_REVIEWER : row.value.reviewer.actorId;
    if (row.value.roundId !== roundId || row.value.artifactId !== step.reviewRounds.at(-1)!.artifactId || owner !== actor) throw failure("INVALID_STATE", "Personal Review identity mismatch");
    if (actor === RUNNER_REVIEWER && row.value.status !== "running") throw failure("REVIEW_CONFLICT", "Runner self-check is no longer writable");
    const value = structuredClone(row.value);
    const result = await action(value, run, step);
    requireEffectiveStep((await this.run(runId)).value, stepId);
    await this.records.update("review", runId, row, value);
    requireEffectiveStep((await this.run(runId)).value, stepId);
    return result;
  }
  /** Progressive Review nodes for one frozen candidate: Procedure, Step and Artifact rules, Schema sources, then open review. */
  private async reviewNodes(run: Run, step: Step, artifact: Artifact) {
    const procedure = this.procedure(run);
    const actionIndex = procedure.actions.findIndex(action => action.id === step.source?.actionId);
    if (actionIndex < 0) throw failure("INVALID_STATE", "Frozen Review Action is missing");
    const action = procedure.actions[actionIndex], rules = await this.rules(run, action);
    return createReviewNodes([
      { source: { kind: "procedure", memoryRef: run.memoryRef, path: "." }, name: procedure.names[0], defines: procedure.defines, asserts: rules.procedure },
      { source: { kind: "step", memoryRef: run.memoryRef, path: `actions[${actionIndex}]` }, name: action.description, asserts: rules.asserts, suggests: rules.suggests },
      { source: { kind: "step", memoryRef: run.memoryRef, path: `actions[${actionIndex}].artifact` }, name: action.artifact!.name, asserts: rules.artifactAsserts, suggests: rules.artifactSuggests },
      ...(run.schemaContracts?.[action.id] ? await schemaReviewSources(run.schemaContracts[action.id], action.artifact!.payload.contentType, (await graphBody(artifact, this.reader)).bytes) : [])
    ], run.language === "en" ? "Open review" : "开放审查");
  }
  async recordReviewProcesses(runId: string, stepId: string, roundId: string, actorId: string, attemptId: string, workerPid: number, providerPid?: number) {
    if (!tracksProcessIdentity(this.runtime.workers.platform)) return;
    const run = (await this.run(runId)).value;
    const step = (await this.step(run, stepId)).value;
    if (!step.reviewRounds?.some(round => round.id === roundId)) throw failure("NOT_FOUND", "Review Round not found");
    const row = await this.records.require<Review>("review", runId, graphReviewId(roundId, actorId));
    const value = structuredClone(row.value), attempt = value.attempts?.find(attempt => attempt.id === attemptId);
    if (!attempt?.workerIdentity || attempt.workerPid !== workerPid || workerPid !== this.runtime.workers.pid)
      throw failure("PROCESS_IDENTITY_UNAVAILABLE", "Worker lifecycle evidence does not match its OS identity");
    const members = await this.runtime.workers.captureGroup(attempt.workerIdentity.group);
    if (!members.some(member => isDeepStrictEqual(member, attempt.workerIdentity))) throw failure("PROCESS_IDENTITY_UNAVAILABLE", "Worker missing from its lifecycle snapshot");
    if (!providerPid || !members.some(member => member.pid === providerPid)) throw failure("PROCESS_IDENTITY_UNAVAILABLE", "Provider exited before descendant evidence was recorded");
    attempt.workerMembers = [...(attempt.workerMembers ?? []), ...members].filter((member, index, all) => all.findIndex(other => isDeepStrictEqual(member, other)) === index);
    await this.records.update("review", runId, row, value);
  }
  async recordReviewStop(runId: string, stepId: string, roundId: string, actorId: string, attemptId: string, stopReason: string) {
    const run = (await this.run(runId)).value;
    const step = (await this.step(run, stepId)).value;
    if (!step.reviewRounds?.some(r => r.id === roundId)) throw failure("NOT_FOUND", "Review Round not found");
    const row = await this.records.require<Review>("review", runId, graphReviewId(roundId, actorId));
    const value = structuredClone(row.value), attempt = value.attempts?.at(-1);
    if (value.status !== "submitted" || attempt?.id !== attemptId) throw failure("REVIEW_CONFLICT", "Submitted Agent attempt does not match");
    attempt.completion = { ...(attempt.completion ?? { at: this.runtime.now(), kind: "completed" as const }), stopReason };
    await this.records.update("review", runId, row, value);
  }
  async resolveComment(runId: string, stepId: string, roundId: string, resolution: { commentId: string; value: import("../artifact-review.js").ArtifactReviewDispositionValue; note: string; validationSummary?: string }) {
    const run = (await this.run(runId)).value; this.active(run); this.authorize(run, "decision.decide"); requireEffectiveStep(run, stepId);
    const row = await this.step(run, stepId); const step = structuredClone(row.value);
    const round = step.reviewRounds?.find(r => r.id === roundId);
    if (!round) throw failure("NOT_FOUND", "Review Round not found");
    const review = (await this.records.list<Review>("review", runId)).find(r => r.roundId === roundId && r.status === "submitted" && r.comments.some(c => reviewCommentId(c) === resolution.commentId));
    if (!review || !review.reviewer.actorId || round.reviewConfig.reviewers[review.reviewer.actorId]?.permissions.includes("decision.decide")) throw failure("NOT_FOUND", "Submitted advisory comment not found");
    if (!resolution.note.trim() || resolution.value === "accepted-fixed" && !resolution.validationSummary?.trim()) throw failure("INVALID_ARGUMENT", "Resolution requires a note and accepted-fixed requires validation evidence");
    requireEffectiveStep((await this.run(runId)).value, stepId);
    round.resolutions = [...(round.resolutions ?? []).filter(r => r.reviewId !== review.id || r.commentId !== resolution.commentId), { ...resolution, reviewId: review.id, updatedAt: this.runtime.now() }];
    await this.records.update("step", runId, row, step);
    requireEffectiveStep((await this.run(runId)).value, stepId);
  }
  async bindingSnapshot(runId: string) {
    const snapshot = await this.snapshot(runId), run = snapshot.run;
    return {
      runId, bindings: run.reviewConfig?.reviewBindings ?? {},
      rounds: snapshot.steps.flatMap(step => (step.reviewRounds ?? []).map(round => ({ stepId: step.id, roundId: round.id, bindings: round.reviewConfig.bindings,
        participants: participantDisplay(run, Object.keys(round.reviewConfig.reviewers).filter(id => round.reviewConfig.reviewers[id].kind === "agent"), id => roundContinuity(round, id)) }))),
      participants: participantDisplay(run, Object.keys(run.permissionConfig?.actors ?? {}), id => participantContinuity(run, id))
    };
  }
  /** Adjusts one Agent participant's context continuity for this Run; it applies from the next round (and to retries when set to round). */
  async updateContinuity(runId: string, actorId: string, mode: ContextContinuity) {
    await this.ensurePermissions(runId);
    const row = await this.run(runId); const run = structuredClone(row.value); this.active(run); this.authorize(run, "decision.decide");
    if (!isContextContinuity(mode)) throw failure("INVALID_ARGUMENT", `Context continuity must be one of ${contextContinuityModes.join(", ")}`);
    const actor = run.permissionConfig && Object.hasOwn(run.permissionConfig.actors, actorId) ? run.permissionConfig.actors[actorId] : undefined;
    if (actor?.kind !== "agent") throw failure("NOT_FOUND", `Agent participant is not part of this Run: ${actorId}`);
    if (mode !== "round" && !providerSupportsContextContinuity(actor.agent.providerType)) throw failure(CONTEXT_CONTINUITY_UNSUPPORTED, contextContinuityUnsupportedReason(actorId, actor.agent.providerType));
    // An adjustment is explicit even when it names the default value, since only a default may fall back to round
    // (a Provider without continuity has nothing to fall back from).
    if (participantContinuity(run, actorId) !== mode || (participantUsesDefault(run, actorId) && providerSupportsContextContinuity(actor.agent.providerType))) {
      run.reviewConfig ??= { reviewPolicies: {}, reviewBindings: {} };
      // A Run started before continuity existed reads every participant as round: keep that explicit first.
      const participants = run.reviewConfig.participants ?? Object.fromEntries(Object.entries(run.permissionConfig?.actors ?? {})
        .filter(([, candidate]) => candidate.kind === "agent").map(([id]) => [id, { contextContinuity: "round" as const }]));
      run.reviewConfig.participants = { ...participants, [actorId]: { contextContinuity: mode } };
      await this.records.update("run", runId, row, run);
    }
    return this.bindingSnapshot(runId);
  }
  async updateBinding(runId: string, slot: string, value: { actorIds: string[] } | { skip: true }) {
    await this.ensurePermissions(runId);
    const row = await this.run(runId); const run = structuredClone(row.value); this.active(run); this.authorize(run, "decision.decide");
    if (!run.reviewConfig || !Object.hasOwn(run.reviewConfig.reviewBindings, slot)) throw failure("NOT_FOUND", `Review Slot is not declared: ${slot}`);
    if ("actorIds" in value && (!value.actorIds.length || new Set(value.actorIds).size !== value.actorIds.length)) throw failure("INVALID_ARGUMENT", "Provide distinct Reviewer Actors or skip");
    run.reviewConfig.reviewBindings[slot] = structuredClone(value);
    for (const action of this.procedure(run).actions) if (action.artifact?.review?.some(local => `${this.procedure(run).names[0]}::${local}` === slot)) createGraphRound(run, this.procedure(run), action, "preflight");
    await this.records.update("run", runId, row, run);
    return this.bindingSnapshot(runId);
  }
  private async snapshotValue(runId: string): Promise<Snapshot> {
    const run = (await this.run(runId)).value;
    assertContextControlRecord("memsphere/context_control/run.json", run);
    const [steps, artifactRows, externals, reviews] = await Promise.all([
      this.records.list<Step>("step", runId), this.records.listRows<Artifact>("artifact", runId), this.records.list<External>("external", runId), this.records.list<Review>("review", runId)
    ]);
    const artifacts = artifactRows.map(row => row.value);
    const historicalCompleteIds = steps.filter(s => s.status === "done" && s.artifact?.mode === "produce").map(s => (s.artifact as { id: string }).id);
    for (const id of historicalCompleteIds) if (!artifacts.some(a => a.id === id && a.status === "submitted")) throw failure("INVALID_STATE", `Completed Step has no submitted Artifact: ${id}`);
    const completeIds = historicalCompleteIds.filter(id => effectiveStep(run, artifacts.find(a => a.id === id)!.stepId));
    const outputArtifactIds = deriveOutputs(run, artifacts, completeIds);
    if (outputArtifactIds.some(id => !completeIds.includes(id))) throw failure("INCOMPLETE_ARTIFACT", "Output override references an incomplete Artifact");
    this.creationOrder(run, steps);
    const sequences = new Set<number>();
    for (const step of steps) {
      const action = this.action(run, step);
      assertContextControlRecord("memsphere/context_control/step.json", step);
      if (!["pending", "running", "awaiting_review", "done"].includes(step.status)) throw failure("INVALID_STATE", "Invalid graph Step status");
      if (step.frames?.some(f => f.type !== "submission" || !f.submissionFrame)) throw failure("INVALID_STATE", "Invalid Step recovery frame");
      if (step.status === "done") {
        if (!step.artifact || !Number.isSafeInteger(step.completionSequence) || step.completionSequence! < 1 || sequences.has(step.completionSequence!)) throw failure("INVALID_STATE", "Missing or duplicate graph completion sequence");
        sequences.add(step.completionSequence!);
        if (Boolean(action.collect) !== (step.artifact.mode === "collect")) throw failure("INVALID_STATE", "Step result does not match its Action");
      }
      if (step.status === "awaiting_review" && (!step.reviewRounds?.length || step.artifact?.mode !== "produce" || step.artifact.id !== step.reviewRounds.at(-1)!.artifactId)) throw failure("INVALID_STATE", "Review Step has no matching frozen Round/Artifact");
      for (const [source, refs] of Object.entries(step.inputs ?? {})) for (const ref of refs) {
        const artifact = artifacts.find(a => a.id === ref.id);
        if (ref.kind !== "artifact" || !artifact || !historicalCompleteIds.includes(ref.id) || steps.find(s => s.id === artifact.stepId)?.source?.actionId !== source) throw failure("INVALID_STATE", "Step input is not an accepted Artifact of its source Action");
      }
    }
    const artifactRevisions = Object.fromEntries(artifactRows.filter(row => row.value.writing).map(row => [row.value.id, row.revision!]));
    return { ...(Object.keys(artifactRevisions).length ? { artifactRevisions } : {}), run, steps, artifacts, externals, reviews, completeIds, historicalCompleteIds, outputArtifactIds };
  }
  private creationOrder(run: Run, steps: Step[]) {
    const order = new Map<string, number>();
    this.frame(run).triggers.forEach((t, index) => {
      const action = this.procedure(run).actions.find(a => a.id === t.actionId);
      if (!action?.dependencies[t.dependencyIndex] || !Number.isInteger(t.dependencyIndex)) throw failure("INVALID_STATE", "Trigger references an invalid dependency");
      if (t.collection) {
        const step = steps.find(s => s.id === t.stepId);
        if (!action.collect || !step || Object.keys(t.collection.items).length !== action.collect.length || action.collect.some(id => !Object.hasOwn(t.collection!.items, id)) || (step.status === "done" && !isDeepStrictEqual(step.artifact, { mode: "collect", items: t.collection.items }))) throw failure("INVALID_STATE", "Invalid frozen collect membership");
      }
      if (!t.stepId) return;
      if (order.has(t.stepId)) throw failure("INVALID_STATE", `Duplicate Step trigger: ${t.stepId}`);
      order.set(t.stepId, index);
    });
    const pending = new Set(this.frame(run).pendingSteps.map(s => s.id));
    for (const step of steps) {
      this.action(run, step);
      const index = order.get(step.id);
      if (index === undefined || this.frame(run).triggers[index].actionId !== step.source?.actionId) throw failure("INVALID_STATE", `Step has no matching creation trigger: ${step.id}`);
    }
    for (const arrivals of [...this.frame(run).triggers.map(t => t.arrivals ?? {}), ...this.frame(run).joins.map(j => j.arrivals), ...(this.frame(run).deferredCollects ?? []).map(g => g.arrivals)]) {
      for (const [actionId, arrival] of Object.entries(arrivals)) {
        if (arrival.kind === "start") { if (actionId !== "START") throw failure("INVALID_STATE", "START arrival has another source"); continue; }
        if (!arrival.stepId) continue; // Legacy arrivals are reconstructed only when needed.
        const source = steps.find(s => s.id === arrival.stepId);
        if (!source || source.source?.actionId !== actionId || source.status !== "done" || !this.frame(run).processedStepIds.includes(source.id) || !isDeepStrictEqual(source.artifact, arrival.kind === "artifact" ? {mode:"produce",id:arrival.id} : {mode:"collect",items:arrival.items})) throw failure("INVALID_STATE", "Arrival has no matching committed source Step");
      }
    }
    for (const gate of this.frame(run).deferredCollects ?? []) {
      const action = this.procedure(run).actions.find(a => a.id === gate.actionId);
      const trigger = this.frame(run).triggers.find(t => t.id === gate.triggerId);
      if (!action?.collect || !action.dependencies[gate.dependencyIndex] || trigger?.actionId !== gate.actionId || trigger.dependencyIndex !== gate.dependencyIndex || gate.memberStepIds.some(id => !action.collect!.includes(steps.find(s => s.id === id)?.source?.actionId ?? "")) || gate.waits.some(w => !effectiveStep(run, w.rootStepId) || w.waitActionIds.some(id => !this.procedure(run).actions.some(a => a.id === id)))) throw failure("INVALID_STATE", "Invalid collect recovery slot or member path");
    }
    const processed = this.frame(run).processedStepIds;
    if (new Set(processed).size !== processed.length || processed.some(id => !steps.some(s => s.id === id && s.status === "done"))) throw failure("INVALID_STATE", "Invalid processed Step identities");
    for (const id of order.keys()) if (!steps.some(s => s.id === id) && !pending.has(id)) throw failure("INVALID_STATE", `Triggered Step is missing: ${id}`);
    return order;
  }
  async rules(run: Run, action?: GraphAction) {
    const lookup = async (reference: string): Promise<StatementMemory> => {
      const memory = run.memorySnapshot?.memories[reference];
      if (!memory) throw failure("NOT_FOUND", `Frozen rule not found: ${reference}`);
      const entity = parseMemoryEntity("statements", parseMemoryYaml(memory.payload.content));
      if (entity.tag !== "!statement") throw failure("INVALID_STATE", "Expected frozen Statement");
      return entity;
    };
    return {
      procedure: await resolveRuleParts("asserts", this.procedure(run).asserts, lookup),
      asserts: await resolveRuleParts("asserts", action?.asserts, lookup), suggests: await resolveRuleParts("suggests", action?.suggests, lookup),
      artifactAsserts: await resolveRuleParts("asserts", action?.artifact?.asserts, lookup), artifactSuggests: await resolveRuleParts("suggests", action?.artifact?.suggests, lookup)
    };
  }
  private async completeArtifact(run: Run, id: string): Promise<Artifact> {
    const a = (await this.records.require<Artifact>("artifact", run.id, id)).value;
    const s = (await this.step(run, a.stepId)).value;
    requireEffectiveStep(run, s.id);
    if (a.status !== "submitted" || s.status !== "done" || s.artifact?.mode !== "produce" || s.artifact.id !== id) throw failure("INCOMPLETE_ARTIFACT", `Not an accepted graph Artifact: ${id}`);
    return a;
  }
  async readArtifact(runId: string, id: string) {
    const run = (await this.run(runId)).value;
    const a = (await this.records.require<Artifact>("artifact", runId, id)).value;
    const step = (await this.step(run, a.stepId)).value;
    if (a.status === "draft" && step.writing?.draftId === a.id) return graphBody(a, this.reader);
    if (a.status !== "submitted" || !(step.artifact?.mode === "produce" && step.artifact.id === id || step.reviewRounds?.some(r => r.artifactId === id))) throw failure("INCOMPLETE_ARTIFACT", "Artifact is not a frozen graph submission");
    return graphBody(a, this.reader);
  }
  private async contentValue(run: Run, id: string) {
    const a = await this.completeArtifact(run, id); const step = (await this.step(run, a.stepId)).value;
    const spec = this.action(run, step).artifact;
    if (!spec) throw failure("INVALID_STATE", "Collect cannot produce an Artifact");
    return (await validateGraphBody(a, spec, this.reader)).decoded;
  }
  private async dispatch(run: Run, source: string, arrival: Arrival) {
    const frame = this.frame(run);
    for (const action of this.procedure(run).actions) for (const [dependencyIndex, dep] of action.dependencies.entries()) {
      const sources = typeof dep.from === "string" ? [dep.from] : dep.from;
      if (!sources.includes(source)) continue;
      const gate = frame.deferredCollects?.find(g => g.actionId === action.id && g.dependencyIndex === dependencyIndex);
      if (gate) {
        // Dispatch is authoritative: this signal is later than every committed
        // signal already in the recovery slot. It must still respect member waits.
        Object.defineProperty(gate.arrivals, source, {value: structuredClone(arrival), enumerable: true, writable: true, configurable: true});
        continue;
      }
      let join = frame.joins.find(j => j.actionId === action.id && j.dependencyIndex === dependencyIndex);
      if (!join) { join = { actionId: action.id, dependencyIndex, arrivals: {} }; frame.joins.push(join); }
      Object.defineProperty(join.arrivals, source, { value: structuredClone(arrival), enumerable: true, writable: true, configurable: true });
      if (!sources.every(id => own(join!.arrivals, id))) continue;
      await this.fireJoin(run, action, dependencyIndex, join);
    }
  }
  private async fireJoin(run: Run, action: GraphAction, dependencyIndex: number, join: GraphJoin) {
    const dep = action.dependencies[dependencyIndex];
    const sources = typeof dep.from === "string" ? [dep.from] : dep.from;
    if (!sources.every(id => own(join.arrivals, id))) return;
    const frame = this.frame(run);
      const { inputs, accepted } = await evaluateDependencySlot(action.id, dependencyIndex, dep, join.arrivals, id => this.contentValue(run, id));
      const trigger = { id: newId("trigger"), actionId: action.id, dependencyIndex, arrivals: structuredClone(join.arrivals) };
      if (accepted) {
        const step: Step = { id: newId("step"), runId: run.id, status: "pending", createdAt: this.runtime.now(), source: { memoryRef: run.memoryRef!, actionId: action.id }, inputs };
        frame.pendingSteps.push(step); frame.triggers.push({ ...trigger, stepId: step.id });
      } else frame.triggers.push({ ...trigger, inputs });
      join.arrivals = {};
  }
  private async materialize(runId: string, cleanedRewind?: GraphFrame["pendingRewind"]) {
    let row = await this.run(runId); this.productionReady(row.value, cleanedRewind);
    const order = new Map(this.frame(row.value).triggers.map((t, i) => [t.stepId, i]));
    const pending = [...this.frame(row.value).pendingSteps].sort((a, b) => order.get(a.id)! - order.get(b.id)!);
    for (const step of pending) {
      await this.productionStep(runId, step.id, cleanedRewind);
      const found = await this.records.get<Step>("step", runId, step.id);
      if (!found) await this.records.create("step", runId, step);
      else for (const key of ["id", "runId", "source", "inputs", "createdAt"] as const) if (!isDeepStrictEqual(found.value[key], step[key])) throw failure("RECOVERY_CONFLICT", `Step creation material differs: ${step.id}.${key}`);
      row = await this.run(runId); const run = structuredClone(row.value); this.productionReady(run, cleanedRewind);
      if (!this.frame(run).pendingSteps.some(s => s.id === step.id)) continue;
      this.frame(run).pendingSteps = this.frame(run).pendingSteps.filter(s => s.id !== step.id);
      await this.saveRun(row, run);
    }
  }
  private async reserveCompletion(runId: string) {
    const row = await this.run(runId); const run = structuredClone(row.value); this.productionReady(run); const frame = this.frame(run);
    const sequence = frame.nextCompletionSequence;
    if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence >= Number.MAX_SAFE_INTEGER) throw failure("INVALID_STATE", "Invalid graph completion sequence");
    frame.nextCompletionSequence++; await this.saveRun(row, run); return sequence;
  }
  private async ensureArtifact(runId: string, artifact: Artifact) {
    const old = await this.records.get<Artifact>("artifact", runId, artifact.id);
    if (!old) await this.records.create("artifact", runId, artifact);
    else {
      const { tags: _oldTags, ...oldValue } = old.value; const { tags: _newTags, ...newValue } = artifact;
      if (!isDeepStrictEqual(oldValue, newValue)) throw failure("RECOVERY_CONFLICT", `Artifact content differs: ${artifact.id}`);
    }
  }
  private async recoverSubmission(runId: string, stepId: string, retry = false): Promise<void> {
    const run = await this.productionStep(runId, stepId);
    let row = await this.step(run, stepId); let step = structuredClone(row.value);
    assertContextControlRecord("memsphere/context_control/step.json", step);
    const frameId = step.frames?.find(f => f.type === "submission")?.id;
    let stage = step.frames?.find(f => f.id === frameId)?.submissionFrame;
    if (!stage) return;
    if (stage.artifact.business && stage.nextStatus === "done" && this.writeLock.getStore()?.runId !== runId)
      return this.withBusinessLock(runId, () => this.recoverSubmission(runId, stepId, retry));
    if ((stage.nextStatus === "awaiting_review") !== Object.hasOwn(stage, "round")) throw failure("INVALID_STATE", "Submission round must match awaiting_review status");
    const spec = this.action(run, step).artifact;
    if (!spec) throw failure("INVALID_STATE", "Collect has a submission frame");
    const checked = await validateGraphBody(stage.artifact, spec, this.reader);
    if (stage.draft) {
      const draft = await this.records.require<Artifact>("artifact", runId, stage.draft.id);
      if (draft.value.status === "draft") {
        const intent = draft.value.writing?.submission;
        if (!intent || intent.token !== stage.draft.token || !isDeepStrictEqual(intent.frame.artifact, stage.artifact)) throw failure("RECOVERY_CONFLICT", "Sealed draft differs from its submission frame");
        await this.productionStep(runId, stepId);
        await this.records.update("artifact", runId, draft, { ...stage.artifact, tags: draft.value.tags });
      } else await this.ensureArtifact(runId, stage.artifact);
    } else await this.ensureArtifact(runId, stage.artifact);
    await this.productionStep(runId, stepId);
    if (stage.round) for (const review of pendingGraphReviews(stage.round)) {
      const old = await this.records.get<Review>("review", runId, review.id);
      if (!old) {
        // Agent Reviewers and the Runner self-check judge the same frozen rule tree.
        if (review.reviewer.role === "runner" || stage.round.reviewConfig.reviewers[review.reviewer.actorId!]?.kind === "agent")
          Object.assign(review, await this.reviewNodes(run, step, stage.artifact));
        await this.records.create("review", runId, review);
      }
      else if (old.value.roundId !== review.roundId || old.value.artifactId !== review.artifactId || !isDeepStrictEqual(old.value.reviewer, review.reviewer)) throw failure("RECOVERY_CONFLICT", `Review identity differs: ${review.id}`);
    }
    if (stage.nextStatus === "done" && stage.artifact.business && !stage.businessReceipt) {
      const record = stage.artifact.business;
      const target = own(run.businessTargets ?? {}, step.source!.actionId) ? run.businessTargets![step.source!.actionId] : undefined;
      if (!target || !isDeepStrictEqual(target, { storeId: record.destination.storeId, modelRef: record.destination.modelRef, operation: record.destination.operation, fingerprint: record.destination.fingerprint }) || record.sha256 !== checked.sha256)
        throw failure("INVALID_STATE", "Frozen business candidate does not match its target or payload");
      const details = { artifactId: stage.artifact.id, runId, stepId, ...record.destination, recoveryCommand: `memsphere run step store retry --run ${runId} --step ${stepId}`,
        inspectCommand: `memsphere run step show --run ${runId} --step ${stepId}` };
      const impact = record.destination.operation === "upsert" ? " Retry may replace a newer record." : " Retry cannot replace an existing record.";
      const recovery = ` Store ${JSON.stringify(record.destination.storeId)}, record ${JSON.stringify(record.destination.dataId)}. Inspect the fixed candidate with ${details.inspectCommand} and check the business record before retrying. To retry explicitly: ${details.recoveryCommand}.`;
      if (stage.businessAttempt && !retry)
        throw Object.assign(failure("BUSINESS_WRITE_RECOVERY_REQUIRED", (stage.businessAttempt.message ?? "Previous Store write result is unconfirmed.") + impact + recovery), { details });
      stage.businessAttempt = { state: "attempted" };
      await this.records.update("step", runId, row, step);
      row = await this.step(run, stepId);
      step = structuredClone(row.value);
      stage = step.frames?.find(f => f.id === frameId)?.submissionFrame;
      if (!stage) throw failure("RECOVERY_CONFLICT", "Business submission disappeared");
      await this.productionStep(runId, stepId);
      try {
        stage.businessReceipt = await this.businessStores().write(record.destination, { ...checked, value: JSON.parse(record.valueJson) });
      } catch (cause) {
        const code = (cause as { code?: string }).code;
        const known = code && ["ALREADY_EXISTS", "EEXIST", "REVISION_CONFLICT", "MODEL_ARTIFACT_TARGET_CHANGED", "INVALID_ARGUMENT", "UNSUPPORTED_CAPABILITY"].includes(code);
        const message = (known ? "Store rejected the write: " : "Store write result is unconfirmed: ") + (cause instanceof Error ? cause.message : String(cause));
        stage.businessAttempt = { state: known ? "failed" : "uncertain", message };
        try { await this.records.update("step", runId, row, step); } catch { /* The persisted attempt still prevents automatic replay. */ }
        throw Object.assign(failure(known ? code! : "BUSINESS_WRITE_UNCONFIRMED", message + impact + recovery), { details, cause });
      }
      try { await this.records.update("step", runId, row, step); }
      catch (cause) {
        throw Object.assign(failure("BUSINESS_RECEIPT_SAVE_FAILED", "Store write succeeded, but its receipt could not be saved." + impact + recovery), { details, cause });
      }
    }
    if (stage.nextStatus === "done" && stage.completionSequence === undefined) {
      const completionSequence = await this.reserveCompletion(runId);
      row = await this.step(run, stepId); step = structuredClone(row.value); stage = step.frames?.find(f => f.id === frameId)?.submissionFrame;
      if (!stage) return;
      if (stage.completionSequence === undefined) {
        stage.completionSequence = completionSequence; stage.endedAt = this.runtime.now();
        await this.records.update("step", runId, row, step);
      }
    }
    row = await this.step(run, stepId); step = structuredClone(row.value); stage = step.frames?.find(f => f.id === frameId)?.submissionFrame;
    if (!stage) return;
    step.validation = { sha256: checked.sha256, artifactId: stage.artifact.id, checkedAt: this.runtime.now(), status: "passed", issues: [] };
    step.artifact = { mode: "produce", id: stage.artifact.id }; step.status = stage.nextStatus;
    if (stage.round && !step.reviewRounds?.some(r => r.id === stage!.round!.id)) step.reviewRounds = [...(step.reviewRounds ?? []), stage.round];
    if (stage.businessReceipt) step.businessReceipt = { ...stage.businessReceipt, artifactId: stage.artifact.id };
    if (stage.nextStatus === "done") { step.completionSequence = stage.completionSequence; step.endedAt = stage.endedAt; }
    step.frames = step.frames!.filter(f => f.type !== "submission");
    if (stage.draft) delete step.writing;
    await this.records.update("step", runId, row, step);
  }
  private async settle(runId: string, stepId: string) {
    const run = (await this.run(runId)).value; if (!effectiveStep(run, stepId)) return; const row = await this.step(run, stepId); const step = structuredClone(row.value);
    const round = step.reviewRounds?.at(-1);
    if (step.status !== "awaiting_review" || !round) return;
    if (step.frames?.length) return this.recoverSubmission(runId, stepId);
    const reviews = (await this.records.list<Review>("review", runId)).filter(r => r.roundId === round.id);
    const state = projectGraphRound(run, step, round, reviews);
    if (!state.result) return;
    if (state.result.status === "changes_requested") { step.status = "running"; await this.records.update("step", runId, row, step); return; }
    const artifact = (await this.records.require<Artifact>("artifact", runId, round.artifactId)).value;
    step.frames = [{ id: newId("frame"), type: "submission", submissionFrame: { artifact, nextStatus: "done" } }];
    await this.records.update("step", runId, row, step); await this.recoverSubmission(runId, stepId);
  }
  async rewindPreview(runId: string, stepId: string) {
    const row = await this.run(runId); this.active(row.value); this.authorize(row.value, "artifact.read");
    const snapshot = await this.snapshotValue(runId);
    const plan = planRewind(snapshot, this.procedure(row.value), stepId);
    if ((await this.run(runId)).revision !== row.revision) throw failure("REVISION_CONFLICT", "Run changed while planning rewind");
    return plan;
  }
  async rewind(runId: string, stepId: string, reason: string): Promise<Awaited<ReturnType<GraphRuntime["rewindPreview"]>> & { rewindId: string; replacementStepId: string; snapshot: Snapshot }> {
    if (this.writeLock.getStore()?.runId !== runId && (await this.run(runId)).value.businessTargets)
      return this.withBusinessLock(runId, () => this.rewind(runId, stepId, reason));
    if (!reason?.trim()) throw failure("INVALID_ARGUMENT", "Rewind reason must be nonblank");
    const before = (await this.run(runId)).value; this.active(before);
    for (const p of ["artifact.read", "artifact.submit", "decision.decide"] as const) this.authorize(before, p);
    requireEffectiveStep(before, stepId);
    await this.advance(runId, { skipBusinessRecovery: true });
    const row = await this.run(runId), snapshot = await this.snapshotValue(runId);
    if (!isDeepStrictEqual(row.value, snapshot.run)) throw failure("REVISION_CONFLICT", "Run changed while planning rewind");
    const plan = planRewind(snapshot, this.procedure(row.value), stepId);
    const guards = await Promise.all(plan.affectedStepIds.map(id => this.step(row.value, id)));
    if (guards.some(guard => !isDeepStrictEqual(guard.value, snapshot.steps.find(s => s.id === guard.value.id)))) throw failure("REVISION_CONFLICT", "Step changed since the rewind snapshot");
    const run = structuredClone(row.value), frame = this.frame(run), id = newId("rewind");
    const target: Step = { id: newId("step"), runId, status: "pending", createdAt: this.runtime.now(), source: { memoryRef: run.memoryRef!, actionId: plan.actionId }, inputs: plan.inputs };
    const event = { id, createdAt: this.runtime.now(), reason, targetStepId: stepId, replacementStepId: target.id, affectedStepIds: plan.affectedStepIds, affectedTriggerIds: plan.affectedTriggerIds };
    const workers = [] as NonNullable<GraphFrame["pendingRewind"]>["workers"];
    for (const review of snapshot.reviews) {
      const artifact = snapshot.artifacts.find(a => a.id === review.artifactId);
      // A saved vote/completion is not proof that the OS process has exited.
      // Without tracked identities (Windows) cancelled workers stop themselves.
      for (const attempt of tracksProcessIdentity(this.runtime.workers.platform) ? review.attempts ?? [] : []) {
        if (!artifact || !plan.affectedStepIds.includes(artifact.stepId) || !attempt.workerPid) continue;
        const identity = attempt.workerIdentity;
        const observed = await this.runtime.workers.captureGroup(identity?.group ?? attempt.workerPid);
        const current = observed.find(member => member.pid === attempt.workerPid);
        const members = identity && current && isDeepStrictEqual(identity, current) ? [...(attempt.workerMembers ?? []), ...observed] : attempt.workerMembers;
        workers.push({ reviewId: review.id, attemptId: attempt.id, pid: attempt.workerPid, ...(identity ? { identity } : {}), ...(members ? { members } : {}) });
      }
    }
    frame.rewinds = [...(frame.rewinds ?? []), event]; frame.joins = plan.joins;
    frame.pendingSteps = [...frame.pendingSteps.filter(s => !plan.affectedStepIds.includes(s.id)), target];
    frame.triggers.push({ id: newId("trigger"), actionId: plan.actionId, dependencyIndex: plan.dependencyIndex, stepId: target.id, arrivals: triggerArrivals(frame.triggers.find(t => t.stepId === stepId)!, snapshot, this.procedure(run)) });
    frame.pendingRewind = { id, workers };
    frame.deferredCollects = plan.deferred.map(g => ({ ...g, rewindId: id, waits: g.waits.map(w => ({ ...w, rootStepId: w.rootStepId === "replacement" ? target.id : w.rootStepId })) }));
    if (run.outputOverrides) run.outputOverrides.addedArtifactIds = run.outputOverrides.addedArtifactIds.filter(id => !plan.affectedArtifactIds.includes(id));
    for (const guard of guards) if ((await this.step(run, guard.value.id)).revision !== guard.revision) throw failure("REVISION_CONFLICT", "Step changed while planning rewind");
    await this.saveRun(row, run);
    try { await this.recoverRewind(runId); await this.materialize(runId); await this.sweepReviewSessions(runId); return { ...plan, rewindId: id, replacementStepId: target.id, snapshot: await this.snapshotValue(runId) }; }
    catch (error) { throw Object.assign(error as object, { details: { runId, rewindId: id, replacementStepId: target.id, recoveryCommand: `memsphere run status --run ${runId}`, message: "Rewind saved; recover status instead of repeating rewind" } }); }
  }
  private async cancelSupersededReviews(runId: string) {
    const run = (await this.run(runId)).value;
    const reviews = await this.records.list<Review>("review", runId);
    for (const artifact of await this.records.list<Artifact>("artifact", runId)) {
      if (effectiveStep(run, artifact.stepId)) continue;
      for (const review of reviews.filter(r => r.artifactId === artifact.id && r.status !== "submitted" && r.status !== "cancelled")) {
        const row = await this.records.require<Review>("review", runId, review.id), value = structuredClone(row.value);
        if (value.status === "submitted") continue;
        value.status = "cancelled"; value.endedAt = this.runtime.now();
        const attempt = value.attempts?.at(-1);
        if (attempt && !attempt.completion) attempt.completion = { kind: "cancelled", at: this.runtime.now(), stopReason: "step_superseded" };
        await this.records.update("review", runId, row, value);
      }
    }
  }
  private async recoverRewind(runId: string) {
    const row = await this.run(runId), intent = this.frame(row.value).pendingRewind;
    if (!intent) return;
    const tracked = tracksProcessIdentity(this.runtime.workers.platform);
    // A claim can finish after the initial multi-store snapshot. Discover its live
    // worker again before cancellation, and save its identity before signalling.
    const snapshot = await this.snapshotValue(runId);
    const missing = [] as typeof intent.workers;
    const affected = new Set(this.frame(snapshot.run).rewinds?.find(event => event.id === intent.id)?.affectedStepIds);
    for (const review of snapshot.reviews) {
      const artifact = snapshot.artifacts.find(a => a.id === review.artifactId);
      if (!artifact || !affected.has(artifact.stepId)) continue;
      for (const attempt of tracked ? review.attempts ?? [] : []) {
        if (!attempt.workerPid || intent.workers.some(w => w.reviewId === review.id && w.attemptId === attempt.id)) continue;
        const identity = attempt.workerIdentity;
        const observed = await this.runtime.workers.captureGroup(identity?.group ?? attempt.workerPid);
        const current = observed.find(member => member.pid === attempt.workerPid);
        if (!current && !observed.length) continue;
        missing.push({reviewId:review.id,attemptId:attempt.id,pid:attempt.workerPid,...(identity?{identity}:{}),...(identity && current && isDeepStrictEqual(identity,current)?{members:observed}:attempt.workerMembers?{members:attempt.workerMembers}:{})});
      }
    }
    if (missing.length) {
      const latest = await this.run(runId), updated = structuredClone(latest.value);
      if (this.frame(updated).pendingRewind?.id !== intent.id) throw failure("REVISION_CONFLICT", "Rewind cleanup intent changed");
      this.frame(updated).pendingRewind!.workers.push(...missing); await this.saveRun(latest,updated);
      intent.workers.push(...missing);
    }
    await this.cancelSupersededReviews(runId);
    // Intents saved by an earlier Windows version may still list workers; on an
    // untracked platform the cancelled workers stop themselves.
    for (const worker of tracked ? intent.workers : []) {
      const review = (await this.records.require<Review>("review", runId, worker.reviewId)).value;
      const attempt = review.attempts?.find(attempt => attempt.id === worker.attemptId);
      if (!attempt || !isDeepStrictEqual(attempt.workerIdentity, worker.identity)) throw failure("REVIEW_CONFLICT", "Cancelled worker identity changed");
      // The worker may save its shutdown snapshot after rewind's initial read.
      // Persist the new evidence before using it; status can then recover even
      // when the leader exited between those two writes.
      const members = [...(worker.members ?? []), ...(attempt.workerMembers ?? [])].filter((member, index, all) => all.findIndex(other => isDeepStrictEqual(member, other)) === index);
      if (members.length && !isDeepStrictEqual(members, worker.members)) {
        const latest = await this.run(runId), updated = structuredClone(latest.value);
        const pending = this.frame(updated).pendingRewind;
        if (!pending || !isDeepStrictEqual(pending, intent)) throw failure("REVISION_CONFLICT", "Rewind cleanup evidence changed");
        pending.workers.find(saved => saved.reviewId === worker.reviewId && saved.attemptId === worker.attemptId)!.members = members;
        await this.saveRun(latest, updated);
        worker.members = members;
      }
      await this.stopReviewer(worker);
    }
    // Only this recovery, after every saved worker was verified stopped, may
    // materialize under the intent. Keep the intent if materialization fails.
    await this.materialize(runId, intent);
    const latest = await this.run(runId), run = structuredClone(latest.value);
    this.productionReady(run, intent);
    if (this.frame(run).pendingRewind?.id === intent.id) { delete this.frame(run).pendingRewind; await this.saveRun(latest, run); }
  }
  private async releaseCollects(runId: string) {
    const snapshot = await this.snapshotValue(runId); this.productionReady(snapshot.run);
    const gates = this.frame(snapshot.run).deferredCollects ?? [];
    const gate = gates.find(g => {
      const from = this.procedure(snapshot.run).actions.find(a => a.id === g.actionId)!.dependencies[g.dependencyIndex].from;
      const sources = typeof from === "string" ? [from] : from;
      return collectReplayReady(snapshot, g) && (sources.every(id => own(g.arrivals, id)) || g.waits.length > 0);
    });
    if (!gate) return false;
    const row = await this.run(runId);
    if (!isDeepStrictEqual(row.value, snapshot.run)) throw failure("REVISION_CONFLICT", "Run changed while releasing collect");
    const run = structuredClone(row.value), frame = this.frame(run);
    let join = frame.joins.find(j => j.actionId === gate.actionId && j.dependencyIndex === gate.dependencyIndex);
    if (!join) { join = { actionId: gate.actionId, dependencyIndex: gate.dependencyIndex, arrivals: {} }; frame.joins.push(join); }
    mergeArrivals(run, join.arrivals, gate.arrivals, snapshot.artifacts);
    const action = this.procedure(run).actions.find(a => a.id === gate.actionId)!;
    const from = action.dependencies[gate.dependencyIndex].from;
    const sources = typeof from === "string" ? [from] : from;
    // A settled replacement frontier with no control signal means that path
    // was eliminated. Retire its recovery slot without manufacturing a trigger.
    if (sources.every(id => own(gate.arrivals, id))) await this.fireJoin(run, action, gate.dependencyIndex, join);
    else join.arrivals = {};
    frame.deferredCollects = frame.deferredCollects!.filter(g => g.actionId !== gate.actionId || g.dependencyIndex !== gate.dependencyIndex);
    await this.saveRun(row, run); await this.materialize(runId); return true;
  }
  async advance(runId: string, options: { skipBusinessRecovery?: boolean } = {}): Promise<Snapshot> {
    const snapshot = await this.advanceGraph(runId, options);
    // Every status, report, vote and rewind passes here, also for an ended Run.
    await this.sweepReviewSessions(runId);
    return snapshot;
  }
  /** The Run's state for local continuous Reviewer sessions, read after the change that may have ended them. */
  async reviewSessionState(runId: string): Promise<ReviewSessionSweepState> {
    const run = (await this.run(runId)).value;
    const [steps, reviews] = await Promise.all([this.records.list<Step>("step", runId), this.records.list<Review>("review", runId)]);
    const attemptEndedAt: Record<string, string> = {};
    const attempts: NonNullable<ReviewSessionSweepState["owners"]>["attempts"] = new Map();
    const roundSteps = new Map(steps.flatMap(step => (step.reviewRounds ?? []).map(round => [round.id, step.id] as const)));
    for (const review of reviews) for (const attempt of review.attempts ?? []) {
      if (attempt.completion) attemptEndedAt[attempt.id] = attempt.completion.at;
      const stepId = review.roundId && roundSteps.get(review.roundId);
      if (stepId && review.roundId && review.reviewer.actorId && attempt.session?.id)
        attempts.set(attempt.id, { actorId: review.reviewer.actorId, stepId, roundId: review.roundId, attempt });
    }
    return { runRunning: run.status === "running", openStepIds: steps.filter(step => step.status !== "done" && effectiveStep(run, step.id)).map(step => step.id), attemptEndedAt,
      ...(attempts.size && run.permissionConfig ? { owners: { runId, actors: run.permissionConfig.actors, attempts } } : {}) };
  }
  /**
   * What a claimed Agent Attempt needs to pick its context continuity: the round's frozen value, the Run's current
   * value, whether the participant already had an Attempt in this round, and the participant's other Attempts in the
   * Run (for the cross-machine guard and the follow-up message).
   */
  async reviewContinuityFacts(runId: string, stepId: string, roundId: string, actorId: string, attemptId: string) {
    const run = (await this.run(runId)).value, step = (await this.step(run, stepId)).value;
    const round = step.reviewRounds?.find(r => r.id === roundId);
    if (!round) throw failure("NOT_FOUND", "Review Round not found");
    const steps = await this.records.list<Step>("step", runId);
    const roundSteps = new Map(steps.flatMap(s => (s.reviewRounds ?? []).map(r => [r.id, s.id] as const)));
    const attempts = (await this.records.list<Review>("review", runId))
      .filter(review => review.reviewer.actorId === actorId && review.roundId && roundSteps.has(review.roundId))
      .flatMap(review => (review.attempts ?? []).map(attempt => ({ stepId: roundSteps.get(review.roundId!)!, roundId: review.roundId!, attemptId: attempt.id, createdAt: attempt.createdAt,
        ...(attempt.session?.continuity ? { continuity: attempt.session.continuity } : {}), ...(attempt.session?.id ? { sessionId: attempt.session.id } : {}) })));
    const own = attempts.filter(attempt => attempt.roundId === roundId);
    return {
      runId, stepId, roundId, actorId,
      frozen: roundContinuity(round, actorId), current: participantContinuity(run, actorId), defaulted: participantUsesDefault(run, actorId),
      earlierAttempt: own.findIndex(attempt => attempt.attemptId === attemptId) > 0,
      otherAttempts: attempts.filter(attempt => attempt.attemptId !== attemptId)
    };
  }
  /**
   * One participant's earlier round of a Step's review, as the participant may see it again: the round's position,
   * the participant's own vote, summary and comments with their dispositions, and the round's overall outcome as
   * names only (who requested changes, the Runner's decision), never other participants' comments.
   */
  async ownEarlierRound(runId: string, stepId: string, roundId: string, actorId: string, beforeRoundId: string) {
    const run = (await this.run(runId)).value, step = (await this.step(run, stepId)).value;
    const rounds = step.reviewRounds ?? [];
    const index = rounds.findIndex(r => r.id === roundId), before = rounds.findIndex(r => r.id === beforeRoundId);
    if (index < 0 || before < 0 || index >= before || !Object.hasOwn(rounds[index].reviewConfig.reviewers, actorId)) throw failure("REVIEW_RESOURCE_DENIED", "Only your own earlier rounds of this review can be read");
    const round = rounds[index];
    const projected = projectGraphRound(run, step, round, (await this.records.list<Review>("review", runId)).filter(r => r.roundId === round.id));
    const own = projected.assignments.find(a => a.actorId === actorId);
    const dispositions = new Map((round.resolutions ?? []).filter(r => r.reviewId === graphReviewId(round.id, actorId)).map(r => [r.commentId, r]));
    const versions = [...new Set(rounds.slice(0, before + 1).map(r => r.artifactId))];
    return {
      roundId: round.id, sequence: index + 1,
      current: { sequence: before + 1, version: versions.indexOf(rounds[before].artifactId) + 1 },
      ...(own?.submitted ? { vote: own.submitted.vote, ...(own.submitted.summary ? { summary: own.submitted.summary } : {}) } : {}),
      comments: (own?.submitted?.comments ?? []).map(comment => {
        const id = reviewCommentId(comment), resolution = id ? dispositions.get(id) : undefined;
        return { ...(id ? { commentId: id } : {}), body: comment.body, ...(comment.severity ? { severity: comment.severity } : {}),
          ...(resolution ? { disposition: resolution.value, note: resolution.note, ...(resolution.validationSummary ? { validationSummary: resolution.validationSummary } : {}) } : {}) };
      }),
      requestChanges: projected.assignments.filter(a => a.submitted?.vote === "request_changes").map(a => a.actorName),
      ...(projected.votes.find(v => v.subject.kind === "runner") ? { runnerDecision: projected.votes.find(v => v.subject.kind === "runner")!.value } : {})
    };
  }
  /** Best effort: a session that cannot be cleaned now stays pending for the next sweep. */
  private async sweepReviewSessions(runId: string) {
    const lock = this.writeLock.getStore();
    if (lock?.runId === runId) { lock.sweep = true; return; }
    await this.runtime.reviewSessions?.sweep(runId, () => this.reviewSessionState(runId)).catch(() => undefined);
  }
  private async advanceGraph(runId: string, options: { skipBusinessRecovery?: boolean }): Promise<Snapshot> {
    let run = (await this.run(runId)).value;
    if (run.status !== "running") return this.snapshotValue(runId);
    this.active(run); await this.recoverRewind(runId); await this.materialize(runId);
    for (const step of await this.records.list<Step>("step", runId)) if ((step.frames?.length || step.writing) && effectiveStep((await this.run(runId)).value, step.id)) {
      if (options.skipBusinessRecovery && Object.hasOwn(run.businessTargets ?? {}, step.source?.actionId ?? "")) continue;
      if (step.frames?.length) await this.recoverSubmission(runId, step.id);
      else if (step.writing && step.status === "running") await this.recoverWriting(runId, step.id);
    }
    await this.cancelSupersededReviews(runId);
    for (const step of await this.records.list<Step>("step", runId)) if (effectiveStep((await this.run(runId)).value, step.id) && step.status === "awaiting_review" && !(options.skipBusinessRecovery && Object.hasOwn(run.businessTargets ?? {}, step.source?.actionId ?? ""))) await this.settle(runId, step.id);
    for (let automatic = 0; automatic < 1000; automatic++) {
      run = (await this.run(runId)).value;
      if (run.status !== "running") return this.snapshotValue(runId);
      this.productionReady(run);
      const steps = await this.records.list<Step>("step", runId); const order = this.creationOrder(run, steps);
      const done = steps.filter(s => s.status === "done" && effectiveStep(run, s.id)); const sequences = new Set<number>();
      for (const s of done) {
        if (!Number.isSafeInteger(s.completionSequence) || s.completionSequence! < 1 || sequences.has(s.completionSequence!)) throw failure("INVALID_STATE", "Missing or duplicate graph completion sequence");
        sequences.add(s.completionSequence!);
      }
      const source = done.filter(s => !this.frame(run).processedStepIds.includes(s.id)).sort((a, b) => a.completionSequence! - b.completionSequence!)[0];
      if (source) {
        const result = source.artifact;
        if (!result) throw failure("INVALID_STATE", "Completed Step has no result");
        const row = await this.run(runId); const next = structuredClone(row.value);
        if (next.status !== "running") return this.snapshotValue(runId);
        this.productionReady(next);
        if (!effectiveStep(next, source.id) || this.frame(next).processedStepIds.includes(source.id)) continue;
        await this.dispatch(next, source.source!.actionId, result.mode === "produce" ? { kind: "artifact", id: result.id, stepId: source.id } : { kind: "collect", items: result.items, stepId: source.id });
        this.frame(next).processedStepIds.push(source.id); await this.saveRun(row, next); await this.materialize(runId); continue;
      }
      const collect = steps.filter(s => effectiveStep(run, s.id) && (s.status === "pending" || s.status === "running") && this.action(run, s).collect).sort((a, b) => order.get(a.id)! - order.get(b.id)!)[0];
      if (!collect) { if (await this.releaseCollects(runId)) continue; return this.snapshotValue(runId); }
      const row = await this.step(run, collect.id); const updated = structuredClone(row.value);
      if (updated.status !== "pending" && updated.status !== "running") continue;
      let collection = this.frame(run).triggers.find(t => t.stepId === collect.id)!.collection;
      if (!collection) {
        const snapshot = await this.snapshotValue(runId), current = await this.run(runId);
        if (!isDeepStrictEqual(snapshot.run, current.value) || !isDeepStrictEqual(snapshot.run, run)) throw failure("REVISION_CONFLICT", "Run changed while freezing collect membership");
        const items: Record<string, string[]> = Object.create(null);
        for (const sourceId of this.action(run, collect).collect!) {
          items[sourceId] = [...new Set(done.filter(s => s.source!.actionId === sourceId && s.artifact?.mode === "produce").sort((a, b) => order.get(a.id)! - order.get(b.id)!).map(s => (s.artifact as { id: string }).id))];
        }
        collection = { items, triggerIds: collectMemberTriggerIds(snapshot, this.procedure(run), collect.source!.actionId) };
        const next = structuredClone(current.value);
        this.frame(next).triggers.find(t => t.stepId === collect.id)!.collection = collection;
        await this.saveRun(current, next);
      }
      const items = collection.items;
      const sequence = await this.reserveCompletion(runId);
      updated.status = "done"; updated.startedAt ??= this.runtime.now(); updated.endedAt = this.runtime.now(); updated.completionSequence = sequence; updated.artifact = { mode: "collect", items };
      await this.records.update("step", runId, row, updated);
    }
    throw failure("GRAPH_AUTOMATIC_LIMIT", "Automatic graph work exceeded 1000 operations; inspect the graph for a collect cycle");
  }
  async enter(runId: string, stepId: string) {
    const run = await this.productionStep(runId, stepId); this.authorize(run, "artifact.read");
    const row = await this.step(run, stepId); const step = structuredClone(row.value);
    if (!this.action(run, step).artifact) throw failure("INVALID_ARGUMENT", "collect is executed by Memsphere, not enter");
    if (step.status === "done") throw failure("STEP_FINISHED", `Step is done: ${stepId}`);
    if (step.status === "pending") {
      step.status = "running"; step.startedAt = this.runtime.now();
      await this.productionStep(runId, stepId);
      try { await this.records.update("step", runId, row, step); }
      catch (error) {
        if ((error as { code?: string }).code !== "REVISION_CONFLICT") throw error;
        const current = (await this.step(run, stepId)).value;
        if (current.status !== "running") throw error;
        // Concurrent entry reuses the winner's identity and start time.
        const snapshot = await this.snapshotValue(runId); this.productionReady(snapshot.run); requireEffectiveStep(snapshot.run, stepId);
        return { snapshot, step: current };
      }
    }
    if (awaitsRound(step)) return this.openRound(runId, stepId);
    const snapshot = await this.snapshotValue(runId); this.productionReady(snapshot.run); requireEffectiveStep(snapshot.run, stepId);
    return { snapshot, step };
  }
  /** Open the Round on a snapshot candidate under the Project's current configuration, as its submission would have. */
  private async openRound(runId: string, stepId: string) {
    const run = await this.ensurePermissions(runId);
    const row = await this.step(run, stepId); const step = structuredClone(row.value);
    const artifact = (await this.records.require<Artifact>("artifact", runId, (step.artifact as { id: string }).id)).value;
    const round = createGraphRound(run, this.procedure(run), this.action(run, step), artifact.id);
    if (!round) throw failure("INVALID_STATE", "The candidate's Review has no Reviewer");
    step.frames = [{ id: newId("frame"), type: "submission", submissionFrame: { artifact, nextStatus: "awaiting_review", round } }];
    await this.productionStep(runId, stepId);
    await this.records.update("step", runId, row, step);
    await this.recoverSubmission(runId, stepId);
    const snapshot = await this.snapshotValue(runId); requireEffectiveStep(snapshot.run, stepId);
    return { snapshot, step: snapshot.steps.find(s => s.id === stepId)! };
  }
  /** Select the writing path on the Step before creating its single draft. */
  async enterSchema(runId: string, stepId: string) {
    const run = await this.productionStep(runId, stepId); this.authorize(run, "artifact.write");
    let row = await this.step(run, stepId), step = structuredClone(row.value);
    const spec = this.action(run, step).artifact;
    if (step.status !== "running" || !spec || spec.model.definedBy !== MEMSPHERE_SCHEMA_MODEL) throw failure("INVALID_ARGUMENT", "Enter a running Step with a Memsphere Schema model first");
    if (awaitsRound(step)) throw failure("STEP_NOT_RUNNING", `Step ${stepId} has a candidate awaiting review; enter it to open the Review`);
    if (step.frames?.length) { await this.recoverSubmission(runId, stepId); return this.schemaShow(runId, stepId); }
    if (!step.writing) {
      const base = step.artifact?.mode === "produce" ? step.artifact.id : undefined;
      step.writing = { draftId: `artifact-${createHash("sha256").update(JSON.stringify([stepId, base ?? "first"])).digest("hex").slice(0, 32)}`, ...(base ? { baseSubmittedArtifactId: base } : {}) };
      await this.productionStep(runId, stepId);
      await this.records.update("step", runId, row, step);
    }
    await this.ensureSchemaDraft(run, step);
    await this.recoverWriting(runId, stepId);
    return this.schemaShow(runId, stepId);
  }
  private async ensureSchemaDraft(run: Run, step: Step) {
    const writing = step.writing;
    if (!writing) return;
    const existing = await this.records.get<Artifact>("artifact", run.id, writing.draftId);
    if (existing) return;
    const spec = this.action(run, step).artifact!;
    const draft: Artifact = { id: writing.draftId, stepId: step.id, name: spec.name, status: "draft", tags: ["default"], dependencies: Object.values(step.inputs ?? {}).flat(),
      content: { model: spec.model, payload: { contentType: spec.payload.contentType, content: "" } },
      writing: startSchemaWriting(spec.model.definition, spec.payload.contentType, spec.name),
      ...(writing.baseSubmittedArtifactId ? { revisedFrom: writing.baseSubmittedArtifactId } : {}) };
    await this.productionStep(run.id, step.id);
    try { await this.records.create("artifact", run.id, draft); }
    catch (error) { if ((error as { code?: string }).code !== "ALREADY_EXISTS") throw error; }
  }
  async schemaShow(runId: string, stepId: string) {
    const run = (await this.run(runId)).value; this.authorize(run, "artifact.read");
    const step = (await this.step(run, stepId)).value;
    const draft = step.writing && await this.records.get<Artifact>("artifact", runId, step.writing.draftId);
    const writing = draft?.value.writing;
    return { runId, stepId, effective: effectiveStep(run, stepId), draft: draft?.value, position: draft && writing && !writing.submission && writing.index < writing.items.length ? writingPosition(draft.value, draft.revision!) : undefined,
      progress: writing ? { completed: writing.index, total: writing.items.length, remaining: writing.items.length - writing.index, fields: writing.items.map((item, i) => ({ id: item.id, path: item.schemaContext?.path, status: writing.skipped.includes(item.id) ? "skipped" : i < writing.index ? "completed" : i === writing.index ? "current" : "remaining" })) } : undefined,
      current: writing?.items[writing.index], validation: step.validation && (!draft || step.validation.artifactId === draft.value.id && step.validation.draftRevision === draft.revision) ? step.validation : undefined, phase: writing?.submission || step.frames?.length ? "submitting" : writing && writing.index === writing.items.length ? "awaiting_finalization" : writing ? "writing" : step.artifact?.mode === "produce" ? "submitted" : "not_started",
      requirements: run.schemaContracts?.[step.source!.actionId]?.sources, rules: await this.rules(run, this.action(run, step)) };
  }
  async schemaWrite(runId: string, stepId: string, operation: "report" | "skip" | "repeat", position: string | undefined, value?: string | number) {
    const run = await this.productionStep(runId, stepId); this.authorize(run, "artifact.write");
    const stepRow = await this.step(run, stepId), step = stepRow.value;
    if (step.status !== "running" || step.frames?.length || !step.writing) throw failure("STEP_NOT_RUNNING", "No editable Schema draft");
    const row = await this.records.require<Artifact>("artifact", runId, step.writing.draftId), draft = structuredClone(row.value);
    checkWritingPosition(draft, row.revision!, position);
    if (operation === "report") {
      const item = draft.writing!.items[draft.writing!.index];
      try {
        if (item.format?.name === "json" || item.format?.name === "yaml") decodeGraphContent(Buffer.from(String(value)), item.format.name === "json" ? "application/json" : "application/yaml");
        await reportSchemaItem(draft.writing!, String(value));
      }
      catch (error) {
        const validation = { artifactId: draft.id, draftRevision: row.revision!, sha256: createHash("sha256").update(String(value)).digest("hex"), checkedAt: this.runtime.now(), status: "failed" as const, issues: [{ message: error instanceof Error ? error.message : String(error), path: item.schemaContext?.path }] };
        await this.productionStep(runId, stepId);
        await this.records.update("step", runId, stepRow, { ...step, validation });
        throw error;
      }
    } else if (operation === "skip") skipSchemaItem(draft.writing!);
    else repeatSchemaItem(draft.writing!, Number(value));
    draft.content!.payload.content = assembleSchemaDraft(draft.writing!, draft.name, draft.content!.payload.contentType);
    await this.productionStep(runId, stepId);
    await this.records.update("artifact", runId, row, draft);
    await this.productionStep(runId, stepId);
    return this.schemaShow(runId, stepId);
  }
  private async recoverWriting(runId: string, stepId: string) {
    const run = await this.productionStep(runId, stepId);
    const row = await this.step(run, stepId), step = structuredClone(row.value);
    if (!step.writing) return;
    await this.ensureSchemaDraft(run, step);
    const draft = await this.records.require<Artifact>("artifact", runId, step.writing.draftId);
    const intent = draft.value.writing?.submission;
    if (!intent) return;
    if (!step.frames?.length) {
      if (step.status !== "running") throw failure("RECOVERY_CONFLICT", "Draft intent no longer belongs to a running Step");
      step.frames = [{ id: intent.token, type: "submission", submissionFrame: intent.frame }];
      await this.productionStep(runId, stepId); await this.records.update("step", runId, row, step);
    } else if (step.frames[0].id !== intent.token) throw failure("RECOVERY_CONFLICT", "Different draft submission frame");
    await this.recoverSubmission(runId, stepId);
  }
  async retryBusinessStore(runId: string, stepId: string): Promise<Snapshot> {
    const run = await this.productionStep(runId, stepId);
    this.authorize(run, "artifact.submit");
    await this.withBusinessLock(runId, async () => {
      const current = await this.productionStep(runId, stepId);
      const { value: step } = await this.step(current, stepId);
      const frame = step.frames?.[0]?.submissionFrame;
      if (step.status === "done" || !frame?.artifact.business || frame.nextStatus !== "done" || !frame.businessAttempt || frame.businessReceipt)
        throw failure("INVALID_STATE", "No unsuccessful business Store write to retry");
      await this.recoverSubmission(runId, stepId, true);
    });
    return this.advance(runId);
  }
  async report(runId: string, stepId: string, input: GraphReport): Promise<{ snapshot: Snapshot; step: Step; artifact: Artifact }> {
    await this.ensurePermissions(runId);
    const run = await this.productionStep(runId, stepId); this.authorize(run, "artifact.submit");
    const row = await this.step(run, stepId); const step = structuredClone(row.value); const action = this.action(run, step);
    if (action.artifact?.store && this.writeLock.getStore()?.runId !== runId)
      return this.withBusinessLock(runId, () => this.report(runId, stepId, input));
    if (!action.artifact || step.status !== "running") throw failure("STEP_NOT_RUNNING", `Step ${stepId} is ${step.status}; enter it before reporting`);
    if (awaitsRound(step)) throw failure("STEP_NOT_RUNNING", `Step ${stepId} has a candidate awaiting review; enter it to open the Review`);
    if (step.frames?.length) throw Object.assign(failure("RECOVERY_REQUIRED", "A saved submission must be recovered before reporting again"), { details: { runId, stepId, artifactId: step.frames[0].submissionFrame.artifact.id, recoveryCommand: `memsphere run status --run ${runId}` } });
    if ([input.text, input.content, input.contentRef].filter(v => v !== undefined).length !== 1) throw failure("INVALID_ARGUMENT", "Provide exactly one Artifact body");
    if (step.reviewRounds?.length && !input.revisionSummary?.trim()) throw failure("REVISION_SUMMARY_REQUIRED", "A revised Artifact requires a revision summary");
    if (!step.reviewRounds?.length && input.revisionSummary !== undefined) throw failure("INVALID_ARGUMENT", "Revision summary requires a previous Review");
    let body: Body = input.text !== undefined ? { content: { model: structuredClone(action.artifact.model), payload: { contentType: action.artifact.payload.contentType, content: input.text } } } : input.content ? { content: structuredClone(input.content) } : { contentRef: structuredClone(input.contentRef!) };
    if (body.content && (!sameModel(body.content.model, action.artifact.model))) throw failure("ARTIFACT_CONTRACT_MISMATCH", "Report cannot replace the frozen Artifact model");
    const draft = step.writing ? await this.records.require<Artifact>("artifact", runId, step.writing.draftId) : undefined;
    if (draft && (!draft.value.writing || draft.value.writing.index < draft.value.writing.items.length)) throw failure("SCHEMA_INCOMPLETE", "Complete all Schema fields before submitting");
    if (draft?.value.writing?.submission) throw Object.assign(failure("RECOVERY_REQUIRED", "A draft submission is sealed; recover status before retrying"), { details: { runId, stepId } });
    let checked: Awaited<ReturnType<typeof validateGraphBody>>;
    try {
      checked = await validateGraphBody(body, action.artifact, this.reader);
      const mutableRecords: Array<["run" | "step" | "artifact", string]> = [["run", runId], ["step", stepId], ...(draft ? [["artifact", draft.value.id] as ["artifact", string]] : [])];
      if (body.contentRef && mutableRecords.some(([entity, id]) => body.contentRef!.storeId === this.records.stores[entity].id && body.contentRef!.dataId === this.records.key(entity, runId, id))) throw failure("INVALID_ARGUMENT", "A submission cannot use its own mutable context record as the payload reference");
    }
    catch (error) {
      step.validation = { ...(draft ? { artifactId: draft.value.id, draftRevision: draft.revision } : {}), ...(body.content ? { sha256: createHash("sha256").update(body.content.payload.content).digest("hex") } : {}), checkedAt: this.runtime.now(), status: "failed", issues: [{ message: error instanceof Error ? error.message : String(error) }] };
      await this.productionStep(runId, stepId);
      await this.records.update("step", runId, row, step);
      throw error;
    }
    await this.productionStep(runId, stepId);
    const rewind = this.frame(run).rewinds?.find(r => r.replacementStepId === stepId);
    const previousStep = rewind && (await this.step(run, rewind.targetStepId)).value;
    const previousArtifact = previousStep?.artifact?.mode === "produce" ? previousStep.artifact.id : undefined;
    const predecessorId = step.artifact?.mode === "produce" ? step.artifact.id : previousArtifact;
    let extra = input.dependencies === undefined ? undefined : structuredClone(input.dependencies);
    if (extra === undefined && predecessorId) {
      const predecessor = (await this.records.require<Artifact>("artifact", runId, predecessorId)).value;
      extra = supplementalDependencies(predecessor, (await this.step(run, predecessor.stepId)).value);
    }
    if (extra === undefined) extra = [];
    if (!Array.isArray(extra) || extra.some(r => !r || !["artifact", "external"].includes(r.kind) || typeof r.id !== "string" || !r.id || Object.keys(r).some(k => !["kind", "id"].includes(k)))) throw failure("INVALID_ARGUMENT", "dependencies must contain artifact/external references");
    const eligible = extra.some(r => r.kind === "artifact") ? graphEvidence(await this.snapshotValue(runId), step, this.procedure(run)) : new Set<string>();
    for (const ref of extra) {
      if (ref.kind === "artifact") {
        if (!eligible.has(ref.id)) throw failure("PERMISSION_DENIED", `Artifact is outside this Step's fixed data/control sources: ${ref.id}`);
        await this.contentValue(run, ref.id);
      } else {
        const external = (await this.records.require<External>("external", runId, ref.id)).value;
        if (external.runId !== runId) throw failure("INVALID_ARGUMENT", "External belongs to another Run");
        await graphBody(external, this.reader);
      }
    }
    const dependencies = [...new Map([...Object.values(step.inputs ?? {}).flat(), ...extra].map(r => [`${r.kind}:${r.id}`, r])).values()];
    for (const ref of dependencies) if (ref.kind === "artifact") await this.contentValue(run, ref.id);
    const options = input.writeOptions === undefined ? undefined : parseArtifactWriteOptions(input.writeOptions);
    // A Run built by snapshot import has no business target yet. It is resolved here exactly
    // as run start freezes it, and saved only once this report is a valid business candidate.
    const unfrozen = Boolean(action.artifact.store) && !own(run.businessTargets ?? {}, action.id);
    const target = unfrozen ? await this.businessStores().freeze(action.artifact.store!, resolvedArtifact(run, action.id, action.artifact))
      : own(run.businessTargets ?? {}, action.id) ? run.businessTargets![action.id] : undefined;
    if (!target && options !== undefined) throw failure("INVALID_ARGUMENT", "--write-options requires an Artifact business Store");
    let business: Artifact["business"];
    if (target) {
      const previous = step.artifact?.mode === "produce"
        ? (await this.records.require<Artifact>("artifact", runId, step.artifact.id)).value.business
        : undefined;
      if (previous && options?.data_id !== undefined && options.data_id !== previous.destination.dataId)
        throw failure("INVALID_ARGUMENT", `Business record ID is frozen: ${previous.destination.dataId}`);
      const spec = action.artifact;
      const projectValue = spec.model.definedBy === MEMSPHERE_SCHEMA_MODEL
        ? () => schemaRuntime(spec.model.definition).businessValue(checked.bytes, checked.contentType)
        : undefined;
      const { destination, value } = await this.businessStores().prepare(target, { ...checked, value: checked.decoded }, `${runId}--${stepId}`, previous?.destination.dataId ?? options?.data_id, projectValue);
      const valueJson = JSON.stringify(value);
      if (valueJson === undefined) throw failure("CONTENT_INVALID", "Business value cannot be encoded");
      business = { destination, sha256: checked.sha256, valueJson };
      if (unfrozen) {
        const latest = await this.run(runId), value = structuredClone(latest.value);
        if (own(value.businessTargets ?? {}, action.id)) throw failure("REVISION_CONFLICT", "Business target was frozen concurrently; report again");
        (value.businessTargets ??= Object.create(null))[action.id] = structuredClone(target);
        await this.saveRun(latest, value);
        (run.businessTargets ??= Object.create(null))[action.id] = structuredClone(target);
      }
      body = { content: { model: structuredClone(action.artifact.model), payload: { contentType: checked.contentType, content: Buffer.from(checked.bytes).toString("utf8") } } };
    }
    const artifact: Artifact = { id: draft?.value.id ?? newId("artifact"), stepId, name: action.artifact.name, status: "submitted", tags: ["default"], dependencies, ...body, ...(business ? { business } : {}),
      ...(step.artifact?.mode === "produce" ? { revisedFrom: step.artifact.id, revisedSummary: input.revisionSummary } : previousArtifact ? { revisedFrom: previousArtifact, revisedSummary: rewind!.reason } : {}) };
    const round = createGraphRound(run, this.procedure(run), action, artifact.id);
    const token = newId("frame");
    const submissionFrame: SubmissionFrame = { artifact, nextStatus: round ? "awaiting_review" : "done", ...(round ? { round } : {}), ...(draft ? { draft: { id: draft.value.id, token } } : {}) };
    let savedSubmission: "sealed" | "saved" | undefined;
    try {
      if (draft) {
        const sealed = structuredClone(draft.value);
        if (artifact.content) { sealed.content = artifact.content; delete sealed.contentRef; }
        else { sealed.contentRef = artifact.contentRef; delete sealed.content; }
        sealed.writing!.submission = { token, frame: submissionFrame };
        await this.productionStep(runId, stepId);
        await this.records.update("artifact", runId, draft, sealed);
        savedSubmission = "sealed";
      }
      step.validation = { sha256: checked.sha256, artifactId: artifact.id, checkedAt: this.runtime.now(), status: "passed", issues: [] };
      step.frames = [{ id: token, type: "submission", submissionFrame }];
      await this.productionStep(runId, stepId);
      await this.records.update("step", runId, row, step);
      savedSubmission ??= "saved";
      await this.recoverSubmission(runId, stepId);
      const snapshot = await this.advance(runId); requireEffectiveStep(snapshot.run, stepId);
      return { snapshot, step: snapshot.steps.find(s => s.id === stepId)!, artifact };
    } catch (error) {
      const details = { runId, stepId, artifactId: artifact.id, recoveryCommand: `memsphere run status --run ${runId}`, ...(error as { details?: object }).details };
      if (!savedSubmission) {
        // A Store write may have persisted before its caller observed an error.
        // Read the fixed intent back rather than retrying or claiming no effect.
        try {
          if (draft && (await this.records.require<Artifact>("artifact", runId, draft.value.id)).value.writing?.submission?.token === token) savedSubmission = "sealed";
          const current = (await this.step(run, stepId)).value;
          if (!savedSubmission && (current.frames?.some(frame => frame.id === token) || current.artifact?.mode === "produce" && current.artifact.id === artifact.id)) savedSubmission = "saved";
        } catch {
          throw Object.assign(error as object, { details: { ...details, message: "Submission save outcome could not be confirmed; recover status before repeating report" } });
        }
      }
      if (!savedSubmission) throw error;
      throw Object.assign(error as object, { details: { ...details, message: savedSubmission === "sealed" ? "Draft submission sealed; recover status before repeating report" : "Submission identity saved; recover status before repeating report" } });
    }
  }
  async submitReview(runId: string, stepId: string, roundId: string, actorId: string | "runner", vote: ArtifactReviewVoteValue, comments: ArtifactReviewComment[] = [], summary?: string, delegationNote?: string, guard?: { expectedRevision?: number; attemptId?: string; human?: boolean; selfCheck?: boolean }) {
    requireGraphVote(vote);
    const run = (await this.run(runId)).value; this.active(run);
    requireEffectiveStep(run, stepId);
    const step = (await this.step(run, stepId)).value; const round = step.reviewRounds?.at(-1);
    const runner = actorId === "runner";
    if (guard?.selfCheck && !runner) throw failure("INVALID_ARGUMENT", "Only the Runner submits a self-check");
    // A Runner-bound round has exactly one decision entry: the self-check submission. Report that
    // before currency so a vote on an already decided self-check round still explains why.
    const targeted = step.reviewRounds?.find(r => r.id === roundId);
    if (runner && !guard?.selfCheck && targeted && roundRunnerSelfCheck(targeted))
      throw Object.assign(failure("RUNNER_VOTE_IN_SELF_CHECK", "The Runner is bound as a reviewer in this round; its decision vote is submitted with the self-check (run review submit)"), { details: { runId, stepId } });
    if (step.status !== "awaiting_review" || !round || round.id !== roundId) throw failure("REVIEW_CONFLICT", "Review round is no longer current");
    const config = round.reviewConfig;
    if (runner && guard?.selfCheck && !roundRunnerSelfCheck(round)) throw failure("REVIEW_CONFLICT", "This round has no Runner self-check; vote with run review vote");
    const actor = !runner ? config.reviewers[actorId] : undefined;
    if (guard?.human && actor?.kind !== "human") throw failure("INVALID_ARGUMENT", "Expected Human Reviewer");
    if (guard?.expectedRevision !== undefined) {
      const current = projectGraphRound(run, step, round, await this.records.list<Review>("review", runId));
      if (current.revision !== guard.expectedRevision) throw failure("REVIEW_CONFLICT", `Review revision changed: ${current.revision}`);
    }
    const permissions = runner ? config.runner.permissions : actor?.permissions;
    if (!permissions?.some(p => p === "decision.decide" || !runner && p === "decision.assess")) throw failure("PERMISSION_DENIED", "Reviewer is not authorized to vote");
    if (runner) {
      const all = await this.records.list<Review>("review", runId);
      if (!projectGraphRound(run, step, round, all).assignments.every(a => a.actorKind !== "agent" || a.status === "submitted")) throw failure("REVIEW_NOT_READY", "Runner must read all Agent opinions before deciding");
      if (vote === "abstain") throw failure("INVALID_ARGUMENT", "Runner vote must be approve or request_changes");
    }
    if (delegationNote !== undefined) {
      if (!delegationNote.trim() || actor?.kind !== "human" || !run.permissionConfig?.runner.permissions.includes("decision.decide")) throw failure("PERMISSION_DENIED", "Human delegation requires the Human actor, Runner decision authority, and an authorization note");
    }
    const id = graphReviewId(round.id, actorId); const old = await this.records.get<Review>("review", runId, id);
    if (guard?.attemptId) {
      const attempt = old?.value.attempts?.at(-1);
      if (actor?.kind !== "agent" || old?.value.status !== "running" || attempt?.id !== guard.attemptId || attempt.completion || !attempt.cliReadyAt) throw failure("REVIEW_CONFLICT", "Current Agent attempt requires its CLI handshake");
    }
    if (old?.value.status === "submitted") throw failure("REVIEW_CONFLICT", "Review was already submitted");
    if (guard?.selfCheck && old?.value.status !== "running") throw failure("REVIEW_CONFLICT", "Runner self-check is no longer writable");
    if (delegationNote && old && (old.value.comments.length || old.value.vote)) throw failure("REVIEW_CONFLICT", "Human Draft contains an opinion; do not overwrite it");
    if (old?.value.nodeTree) {
      assertReviewNodes(old.value, old.value.comments, true);
    }
    const material = (await this.records.require<Artifact>("artifact", runId, round.artifactId)).value;
    const digest = (await validateGraphBody(material, this.action(run, step).artifact!, this.reader)).sha256;
    const storedComments = old?.value.nodeTree ? structuredClone(old.value.comments) : storeGraphComments(comments, round.artifactId, digest);
    // Validate the exact personal snapshot that will be saved under old's CAS
    // revision, never the earlier application DTO's comments.
    if (actor?.kind === "human") {
      if (!actor.permissions.includes("decision.decide") && storedComments.some(c => !c.severity || !["blocking", "risk", "suggestion"].includes(c.severity))) throw failure("INVALID_ARGUMENT", "Advisory Human Comment severity is required and must be valid");
      if ((vote === "request_changes" || vote === "abstain") && !storedComments.length) throw failure("INVALID_ARGUMENT", `${vote} requires at least one Comment`);
    }
    if ((vote === "request_changes" || vote === "abstain") && !storedComments.length && !summary?.trim()) throw failure("INVALID_ARGUMENT", "Changes/abstention require an explanation");
    const value: Review = { ...(old?.value ?? { id, roundId, artifactId: round.artifactId, reviewer: runner ? { role: "runner" as const } : { role: "reviewer" as const, actorId }, createdAt: this.runtime.now(), comments: [] }),
      status: "submitted", endedAt: this.runtime.now(), comments: storedComments, vote: { value: vote, ...(summary?.trim() ? { summary } : {}), ...(delegationNote ? { delegationNote } : {}) } };
    const attempt = value.attempts?.at(-1);
    if (attempt && !attempt.completion) attempt.completion = { kind: "completed", at: value.endedAt! };
    requireEffectiveStep((await this.run(runId)).value, stepId);
    if (old) await this.records.update("review", runId, old, value); else await this.records.create("review", runId, value);
    try {
      requireEffectiveStep((await this.run(runId)).value, stepId);
      await this.settle(runId, stepId);
      const snapshot = await this.advance(runId);
      requireEffectiveStep(snapshot.run, stepId);
      return snapshot;
    }
    catch (error) { throw Object.assign(error as object, { details: { ...(error as { details?: object }).details, runId, stepId, reviewId: id, roundId, recoveryCommand: (error as { details?: { recoveryCommand?: string } }).details?.recoveryCommand ?? `memsphere run status --run ${runId}`, message: "Review saved; follow the recovery command before repeating the vote" } }); }
  }
  // ---------------------------------------------------------------------------
  // Snapshot import. These operations build a new Run from an existing Run's
  // records with fixed identities. Automatic dispatch is off while importing;
  // finishImport hands the imported state over to normal scheduling. They never
  // freeze business targets or call business adapters.
  //
  // Call protocol (the snapshot replay is the only caller):
  //  1. importRun, then importExternal and importTrigger (collect members that
  //     never created a Step) in any order.
  //  2. importStep for every carried Step in source creation order, passing the
  //     Step IDs imported so far and all carried trigger IDs; an arrival naming a
  //     Step that is not yet imported is refused.
  //  3. One completing call per Step (importAccepted, importCandidate,
  //     importCollect or importSuperseded) in source completion order, then
  //     importArtifact for earlier versions and importRewinds.
  //  4. finishImport once, with the dependency arrivals the snapshot dropped.
  // ---------------------------------------------------------------------------

  /**
   * Create a Run from a frozen snapshot without dispatching START. The source's Review Slot bindings are Run data and
   * come along. A snapshot's permissions are the current Project's, frozen here when it has a control plane, otherwise
   * later; an importer that converts a Run passes the permissions that Run had already frozen.
   */
  async importRun(input: { id: string; name: string; language: Run["language"]; createdAt: string; memoryRef: string; memorySnapshot: NonNullable<Run["memorySnapshot"]>;
    permissionConfig?: Run["permissionConfig"]; reviewConfig?: Run["reviewConfig"]; schemaContracts?: Run["schemaContracts"]; businessTargets?: Run["businessTargets"]; extra?: Pick<Run, "tags" | "origin"> }): Promise<void> {
    const run: Run = { id: input.id, name: input.name, language: input.language, status: "running", createdAt: input.createdAt, memoryRef: input.memoryRef, memorySnapshot: structuredClone(input.memorySnapshot),
      ...(input.permissionConfig ? { permissionConfig: structuredClone(input.permissionConfig) } : {}),
      ...(input.reviewConfig ? { reviewConfig: structuredClone(input.reviewConfig) } : {}),
      ...(input.schemaContracts ? { schemaContracts: structuredClone(input.schemaContracts) } : {}),
      ...(input.businessTargets ? { businessTargets: Object.assign(Object.create(null), structuredClone(input.businessTargets)) } : {}),
      ...structuredClone(input.extra ?? {}),
      frames: [{ id: `frame-${input.id}`, type: "graph", graphFrame: { memoryRef: input.memoryRef, triggers: [], pendingSteps: [], joins: [], processedStepIds: [], nextCompletionSequence: 1 } }] };
    const procedure = this.procedure(run);
    if (procedure.mode !== "graph") throw failure("INVALID_ARGUMENT", "Expected a graph Procedure");
    await this.records.create("run", run.id, run);
    await this.ensurePermissions(run.id);
  }

  /**
   * Materialize one Step instance with its source identity, trigger identity,
   * inputs and arrivals. Arrivals must name Steps already imported into this Run.
   * Without a Step it records a trigger whose condition was false: the slot fired
   * and created nothing, which keeps "this dependency was dispatched" a stored fact.
   */
  async importStep(runId: string, input: { step?: Step; trigger: GraphTrigger; importedStepIds: ReadonlySet<string>; importedTriggerIds: ReadonlySet<string> }): Promise<void> {
    const row = await this.run(runId); const run = structuredClone(row.value);
    const actionId = input.step ? input.step.source?.actionId : input.trigger.actionId;
    const action = this.procedure(run).actions.find(a => a.id === actionId);
    if (!action || input.trigger.actionId !== actionId || !action.dependencies[input.trigger.dependencyIndex]) throw failure("INVALID_STATE", `Imported Step does not match its frozen Action: ${input.step?.id ?? input.trigger.id}`);
    const arrivals: Record<string, Arrival> = Object.create(null);
    for (const [source, arrival] of Object.entries(input.trigger.arrivals ?? {})) {
      if (arrival.kind !== "start" && arrival.stepId && !input.importedStepIds.has(arrival.stepId)) throw failure("INVALID_STATE", `Imported Step ${input.step?.id ?? input.trigger.id} has an arrival from a Step outside the snapshot: ${arrival.stepId}`);
      Object.defineProperty(arrivals, source, { value: structuredClone(arrival), enumerable: true, writable: true, configurable: true });
    }
    if (!input.step) {
      if (input.trigger.collection) throw failure("INVALID_STATE", "A collect trigger always creates its Step");
      this.frame(run).triggers.push({ id: input.trigger.id, actionId: action.id, dependencyIndex: input.trigger.dependencyIndex, arrivals, inputs: structuredClone(input.trigger.inputs ?? {}) });
      await this.saveRun(row, run);
      return;
    }
    const trigger: GraphTrigger = { id: input.trigger.id, actionId: action.id, dependencyIndex: input.trigger.dependencyIndex, stepId: input.step.id, arrivals,
      ...(input.trigger.collection ? { collection: { items: structuredClone(input.trigger.collection.items), triggerIds: input.trigger.collection.triggerIds.filter(id => input.importedTriggerIds.has(id)) } } : {}) };
    this.frame(run).triggers.push(trigger);
    const step: Step = { id: input.step.id, runId, status: "pending", createdAt: input.step.createdAt, source: { memoryRef: run.memoryRef!, actionId: action.id }, ...(input.step.inputs ? { inputs: structuredClone(input.step.inputs) } : {}) };
    await this.records.create("step", runId, step);
    await this.saveRun(row, run);
  }

  /** Import a collect member trigger that never created a Step, as it is. */
  async importTrigger(runId: string, trigger: GraphTrigger): Promise<void> {
    const row = await this.run(runId); const run = structuredClone(row.value);
    if (trigger.stepId) throw failure("INVALID_STATE", `Trigger ${trigger.id} created a Step; import it with importStep`);
    this.frame(run).triggers.push(structuredClone(trigger));
    await this.saveRun(row, run);
  }

  /** Import an Artifact version that is not a Step result (an earlier version), as it is. */
  async importArtifact(runId: string, artifact: Artifact): Promise<void> {
    await this.step((await this.run(runId)).value, artifact.stepId);
    await this.records.create("artifact", runId, structuredClone(artifact));
  }

  /** Import source rewind records; every Step and trigger they name must already be imported. */
  async importRewinds(runId: string, rewinds: GraphRewind[]): Promise<void> {
    if (!rewinds.length) return;
    const row = await this.run(runId); const run = structuredClone(row.value); const frame = this.frame(run);
    frame.rewinds = [...(frame.rewinds ?? []), ...structuredClone(rewinds)];
    await this.saveRun(row, run);
  }

  /** Import a captured External as it is; it keeps its identity, source and body. */
  async importExternal(runId: string, external: External): Promise<void> {
    await this.run(runId);
    await this.records.create("external", runId, { ...structuredClone(external), runId });
  }

  /**
   * Check an imported Review history before anything is written: every Round reviews one of this Step's
   * submissions, and every Review belongs to a Round, reviews that Round's submission and has the identity
   * graph derives from its Round and reviewer.
   */
  private checkImportedHistory(stepId: string, artifacts: Artifact[], history: { rounds: ReviewRound[]; reviews: Review[] }) {
    const ids = new Set<string>();
    for (const artifact of artifacts) {
      if (artifact.stepId !== stepId || ids.has(artifact.id)) throw failure("INVALID_STATE", `Imported submission ${artifact.id} does not belong to Step ${stepId} or repeats`);
      ids.add(artifact.id);
    }
    const rounds = new Map<string, ReviewRound>();
    for (const round of history.rounds) {
      if (!ids.has(round.artifactId) || rounds.has(round.id)) throw failure("INVALID_STATE", `Imported Review Round ${round.id} reviews no submission of Step ${stepId}`);
      rounds.set(round.id, round);
    }
    for (const review of history.reviews) {
      const round = review.roundId ? rounds.get(review.roundId) : undefined;
      const actor = review.reviewer.role === "runner" ? "runner" : review.reviewer.actorId;
      if (!round || review.artifactId !== round.artifactId || !actor || review.id !== graphReviewId(round.id, actor)
        || (actor !== "runner" && !Object.hasOwn(round.reviewConfig.reviewers, actor))) throw failure("INVALID_STATE", `Imported Review ${review.id} does not match its Round`);
    }
  }

  /**
   * Accept a historical Artifact as this Step's result, with optional read-only Review history.
   * history.submissions are this Step's earlier submissions that Rounds rejected; when they are given the
   * whole history is checked first. The business receipt is the record of the Store write that already happened.
   */
  async importAccepted(runId: string, stepId: string, input: { artifact: Artifact; history?: { rounds: ReviewRound[]; reviews: Review[]; submissions?: Artifact[] }; startedAt?: string; endedAt?: string; businessReceipt?: Step["businessReceipt"] }): Promise<void> {
    const run = (await this.run(runId)).value; const row = await this.step(run, stepId); const step = structuredClone(row.value);
    if (step.status !== "pending" || input.artifact.stepId !== stepId) throw failure("INVALID_STATE", `Cannot import an accepted Artifact into Step ${stepId}`);
    if (this.action(run, step).collect) throw failure("INVALID_STATE", "collect Steps are imported with importCollect");
    if (input.businessReceipt && input.businessReceipt.artifactId !== input.artifact.id) throw failure("INVALID_STATE", `The business receipt of Step ${stepId} belongs to another Artifact`);
    if (input.history?.submissions) this.checkImportedHistory(stepId, [...input.history.submissions, input.artifact], input.history);
    for (const submission of input.history?.submissions ?? []) await this.records.create("artifact", runId, structuredClone(submission));
    await this.records.create("artifact", runId, structuredClone(input.artifact));
    for (const review of input.history?.reviews ?? []) await this.records.create("review", runId, historicalReview(review, runId));
    const sequence = await this.reserveCompletion(runId);
    const latest = await this.step(run, stepId); const value = structuredClone(latest.value);
    Object.assign(value, { status: "done", artifact: { mode: "produce", id: input.artifact.id }, completionSequence: sequence,
      ...(input.startedAt ? { startedAt: input.startedAt } : {}), endedAt: input.endedAt ?? this.runtime.now(),
      ...(input.history?.rounds.length ? { reviewRounds: structuredClone(input.history.rounds) } : {}),
      ...(input.businessReceipt ? { businessReceipt: structuredClone(input.businessReceipt) } : {}) });
    await this.records.update("step", runId, latest, value);
  }

  /**
   * Restore a Step instance that a carried rewind replaced, as the source left it (status, result, Review history).
   * It is only the origin of earlier versions; the rewind keeps it out of scheduling.
   */
  async importSuperseded(runId: string, stepId: string, input: { step: Step; history: { rounds: ReviewRound[]; reviews: Review[] } }): Promise<void> {
    const run = (await this.run(runId)).value; const row = await this.step(run, stepId);
    if (row.value.status !== "pending" || input.step.id !== stepId) throw failure("INVALID_STATE", `Cannot import a replaced instance into Step ${stepId}`);
    for (const review of input.history.reviews) await this.records.create("review", runId, historicalReview(review, runId));
    const sequence = input.step.status === "done" ? await this.reserveCompletion(runId) : undefined;
    const latest = await this.step(run, stepId); const value = structuredClone(latest.value);
    const { status, artifact, startedAt, endedAt } = structuredClone(input.step);
    Object.assign(value, { status, ...(artifact ? { artifact } : {}), ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}),
      ...(sequence !== undefined ? { completionSequence: sequence } : {}), ...(input.history.rounds.length ? { reviewRounds: structuredClone(input.history.rounds) } : {}) });
    await this.records.update("step", runId, latest, value);
  }

  /**
   * Import a Step that never finished, exactly as it stood; nothing is opened, dispatched or reviewed.
   * running: no submission yet. revise: the last Round requested changes on `artifact`.
   * awaiting_review: the last Round on `artifact` has no result; its Reviews are kept as they are.
   */
  async importUnfinished(runId: string, stepId: string, input: { state: "running" } | { state: "revise" | "awaiting_review"; artifact: Artifact; history: { rounds: ReviewRound[]; reviews: Review[]; submissions: Artifact[] } }): Promise<void> {
    const run = (await this.run(runId)).value; const row = await this.step(run, stepId); const step = structuredClone(row.value);
    if (step.status !== "pending" || !this.action(run, step).artifact) throw failure("INVALID_STATE", `Cannot import an unfinished Step into ${stepId}`);
    if (input.state === "running") { await this.records.update("step", runId, row, { ...step, status: "running" }); return; }
    this.checkImportedHistory(stepId, [...input.history.submissions, input.artifact], input.history);
    if (input.history.rounds.at(-1)?.artifactId !== input.artifact.id) throw failure("INVALID_STATE", "An unfinished Step's history must end with the Round on its last submission");
    for (const submission of input.history.submissions) await this.records.create("artifact", runId, structuredClone(submission));
    await this.records.create("artifact", runId, structuredClone(input.artifact));
    for (const review of input.history.reviews) await this.records.create("review", runId, historicalReview(review, runId));
    await this.records.update("step", runId, row, { ...step, status: input.state === "revise" ? "running" : "awaiting_review",
      artifact: { mode: "produce", id: input.artifact.id }, reviewRounds: structuredClone(input.history.rounds) });
  }

  /** Complete an imported collect Step with its historical membership. */
  async importCollect(runId: string, stepId: string, items: Record<string, string[]>, endedAt?: string): Promise<void> {
    const run = (await this.run(runId)).value; const row = await this.step(run, stepId); const step = structuredClone(row.value);
    if (step.status !== "pending" || !this.action(run, step).collect) throw failure("INVALID_STATE", `Cannot import collect result into Step ${stepId}`);
    const sequence = await this.reserveCompletion(runId);
    const latest = await this.step(run, stepId); const value = structuredClone(latest.value);
    Object.assign(value, { status: "done", artifact: { mode: "collect", items: structuredClone(items) }, completionSequence: sequence, startedAt: endedAt ?? this.runtime.now(), endedAt: endedAt ?? this.runtime.now() });
    await this.records.update("step", runId, latest, value);
  }

  /**
   * Submit a historical candidate without completing the Step.
   * revise: the given history ends with the Round that requested changes; the Step is open for revision.
   * review: a new Round is opened under the Run's Review configuration; the runtime creates its Review rows and
   * rule trees. When the Action has no Reviewer to assign, the candidate is accepted as a normal submission would be.
   * When the current Project cannot staff the Round, the candidate is saved and the Round opens when the Step is entered.
   */
  async importCandidate(runId: string, stepId: string, input: { artifact: Artifact; history: { rounds: ReviewRound[]; reviews: Review[] }; next: "revise" | "review"; startedAt?: string; endedAt?: string }): Promise<void> {
    const run = structuredClone((await this.run(runId)).value);
    const row = await this.step(run, stepId); const step = structuredClone(row.value); const action = this.action(run, step);
    if (step.status !== "pending" || input.artifact.stepId !== stepId || !action.artifact) throw failure("INVALID_STATE", `Cannot import a candidate into Step ${stepId}`);
    const procedure = this.procedure(run);
    const assigned = (action.artifact.review ?? []).some(slot => { const b = run.reviewConfig?.reviewBindings[`${procedure.names[0]}::${slot}`]; return !b || !("skip" in b) && b.actorIds.length > 0; });
    let round: ReviewRound | undefined;
    if (input.next === "review" && assigned) try { round = createGraphRound(run, procedure, action, input.artifact.id); }
    catch (error) { if (!["REVIEW_CONFIGURATION_REQUIRED", "PERMISSION_DENIED"].includes((error as { code?: string }).code ?? "")) throw error; }
    if (input.next === "review" && !assigned) return this.importAccepted(runId, stepId, { artifact: input.artifact, history: input.history, startedAt: input.startedAt, endedAt: input.endedAt });
    for (const review of input.history.reviews) await this.records.create("review", runId, historicalReview(review, runId));
    if (input.next === "revise") {
      const last = input.history.rounds.at(-1);
      if (!last || last.artifactId !== input.artifact.id) throw failure("INVALID_STATE", "Rework history must end with the Round on the candidate");
      await this.records.create("artifact", runId, structuredClone(input.artifact));
      Object.assign(step, { status: "running", startedAt: this.runtime.now(), artifact: { mode: "produce", id: input.artifact.id }, reviewRounds: structuredClone(input.history.rounds) });
      await this.records.update("step", runId, row, step);
      return;
    }
    Object.assign(step, { status: "running", startedAt: this.runtime.now(), ...(input.history.rounds.length ? { reviewRounds: structuredClone(input.history.rounds) } : {}) });
    if (round) step.frames = [{ id: newId("frame"), type: "submission", submissionFrame: { artifact: structuredClone(input.artifact), nextStatus: "awaiting_review", round } }];
    else {
      // The Round opens when the Step is entered (awaitsRound).
      await this.records.create("artifact", runId, structuredClone(input.artifact));
      step.artifact = { mode: "produce", id: input.artifact.id };
    }
    await this.records.update("step", runId, row, step);
    if (round) await this.recoverSubmission(runId, stepId);
  }

  /**
   * Import the Run as already finished: the imported triggers are the whole dispatch history, so every completed
   * Step is only registered as processed and the terminal state is written once. No join fires, no Step is
   * materialized and nothing advances, so no execution or Review starts.
   */
  async finishTerminalImport(runId: string, terminal: { status: "done" | "abandoned"; endedAt: string; abandonment?: Run["abandonment"]; archived?: boolean; outputOverrides?: Run["outputOverrides"] }): Promise<Snapshot> {
    const row = await this.run(runId); const run = structuredClone(row.value); const frame = this.frame(run);
    if ((terminal.status === "abandoned") !== Boolean(terminal.abandonment)) throw failure("INVALID_STATE", "Only an abandoned Run carries abandonment");
    const steps = await this.records.list<Step>("step", runId);
    if (terminal.status === "done" && steps.some(s => s.status !== "done")) throw failure("INVALID_STATE", "A done Run cannot hold unfinished Steps");
    frame.processedStepIds = steps.filter(s => s.status === "done").sort((a, b) => a.completionSequence! - b.completionSequence!).map(s => s.id);
    Object.assign(run, { status: terminal.status, endedAt: terminal.endedAt, ...(terminal.abandonment ? { abandonment: structuredClone(terminal.abandonment) } : {}),
      ...(terminal.archived ? { archived: true } : {}), ...(terminal.outputOverrides ? { outputOverrides: structuredClone(terminal.outputOverrides) } : {}) });
    await this.saveRun(row, run);
    return this.snapshotValue(runId);
  }

  /**
   * Hand the imported Run to normal scheduling: deliver START and each effective
   * imported result to the dependency slots they did not already trigger, then
   * advance normally. Results of superseded instances are not delivered again;
   * `dropped` names outputs a join dropped in the source Run.
   */
  async finishImport(runId: string, dropped: ReadonlyArray<{ stepId: string; actionId: string; dependencyIndex: number }> = []): Promise<Snapshot> {
    const row = await this.run(runId); const run = structuredClone(row.value); const frame = this.frame(run);
    const retired = new Set(frame.rewinds?.flatMap(r => r.affectedTriggerIds) ?? []);
    const live = frame.triggers.filter(t => !retired.has(t.id));
    const deliver = async (sourceAction: string, arrival: Arrival, consumed: (t: GraphTrigger) => boolean) => {
      for (const action of this.procedure(run).actions) for (const [dependencyIndex, dep] of action.dependencies.entries()) {
        const sources = typeof dep.from === "string" ? [dep.from] : dep.from;
        if (!sources.includes(sourceAction)) continue;
        if (live.some(t => t.actionId === action.id && t.dependencyIndex === dependencyIndex && consumed(t))) continue;
        if (arrival.kind !== "start" && dropped.some(d => d.stepId === arrival.stepId && d.actionId === action.id && d.dependencyIndex === dependencyIndex)) continue;
        let join = frame.joins.find(j => j.actionId === action.id && j.dependencyIndex === dependencyIndex);
        if (!join) { join = { actionId: action.id, dependencyIndex, arrivals: {} }; frame.joins.push(join); }
        Object.defineProperty(join.arrivals, sourceAction, { value: structuredClone(arrival), enumerable: true, writable: true, configurable: true });
        if (sources.every(id => own(join!.arrivals, id))) await this.fireJoin(run, action, dependencyIndex, join);
      }
    };
    await deliver("START", { kind: "start" }, t => Object.values(t.arrivals ?? {}).some(a => a.kind === "start"));
    const steps = (await this.records.list<Step>("step", runId)).filter(s => s.status === "done").sort((a, b) => a.completionSequence! - b.completionSequence!);
    for (const source of steps) {
      const result = source.artifact!, actionId = source.source!.actionId;
      const arrival: Arrival = result.mode === "produce" ? { kind: "artifact", id: result.id, stepId: source.id } : { kind: "collect", items: result.items, stepId: source.id };
      if (effectiveStep(run, source.id)) await deliver(actionId, arrival, t => Object.values(t.arrivals ?? {}).some(a => a.kind !== "start" && a.stepId === source.id));
      frame.processedStepIds.push(source.id);
    }
    await this.saveRun(row, run);
    await this.materialize(runId);
    return this.advance(runId);
  }

  ready(snapshot: Snapshot) { const order = this.creationOrder(snapshot.run, snapshot.steps); return snapshot.steps.filter(s => effectiveStep(snapshot.run, s.id) && (s.status === "pending" || s.status === "running") && this.action(snapshot.run, s).artifact).sort((a, b) => order.get(a.id)! - order.get(b.id)!); }
  async finish(runId: string) {
    await this.advance(runId);
    const row = await this.run(runId), snapshot = await this.snapshotValue(runId);
    if (!isDeepStrictEqual(snapshot.run, row.value)) throw failure("REVISION_CONFLICT", "Run changed while checking graph completion");
    if (snapshot.run.status === "done") return snapshot.run; this.active(snapshot.run);
    if (this.frame(snapshot.run).deferredCollects?.length || snapshot.steps.some(s => effectiveStep(snapshot.run, s.id) && (s.status !== "done" || !this.frame(snapshot.run).processedStepIds.includes(s.id))) || this.frame(snapshot.run).pendingSteps.length || this.frame(snapshot.run).joins.some(j => Object.keys(j.arrivals).length)) throw failure("GRAPH_INCOMPLETE", "Graph has unfinished work or a partial join");
    const value = { ...row.value, status: "done" as const, endedAt: this.runtime.now() };
    await this.records.update("run", runId, row, value); await this.sweepReviewSessions(runId); return value;
  }
  async abandon(runId: string, reason?: string, source: "cli" | "view" = "cli"): Promise<Run> {
    if (this.writeLock.getStore()?.runId !== runId && (await this.run(runId)).value.businessTargets)
      return this.withBusinessLock(runId, () => this.abandon(runId, reason, source));
    const row = await this.run(runId);
    if (row.value.status === "done") throw failure("RUN_FINISHED", "Completed Run cannot be abandoned");
    if (row.value.status !== "abandoned") await this.records.update("run", runId, row, { ...row.value, status: "abandoned", endedAt: this.runtime.now(), abandonment: { source, ...(reason ? { reason } : {}) } });
    // The terminal Run is saved first, so an interrupted cancellation cannot accept votes.
    for (const review of await this.records.list<Review>("review", runId)) {
      if (review.status === "submitted" || review.status === "cancelled") continue;
      const current = await this.records.require<Review>("review", runId, review.id); const value = structuredClone(current.value);
      if (value.status === "submitted" || value.status === "cancelled") continue;
      value.status = "cancelled"; value.endedAt = this.runtime.now();
      const attempt = value.attempts?.at(-1);
      let workerPid: number | undefined;
      if (attempt && !attempt.completion) {
        attempt.completion = { kind: "cancelled", at: this.runtime.now(), stopReason: "run_abandoned" };
        workerPid = attempt.workerPid;
      }
      await this.records.update("review", runId, current, value);
      if (workerPid && workerPid !== this.runtime.workers.pid) await this.runtime.workers.terminate(workerPid).catch(() => undefined);
    }
    await this.sweepReviewSessions(runId);
    return (await this.run(runId)).value;
  }
}
