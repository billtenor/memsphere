import { reviewCommentId, reviewNodeProgress, reviewNodeView, type NodeMutation } from "../review-nodes.js";
/** Adapts model-backed graph Reviews to the existing Review application protocol.
 * These DTOs are transient; the graph Run never stores legacy artifactReviews.
 */
import { createHash, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { access } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import * as legacy from "../run/store.js";
import type { ArtifactReview, ArtifactReviewComment, ArtifactReviewRound, ArtifactReviewVoteValue } from "../artifact-review.js";
import { artifactReviewAssignmentId, artifactReviewDispositionValues, artifactReviewWaitReady } from "../artifact-review.js";
import { createControlPlaneSnapshot } from "../control-plane/index.js";
import { openContextControl } from "../project/context-control.js";
import { decodeGraphContent, mimeType } from "./graph-content.js";
import { graphReviewId, projectGraphRound, storeGraphComments } from "./graph-review.js";
import { isGraphRun, type GraphRuntime } from "./graph-runtime.js";
import type { Artifact, Review, Run, Snapshot, Step } from "./types.js";
import { failure, runNotFound } from "./errors.js";
import { effectiveStep } from "./graph-rewind.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../memory/schema-model.js";
import { resolvedArtifact } from "./schema-contract.js";
import type { ContextControl } from "./service.js";
import { ExplorationReviews, explorationReviewHandle, explorationReviewIdentity, isModelReviewHandle, mutateModelReviewNode } from "./exploration-review.js";
export * from "../run/store.js";
const digest = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
export const graphReviewHandle = (run: string, step: string) => `graph-review-${run}__${step}`;
function identity(reviewId: string) {
  if (!reviewId.startsWith("graph-review-")) return undefined;
  const [runId, stepId, ...rest] = reviewId.slice("graph-review-".length).split("__");
  if (!runId || !stepId || rest.length) throw failure("INVALID_ARGUMENT", "Invalid graph Review handle");
  return { runId, stepId };
}
async function use<T>(input: { runsRoot: string; reviewId: string; service?:ContextControl }, action: (g: GraphRuntime, id: { runId: string; stepId: string },service:ContextControl) => Promise<T>): Promise<T> {
  const id = identity(input.reviewId)!; const service = input.service ?? await openContextControl(dirname(input.runsRoot));
  if (!service) throw failure("NOT_FOUND", "Graph model Stores not found");
  return service.withGraph(g => action(g, id,service));
}
function graphFormat(contentType: string) {
  const mime = mimeType(contentType);
  return { name: mime === "text/markdown" ? "markdown" : mime === "application/json" ? "json" : mime.includes("yaml") ? "yaml" : "plain", options: {} };
}
export async function graphArtifactDto(service: NonNullable<Awaited<ReturnType<typeof openContextControl>>>, artifact: Artifact): Promise<legacy.RunEvent["artifact"]> {
  const body = await service.body(artifact);
  const value = decodeGraphContent(body.bytes, body.contentType);
  return { name: artifact.name, type: value === null ? "null" : Array.isArray(value) ? "array" : typeof value, format: graphFormat(body.contentType), storage: "inline", value, contentType: body.contentType, ...(artifact.business ? { business: { destination: artifact.business.destination, value: JSON.parse(artifact.business.valueJson) } } : {}) };
}
export function explorationArtifactDto(artifact: Artifact, body: Awaited<ReturnType<ContextControl["body"]>>): legacy.RunEvent["artifact"] {
  const mime = mimeType(body.contentType);
  let value: unknown;
  if (["application/json", "application/yaml", "application/x-yaml", "text/yaml"].includes(mime)) {
    try { value = decodeGraphContent(body.bytes, body.contentType); }
    catch { value = Buffer.from(body.bytes).toString("utf8"); }
  } else if (mime.startsWith("text/")) value = Buffer.from(body.bytes).toString("utf8");
  return { name: artifact.name, type: value === undefined ? "string" : value === null ? "null" : Array.isArray(value) ? "array" : typeof value,
    format: graphFormat(body.contentType), storage: "inline", value, contentType: body.contentType };
}
async function explorationRepository(input: { runsRoot: string; service?: ContextControl }) {
  const service = input.service ?? await openContextControl(dirname(input.runsRoot));
  if (!service) throw failure("NOT_FOUND", "Context Control Stores not found");
  return new ExplorationReviews(service);
}
function explorationRun(run: Run): legacy.RunState {
  return { contractVersion: 3, id: run.id, name: run.name, language: run.language, status: run.status,
    procedureName: "", memoryRoot: "", createdAt: run.createdAt, updatedAt: run.endedAt ?? run.createdAt, stack: [], events: [], artifactReviews: [] };
}
async function projectExploration(repository: ExplorationReviews, runId: string, recordId: string, full: boolean) {
  const { run, row, artifact, step, round, permissions } = await repository.locate(runId, recordId);
  const value = row.value, refs = value.exploration!.materials;
  const hash = refs[0].sha256;
  const material = full ? await repository.materials(runId, value) : undefined;
  const frozen = projectGraphRound({ ...run, permissionConfig: permissions }, { ...step, reviewRounds: [round] }, round, [value], hash,
    new Map(refs.map(ref => [ref.id, ref.sha256])), `exploration:${run.id}#${step.id}`);
  const cancelled = value.status === "cancelled" || run.status !== "running" && value.status !== "submitted";
  frozen.reviewProgress = reviewNodeProgress(value, cancelled ? "cancelled" : value.status);
  const dto = explorationRun(run);
  dto.controlPlane = createControlPlaneSnapshot({ runner: permissions.runner, actors: Object.fromEntries(Object.entries(permissions.actors).map(([id, actor]) =>
    [id, actor.kind === "agent" ? { ...actor, agent: { ...actor.agent, idleTimeoutMs: actor.agent.idleTimeoutMs ?? null, maxRuntimeMs: actor.agent.maxRuntimeMs ?? null } } : actor])), acpProviders: {} });
  const contextArtifacts = material?.artifacts.filter(a => a.id !== artifact.id)
    .map(a => ({ artifactId: a.id, stepId: a.stepId, artifact: explorationArtifactDto(a, material.bodies.get(a.id)!) })) ?? [];
  const review: ArtifactReview<legacy.RunEvent["artifact"]> = {
    id: explorationReviewHandle(run.id, value.id), stepId: step.id, artifactName: artifact.name, policyId: round.reviewConfig.policy.id, controlPlane: frozen.controlPlane!,
    status: cancelled ? "cancelled" : frozen.status === "passed" ? "passed" : frozen.status === "changes_requested" ? "awaiting_revision" : "pending",
    currentRoundId: round.id, createdAt: value.createdAt, updatedAt: value.endedAt ?? value.startedAt ?? value.createdAt,
    rounds: [frozen], submissions: [{ id: artifact.id, digest: hash, createdAt: round.createdAt,
      artifact: material ? explorationArtifactDto(artifact, material.bodies.get(artifact.id)!) : { name: artifact.name, type: "string", format: graphFormat(refs[0].contentType), storage: "inline" },
      contextArtifacts, contextExternals: material?.externals.map(e => ({ externalId: e.id, source: e.source, capturedAt: e.capturedAt })),
      ...(artifact.revisedSummary && artifact.revisedFrom ? { revisionSummary: { body: artifact.revisedSummary, digest: digest(artifact.revisedSummary), createdAt: round.createdAt, previousSubmissionId: artifact.revisedFrom } } : {}) }],
    ...(frozen.status === "passed" ? { outcome: { status: "passed", submissionId: artifact.id, roundId: round.id, completedAt: value.endedAt! } } : {})
  };
  dto.artifactReviews = [review];
  return { run: dto, review };
}
async function project(runsRoot: string, snapshot: Snapshot, selected?: string, viewRoundId?:string, viewMaterialIndex?:number,providedService?:ContextControl, actorId?:string): Promise<legacy.RunState> {
  const service = providedService ?? (await openContextControl(dirname(runsRoot)))!;
  return service.withGraph(async g => {
    const run = snapshot.run;
    if(viewRoundId==="current")viewRoundId=snapshot.steps.find(s=>s.id===selected)?.reviewRounds?.at(-1)?.id;
    const rules = await g.rules(run);
    const holderNames = await g.reviewSessionHolderNames(run, snapshot.steps, snapshot.reviews);
    const reviews: ArtifactReview<legacy.RunEvent["artifact"]>[] = [];
    for (const step of snapshot.steps.filter(s => s.reviewRounds?.length&&(!selected||s.id===selected))) {
      const rounds: ArtifactReviewRound[] = [], submissions = [];
      for (const round of step.reviewRounds!.filter(r => !actorId || r.id === viewRoundId)) {
        const artifact = snapshot.artifacts.find(a => a.id === round.artifactId);
        if (!artifact || artifact.stepId !== step.id) throw failure("INVALID_STATE", "Frozen Review Artifact missing or belongs to another Step");
        const body=!viewRoundId||round.id===viewRoundId?await service.body(artifact):undefined;
        const hash=body?digest(body.bytes):"";
        const value=body?decodeGraphContent(body.bytes,body.contentType):undefined;
        const contentType=body?.contentType??artifact.content?.payload.contentType??"text/plain";
        const dto:legacy.RunEvent["artifact"]={name:artifact.name,type:value===null?"null":Array.isArray(value)?"array":(typeof value==="undefined"?"string":typeof value),format:graphFormat(contentType),storage:"inline",contentType,...(artifact.business && body ? { business: { destination: artifact.business.destination, value: JSON.parse(artifact.business.valueJson) } } : {}),...(!viewRoundId||round.id===viewRoundId?{value}:{})};
        const personalReviews = snapshot.reviews.filter(r => r.roundId === round.id);
        const materialDigests = new Map<string, string>();
        for (const targetId of new Set((viewRoundId && round.id !== viewRoundId ? [] : personalReviews).flatMap(r => r.comments.flatMap(c => c.anchor?.targetRef ? [c.anchor.targetRef.id] : [])))) {
          const target = snapshot.artifacts.find(a => a.id === targetId) ?? snapshot.externals.find(e => e.id === targetId);
          if (!target) throw failure("INVALID_STATE", `Review anchor material is missing: ${targetId}`);
          materialDigests.set(targetId, targetId === artifact.id && body ? hash : digest((await service.body(target)).bytes));
        }
        rounds.push(projectGraphRound(run, step, round, personalReviews, hash, materialDigests, undefined, holderNames));
        const contextArtifacts: import("../artifact-review.js").ArtifactReviewContextArtifact<legacy.RunEvent["artifact"]>[] = [];
        for (const id of new Set((viewRoundId && round.id !== viewRoundId ? [] : artifact.dependencies).filter(r => r.kind === "artifact").map(r => r.id))) {
          const material = snapshot.artifacts.find(a => a.id === id);
          if (!material || !(snapshot.historicalCompleteIds ?? snapshot.completeIds).includes(id)) throw failure("INVALID_STATE", `Review material is not accepted: ${id}`);
          contextArtifacts.push({artifactId:material.id,stepId:material.stepId,artifact:viewRoundId&&(round.id!==viewRoundId || viewMaterialIndex!==undefined&&contextArtifacts.length!==viewMaterialIndex)?{name:material.name,type:"string",format:graphFormat(material.content?.payload.contentType??"text/plain"),storage:"inline" as const}:await graphArtifactDto(service,material)});
        }
        const readable = [artifact, ...snapshot.artifacts.filter(a => contextArtifacts.some(c => c.artifactId === a.id))];
        const externalIds = new Set(readable.flatMap(a => a.dependencies.filter(r => r.kind === "external").map(r => r.id)));
        const contextExternals = snapshot.externals.filter(e => externalIds.has(e.id)).map(e => ({ externalId: e.id, source: e.source, capturedAt: e.capturedAt }));
        submissions.push({ id: artifact.id, digest: hash, createdAt: round.createdAt, artifact: dto, contextArtifacts, contextExternals,
          ...(artifact.revisedSummary ? { revisionSummary: { body: artifact.revisedSummary, digest: digest(artifact.revisedSummary), createdAt: round.createdAt, previousSubmissionId: artifact.revisedFrom! } } : {}) });
      }
      const last = rounds.at(-1)!;
      reviews.push({ id: graphReviewHandle(run.id, step.id), stepId: step.id, artifactName: g.action(run, step).artifact!.name,
        policyId: step.reviewRounds!.at(-1)!.reviewConfig.policy.id, controlPlane: last.controlPlane!,
        status: run.status === "abandoned" || !effectiveStep(run, step.id) ? "cancelled" : last.status === "passed" ? "passed" : last.status === "changes_requested" ? "awaiting_revision" : last.status === "awaiting_runner_vote" ? "awaiting_runner_vote" : "pending",
        currentRoundId: step.reviewRounds!.at(-1)!.id, createdAt: step.reviewRounds![0].createdAt, updatedAt: snapshot.reviews.filter(r => step.reviewRounds!.some(round => round.id === r.roundId)).map(r => r.endedAt ?? r.createdAt).sort().at(-1) ?? last.createdAt,
        submissions, rounds, ...(last.result?.status === "passed" ? { outcome: { status: "passed" as const, submissionId: last.submissionId, roundId: last.id, completedAt: last.result.completedAt } } : {}) });
    }
    const step = snapshot.steps.find(s => s.id === selected) ?? snapshot.steps.find(s => effectiveStep(run, s.id) && s.status === "awaiting_review");
    const a = step && g.action(run, step), sr = a && await g.rules(run, a);
    const dto: legacy.RunState = { contractVersion: 3, id: run.id, name: run.name, language: run.language, status: run.status, procedureName: run.memoryRef!.slice("procedures/".length), memoryRoot: "", createdAt: run.createdAt, updatedAt: run.endedAt ?? run.createdAt,
      assertTree: rules.procedure, frozenMemoryRunId: run.id, stack: [], events: [], artifactReviews: reviews,
      ...(run.permissionConfig ? { controlPlane: createControlPlaneSnapshot({ runner: run.permissionConfig.runner, actors: Object.fromEntries(Object.entries(run.permissionConfig.actors).map(([id, actor]) => [id, actor.kind === "agent" ? { ...actor, agent: { ...actor.agent, idleTimeoutMs: actor.agent.idleTimeoutMs ?? null, maxRuntimeMs: actor.agent.maxRuntimeMs ?? null } } : actor])), acpProviders: {} }) } : {}) };
    if (step && a && sr) dto.stack = [{ type: "procedure", memoryName: dto.procedureName, assertTree: rules.procedure, index: 0, steps: [{ id: step.id, instruction: a.description, actor: a.actor, artifact: a.artifact?.name, type: reviews.find(review => review.stepId === step.id)?.submissions.at(-1)?.artifact.type ?? "string", format: graphFormat(a.artifact?.payload.contentType ?? "text/plain"), assertTree: sr.asserts, suggestTree: sr.suggests, details: [JSON.stringify(a.artifact?.model), JSON.stringify({ artifactAsserts: sr.artifactAsserts, artifactSuggests: sr.artifactSuggests })], reviewPolicy: step.reviewRounds?.at(-1)?.reviewConfig.policy.id, ...frozenSchema(run, a) }] }];
    return dto;
  });
}
/** The Action's frozen Schema, checked and copied exactly as `run artifact contract show` does. */
function frozenSchema(run: Run, action: ReturnType<GraphRuntime["action"]>): { frozenSchema?: unknown } {
  if (action.artifact?.model.definedBy !== MEMSPHERE_SCHEMA_MODEL) return {};
  // A broken frozen contract fails in contract show itself; review reads must stay available.
  try { resolvedArtifact(run, action.id, action.artifact); } catch { return {}; }
  return { frozenSchema: structuredClone(run.schemaContracts![action.id]) };
}
export async function readRun(runsRoot: string, id: string): Promise<legacy.RunState> {
  // A proven flow record keeps its original reader, including bare Run configurations.
  // Shared-source ambiguity is checked by the CLI/View routing boundary.
  let missing: unknown;
  try { return await legacy.readRun(runsRoot, id); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; missing = error; }
  try { await access(join(dirname(runsRoot), "project.json")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw missing; throw error; }
  const service = await openContextControl(dirname(runsRoot)); const run = service && await service.findRun(id);
  if (run && isGraphRun(run)) return project(runsRoot, await service!.snapshot(id));
  if (run && service) {
    const repository = new ExplorationReviews(service), dto = explorationRun(run);
    dto.artifactReviews = await Promise.all((await repository.list(id)).map(async r => (await projectExploration(repository, id, r.id, false)).review));
    return dto;
  }
  // Neither a flow record nor a Run in the active context_control StoreSet.
  throw runNotFound(id);
}
export async function findArtifactReview(input: Parameters<typeof legacy.findArtifactReview>[0] & {viewRoundId?:string;viewMaterialIndex?:number;service?:ContextControl;viewActorId?:string}) {
  const exploration = explorationReviewIdentity(input.reviewId);
  if (exploration) return projectExploration(await explorationRepository(input), exploration.runId, exploration.recordId, true);
  const id = identity(input.reviewId); if (!id) return legacy.findArtifactReview(input);
  const run = await use(input, async (g,_,service) => {
    const snapshot = await g.reviewSnapshot(id.runId,id.stepId,input.viewRoundId,input.viewActorId);
    const personal = input.viewActorId && snapshot.steps.find(s => s.id === id.stepId)?.reviewRounds?.find(r => r.id === input.viewRoundId)?.reviewConfig.reviewers[input.viewActorId]?.kind === "agent" ? input.viewActorId : undefined;
    return project(input.runsRoot, snapshot, id.stepId,input.viewRoundId,input.viewMaterialIndex,service,personal);
  });
  const review = run.artifactReviews!.find(r => r.id === input.reviewId);
  if (!review) throw failure("NOT_FOUND", `Graph Step has no Review: ${id.stepId}`);
  return { run, review };
}
export async function readArtifactReviewForActor(input: Parameters<typeof legacy.readArtifactReviewForActor>[0] & { service?: ContextControl }) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.readArtifactReviewForActor(input);
  return legacy.artifactReviewForActor({ ...await findArtifactReview({ ...input, viewRoundId: input.roundId, viewActorId: input.actorId }), roundId: input.roundId, actorId: input.actorId });
}
export async function readArtifactReviewForRunner(input: Parameters<typeof legacy.readArtifactReviewForRunner>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.readArtifactReviewForRunner(input);
  const value = await findArtifactReview(input); const round = value.review.rounds.find(r => r.id === value.review.currentRoundId)!;
  if (!round.controlPlane!.permissions.runner.effective.includes("artifact.read")) throw failure("PERMISSION_DENIED", "Runner requires artifact.read");
  return { ...value, round };
}
export async function waitForArtifactReview(input: Parameters<typeof legacy.waitForArtifactReview>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.waitForArtifactReview(input);
  const interval = input.pollIntervalMs ?? 1000;
  if (!Number.isFinite(interval) || interval < 0) throw failure("INVALID_ARGUMENT", "Invalid polling interval");
  for (;;) {
    input.signal?.throwIfAborted();
    if (identity(input.reviewId)) await use(input, (g, id) => g.advance(id.runId));
    const result = await readArtifactReviewForRunner(input);
    if (artifactReviewWaitReady(result.review, result.round)) return result;
    await delay(interval, undefined, { signal: input.signal });
  }
}
export async function submitArtifactReviewRunnerVote(input: Parameters<typeof legacy.submitArtifactReviewRunnerVote>[0]) {
  if (!identity(input.reviewId)) return legacy.submitArtifactReviewRunnerVote(input);
  await use(input, (g, id) => g.submitReview(id.runId, id.stepId, input.roundId, "runner", input.vote, [], input.comment));
  return readArtifactReviewForRunner(input);
}
function comments(input: legacy.ArtifactReviewDraftInput["comments"], stamp: () => string): ArtifactReviewComment[] {
  return input.map(c => ({ ...c, commentId: c.commentId ?? c.id ?? `comment-${randomUUID()}`, id: undefined, createdAt: stamp(), updatedAt: stamp() }));
}
export async function submitArtifactReviewHumanAssignmentForRunner(input: Parameters<typeof legacy.submitArtifactReviewHumanAssignmentForRunner>[0]) {
  if (!identity(input.reviewId)) return legacy.submitArtifactReviewHumanAssignmentForRunner(input);
  const context = await findArtifactReview(input);
  if (context.run.id !== input.runId) throw failure("INVALID_ARGUMENT", "Run/Review identity mismatch");
  const round = context.review.rounds.find(r => r.id === input.roundId);
  const actor = round?.assignments.find(a => a.actorId === input.assignmentId || artifactReviewAssignmentId(a) === input.assignmentId)?.actorId;
  if (!actor) throw failure("NOT_FOUND", "Review Assignment not found");
  await use(input, (g, id) => g.submitReview(id.runId, id.stepId, input.roundId, actor, input.vote, comments(input.comments, g.runtime.now), input.summary, input.authorizationNote));
  return readArtifactReviewForActor({ ...input, actorId: actor });
}
type AttemptInput = { runsRoot: string; reviewId: string; roundId: string; actorId: string; attemptId: string };
type AgentTarget = Omit<AttemptInput, "attemptId"> & { service?: ContextControl };
async function mutateAgentRecord(input: AgentTarget, action: (review: Review, runtime: ContextControl["runtime"]) => Promise<void>) {
  const exploration = explorationReviewIdentity(input.reviewId);
  if (exploration) {
    const repository = await explorationRepository(input);
    return repository.mutate(exploration.runId, exploration.recordId, input.roundId, input.actorId, async (review, _run, _step, round) => {
      if (round.reviewConfig.reviewers[input.actorId]?.kind !== "agent") throw failure("INVALID_ARGUMENT", "Expected Agent Reviewer");
      await action(review, repository.service.runtime);
    });
  }
  return use(input, (g, id) => g.mutateReview(id.runId, id.stepId, input.roundId, input.actorId, async (review, _run, step) => {
    if (step.reviewRounds!.at(-1)!.reviewConfig.reviewers[input.actorId]?.kind !== "agent") throw failure("INVALID_ARGUMENT", "Expected Agent Reviewer");
    await action(review, g.runtime);
  }));
}
async function agentContext(input: AttemptInput): Promise<legacy.ArtifactReviewAgentContext> {
  const context = await readArtifactReviewForActor(input);
  const attempt = context.assignment.attempts?.find(a => a.id === input.attemptId);
  if (!attempt) throw failure("NOT_FOUND", "Review attempt not found");
  return { ...context, attempt };
}
/** Read-only launch fence for the exact claimed attempt, including graph invalidation. */
export async function assertArtifactReviewAgentAttemptRunning(input: AttemptInput): Promise<void> {
  const context = await agentContext(input);
  if (context.run.status !== "running" || context.review.status !== "pending" ||
      context.review.currentRoundId !== input.roundId || context.round.status !== "pending" ||
      context.assignment.status !== "running" || context.assignment.attempts?.at(-1)?.id !== input.attemptId ||
      context.attempt.status !== "running") {
    throw failure("REVIEW_CONFLICT", "Review attempt is no longer current and running");
  }
}
async function mutateAttempt(input: AttemptInput, change: (review: Review, attempt: NonNullable<Review["attempts"]>[number], now: () => string) => void) {
  await mutateAgentRecord(input, async (review, runtime) => {
    const attempt = review.attempts?.at(-1);
    if (review.status !== "running" || !attempt || attempt.id !== input.attemptId || attempt.completion) throw failure("REVIEW_CONFLICT", "Review attempt is not current and running");
    change(review, attempt, runtime.now);
  });
  return agentContext(input);
}
export async function claimArtifactReviewAgentAssignment(input: Omit<Parameters<typeof legacy.claimArtifactReviewAgentAssignment>[0], "workerPid"> & { workerPid?: number }) {
  if (!isModelReviewHandle(input.reviewId)) {
    if (input.workerPid === undefined) throw failure("INVALID_ARGUMENT", "Legacy worker PID required");
    return legacy.claimArtifactReviewAgentAssignment({ ...input, workerPid: input.workerPid });
  }
  const located = await findArtifactReview(input);
  const actorId = located.review.rounds.find(r => r.id === input.roundId)?.assignments.find(a => a.actorId === input.actorId || a.id === input.actorId)?.actorId;
  if (!actorId) throw failure("NOT_FOUND", "Agent Assignment not found");
  input = { ...input, actorId };
  let attemptId: string | undefined;
  const claim = async () => mutateAgentRecord(input, async (review, runtime) => {
    if (review.status !== "pending") return;
    let attempt = review.attempts?.at(-1);
    if (!attempt) { attempt = { id: `attempt-${randomUUID()}`, createdAt: runtime.now() }; review.attempts = [attempt]; }
    if (attempt.startedAt || attempt.completion) throw failure("REVIEW_CONFLICT", "Queued Agent attempt is not available");
    attempt.startedAt = runtime.now();
    if (input.workerPid !== undefined) {
      attempt.workerPid = input.workerPid;
      const identity = await runtime.workers.captureIdentity(input.workerPid);
      if (identity) attempt.workerIdentity = identity;
    }
    attemptId = attempt.id; review.status = "running"; review.startedAt ??= attempt.startedAt;
  });
  try { await claim(); }
  catch (error) {
    if ((error as { code?: string }).code === "REVISION_CONFLICT") return undefined;
    throw error;
  }
  return attemptId ? agentContext({ ...input, attemptId }) : undefined;
}
export async function markArtifactReviewAgentCliReady(input: Parameters<typeof legacy.markArtifactReviewAgentCliReady>[0] & { service?: ContextControl }) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.markArtifactReviewAgentCliReady(input);
  return mutateAttempt(input, (_r, a, now) => { a.cliReadyAt ??= now(); a.session = { ...a.session, ...(input.protocolVersion !== undefined ? { protocolVersion: input.protocolVersion } : {}), ...(input.sessionId ? { id: input.sessionId } : {}), ...(input.agentName ? { agentName: input.agentName } : {}), ...(input.agentVersion ? { agentVersion: input.agentVersion } : {}) }; });
}
export async function recordArtifactReviewAgentSession(input: Parameters<typeof legacy.recordArtifactReviewAgentSession>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.recordArtifactReviewAgentSession(input);
  return mutateAttempt(input, (_r, a) => { a.session = { ...a.session, protocolVersion: input.protocolVersion, id: input.sessionId, ...(input.agentName ? { agentName: input.agentName } : {}), ...(input.agentVersion ? { agentVersion: input.agentVersion } : {}) }; });
}
/** Continuity facts of a claimed graph Attempt; other Reviews (flow, free exploration) always run as `round`. */
export async function readReviewContinuityFacts(input: AttemptInput) {
  if (!identity(input.reviewId)) return undefined;
  return use(input, (g, id) => g.reviewContinuityFacts(id.runId, id.stepId, input.roundId, input.actorId, input.attemptId));
}
/** One of the participant's own earlier rounds in the same graph review, read before `beforeRoundId`. */
export async function readOwnEarlierReviewRound(input: { runsRoot: string; reviewId: string; actorId: string; roundId: string; beforeRoundId: string }) {
  if (!identity(input.reviewId)) throw failure("REVIEW_RESOURCE_DENIED", "Earlier rounds can be read in graph reviews only");
  return use(input, (g, id) => g.ownEarlierRound(id.runId, id.stepId, input.roundId, input.actorId, input.beforeRoundId));
}
/** The Run's state for local continuous sessions, read now. */
export async function readReviewSessionState(input: { runsRoot: string; reviewId: string }) {
  return use(input, (g, id) => g.reviewSessionState(id.runId));
}
/** Saves the continuous mode an Attempt runs in; without one, the Attempt runs as round (a default that fell back). */
export async function recordArtifactReviewAgentContinuity(input: AttemptInput & { continuity?: import("../control-plane/index.js").SessionContinuity }) {
  return mutateAttempt(input, (_r, a) => {
    if (input.continuity) a.session = { ...a.session, continuity: input.continuity };
    else if (a.session) delete a.session.continuity;
  });
}
/** Saves (or clears) which review holds the continuous session this Attempt waits for. */
export async function recordArtifactReviewAgentSessionWait(input: AttemptInput & { holder?: { stepId: string; roundId: string } }) {
  return mutateAttempt(input, (_r, a, now) => {
    if (input.holder) a.sessionWait = { since: a.sessionWait?.since ?? now(), holder: input.holder };
    else delete a.sessionWait;
  });
}
/** Lifecycle evidence is saved before Provider termination, independently of voting. */
export async function recordArtifactReviewAgentProcesses(input: { runsRoot: string; reviewId: string; roundId: string; actorId: string; attemptId: string; workerPid: number; providerPid?: number }): Promise<void> {
  const exploration = explorationReviewIdentity(input.reviewId);
  if (exploration && input.providerPid !== undefined) {
    const repository = await explorationRepository(input);
    return repository.recordProcesses(exploration.runId, exploration.recordId, input);
  }
  if (!identity(input.reviewId) || input.providerPid === undefined) return;
  await use(input, (g, id) => g.recordReviewProcesses(id.runId, id.stepId, input.roundId, input.actorId, input.attemptId, input.workerPid, input.providerPid));
}
export async function recordArtifactReviewAgentStop(input: Parameters<typeof legacy.recordArtifactReviewAgentStop>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.recordArtifactReviewAgentStop(input);
  const context = await agentContext(input);
  if (context.assignment.status === "submitted") {
    const exploration = explorationReviewIdentity(input.reviewId);
    if (exploration) {
      const repository = await explorationRepository(input);
      await repository.mutate(exploration.runId, exploration.recordId, input.roundId, input.actorId, async value => {
        const attempt = value.attempts?.at(-1);
        if (value.status !== "submitted" || attempt?.id !== input.attemptId || !attempt.completion) throw failure("REVIEW_CONFLICT", "Submitted Agent attempt does not match");
        attempt.completion.stopReason = input.stopReason;
      }, true);
    } else await use(input, (g, id) => g.recordReviewStop(id.runId, id.stepId, input.roundId, input.actorId, input.attemptId, input.stopReason));
    return agentContext(input);
  }
  return mutateAttempt(input, (_r, a, now) => { a.completion = { kind: "failed", at: now(), stopReason: input.stopReason, failure: { stage: "prompt", code: "stopped_before_submit", message: "Agent stopped without submitting its Review" } }; });
}
export async function failArtifactReviewAgentAssignment(input: Parameters<typeof legacy.failArtifactReviewAgentAssignment>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.failArtifactReviewAgentAssignment(input);
  const context = await agentContext(input);
  if (context.assignment.status === "submitted") return context;
  return mutateAttempt(input, (_r, a, now) => {
    if (input.failure.code === "worker_spawn_failed") { delete a.workerPid; delete a.workerIdentity; }
    a.completion = { kind: "failed", at: now(), failure: input.failure, ...(input.stopReason ? { stopReason: input.stopReason } : {}) };
  });
}
export async function retryArtifactReviewAgentAssignment(input: Parameters<typeof legacy.retryArtifactReviewAgentAssignment>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.retryArtifactReviewAgentAssignment(input);
  const located = await findArtifactReview(input);
  const actorId = located.review.rounds.find(r => r.id === input.roundId)?.assignments.find(a => a.actorId === input.actorId || a.id === input.actorId)?.actorId;
  if (!actorId) throw failure("NOT_FOUND", "Agent Assignment not found");
  input = { ...input, actorId };
  await mutateAgentRecord(input, async (review, runtime) => {
    if (review.attempts?.at(-1)?.completion?.kind !== "failed") throw failure("INVALID_ARGUMENT", "Only a failed Agent assignment may be retried");
    review.status = "pending"; if (!review.nodeTree) review.comments = []; delete review.vote;
    review.attempts = [...(review.attempts ?? []), { id: `attempt-${randomUUID()}`, createdAt: runtime.now() }];
  });
  const context = await readArtifactReviewForActor(input);
  return { ...context, attempt: context.assignment.attempts!.at(-1)! };
}
export async function appendArtifactReviewAgentComment(input: Parameters<typeof legacy.appendArtifactReviewAgentComment>[0]) {
  if (!identity(input.reviewId)) return legacy.appendArtifactReviewAgentComment(input);
  if (!input.body.trim() || !["blocking", "risk", "suggestion"].includes(input.severity)) throw failure("INVALID_ARGUMENT", "Comment body and severity required");
  const context = await readArtifactReviewForActor(input);
  const submission = context.review.submissions.find(s => s.id === context.round.submissionId)!;
  return mutateAttempt(input, (review, _attempt, now) => {
    const stored = storeGraphComments([{ id: `comment-${randomUUID()}`, body: input.body, severity: input.severity, createdAt: now(), updatedAt: now(), ...(input.anchor ? { anchor: { ...input.anchor, submissionId: input.anchor.submissionId ?? submission.id } } : {}) }], submission.id, submission.digest);
    review.comments.push(...stored);
  });
}
export async function submitArtifactReviewAgentAssignment(input: Parameters<typeof legacy.submitArtifactReviewAgentAssignment>[0]) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.submitArtifactReviewAgentAssignment(input);
  const context = await agentContext(input);
  if (context.assignment.status !== "running" || context.attempt.id !== context.assignment.attempts?.at(-1)?.id || !context.attempt.cliReadyAt) throw failure("REVIEW_CONFLICT", "Current Agent attempt requires its CLI handshake before submission");
  const exploration = explorationReviewIdentity(input.reviewId);
  if (exploration) {
    const repository = await explorationRepository(input);
    await repository.submit(exploration.runId, exploration.recordId, input.roundId, input.actorId, input.vote, input.summary, input.attemptId);
  } else await use(input, (g, id) => g.submitReview(id.runId, id.stepId, input.roundId, input.actorId, input.vote, context.assignment.draft.comments, input.summary, undefined, { attemptId: input.attemptId }));
  return agentContext(input);
}
export async function updateArtifactReviewDraft(input: Parameters<typeof legacy.updateArtifactReviewDraft>[0]) {
  if (!identity(input.reviewId)) return legacy.updateArtifactReviewDraft(input);
  await use(input, (g, id, service) => g.mutateReview(id.runId, id.stepId, input.roundId, input.actorId, async (review, run, step) => {
    const round = step.reviewRounds!.at(-1)!;
    const all = await g.records.list<Review>("review", run.id);
    const state = projectGraphRound(run, step, round, all);
    if (state.revision !== input.expectedRevision) throw new legacy.ArtifactReviewConflictError(round.id, state.revision);
    if (round.reviewConfig.reviewers[input.actorId]?.kind !== "human" || review.status === "submitted") throw failure("REVIEW_CONFLICT", "Human Draft is read-only");
    const permissions = round.reviewConfig.reviewers[input.actorId].permissions;
    if (!permissions.some(p => p === "decision.assess" || p === "decision.decide")) throw failure("PERMISSION_DENIED", "Reviewer cannot submit an opinion");
    const artifact = (await g.records.require<Artifact>("artifact", run.id, round.artifactId)).value;
    const hash = digest((await service.body(artifact)).bytes);
    if (!permissions.includes("decision.decide") && input.draft.comments.some(c => !c.severity)) throw failure("INVALID_ARGUMENT", "Advisory comment requires severity");
    review.comments = storeGraphComments(comments(input.draft.comments, g.runtime.now).map(comment => ({ ...comment, createdAt: review.comments.find(old => reviewCommentId(old) === reviewCommentId(comment))?.createdAt ?? comment.createdAt })), round.artifactId, hash);
    if (input.draft.vote) review.vote = { value: input.draft.vote }; else delete review.vote;
  }));
  return readArtifactReviewForActor(input);
}
export async function submitArtifactReviewAssignment(input: Parameters<typeof legacy.submitArtifactReviewAssignment>[0]) {
  if (!identity(input.reviewId)) return legacy.submitArtifactReviewAssignment(input);
  const context = await readArtifactReviewForActor(input);
  if (context.round.revision !== input.expectedRevision) throw new legacy.ArtifactReviewConflictError(input.roundId, context.round.revision);
  if (context.assignment.actorKind !== "human" || !context.assignment.draft.vote) throw failure("INVALID_ARGUMENT", "Human Draft vote required");
  await use(input, (g, id) => g.submitReview(id.runId, id.stepId, input.roundId, input.actorId, context.assignment.draft.vote!, context.assignment.draft.comments, undefined, undefined, { expectedRevision: input.expectedRevision, human: true }));
  return readArtifactReviewForActor(input);
}
export async function resolveArtifactReviewComment(input: Parameters<typeof legacy.resolveArtifactReviewComment>[0]) {
  if (!identity(input.reviewId)) return legacy.resolveArtifactReviewComment(input);
  if (!artifactReviewDispositionValues.includes(input.disposition)) throw failure("INVALID_ARGUMENT", "Unknown comment disposition");
  await use(input, (g, id) => g.resolveComment(id.runId, id.stepId, input.roundId, { commentId: input.commentId, value: input.disposition, note: input.note ?? "", ...(input.validationSummary ? { validationSummary: input.validationSummary } : {}) }));
  return readArtifactReviewForRunner(input);
}

