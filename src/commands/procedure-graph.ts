import { graphArtifactCollection, graphBindingResult, graphContractDetail, graphRewindResult, graphStepDetail, publicBindings } from "./graph-output.js";
import type { RunClassification } from "../context_control/labels.js";
import { emitSchemaExport, emitSchemaWriting } from "./schema-output.js";
import { reviewReceipt } from "./review-output.js";
import { exportArtifactBytes } from "./run.js";
import { currentIdentity } from "../runner/identity.js";
import { readFile } from "node:fs/promises";
import { readConfig } from "../config.js";
import type { MemoryCatalog } from "../memory/catalog.js";
import { collectMemoryReferenceTargets } from "../memory/references.js";
import { parseMemoryEntity } from "../memory/store.js";
import { parseMemoryYaml } from "../memory/yaml.js";
import { serializeMemoryYaml } from "../memory/serializer.js";
import { openContextControl } from "../project/context-control.js";
import { effectiveStep, supersedingRewind } from "../context_control/graph-rewind.js";
import { graphControlPlane, isGraphRun, type GraphRuntime } from "../context_control/graph-runtime.js";
import { failure } from "../context_control/errors.js";
import type { Review, Run, Snapshot, Step } from "../context_control/types.js";
import type { ControlPlaneConfig, RunReviewConfiguration } from "../control-plane/index.js";
import { CliOutputError, cliCommand, commandFacts, paginateCliItems, previewText } from "./output.js";
import { runEvidenceSchema, runOverviewSchema, runProgressSchema, runSnapshotSource, type RunProgress } from "./run-result.js";
import { cliCommandSchema, nextAction } from "../prompts/cli-output.js";
import { z } from "zod";
import { assertSessionTarget, currentCommandState, createCommandState, findCommandStates, updateCommandState } from "../home/command-state-store.js";
import { assertReportExecutionCapability } from "../report-execution.js";
import { graphReviewHandle } from "../context_control/review-repository.js";
import { artifactReviewAgentsSubmitted, type ArtifactReview, type ArtifactReviewRound } from "../artifact-review.js";
import { roundRunnerSelfCheck, roundSessionWaits, type SessionHolderNames } from "../context_control/graph-review.js";
import type { ContextCommandScope, Options } from "./context-control.js";
import { appProcedureFileSource } from "../app/run.js";
import { join, resolve } from "node:path";
import { isRetiredFlowMemoryError } from "../memory/retired-flow.js";
import { findRetiredFlowRun, retiredFlowRoots } from "../run/retired-flow-run.js";
import { flattenEffectiveRules } from "../memory/rules.js";

/** A retired flow Procedure file is refused with its own location. */
function parseProcedureFile(file: string, source: string) {
  try {
    return parseMemoryEntity("procedures", parseMemoryYaml(source));
  } catch (error) {
    throw isRetiredFlowMemoryError(error) ? error.at({ path: resolve(file) }) : error;
  }
}

