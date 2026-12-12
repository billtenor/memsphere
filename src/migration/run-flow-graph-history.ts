import { createHash } from "node:crypto";
import { evaluateDependencySlot } from "../context_control/graph-runtime.js";
import { decodeGraphContent } from "../context_control/graph-content.js";
import { graphPermissionConfigFromSnapshot, graphReviewId, graphScope } from "../context_control/graph-review.js";
import { automaticOutputs, outputOverrides } from "../context_control/outputs.js";
import type { BusinessReceipt, BusinessTarget } from "../context_control/business-artifact.js";
import type { Arrival, Artifact, GraphTrigger, Ref, Review, ReviewComment, ReviewRound, Run, Step } from "../context_control/types.js";
import type { ControlPlaneSnapshot } from "../control-plane/index.js";
import type { ArtifactReviewDispositionValue } from "../artifact-review.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../memory/schema-model.js";
import type { GraphAction, GraphArtifactSpec } from "../memory/ast.js";
import { artifactFile, flowBoolean, type LegacyComment, type LegacyEventArtifact, type LegacyReview, type LegacyRunSource } from "./legacy-flow-run-source.js";
import type { SelectedProcedure } from "./run-flow-graph-procedure.js";

/**
 * Rebuilds the graph execution history of one finished legacy flow Run against its selected graph Procedure.
 * No IO: the input is the fingerprinted source and the selected Procedure, the output is what the graph import
 * operations receive. Identities derive from the source fingerprint and structural positions, and every time
 * comes from the source record, so the same source and Procedure always give the same history.
 */

export type HistoryIssue = { code: "invalid_run_record" | "procedure_mismatch"; path?: string; detail?: string };
export type HistoryNotice = { code: string; message: string; paths: string[] };

export type ImportedSubmission = { rounds: ReviewRound[]; reviews: Review[]; submissions: Artifact[] };
export type HistoryCompletion = { stepId: string; artifact: Artifact; endedAt: string; history?: ImportedSubmission; businessReceipt?: BusinessReceipt;
  /** The flow position and event index, for attributing a content problem. */
  flowStepId: string; eventIndex: number };
export type HistoryUnfinished = { stepId: string; flowStepId: string } & ({ state: "running" } | { state: "revise" | "awaiting_review"; artifact: Artifact; history: ImportedSubmission });

export type RunHistory = {
  run: { id: string; name: string; language: Run["language"]; createdAt: string; memoryRef: string; memorySnapshot: NonNullable<Run["memorySnapshot"]>;
    permissionConfig?: Run["permissionConfig"]; reviewConfig?: Run["reviewConfig"]; schemaContracts?: Run["schemaContracts"]; businessTargets?: Run["businessTargets"] };
  /** Every fired slot in firing order; `step` is absent when its condition was false. */
  triggers: Array<{ step?: Step; trigger: GraphTrigger }>;
  /** Accepted Steps in completion order. */
  completions: HistoryCompletion[];
  unfinished?: HistoryUnfinished;
  terminal: { status: "done" | "abandoned"; endedAt: string; abandonment?: Run["abandonment"]; archived?: boolean; outputOverrides?: Run["outputOverrides"] };
  /** The flow Round result each imported Round must project to. */
  expectedRounds: Array<{ stepId: string; roundId: string; flowStatus: string; path: string }>;
  notices: HistoryNotice[];
};
export type HistoryResult = { ok: true; history: RunHistory } | { ok: false; issues: HistoryIssue[] };

class HistoryError extends Error { constructor(readonly issue: HistoryIssue) { super(issue.detail); } }
const invalid = (path: string, detail: string) => new HistoryError({ code: "invalid_run_record", path, detail });