/** Material refs a node judgment may cite: the round's Submission and its frozen context selection. */
function roundMaterialIds(review: ArtifactReview, round: ArtifactReviewRound) {
  const submission = review.submissions.find(s => s.id === round.submissionId)!;
  return new Set([
    `artifact:${submission.id}`,
    ...submission.contextArtifacts.flatMap(a => a.artifactId ? [`artifact:${a.artifactId}`] : []),
    ...(submission.contextExternals ?? []).map(e => `external:${e.externalId}`)
  ]);
}
export async function mutateArtifactReviewNodes(input: AttemptInput & { mutation: NodeMutation }) {
  if (!isModelReviewHandle(input.reviewId)) return legacy.mutateArtifactReviewNodes(input);
  const context = await agentContext(input);
  if (context.review.currentRoundId !== input.roundId) throw failure("REVIEW_CONFLICT", "Review Round is no longer current");
  // Reads and node writes consume the same personal, frozen context selection.
  // The personal CAS below still checks that this Round is current at save time.
  const materialIds = roundMaterialIds(context.review, context.round);
  let savedCommentIds: string[] = [];
  const saved = await mutateAttempt(input, (review, _attempt, now) => {
    savedCommentIds = input.mutation.operation === "comment-update" ? [input.mutation.commentId] : [];
    mutateModelReviewNode(review, input.mutation, materialIds, now, () => {
      const id = `comment-${randomUUID()}`;
      savedCommentIds.push(id);
      return id;
    });
  });
  return { ...saved, savedCommentIds };
}

