import { reviewCommentId, reviewNodeProgress } from "../review-nodes.js";
import { createHash, randomUUID } from "node:crypto";
import { authorizeArtifactOperation, createControlPlaneSnapshot, type ArtifactControlPlane, type ControlPlaneConfig, type ControlPlaneSnapshot, type PermissionId } from "../control-plane/index.js";
import { artifactReviewAgentsSubmitted, evaluateArtifactReviewRound, type ArtifactReviewAssignment, type ArtifactReviewComment, type ArtifactReviewRound, type ArtifactReviewVoteValue } from "../artifact-review.js";
import type { GraphAction, GraphProcedureMemory } from "../memory/ast.js";
import type { NewReviewComment, Review, ReviewRound, Run, Step } from "./types.js";
import { failure } from "./errors.js";
import { frozenRoundContinuity } from "./review-continuity.js";

/** Names a session holder as the Run page does; fields it cannot find are omitted. */
export type SessionHolderNames = (holder: { stepId: string; roundId: string }) => { stepName?: string; roundNumber?: number };
/**
 * Holder names read from the Run's Steps: the Step's Artifact name, else its Action description, and the round's
 * position among the Step's review rounds. Derived on every read; the stored wait keeps only the IDs.
 */
export function sessionHolderNames(steps: readonly Step[], actionOf: (step: Step) => { description?: string; artifact?: { name?: string } } | undefined): SessionHolderNames {
  return holder => {
    const step = steps.find(candidate => candidate.id === holder.stepId);
    if (!step) return {};
    const action = actionOf(step), stepName = action?.artifact?.name || action?.description;
    const index = step.reviewRounds?.findIndex(round => round.id === holder.roundId) ?? -1;
    return { ...(stepName ? { stepName } : {}), ...(index >= 0 ? { roundNumber: index + 1 } : {}) };
  };
}
/** The public form of an Attempt's wait for its continuous session: the holder is named by its review handle, and by its Step and round when `names` knows them. */
export function sessionWaitView(runId: string, wait: NonNullable<NonNullable<Review["attempts"]>[number]["sessionWait"]>, names?: SessionHolderNames) {
  const { stepId, roundId } = wait.holder;
  return { holder: { stepId, reviewHandle: `graph-review-${runId}__${stepId}`, roundId, ...names?.({ stepId, roundId }) }, since: wait.since };
}
/** Participants of a round whose running Attempt waits for its continuous session; undefined when none waits. */
export function roundSessionWaits(runId: string, reviews: Review[], names?: SessionHolderNames) {
  const waits = reviews.flatMap(review => {
    const last = review.attempts?.at(-1);
    return review.status === "running" && review.reviewer.actorId && last?.startedAt && !last.completion && last.sessionWait
      ? [{ actorId: review.reviewer.actorId, ...sessionWaitView(runId, last.sessionWait, names) }] : [];
  });
  return waits.length ? waits : undefined;
}