const needed = (v: string | undefined, key: string) => { if (!v?.trim()) throw failure("INVALID_ARGUMENT", `${key} is required`); return v; };
export async function startGraphRun(input: { catalog: MemoryCatalog; projectCatalogs?: Record<string, MemoryCatalog>; memoryRoot: string; procedure?: string; file?: string; root: string; name: string; language: Run["language"]; controlPlane?: ControlPlaneConfig; reviewConfiguration?: RunReviewConfiguration; memorySource?: Run["memorySource"]; classification?: RunClassification }): Promise<Snapshot> {
  let p = input.file ? parseProcedureFile(input.file, await readFile(input.file, "utf8")) : await input.catalog.read(input.procedure!, { kind: "procedures" });
  if (p.tag !== "!procedure" || p.mode !== "graph") throw failure("INVALID_STATE", "Only graph Procedures can start");
  const selected = input.file ? undefined : await input.catalog.resolve(input.procedure!, { kind: "procedures" });
  if (selected?.app && !selected.app.enabled) throw failure("APP_DISABLED", `App is disabled: ${selected.app.id}`);
  const fileSource = input.file ? await appProcedureFileSource(join(input.root, "runs"), input.memoryRoot, input.file) : undefined;
  const sourceCatalog = selected?.project_name ? input.projectCatalogs?.[selected.project_name] : input.catalog;
  if (!sourceCatalog) throw failure("NOT_FOUND", "Selected Project Memory source is unavailable");
  const catalog = sourceCatalog.snapshot ? await sourceCatalog.snapshot() : sourceCatalog;
  if (!input.file) p = await catalog.read(input.procedure!, { kind: "procedures" });
  if (p.tag !== "!procedure" || p.mode !== "graph") throw failure("MEMORY_CHANGED", "Graph Procedure changed while freezing its snapshot");
  const memories: NonNullable<Run["memorySnapshot"]>["memories"] = {};
  const freeze = async (reference: string, root = false): Promise<void> => {
    if (memories[reference]) return;
    const entity = root ? p : await catalog.read(reference);
    const descriptor = root && input.file ? undefined : await catalog.resolve(reference);
    const app = descriptor?.app ?? (root && fileSource ? { id: fileSource.id, version: fileSource.version, assetKey: fileSource.assetKey, packageDigest: fileSource.packageDigest, enabled: true } : undefined);
    memories[reference] = { memoryRef: reference, payload: { contentType: "application/yaml", content: serializeMemoryYaml(entity) }, ...(app ? { app } : {}) };
    for (const ref of collectMemoryReferenceTargets(entity)) await freeze(ref);
  };
  await freeze(`procedures/${p.names[0]}`, true);
  const controlPlane = input.controlPlane && graphControlPlane(input.controlPlane);
  const service = (await openContextControl(input.root, true))!;
  const started = await service.withGraph(g => g.start({ name: input.name, language: input.language, procedure: p, memorySnapshot: { memories }, controlPlane, reviewConfiguration: input.reviewConfiguration, ...(input.memorySource ? { memorySource: input.memorySource } : {}), ...(input.classification ? { classification: input.classification } : {}) }));
  startedOn.set(started, service);
  return started;
}
/** A started Run enters its first Step through the same context_control Stores it was created in, even if a StoreSet switch lands in between. */
const startedOn = new WeakMap<Snapshot, NonNullable<Awaited<ReturnType<typeof openContextControl>>>>();
async function context(project: string, run: string, step: string) {
  let row; try { row = await currentCommandState(); } catch { return undefined; }
  return row?.value.status === "active" && row.value.parameters.project === project && row.value.groupId === run && row.value.parameters.step === step ? row.value : undefined;
}
async function closeStep(project: string, run: string, step: string) {
  try {
    const row = await currentCommandState();
    if (row?.value.status === "active" && row.value.parameters.project === project && row.value.groupId === run && row.value.parameters.step === step)
      await updateCommandState(row, { ...row.value, status: "closed" });
  } catch { /* Auxiliary state cannot fail a completed Step. */ }
}
function progress(run: Run): RunProgress {
  return { runId: run.id, name: previewText(run.name ?? run.id, 160).text, status: run.status };
}

function forRun(project: string, ...args: string[]) {
  return cliCommand(["--project", project, "run", ...args]);
}

/** Reporting a Step that has already been reviewed submits a revision, which needs its summary. */
export function stepReportCommand(input: { bound: boolean; project: string; runId: string; stepId: string; revised: boolean }) {
  const revision = input.revised ? ["--revision-summary-file", "<revision-summary>"] : [];
  return input.bound ? cliCommand(["continue", "report", "--artifact-file", "<file>", ...revision])
    : forRun(input.project, "report", "--run", input.runId, "--step", input.stepId, "--artifact-file", "<file>", ...revision);
}

function printProgress(command: string, result: RunProgress, run: Run, savedId?: string, publicProject?: string) {
  return commandFacts(() => runProgressSchema.parse(result), { locale: run.language, ...(savedId && publicProject ? { saved: { id: savedId, inspect: forRun(publicProject, "show", "--run", run.id) } } : {}) });
}