export const NOTICE_MESSAGES: Record<string, string> = {
  schema_writing_not_kept: "Only the final assembled and accepted Schema Artifact is kept; field-by-field writing, Repeat counts and skips are not.",
  agent_attempts_not_kept: "Agent Reviewer execution attempts and activity logs are not converted; the activity logs stay in the legacy Run.",
  binding_history_not_kept: "The history of Review Slot binding changes is not kept; each Round keeps the bindings it was reviewed with.",
  abandonment_initiator_not_kept: "graph records only the source and reason of an abandonment; who abandoned the Run is not kept.",
  direct_dependencies_only: "A flow step could read every earlier material; a converted Artifact records only the Artifacts of the dependency that triggered its Step.",
  comment_anchor_dropped: "A comment anchor that does not point at the reviewed submission cannot be resolved in graph; the comment text is kept without the anchor."
};

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** Graph content of one flow Artifact under the Action's contract; conditions and plain JSON values are normalized. */
export function convertArtifactContent(source: LegacyRunSource, artifact: LegacyEventArtifact, spec: { contentType: string; model: { definedBy: string; definition: string } }, condition: boolean): { text: string; bytes: Uint8Array } {
  const raw = artifact.storage === "file" ? Buffer.from(artifactFile(source, artifact.path ?? "")).toString("utf8") : undefined;
  const value = raw ?? artifact.value;
  let text: string;
  if (condition) text = JSON.stringify(flowBoolean(typeof value === "string" ? value.trim() : value));
  else if (spec.contentType === "application/json" && artifact.format.name === "plain") {
    // A plain boolean or number became a JSON value; text is decoded the way flow read it.
    if (typeof value === "boolean" || typeof value === "number") text = JSON.stringify(value);
    else {
      const trimmed = String(value ?? "").trim(), lower = trimmed.toLowerCase();
      if (artifact.type === "boolean" && ["true", "yes", "y", "1", "继续", "是"].includes(lower)) text = "true";
      else if (artifact.type === "boolean" && ["false", "no", "n", "0", "停止", "否"].includes(lower)) text = "false";
      else if (artifact.type === "number" && trimmed && Number.isFinite(Number(trimmed))) text = JSON.stringify(Number(trimmed));
      else text = String(value ?? "");
    }
  } else text = raw ?? (typeof value === "string" ? value : value === undefined ? "" : typeof value === "object" ? JSON.stringify(value) : String(value));
  return { text, bytes: Buffer.from(text, "utf8") };
}

type ActionContract = { spec: GraphArtifactSpec; contentType: string; model: { definedBy: string; definition: string } };
function actionContract(selected: SelectedProcedure, action: GraphAction): ActionContract {
  const spec = action.artifact!;
  const model = spec.model.definedBy === MEMSPHERE_SCHEMA_MODEL
    ? { definedBy: MEMSPHERE_SCHEMA_MODEL, definition: selected.schemaContracts[action.id]!.definition }
    : { definedBy: spec.model.definedBy, definition: spec.model.definition! };
  return { spec, contentType: spec.payload.contentType, model };
}

/** `runId` is the graph Run id the history is rebuilt under; source paths in issues keep the legacy Run id. */
export async function rebuildHistory(source: LegacyRunSource, selected: SelectedProcedure, runId: string): Promise<HistoryResult> {
  try { return { ok: true, history: await rebuild(source, selected, runId) }; }
  catch (error) {
    if (error instanceof HistoryError) return { ok: false, issues: [error.issue] };
    throw error;
  }
}