export const graphScope = (procedure: string, action: string) => `${procedure}#actions[${action}]`;
/** Reserved Review binding for the Runner itself; Project Actors named `runner` are stripped at graph start. */
export const RUNNER_REVIEWER = "runner";
/** A round contains a Runner self-check when any of its frozen, non-skipped bindings names the Runner. */
export const roundRunnerSelfCheck = (round: ReviewRound) => Object.values(round.reviewConfig.bindings).some(binding => !binding.skipped && binding.actorIds.includes(RUNNER_REVIEWER));
export const graphReviewId = (roundId: string, actor: string) => `review-${createHash("sha256").update(JSON.stringify([roundId, actor])).digest("hex").slice(0, 32)}`;
export function storeGraphComments(comments: ArtifactReviewComment[], artifactId: string, digest: string): NewReviewComment[] {
  const ids = new Set<string>();
  return comments.map(comment => {
    const id = (comment.commentId ?? comment.id) || `comment-${randomUUID()}`;
    if (!comment.body.trim() || ids.has(id)) throw failure("INVALID_ARGUMENT", "Review comments require nonblank bodies and distinct ids");
    ids.add(id);
    if (comment.anchor && (comment.anchor.submissionId !== artifactId || comment.anchor.sourceHash !== digest)) throw failure("REVIEW_CONFLICT", "Comment anchor targets a stale Submission");
    if (comment.anchor && (!comment.anchor.target.trim() || (comment.anchor.context?.length ?? 0) > 500)) throw failure("INVALID_ARGUMENT", "Comment anchor requires a location and at most 500 context characters");
    return { commentId: id, body: comment.body, createdAt: comment.createdAt || new Date().toISOString(), ...(comment.severity ? { severity: comment.severity } : {}),
      ...(comment.anchor ? { anchor: { location: comment.anchor.location?.trim() || comment.anchor.target.trim(), ...(comment.anchor.context ? { context: comment.anchor.context } : {}) } } : {}) };
  });
}
export function graphPermissionConfig(config: ControlPlaneConfig, language: Run["language"]): NonNullable<Run["permissionConfig"]> {
  return graphPermissionConfigFromSnapshot(createControlPlaneSnapshot(config), language);
}
/** The graph permission configuration of an already frozen control plane snapshot. */
export function graphPermissionConfigFromSnapshot(snapshot: ControlPlaneSnapshot, language: Run["language"]): NonNullable<Run["permissionConfig"]> {
  const actors = Object.fromEntries(Object.entries(snapshot.actors).map(([id, actor]) => {
    const value = JSON.parse(JSON.stringify({ ...actor, name: actor.name || id }));
    if (value.agent?.idleTimeoutMs == null) delete value.agent?.idleTimeoutMs;
    if (value.agent?.maxRuntimeMs == null) delete value.agent?.maxRuntimeMs;
    return [id, value];
  }));
  return {
    revision: snapshot.revision,
    permissionDescriptions: Object.fromEntries(snapshot.permissionCatalog.definitions.map(p => [p.id, { id: p.id, description: p.descriptions[language] }])),
    decisionPolicies: Object.fromEntries(snapshot.decisionPolicyCatalog.definitions.map(({ version: _version, ...p }) => [p.id, p])),
    runner: snapshot.runner, actors
  };
}
export function createGraphRound(run: Run, procedure: GraphProcedureMemory, action: GraphAction, artifactId: string): ReviewRound | undefined {
  const slots = action.artifact?.review ?? [];
  if (!slots.length) return undefined;
  const bindings: ReviewRound["reviewConfig"]["bindings"] = {};
  const reviewers: ReviewRound["reviewConfig"]["reviewers"] = {};
  for (const slot of slots) {
    const key = `${procedure.names[0]}::${slot}`;
    const binding = run.reviewConfig?.reviewBindings[key];
    if (!binding) throw failure("REVIEW_CONFIGURATION_REQUIRED", `Missing Review Slot binding: ${key}`);
    if ("skip" in binding) { bindings[key] = { actorIds: [], skipped: true }; continue; }
    bindings[key] = { actorIds: [...binding.actorIds] };
    for (const actorId of binding.actorIds) {
      if (actorId === RUNNER_REVIEWER) {
        // The Runner self-check carries the decision vote, so it needs both reading and deciding.
        const runner = run.permissionConfig?.runner;
        if (!runner?.permissions.includes("artifact.read") || !runner.permissions.includes("decision.decide")) throw failure("PERMISSION_DENIED", "Runner self-check requires artifact.read and decision.decide");
        continue;
      }
      const actor = run.permissionConfig && Object.hasOwn(run.permissionConfig.actors, actorId) ? run.permissionConfig.actors[actorId] : undefined;
      if (!actor || !actor.permissions.includes("artifact.read") || !actor.permissions.some(p => p === "decision.assess" || p === "decision.decide")) throw failure("PERMISSION_DENIED", `Reviewer ${actorId} requires artifact.read and decision.assess/decide`);
      reviewers[actorId] = { id: actorId, kind: actor.kind, name: actor.name || actorId, permissions: [...actor.permissions], ...frozenRoundContinuity(run, actorId) };
    }
  }
  if (!Object.keys(reviewers).length && !Object.values(bindings).some(b => b.actorIds.includes(RUNNER_REVIEWER))) return undefined;
  const policyId = run.reviewConfig?.reviewPolicies[graphScope(procedure.names[0], action.id)]?.policy;
  const policy = policyId && run.permissionConfig?.decisionPolicies[policyId];
  if (!policy || policy.kind !== "artifact_acceptance" || policy.completion !== "all_assigned" || policy.resolution !== "unanimous") throw failure("REVIEW_CONFIGURATION_REQUIRED", "Unsupported or missing Review decision policy");
  const runner = run.permissionConfig!.runner;
  if (!runner.permissions.includes("artifact.read")) throw failure("PERMISSION_DENIED", "Runner requires artifact.read for formal Review");
  if (!runner.permissions.includes("decision.decide") && !Object.values(reviewers).some(a => a.permissions.includes("decision.decide"))) throw failure("PERMISSION_DENIED", "Review has no decision authority");
  return { id: `round-${randomUUID()}`, artifactId, createdAt: new Date().toISOString(), reviewConfig: { policy: structuredClone(policy), bindings, reviewers, runner: structuredClone(runner) } };
}
export function pendingGraphReviews(round: ReviewRound): Review[] {
  const reviews: Review[] = Object.keys(round.reviewConfig.reviewers).map(actorId => ({
    id: graphReviewId(round.id, actorId), roundId: round.id, artifactId: round.artifactId,
    reviewer: { role: "reviewer", actorId }, status: "pending", comments: [], createdAt: round.createdAt,
    ...(round.reviewConfig.reviewers[actorId].kind === "agent" ? { attempts: [{ id: `attempt-${graphReviewId(round.id, actorId).slice(7)}`, createdAt: round.createdAt }] } : {})
  }));
  // The Runner self-check is written by the Runner itself: no attempt, so nothing is dispatched.
  if (roundRunnerSelfCheck(round)) reviews.push({ id: graphReviewId(round.id, RUNNER_REVIEWER), roundId: round.id, artifactId: round.artifactId,
    reviewer: { role: "runner" }, status: "running", comments: [], createdAt: round.createdAt, startedAt: round.createdAt });
  return reviews;
}
export function graphRoundControlPlane(run: Run, step: Step, round: ReviewRound, scope = graphScope(run.memoryRef!.slice("procedures/".length), step.source!.actionId)): ArtifactControlPlane {
  const permission = (permissions: PermissionId[], source: string) => ({ base: permissions, grants: [], effective: permissions, authoritySource: source });
  return {
    revision: run.permissionConfig!.revision,
    artifactScope: scope, policyId: round.reviewConfig.policy.id,
    bindings: Object.fromEntries(Object.entries(round.reviewConfig.bindings).map(([key, b]) => [key, { ...b, source: "run:reviewConfig" }])),
    permissions: { runner: permission(round.reviewConfig.runner.permissions, "run:permissionConfig.runner"), ...Object.fromEntries(Object.entries(round.reviewConfig.reviewers).map(([id, a]) => [id, permission(a.permissions, `run:reviewRound.reviewers.${id}`)])) }
  };
}
export function projectGraphRound(run: Run, step: Step, round: ReviewRound, reviews: Review[], artifactDigest = "", materialDigests: ReadonlyMap<string, string> = new Map(), singleReviewerScope?: string, holderNames?: SessionHolderNames): ArtifactReviewRound {
  reviews = reviews.filter(review => review.roundId === round.id).sort((a, b) => a.id.localeCompare(b.id));
  const cp = graphRoundControlPlane(run, step, round, singleReviewerScope);
  const projectComments = (review: Review | undefined) => (review?.comments ?? []).map(c => {
    const { anchor, ...fields } = c;
    const targetId = anchor?.targetRef?.id ?? round.artifactId;
    return { ...fields, updatedAt: c.createdAt, ...(anchor ? { anchor: { submissionId: targetId, sourceHash: targetId === round.artifactId ? artifactDigest : materialDigests.get(targetId) ?? "",
      target: anchor.location, location: anchor.location, context: anchor.context, ...(anchor.targetRef ? { targetRef: structuredClone(anchor.targetRef) } : {}) } } : {}) };
  });
  const assignments: ArtifactReviewAssignment[] = Object.entries(round.reviewConfig.reviewers).map(([actorId, actor]) => {
    const review = reviews.find(r => r.id === graphReviewId(round.id, actorId));
    const last = review?.attempts?.at(-1);
    const failed = review?.status === "running" && last?.completion?.kind === "failed";
    const submitted = review?.status === "submitted" && review.vote?.value;
    const comments = projectComments(review);
    const auth = authorizeArtifactOperation({ controlPlane: cp, subject: { kind: "actor", actorId }, permission: actor.permissions.includes("decision.decide") ? "decision.decide" : "decision.assess" });
    return {
      id: graphReviewId(round.id, actorId), actorId, actorName: actor.name, actorKind: actor.kind,
      slotIds: Object.entries(round.reviewConfig.bindings).filter(([, b]) => b.actorIds.includes(actorId)).map(([key]) => key),
      permissions: actor.permissions, binding: actor.permissions.includes("decision.decide") ? "decision" : "advisory",
      status: submitted ? "submitted" : failed ? "failed" : review?.status === "cancelled" ? "cancelled" : review?.status === "running" ? "running" : actor.kind === "agent" ? "queued" : "draft",
      ...(review?.nodeTree ? { nodeTree: review.nodeTree, nodeStates: review.nodeStates } : {}),
      draft: { comments, ...(review?.vote?.value ? { vote: review.vote.value } : {}) },
      ...(submitted ? { submitted: { comments, vote: review!.vote!.value, summary: review!.vote!.summary, submittedAt: review!.endedAt!, authorization: auth,
        ...(review!.vote!.delegationNote ? { delegation: { kind: "runner" as const, runId: run.id, humanActorId: actorId, authorizationNote: review!.vote!.delegationNote, authorization: authorizeArtifactOperation({ controlPlane: cp, subject: { kind: "runner" }, permission: "decision.decide" }) } } : {}) } } : {}),
      attempts: review?.attempts?.map((attempt, index) => { const status = attempt.completion?.kind === "failed" ? "failed" as const : attempt.completion?.kind === "cancelled" ? "cancelled" as const : review.status === "submitted" ? "submitted" as const : !attempt.startedAt ? "queued" as const : "running" as const; return { id: attempt.id, sequence: index + 1,
        status,
        // Queued behind the review that holds this participant's continuous session; shown only while running.
        ...(status === "running" && attempt.sessionWait ? { waitingForSession: sessionWaitView(run.id, attempt.sessionWait, holderNames) } : {}),
        provider: run.permissionConfig!.actors[actorId].kind === "agent" ? (run.permissionConfig!.actors[actorId] as Extract<NonNullable<Run["permissionConfig"]>["actors"][string], { kind: "agent" }>).agent.provider : "",
        createdAt: attempt.createdAt, startedAt: attempt.startedAt, workerPid: attempt.workerPid, cliReadyAt: attempt.cliReadyAt, promptVersion: attempt.promptVersion,
        sessionId: attempt.session?.id, protocolVersion: attempt.session?.protocolVersion, agentName: attempt.session?.agentName, agentVersion: attempt.session?.agentVersion, model: attempt.session?.model,
        completedAt: attempt.completion?.at, stopReason: attempt.completion?.stopReason,
        failure: attempt.completion?.failure as import("../artifact-review.js").ArtifactReviewAgentFailure | undefined }; })
    };
  });
  const dto: ArtifactReviewRound = { id: round.id, sequence: (step.reviewRounds ?? []).findIndex(r => r.id === round.id) + 1, submissionId: round.artifactId,
    status: "pending", revision: parseInt(createHash("sha256").update(JSON.stringify({ reviews, resolutions: round.resolutions ?? [] })).digest("hex").slice(0, 12), 16), createdAt: round.createdAt, assignments, votes: [], controlPlane: cp };
  if (round.resolutions) dto.commentDispositions = round.resolutions.map(r => ({ commentId: r.commentId, disposition: r.value, note: r.note, updatedAt: r.updatedAt, ...(r.validationSummary ? { validationSummary: r.validationSummary } : {}) }));
  for (const a of assignments) if (a.submitted) dto.votes.push({ id: `vote-${a.id}`, subject: { kind: "actor", actorId: a.actorId }, binding: a.binding, value: a.submitted.vote, automatic: false, authorization: a.submitted.authorization, submittedAt: a.submitted.submittedAt });
  const runner = reviews.find(r => r.roundId === round.id && r.reviewer.role === "runner" && r.status === "submitted");
  if (runner?.vote) {
    const authorization = authorizeArtifactOperation({ controlPlane: cp, subject: { kind: "runner" }, permission: "decision.decide" });
    const submittedAt = runner.endedAt!;
    dto.votes.push({ id: `vote-${runner.id}`, subject: { kind: "runner" }, binding: "decision", value: runner.vote.value, automatic: false,
      comment: runner.vote.summary, authorization, submittedAt });
    const comments = projectComments(runner);
    if (runner.vote.summary || comments.length) {
      dto.runnerOpinion = { comments, vote: runner.vote.value, summary: runner.vote.summary, authorization, submittedAt };
    }
  }
  if (singleReviewerScope) {
    const personal = reviews[0];
    if (personal?.status === "submitted" && personal.vote) {
      dto.status = personal.vote.value === "approve" ? "passed" : "changes_requested";
      const decision = dto.votes.some(vote => vote.binding === "decision");
      dto.result = { status: dto.status, completedAt: personal.endedAt!, submitted: dto.assignments.length, total: dto.assignments.length,
        decisionApprove: decision && personal.vote.value === "approve" ? 1 : 0, decisionTotal: Number(decision), advisoryTotal: Number(!decision) };
    }
    return dto;
  }
  if (assignments.every(a => a.status === "submitted")) {
    const humanRejected = dto.votes.some(v => v.binding === "decision" && v.subject.kind === "actor" && v.value !== "approve");
    if (!humanRejected && round.reviewConfig.runner.permissions.includes("decision.decide") && !runner) dto.status = "awaiting_runner_vote";
    else { dto.result = evaluateArtifactReviewRound(dto, runner?.endedAt ?? reviews.map(r => r.endedAt ?? r.createdAt).sort().at(-1) ?? round.createdAt); dto.status = dto.result!.status; }
  } else if (artifactReviewAgentsSubmitted(dto) && runner?.vote?.value === "request_changes") {
    dto.result = evaluateArtifactReviewRound(dto, runner.endedAt!);
    dto.status = dto.result!.status;
  }
  if (roundRunnerSelfCheck(round)) {
    const id = graphReviewId(round.id, RUNNER_REVIEWER);
    const row = reviews.find(r => r.id === id);
    // An unsubmitted self-check of a decided round can no longer be written; show it as cancelled without storing that.
    const status = row?.status === "submitted" ? "submitted" : row?.status === "cancelled" || dto.result ? "cancelled" : "running";
    dto.runnerSelfCheck = { id, status,
      slotIds: Object.entries(round.reviewConfig.bindings).filter(([, b]) => b.actorIds.includes(RUNNER_REVIEWER)).map(([key]) => key),
      ...(row?.nodeTree ? { reviewProgress: reviewNodeProgress(row, status), nodeTree: row.nodeTree, nodeStates: row.nodeStates } : {}) };
  }
  return dto;
}
export function requireGraphVote(value: unknown): asserts value is ArtifactReviewVoteValue {
  if (!["approve", "request_changes", "abstain"].includes(value as string)) throw failure("INVALID_ARGUMENT", "Vote must be approve, request_changes, or abstain");
}