async function stepResult(g: GraphRuntime, snapshot: Snapshot, step: Step, project: string, statusOnly = false): Promise<RunProgress> {
  const run = snapshot.run;
  const action = g.action(run, step);
  const bound = await context(project, run.id, step.id);
  const target = ["--run", run.id, "--step", step.id];
  const base = { ...progress(run), stepId: step.id, stepStatus: step.status };
  if (step.status === "awaiting_review") {
    const round = step.reviewRounds!.at(-1)!;
    const reviewId = graphReviewHandle(run.id, step.id);
    if (roundRunnerSelfCheck(round)) {
      // The Runner bound as reviewer starts its self-check now; it waits only once final review needs every Agent opinion.
      const { projected } = await g.runnerSelfCheck(run.id, step.id);
      const selfCheck = projected.runnerSelfCheck!;
      if (selfCheck.status === "running" && (selfCheck.reviewProgress?.phase !== "final_review" || artifactReviewAgentsSubmitted(projected))) {
        return { ...base, reviewId, roundId: round.id, nextAction: bound
          ? cliCommand(["continue", "review", "show"])
          : forRun(project, "review", "show", "--run", run.id, "--review", reviewId) };
      }
    }
    return { ...base, reviewId, roundId: round.id, nextAction: { kind: "wait", resume: bound
      ? cliCommand(["continue", "review", "wait"])
      : forRun(project, "review", "wait", "--review", reviewId) } };
  }

  const artifact = action.artifact;
  if (!artifact) return base;
  const details = forRun(project, "step", "show", ...target);
  const rules = await g.rules(run, action);
  const ruleEntries = Object.entries(rules).flatMap(([scope, tree]) =>
    flattenEffectiveRules(tree).map(entry => ({ scope, text: entry.text })));
  const rulePreview = ruleEntries.slice(0, 5).map(rule => ({ ...rule, text: previewText(rule.text, 128).text }));
  const inputs = Object.entries(step.inputs ?? {}).flatMap(([group, refs]) => refs.map(ref => ({ ...ref, group })));
  const materials = inputs.slice(0, 4).map(ref => ({
    kind: ref.kind, id: ref.id, group: ref.group, read: forRun(project, ref.kind, "show", "--run", run.id, "--" + ref.kind, ref.id)
  }));
  const instruction = previewText(action.description, 256).text;
  const current = {
    ...base, actor: action.actor ?? "agent" as const, instruction,
    artifactName: previewText(artifact.name, 160).text, contentType: artifact.payload.contentType,
    model: artifact.model.definedBy, details,
    materialCount: inputs.length > materials.length ? inputs.length : undefined,
    rulesTruncated: ruleEntries.length > rulePreview.length || rulePreview.some((rule, i) => rule.text !== ruleEntries[i].text) || undefined,
    ...(rulePreview.length ? { rules: rulePreview } : {}),
    ...(materials.length ? { materials } : {})
  };

  if (artifact.model.definedBy === "memsphere/schema.json" && step.status === "running") {
    const writing = await g.schemaShow(run.id, step.id);
    const cmd = writing.phase === "not_started" ? ["enter-schema"] : ["schema", "show"];
    const resume = bound ? cliCommand(["continue", ...cmd]) : forRun(project, ...cmd, ...target);
    const nextAction = action.actor === "human" ? { kind: "human_confirmation" as const, resume } : resume;
    if (writing.phase === "not_started" && !statusOnly) return { ...current, nextAction };
    return { ...base, instruction, artifactName: current.artifactName, details, schemaPhase: writing.phase, nextAction };
  }

  const report = stepReportCommand({ bound: Boolean(bound), project, runId: run.id, stepId: step.id, revised: Boolean(step.reviewRounds?.length) });
  return { ...current, nextAction: action.actor === "human" ? { kind: "human_confirmation", resume: report } : report };
}