async function rebuild(source: LegacyRunSource, selected: SelectedProcedure, runId: string): Promise<RunHistory> {
  const run = source.run, fp = source.fingerprint;
  const ident = (kind: string, ...parts: unknown[]) => `${kind}-${sha(JSON.stringify([fp, kind, ...parts])).slice(0, 32)}`;
  const at = (...path: (string | number)[]) => `${run.id}.json:${path.map(p => typeof p === "number" ? `[${p}]` : `.${p}`).join("").replace(/^\./, "")}`;
  const procedureName = selected.procedure.names[0];
  const actions = new Map(selected.procedure.actions.map(action => [action.id, action]));
  const notices = new Map<string, string[]>();
  const notice = (code: string, path: string) => { const paths = notices.get(code) ?? []; if (!paths.includes(path)) paths.push(path); notices.set(code, paths); };

  // Control plane: graph permission configuration and Review configuration from the frozen v3 snapshot.
  const reviews = run.artifactReviews;
  if (reviews.length && !run.controlPlane) throw invalid(at("controlPlane"), "Reviews exist but the Run has no frozen control plane");
  const permissionConfig = run.controlPlane ? graphPermissionConfigFromSnapshot(run.controlPlane as unknown as ControlPlaneSnapshot, run.language) : undefined;
  let reviewConfig: Run["reviewConfig"];
  if (run.reviewConfiguration) {
    const reviewPolicies: NonNullable<Run["reviewConfig"]>["reviewPolicies"] = {};
    for (const [scope, value] of Object.entries(run.reviewConfiguration.reviews)) {
      const [proc, flowStepId] = [scope.slice(0, scope.indexOf("#")), scope.slice(scope.indexOf("#") + 1)];
      const actionId = proc === procedureName ? selected.actionOf.get(flowStepId) : undefined;
      if (!actionId) throw invalid(at("reviewConfiguration", "reviews", scope), `Review scope ${scope} has no Action in the graph Procedure`);
      reviewPolicies[graphScope(procedureName, actionId)] = { policy: value.policy };
    }
    reviewConfig = { reviewPolicies, reviewBindings: structuredClone(run.reviewConfiguration.slots) as NonNullable<Run["reviewConfig"]>["reviewBindings"] };
  }

  // Business targets: the frozen write target of every Store-bound Action.
  let businessTargets: Run["businessTargets"];
  for (const [actionId, step] of selected.stepOf) {
    if (!step.store) continue;
    const frozen = run.modelTargets?.[step.store];
    if (!frozen) throw invalid(at("modelTargets", step.store), `The frozen write target of Store ${step.store} is missing`);
    (businessTargets ??= Object.create(null) as NonNullable<Run["businessTargets"]>)[actionId] = { storeId: frozen.storeId, modelRef: frozen.modelRef, fingerprint: frozen.fingerprint, operation: "upsert" } as BusinessTarget;
  }

  // Graph Artifacts from flow Artifacts.
  const decoded = new Map<string, unknown>();
  const toArtifact = (id: string, stepId: string, action: GraphAction, artifact: LegacyEventArtifact, dependencies: Ref[], path: string, revised?: { from: string; summary: string }): Artifact => {
    const contract = actionContract(selected, action);
    let content: ReturnType<typeof convertArtifactContent>;
    try { content = convertArtifactContent(source, artifact, contract, selected.conditions.has(action.id)); }
    catch (error) { throw invalid(path, (error as Error).message); }
    let value: unknown;
    try { value = decodeGraphContent(content.bytes, contract.contentType); }
    catch (error) { throw new HistoryError({ code: "procedure_mismatch", path, detail: `The Artifact content cannot be read as ${contract.contentType}: ${(error as Error).message}` }); }
    decoded.set(id, value);
    const dataId = artifact.modelData?.dataId ?? artifact.modelTarget?.dataId;
    const target = businessTargets?.[action.id];
    return {
      id, stepId, name: action.artifact!.name, status: "submitted", tags: ["default"], dependencies,
      content: { model: structuredClone(contract.model), payload: { contentType: contract.contentType, content: content.text } },
      ...(target && dataId !== undefined ? { business: { destination: { ...target, dataId }, sha256: sha(content.text), valueJson: JSON.stringify(value) } } : {}),
      ...(revised ? { revisedFrom: revised.from, revisedSummary: revised.summary } : {})
    };
  };

  // Reviews: Rounds, Reviews and submissions of one flow Review, attached to one graph Step.
  const expectedRounds: RunHistory["expectedRounds"] = [];
  const convertReview = (item: LegacyReview, reviewIndex: number, stepId: string, action: GraphAction, dependencies: Ref[], acceptedEvent?: LegacyEventArtifact) => {
    const submissionId = new Map(item.submissions.map(s => [s.id, ident("artifact", "submission", item.id, s.id)]));
    const artifacts = item.submissions.map((submission, s) => {
      const revised = submission.revisionSummary ? { from: submissionId.get(submission.revisionSummary.previousSubmissionId), summary: submission.revisionSummary.body } : undefined;
      if (revised && !revised.from) throw invalid(at("artifactReviews", reviewIndex, "submissions", s, "revisionSummary"), "The revision refers to an unknown submission");
      const content = acceptedEvent && item.outcome?.submissionId === submission.id ? acceptedEvent : submission.artifact;
      return toArtifact(submissionId.get(submission.id)!, stepId, action, content, dependencies, at("artifactReviews", reviewIndex, "submissions", s, "artifact"), revised as { from: string; summary: string } | undefined);
    });
    const rounds: ReviewRound[] = [], graphReviews: Review[] = [];
    item.rounds.forEach((round, r) => {
      const path = at("artifactReviews", reviewIndex, "rounds", r);
      const artifactId = submissionId.get(round.submissionId);
      if (!artifactId) throw invalid(path, `The Round reviews an unknown submission ${round.submissionId}`);
      const cp = round.controlPlane ?? item.controlPlane;
      const policy = permissionConfig?.decisionPolicies[cp.policyId];
      if (!policy) throw invalid(path, `The decision policy ${cp.policyId} is not in the frozen control plane`);
      const id = ident("round", item.id, round.id);
      const reviewers: ReviewRound["reviewConfig"]["reviewers"] = {};
      for (const assignment of round.assignments) reviewers[assignment.actorId] = { id: assignment.actorId, kind: assignment.actorKind, name: assignment.actorName, permissions: [...assignment.permissions] as never };
      const runnerPermissions = cp.permissions.runner?.effective ?? run.controlPlane!.runner.permissions;
      rounds.push({ id, artifactId, createdAt: round.createdAt, reviewConfig: {
        policy: structuredClone(policy),
        bindings: Object.fromEntries(Object.entries(cp.bindings).map(([key, binding]) => [key, { actorIds: [...binding.actorIds], ...(binding.skipped ? { skipped: true } : {}) }])),
        reviewers, runner: { permissions: [...runnerPermissions] as never } },
        ...(round.commentDispositions?.length ? { resolutions: round.commentDispositions.map(d => {
          const owner = round.assignments.find(a => a.submitted?.comments.some(c => (c.commentId ?? c.id) === d.commentId));
          if (!owner) throw invalid(path, `A comment disposition refers to an unknown comment ${d.commentId}`);
          return { reviewId: graphReviewId(id, owner.actorId), commentId: d.commentId, value: d.disposition as ArtifactReviewDispositionValue, note: d.note ?? "", ...(d.validationSummary ? { validationSummary: d.validationSummary } : {}), updatedAt: d.updatedAt };
        }) } : {}) });
      const comments = (list: LegacyComment[], c: (string | number)[]): ReviewComment[] => list.map((comment, k) => {
        const anchor = comment.anchor;
        const keep = anchor && anchor.submissionId === round.submissionId;
        if (anchor && !keep) notice("comment_anchor_dropped", at(...c, k, "anchor"));
        return { commentId: comment.commentId ?? comment.id ?? ident("comment", item.id, round.id, ...c, k), body: comment.body, createdAt: comment.createdAt,
          ...(comment.severity ? { severity: comment.severity } : {}),
          ...(keep ? { anchor: { location: (anchor!.location?.trim() || anchor!.target.trim()), ...(anchor!.context ? { context: anchor!.context } : {}) } } : {}) };
      });
      round.assignments.forEach((assignment, a) => {
        if (assignment.attempts.length) notice("agent_attempts_not_kept", at("artifactReviews", reviewIndex, "rounds", r, "assignments", a, "attempts"));
        const submitted = assignment.submitted;
        graphReviews.push({ id: graphReviewId(id, assignment.actorId), roundId: id, artifactId, reviewer: { role: "reviewer", source: assignment.actorKind, actorId: assignment.actorId },
          ...(assignment.nodeTree ? { nodeTree: structuredClone(assignment.nodeTree) as Review["nodeTree"], ...(assignment.nodeStates ? { nodeStates: structuredClone(assignment.nodeStates) as Review["nodeStates"] } : {}) } : {}),
          status: submitted ? "submitted" : "cancelled", createdAt: round.createdAt,
          comments: submitted ? comments(submitted.comments, ["artifactReviews", reviewIndex, "rounds", r, "assignments", a, "submitted", "comments"]) : [],
          ...(submitted ? { vote: { value: submitted.vote, ...(submitted.summary ? { summary: submitted.summary } : {}), ...(submitted.delegation ? { delegationNote: submitted.delegation.authorizationNote } : {}) }, endedAt: submitted.submittedAt } : { endedAt: round.createdAt }) });
      });
      const runner = round.votes.filter(vote => vote.subject.kind === "runner").at(-1);
      if (runner) graphReviews.push({ id: graphReviewId(id, "runner"), roundId: id, artifactId, reviewer: { role: "runner" }, status: "submitted", createdAt: round.createdAt, endedAt: runner.submittedAt,
        comments: [], vote: { value: runner.value, ...(runner.comment ? { summary: runner.comment } : {}) } });
      expectedRounds.push({ stepId, roundId: id, flowStatus: round.status, path });
    });
    return { artifacts, rounds, reviews: graphReviews, submissionId };
  };

  // Execution: replay flow's accepted events through the graph dependency slots.
  const events = run.events.map((event, index) => ({ event, index })).filter(({ event }) => event.frame === "procedure");
  if (run.events.some(event => event.frame === "schema") || run.schemaDrafts) notice("schema_writing_not_kept", at("events"));
  if (run.bindingChanges?.length) notice("binding_history_not_kept", at("bindingChanges"));
  if (run.abandonment) notice("abandonment_initiator_not_kept", at("abandonment", "initiator"));
  if (events.length > 1) notice("direct_dependencies_only", "$");

  const triggers: RunHistory["triggers"] = [];
  const open: Step[] = [];
  const joins = new Map<string, Record<string, Arrival>>();
  const decode = async (artifactId: string) => { if (!decoded.has(artifactId)) throw new Error(`Unknown Artifact ${artifactId}`); return decoded.get(artifactId); };
  const deliver = async (sourceKey: string, arrival: Arrival, createdAt: string) => {
    for (const action of selected.procedure.actions) for (const [index, dep] of action.dependencies.entries()) {
      const sources = typeof dep.from === "string" ? [dep.from] : dep.from;
      if (!sources.includes(sourceKey)) continue;
      const key = `${action.id}#${index}`, join = joins.get(key) ?? {};
      join[sourceKey] = structuredClone(arrival); joins.set(key, join);
      if (!sources.every(id => Object.hasOwn(join, id))) continue;
      joins.delete(key);
      const n = triggers.length;
      let result: Awaited<ReturnType<typeof evaluateDependencySlot>>;
      try { result = await evaluateDependencySlot(action.id, index, dep, join, decode); }
      catch (error) { throw new HistoryError({ code: "procedure_mismatch", path: `actions[${action.id}].dependencies[${index}]`, detail: (error as Error).message }); }
      const trigger: GraphTrigger = { id: ident("trigger", n), actionId: action.id, dependencyIndex: index, arrivals: join };
      if (result.accepted) {
        const step: Step = { id: ident("step", n), runId, status: "pending", createdAt, source: { memoryRef: selected.memoryRef, actionId: action.id }, inputs: result.inputs };
        open.push(step); triggers.push({ step, trigger: { ...trigger, stepId: step.id } });
      } else triggers.push({ trigger: { ...trigger, inputs: result.inputs } });
    }
  };
  await deliver("START", { kind: "start" }, run.createdAt);

  const usedReviews = new Set<number>();
  const completions: HistoryCompletion[] = [];
  const finals: string[] = [];
  for (const { event, index } of events) {
    const actionId = selected.actionOf.get(event.stepId);
    const path = at("events", index);
    if (!actionId) throw invalid(path, `The event's step ${event.stepId} is not in the frozen flow definition`);
    const position = open.findIndex(step => step.source!.actionId === actionId);
    if (position < 0) throw invalid(path, `The graph dependencies do not lead to ${actionId} (${event.stepId}) here; the recorded path differs from the Procedure`);
    const [step] = open.splice(position, 1);
    const action = actions.get(actionId)!;
    if (event.artifact.name !== action.artifact!.name) throw invalid(path, `The event Artifact ${event.artifact.name} is not the Artifact ${action.artifact!.name} of ${event.stepId}`);
    const dependencies = [...new Map(Object.values(step.inputs ?? {}).flat().map(ref => [`${ref.kind}:${ref.id}`, ref])).values()];
    const reviewIndex = reviews.findIndex((item, i) => !usedReviews.has(i) && item.stepId === event.stepId && item.outcome?.completedAt === event.at);
    let artifact: Artifact, history: ImportedSubmission | undefined;
    if (reviewIndex >= 0) {
      usedReviews.add(reviewIndex);
      const converted = convertReview(reviews[reviewIndex], reviewIndex, step.id, action, dependencies, event.artifact);
      const acceptedId = converted.submissionId.get(reviews[reviewIndex].outcome!.submissionId);
      artifact = converted.artifacts.find(a => a.id === acceptedId)!;
      if (!artifact) throw invalid(at("artifactReviews", reviewIndex, "outcome"), "The Review outcome refers to an unknown submission");
      history = { rounds: converted.rounds, reviews: converted.reviews, submissions: converted.artifacts.filter(a => a.id !== acceptedId) };
    } else artifact = toArtifact(ident("artifact", "event", index), step.id, action, event.artifact, dependencies, at("events", index, "artifact"));
    const receipt = event.artifact.modelData;
    if (action.artifact!.store && (!receipt || !artifact.business)) throw invalid(at("events", index, "artifact", "modelData"), "A Store-bound Artifact has no write receipt");
    completions.push({ stepId: step.id, artifact, endedAt: event.at, flowStepId: event.stepId, eventIndex: index, ...(history ? { history } : {}),
      ...(receipt ? { businessReceipt: { committedAt: receipt.committedAt, ...(receipt.revision !== undefined ? { revision: String(receipt.revision) } : {}) } } : {}) });
    if (event.artifact.final) finals.push(artifact.id);
    await deliver(actionId, { kind: "artifact", id: artifact.id, stepId: step.id }, event.at);
  }

  // What was still open when the Run ended.
  let unfinished: HistoryUnfinished | undefined;
  if (run.status === "done" && open.length) throw invalid(at("status"), `The Run is done but the graph dependencies still lead to ${open.map(s => s.source!.actionId).join(", ")}`);
  if (run.status === "abandoned" && open.length) {
    if (open.length > 1) throw invalid(at("abandonment", "current"), `More than one Step was open when the Run was abandoned: ${open.map(s => s.source!.actionId).join(", ")}`);
    const step = open[0], actionId = step.source!.actionId;
    const flowStepId = [...selected.actionOf].find(([, id]) => id === actionId)![0];
    const current = run.abandonment?.current;
    if (current?.frame === "procedure" && current.stepId !== flowStepId) throw invalid(at("abandonment", "current"), `flow was at ${current.stepId}, the graph dependencies lead to ${flowStepId}`);
    if (current?.frame === "schema") notice("schema_writing_not_kept", at("abandonment", "current"));
    const reviewIndex = reviews.map((item, i) => ({ item, i })).filter(({ item, i }) => !usedReviews.has(i) && item.stepId === flowStepId && !item.outcome).at(-1)?.i;
    if (reviewIndex === undefined || !reviews[reviewIndex].submissions.length) unfinished = { stepId: step.id, flowStepId, state: "running" };
    else {
      usedReviews.add(reviewIndex);
      const item = reviews[reviewIndex];
      const dependencies = [...new Map(Object.values(step.inputs ?? {}).flat().map(ref => [`${ref.kind}:${ref.id}`, ref])).values()];
      const converted = convertReview(item, reviewIndex, step.id, actions.get(actionId)!, dependencies);
      const last = item.rounds.at(-1);
      if (!last) throw invalid(at("artifactReviews", reviewIndex, "rounds"), "A submitted Review has no Round");
      const lastId = converted.submissionId.get(last.submissionId)!;
      unfinished = { stepId: step.id, flowStepId, state: last.status === "changes_requested" ? "revise" : "awaiting_review", artifact: converted.artifacts.find(a => a.id === lastId)!,
        history: { rounds: converted.rounds, reviews: converted.reviews, submissions: converted.artifacts.filter(a => a.id !== lastId) } };
    }
  }
  const leftover = reviews.findIndex((_, i) => !usedReviews.has(i));
  if (leftover >= 0) throw invalid(at("artifactReviews", leftover), `The Review of ${reviews[leftover].stepId} belongs to no recorded step execution`);

  // Final outputs: exactly the set of flow `final` Artifacts, as differences from what graph derives. A Run without
  // any `final` Artifact had no final outputs in flow, so graph's derived ones are removed too.
  let overrides: Run["outputOverrides"];
  {
    const all = [...completions.flatMap(c => [c.artifact, ...(c.history?.submissions ?? [])]), ...(unfinished && unfinished.state !== "running" ? [unfinished.artifact, ...unfinished.history.submissions] : [])];
    const diff = outputOverrides(automaticOutputs(all, completions.map(c => c.artifact.id)), finals);
    if (diff.addedArtifactIds.length || diff.removedArtifactIds.length) overrides = diff;
  }
  const archived = source.entry.location === "archived";
  return {
    run: { id: runId, name: run.name, language: run.language, createdAt: run.createdAt, memoryRef: selected.memoryRef, memorySnapshot: { memories: selected.memories },
      ...(permissionConfig ? { permissionConfig } : {}), ...(reviewConfig ? { reviewConfig } : {}),
      ...(Object.keys(selected.schemaContracts).length ? { schemaContracts: selected.schemaContracts } : {}), ...(businessTargets ? { businessTargets } : {}) },
    triggers, completions, ...(unfinished ? { unfinished } : {}),
    terminal: { status: run.status, endedAt: run.endedAt,
      ...(run.status === "abandoned" ? { abandonment: { source: run.abandonment!.initiator.source, ...(run.abandonment!.reason ? { reason: run.abandonment!.reason } : {}) } } : {}),
      ...(archived ? { archived: true } : {}), ...(overrides ? { outputOverrides: overrides } : {}) },
    expectedRounds,
    notices: [...notices].map(([code, paths]) => ({ code, message: NOTICE_MESSAGES[code], paths }))
  };
}