export async function explorationReviewView(repository: ExplorationReviews, runId: string, review: Review, selection: { all?: boolean; nodeId?: string } = {}) {
  const { round, run } = await repository.locate(runId, review.id);
  const attempt = review.attempts?.at(-1);
  const status = run.status !== "running" && review.status !== "submitted" ? "cancelled" : review.status;
  return { runId, reviewId: explorationReviewHandle(runId, review.id), roundId: round.id, artifactId: review.artifactId, stepId: review.exploration!.stepId, createdAt: review.createdAt,
    reviewer: review.exploration!.configuration.reviewer, configuration: review.exploration!.configuration, status,
    materials: review.exploration!.materials, ...reviewNodeView(review, review.comments, { ...selection, allFields: true, status }),
    vote: review.vote, attempt: attempt ? { id: attempt.id, createdAt: attempt.createdAt, startedAt: attempt.startedAt, completion: attempt.completion } : undefined };
}

type GraphSelfCheckTarget = { runsRoot: string; reviewId: string; service?: ContextControl };
/** Graph Runner self-check: the current round's Runner row, addressed by the Step's Review handle. */
export async function graphSelfCheckView(input: GraphSelfCheckTarget, selection: { all?: boolean; nodeId?: string; list?: boolean } = {}) {
  if (!identity(input.reviewId)) throw failure("INVALID_ARGUMENT", "Runner self-check requires a graph Step Review");
  const { run, step, round, review, projected } = await use(input, (g, id) => g.runnerSelfCheck(id.runId, id.stepId));
  const status = projected.runnerSelfCheck!.status;
  return { runId: run.id, stepId: step.id, reviewId: input.reviewId, roundId: round.id, artifactId: round.artifactId, createdAt: review.createdAt,
    reviewer: "runner", status, ...reviewNodeView(review, review.comments, { ...selection, allFields: true, status }), vote: review.vote,
    roundStatus: projected.status, outcome: projected.result?.status, agentsSubmitted: projected.assignments.every(a => a.actorKind !== "agent" || a.status === "submitted") };
}
export async function mutateGraphSelfCheck(input: GraphSelfCheckTarget, mutation: NodeMutation) {
  const located = await readArtifactReviewForRunner(input);
  const materialIds = roundMaterialIds(located.review, located.round);
  let saved: { operation: string; savedNodeId?: string; savedCommentIds: string[]; commentId?: string } = { operation: mutation.operation, savedCommentIds: [] };
  await use(input, (g, id) => g.mutateReview(id.runId, id.stepId, located.round.id, "runner", async review => {
    const created: string[] = [];
    mutateModelReviewNode(review, mutation, materialIds, g.runtime.now, () => {
      const commentId = `comment-${randomUUID()}`;
      created.push(commentId);
      return commentId;
    });
    saved = { operation: mutation.operation,
      savedNodeId: mutation.operation === "report" ? mutation.expectedNodeId : mutation.operation === "update" ? mutation.nodeId : undefined,
      savedCommentIds: mutation.operation === "comment-update" ? [mutation.commentId] : created,
      commentId: "commentId" in mutation ? mutation.commentId : mutation.operation === "comment-add" ? created[0] : undefined };
  }));
  return saved;
}
/** The self-check vote is the round's Runner decision vote; the runtime still requires every Agent opinion first. */
export async function submitGraphSelfCheck(input: GraphSelfCheckTarget, vote: ArtifactReviewVoteValue, summary?: string) {
  const located = await readArtifactReviewForRunner(input);
  await use(input, (g, id) => g.submitReview(id.runId, id.stepId, located.round.id, "runner", vote, [], summary, undefined, { selfCheck: true }));
}