export async function graphNext(g: GraphRuntime, snapshot: Snapshot, project: string, enter = true, statusOnly = false): Promise<RunProgress> {
  const run = snapshot.run;
  const base = progress(run);
  if (run.status !== "running") return base;
  const ready = g.ready(snapshot);
  const explicitReplacement = ready.length === 1 && ready[0].status === "pending" &&
    run.frames?.[0].graphFrame.rewinds?.some(r => r.replacementStepId === ready[0].id);
  const show = forRun(project, "show", "--run", run.id);
  const status = forRun(project, "status", "--run", run.id);
  const enterStep = (step: Step) => forRun(project, "step", "enter", "--run", run.id, "--step", step.id);
  if (ready.length === 1 && enter && !explicitReplacement) {
    let entered: Awaited<ReturnType<GraphRuntime["enter"]>>;
    try { entered = await g.enter(run.id, ready[0].id); }
    catch (error) {
      if ((error as { code?: string }).code !== "STEP_FINISHED") throw error;
      return { ...base, reason: "step_completed_concurrently", nextAction: status };
    }
    await createCommandState(project, run.id, entered.step.id).catch(() => undefined);
    return stepResult(g, entered.snapshot, entered.step, project, statusOnly);
  }
  if (ready.length === 1) return { ...base, nextAction: enterStep(ready[0]) };
  if (ready.length > 1) return { ...base, eligibleSteps: ready.length > 10 ? ready.length : undefined, nextAction: {
    kind: "choose", choices: ready.slice(0, 10).map(step => {
      const action = g.action(run, step);
      const label = previewText(action.description || action.id, 96);
      return { ...enterStep(step), label: label.text + (label.truncated ? "…" : "") };
    }), ...(ready.length > 10 ? { more: show } : {})
  } };
  const reviewing = snapshot.steps.filter(s => effectiveStep(run, s.id) && s.status === "awaiting_review");
  if (reviewing.length === 1) return stepResult(g, snapshot, reviewing[0], project);
  const joins = run.frames![0].graphFrame.joins.some(j => Object.keys(j.arrivals).length);
  const deferred = run.frames![0].graphFrame.deferredCollects?.length ?? 0;
  if (reviewing.length || joins || deferred) return { ...base, waitingReviews: reviewing.length,
    nextAction: { kind: "wait", resume: status } };
  return { ...base, nextAction: forRun(project, "finish", "--run", run.id) };
}

/**
 * Queues form only when reviews run in parallel: every awaited round's queued Attempts, each with the step and review
 * it waits in, so `run status` shows them while several reviews are awaited.
 */
export function parallelSessionWaits(snapshot: Pick<Snapshot, "run" | "steps">, reviews: Review[], names?: SessionHolderNames) {
  const { run } = snapshot;
  const waits = snapshot.steps.filter(step => effectiveStep(run, step.id) && step.status === "awaiting_review").flatMap(step => {
    const roundId = step.reviewRounds?.at(-1)?.id;
    return (roundId && roundSessionWaits(run.id, reviews.filter(review => review.roundId === roundId), names) || [])
      .map(wait => ({ actorId: wait.actorId, stepId: step.id, reviewHandle: graphReviewHandle(run.id, step.id), holder: wait.holder, since: wait.since }));
  });
  return waits.length ? waits : undefined;
}

export async function printGraphStart(snapshot: Snapshot) {
  const config = await readConfig();
  const project = config.project!.name;
  const service = startedOn.get(snapshot) ?? (await openContextControl(config.scopeRoot))!;
  const result = await service.withGraph(g => graphNext(g, snapshot, project));
  return printProgress("run start", result, snapshot.run, snapshot.run.id, project);
}
export async function printGraphReviewOutput(
  command: "run review wait" | "run review vote" | "run review submit-for-human" | "run review submit",
  review: ArtifactReview<import("../run/state.js").RunEvent["artifact"]>,
  round: ArtifactReviewRound,
  runId: string,
  options: { vote?: string; assignmentId?: string; output?: "text" | "json"; enter?: boolean; readOnly?: boolean } = {}
) {
  if (!review.id.startsWith("graph-review-")) return false;
  const config = await readConfig();
  const project = config.project!.name;
  const service = (await openContextControl(config.scopeRoot))!;
  return service.withGraph(async g => {
    const snapshot = options.readOnly ? await g.snapshot(runId) : await g.advance(runId);
    const step = snapshot.steps.find(s => s.id === review.stepId)!;
    let progress: RunProgress | undefined;
    if (step.status === "done") {
      if (options.enter !== false) await closeStep(project, runId, step.id);
      progress = await graphNext(g, snapshot, project, options.enter);
    } else if (step.status === "running") {
      progress = await stepResult(g, snapshot, step, project);
    }
    return reviewReceipt(command, { project, run: snapshot.run, review, round, progress,
      vote: options.vote, assignmentId: options.assignmentId });
  });

}
export async function graphCommand(operation: string, input: object, scope?: ContextCommandScope & { run: Run }) {
  const options = input as Options & { position?: string; count?: string; schemaName?: string; force?: boolean; slot?: string; skip?: boolean; mode?: string; dryRun?: boolean; reason?: string; reasonFile?: string };
  if (!options.run) return false;
  const config = scope?.config ?? await readConfig();
  const service = scope?.service ?? await openContextControl(config.scopeRoot);
  const run = scope?.run ?? (service && await service.findRun(options.run));
  if (!run || !isGraphRun(run)) return false;
  if (await findRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), run.id)) throw failure("AMBIGUOUS_RUN", "Run ID exists in both storage sources");
  const project = config.project!.name;
  return service!.withGraph(async g => {
    const display = { locale: run.language };
    if (operation === "binding-show" || operation === "binding-update" || operation === "binding-continuity") {
      const actors = Array.isArray(options.actor) ? options.actor as string[] : options.actor ? [options.actor] : [];
      if (operation === "binding-update" && options.skip && actors.length) throw failure("INVALID_ARGUMENT", "Choose Actors or skip");
      const result = operation === "binding-show" ? await g.bindingSnapshot(run.id)
        : operation === "binding-continuity" ? await g.updateContinuity(run.id, needed(typeof options.actor === "string" ? options.actor : undefined, "--actor"), needed(options.mode, "--mode") as never)
        : await g.updateBinding(run.id, needed(options.slot, "--slot"), options.skip ? { skip: true } : { actorIds: actors });
      return commandFacts(() => graphBindingResult.parse({
        runId: run.id, nextRound: publicBindings(result.bindings),
        rounds: result.rounds.map(({ stepId, roundId, bindings, participants }) => ({ stepId, roundId, bindings: publicBindings(bindings), participants })),
        participants: result.participants
      }), { ...display, saved: operation !== "binding-show" ? { id: run.id, inspect: forRun(project, "binding", "show", "--run", run.id) } : undefined });
    }
    if (operation === "show") {
      const snapshot = await g.snapshot(run.id);
      const page = paginateCliItems(snapshot.steps.map(step => ({
        id: step.id, actionId: step.source?.actionId, status: step.status,
        artifactId: step.artifact?.mode === "produce" ? step.artifact.id : undefined,
        effective: effectiveStep(run, step.id)
      })), { limit: options.limit, cursor: options.cursor }, { command: "run.show", scope: { project, runId: run.id } }, "summary");
      return commandFacts(() => runOverviewSchema.parse({
        run: { id: run.id, name: previewText(run.name ?? run.id, 160).text, status: run.status, ...runSnapshotSource(run) },
        steps: page.items, stepCount: snapshot.steps.length,
        outputArtifactIds: snapshot.outputArtifactIds.slice(0, 20),
        outputArtifactCount: snapshot.outputArtifactIds.length, nextCursor: page.nextCursor
      }), { locale: run.language });
    }
    if (operation === "step-show") {
      const snapshot = await g.snapshot(run.id);
      const step = options.step && snapshot.steps.find(s => s.id === options.step);
      if (options.step && !step) throw failure("NOT_FOUND", `Step not found: ${options.step}`);
      if (!step) throw failure("INVALID_ARGUMENT", "--step is required");
      const action = g.action(run, step);
      const rules = Object.entries(await g.rules(run, action)).flatMap(([scope, tree]) =>
        flattenEffectiveRules(tree).map(entry => ({ scope, text: entry.text })));
      return commandFacts(() => graphStepDetail.parse({
        runId: run.id, step: {
          id: step.id, actionId: step.source?.actionId, status: step.status, effective: effectiveStep(snapshot.run, step.id),
          supersedingRewindId: supersedingRewind(snapshot.run, step.id)?.id, inputGroups: step.inputs,
          artifactId: step.artifact?.mode === "produce" ? step.artifact.id : undefined
        },
        instruction: action.description, actor: action.actor ?? "agent",
        artifactName: action.artifact?.name, model: action.artifact?.model.definedBy,
        contentType: action.artifact?.payload.contentType, rules
      }), display);
    }
    if (operation === "contract-show" || operation === "artifact-show" && options.step) {
      const stepId = needed(options.step, "--step"), snapshot = await g.snapshot(run.id);
      const step = snapshot.steps.find(s => s.id === stepId);
      if (!step) throw failure("NOT_FOUND", "Step not found");
      if (operation === "contract-show") {
        const action = g.action(run, step);
        const schema = snapshot.run.schemaContracts?.[step.source!.actionId];
        const rules = Object.entries(await g.rules(run, action)).flatMap(([scope, tree]) =>
          flattenEffectiveRules(tree).map(entry => ({ scope, text: entry.text })));
        return commandFacts(() => graphContractDetail.parse({
          runId: run.id, stepId, name: action.artifact?.name, contentType: action.artifact?.payload.contentType,
          model: action.artifact?.model.definedBy, definition: action.artifact?.model.definition,
          memoryReference: action.artifact?.model.ref,
          schema: schema && { definition: schema.definition, source: schema.sources.source }, rules
        }), display);
      } else {
        return commandFacts(() => graphArtifactCollection.parse({ runId: run.id, stepId,
          items: snapshot.artifacts.filter(a => a.stepId === stepId).map(a => ({
            artifactId: a.id, name: previewText(a.name, 160).text, status: a.status,
            contentType: a.content?.payload.contentType, dependencies: a.dependencies
          }))
        }), display);
      }

    }
    if (operation === "store-retry") {
      const stepId = needed(options.step, "--step");
      await assertSessionTarget(project, run.id, stepId);
      await assertReportExecutionCapability();
      const snapshot = await g.retryBusinessStore(run.id, stepId);
      await closeStep(project, run.id, stepId);
      const progress = await graphNext(g, snapshot, project);
      const target = snapshot.steps.find(step => step.id === stepId);
      const submitted = target?.artifact?.mode === "produce" ? snapshot.artifacts.find(a => a.id === (target.artifact as { id: string }).id) : undefined;
      return commandFacts(() => graphReceiptSchema.parse({
        runId: run.id, stepId, status: target?.status ?? "done", artifactId: submitted?.id,
        ...graphStoreReceipt(submitted), nextAction: progress.nextAction
      }), { locale: run.language, saved: { id: stepId, inspect: forRun(project, "step", "show", "--run", run.id, "--step", stepId) } });
    }
    if (operation === "rewind") {
      const stepId = needed(options.step, "--step");
      if (options.reason !== undefined && options.reasonFile !== undefined) throw failure("INVALID_ARGUMENT", "Choose --reason or --reason-file");
      const reason = options.reasonFile ? await readFile(options.reasonFile, "utf8") : options.reason;
      if (!options.dryRun && !reason?.trim()) throw failure("INVALID_ARGUMENT", "Rewind reason is required");
      const result = options.dryRun ? await g.rewindPreview(run.id, stepId) : await g.rewind(run.id, stepId, reason!);
      const replacementStepId = "replacementStepId" in result ? String(result.replacementStepId) : undefined;
      const rewindId = "rewindId" in result ? String(result.rewindId) : undefined;
      const inspect = forRun(project, "show", "--run", run.id);
      return commandFacts(() => graphRewindResult.parse({
        runId: run.id, dryRun: Boolean(options.dryRun), targetStepId: result.targetStepId, actionId: result.actionId,
        affectedStepIds: result.affectedStepIds, affectedArtifactIds: result.affectedArtifactIds, retainedStepIds: result.retainedStepIds,
        rewindId, replacementStepId,
        nextAction: replacementStepId ? forRun(project, "step", "enter", "--run", run.id, "--step", replacementStepId) : undefined
      }), { ...display, saved: rewindId ? { id: rewindId, inspect } : undefined });
    }
    if (operation === "enter") {
      if (options.review) throw failure("INVALID_ARGUMENT", "--review requires a free exploration Run");
      const entered = await g.enter(run.id, needed(options.step, "--step"));
      await createCommandState(project, run.id, entered.step.id);
      return printProgress("run step enter", await stepResult(g, entered.snapshot, entered.step, project), run,
        entered.step.id, project);
    }
    if (operation === "status") {
      const snapshot = await g.advance(run.id);
      const result = await graphNext(g, snapshot, project, !await currentIdentity(), true);
      if (result.reviewId && result.roundId) {
        const waitingForSession = roundSessionWaits(run.id, (await g.records.list<Review>("review", run.id)).filter(review => review.roundId === result.roundId), g.sessionHolderNames(snapshot.run, snapshot.steps));
        if (waitingForSession) result.waitingForSession = waitingForSession;
      } else if (result.waitingReviews) {
        const waitingForSession = parallelSessionWaits(snapshot, await g.records.list<Review>("review", run.id), g.sessionHolderNames(snapshot.run, snapshot.steps));
        if (waitingForSession) result.waitingForSession = waitingForSession;
      }
      return printProgress("run status", result, run);
    }
    if (["schema-enter", "schema-show", "schema-report", "schema-skip", "schema-repeat", "schema-export"].includes(operation)) {
      const stepId = needed(options.step, "--step");
      if (operation !== "schema-show" && operation !== "schema-export") { await assertSessionTarget(project, run.id, stepId); await assertReportExecutionCapability(); }
      if (options.schemaName) throw failure("INVALID_ARGUMENT", "graph uses its frozen model Schema; do not pass a Schema name");
      if (operation === "schema-export") {
        const state = await g.schemaShow(run.id, stepId);
        const snapshot = !state.draft ? await g.snapshot(run.id) : undefined;
        const current = snapshot?.steps.find(s => s.id === stepId)?.artifact;
        const id = state.draft?.id ?? (current?.mode === "produce" ? current.id : undefined);
        if (!id) throw failure("NOT_FOUND", "No Artifact to export");
        const content = await g.readArtifact(run.id, id);
        await exportArtifactBytes(content.bytes, needed(options.file, "--file"), Boolean(options.force), [config.runsRoot, join(config.archiveRoot, "runs"), join(config.scopeRoot, "data", "context_control")]);
        return emitSchemaExport({ runId: run.id, stepId, exported: options.file!, artifactId: id }, {
          project, phase: state.phase, locale: run.language
        });
      }
      let result;
      if (operation === "schema-enter") { result = await g.enterSchema(run.id, stepId); await createCommandState(project, run.id, stepId); }
      else if (operation === "schema-show") result = await g.schemaShow(run.id, stepId);
      else {
        let value: string | number | undefined;
        if (operation === "schema-report") {
          if ([options.artifact, options.artifactFile].filter(v => v !== undefined).length !== 1) throw failure("INVALID_ARGUMENT", "Choose --artifact or --artifact-file");
          value = typeof options.artifact === "string" ? options.artifact : await readFile(options.artifactFile!, "utf8");
        } else if (operation === "schema-repeat") {
          if (!/^\d+$/.test(options.count ?? "")) throw failure("INVALID_ARGUMENT", "Repeat count must be a non-negative integer");
          value = Number(options.count);
        }
        result = await g.schemaWrite(run.id, stepId, operation === "schema-report" ? "report" : operation === "schema-repeat" ? "repeat" : "skip", options.position, value);
      }
      const command = operation.replace("schema-enter", "enter-schema").replace("schema-skip", "skip")
        .replace("schema-repeat", "repeat").replace("schema-", "schema ");
      return emitSchemaWriting(`run ${command}`, result, { project, locale: run.language });
    }
    if (operation !== "report") return false;
    const stepId = needed(options.step, "--step");
    await assertSessionTarget(project, run.id, stepId);
    if ([options.artifact, options.artifactFile, options.file].filter(v => v !== undefined).length !== 1) throw failure("INVALID_ARGUMENT", "Choose one of --artifact, --artifact-file, --file");
    if (options.revisedFrom || options.tag?.length || options.name) throw failure("INVALID_ARGUMENT", "Graph contract and mandatory inputs are fixed by the Step");
    if (options.revisionSummary !== undefined && options.revisionSummaryFile !== undefined) throw failure("INVALID_ARGUMENT", "Choose one revision summary source");
    await assertReportExecutionCapability();
    const value = options.file ? JSON.parse(await readFile(options.file, "utf8")) : undefined;
    if (options.file && (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !["content", "contentRef", "dependencies"].includes(k)))) throw failure("INVALID_ARGUMENT", "Graph report file accepts content/contentRef and dependencies");
    if (value?.dependencies !== undefined && options.dependsOn?.length) throw failure("INVALID_ARGUMENT", "Use dependencies or --depends-on, not both");
    const dependencies = options.dependsOn?.map(selector => {
      const match = /^(artifact|external):(.+)$/.exec(selector);
      if (!match) throw failure("INVALID_ARGUMENT", "Graph dependencies require fixed artifact:ID or external:ID");
      return { kind: match[1] as "artifact" | "external", id: match[2]! };
    });
    let writeOptions;
    if (options.writeOptions !== undefined) {
      try { writeOptions = JSON.parse(options.writeOptions); }
      catch { throw failure("INVALID_ARGUMENT", "--write-options must be inline JSON"); }
    }
    const result = await g.report(run.id, stepId, { writeOptions, ...(value ?? { text: typeof options.artifact === "string" ? options.artifact : await readFile(options.artifactFile!, "utf8") }), ...(dependencies ? { dependencies } : {}), ...((options.revisionSummary !== undefined || options.revisionSummaryFile) ? { revisionSummary: options.revisionSummary ?? await readFile(options.revisionSummaryFile!, "utf8") } : {}) });
    if (result.step.status === "done") await closeStep(project, run.id, stepId);
    const saved = { id: result.artifact.id, inspect: forRun(project, "artifact", "show", "--run", run.id, "--artifact", result.artifact.id) };
    const next = await (result.step.status === "done" ? graphNext(g, result.snapshot, project)
      : stepResult(g, result.snapshot, result.step, project)).catch(error => { throw new CliOutputError(saved, error); });
    const reviewing = result.step.status === "awaiting_review";
    return commandFacts(() => graphReceiptSchema.parse({
      runId: run.id, stepId, artifactId: result.artifact.id, status: result.step.status,
      reviewId: reviewing ? next.reviewId : undefined, roundId: reviewing ? next.roundId : undefined,
      ...graphStoreReceipt(result.artifact), nextAction: next.nextAction,
      dependencies: result.artifact.dependencies.slice(0, 20), dependencyCount: result.artifact.dependencies.length,
      nextStep: next.stepId, nextInstruction: next.instruction, nextActor: next.actor, nextDetails: next.details,
      nextMaterials: next.materials, nextMaterialCount: next.materialCount, nextRules: next.rules, nextRulesTruncated: next.rulesTruncated
    }), { locale: run.language, saved });
  });
}

const graphReceiptSchema = z.object({
  runId: z.string(), stepId: z.string(), artifactId: z.string().optional(), status: z.string(),
  reviewId: z.string().optional(), roundId: z.string().optional(),
  storeId: z.string().optional(), modelRef: z.string().optional(), dataId: z.string().optional(),
  dependencies: z.array(runEvidenceSchema.omit({ read: true })).max(20).optional(),
  dependencyCount: z.number().int().nonnegative().optional(),
  nextRulesTruncated: z.literal(true).optional(), nextMaterialCount: z.number().int().nonnegative().optional(),
  nextMaterials: z.array(runEvidenceSchema).max(4).optional(),
  nextRules: z.array(z.object({ scope: z.string(), text: z.string() }).strict()).max(5).optional(),
  nextStep: z.string().optional(), nextInstruction: z.string().optional(),
  nextActor: z.enum(["agent", "human"]).optional(), nextDetails: cliCommandSchema.optional(), nextAction
}).strict();

function graphStoreReceipt(artifact?: Snapshot["artifacts"][number]) {
  const address = artifact?.business?.destination;
  return address ? { storeId: address.storeId, modelRef: address.modelRef, dataId: address.dataId } : {};
}
