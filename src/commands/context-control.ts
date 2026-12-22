import { artifactImpact, artifactItems, emitExplorationStep, explorationReceipt, lightReviewDetail,
  lightReviewPage, previewResult, publicLightReview, runReference } from "./exploration-output.js";
import { filterRuns, isFilterEmpty, parseRunListFilter, runListFilterScope, type RunListRow } from "../context_control/run-query.js";
import type { RunClassification } from "../context_control/labels.js";
import { invalidCliOptions } from "./cli-errors.js";
import { emitSchemaExport, emitSchemaWriting } from "./schema-output.js";
import { tryReviewerResource } from "../acp/reviewer-resources.js";
import { assertSessionTarget, currentCommandState, closeRunCommandStates, openCommandStates, createCommandState, findCommandStates, requireCommandState, updateCommandState, accountRead, releaseCommandTarget, type CommandStateRow } from "../home/command-state-store.js";
import { join } from "node:path";
import { readReportCandidates, saveReportCandidates } from "../home/report-candidates.js";
import { readFile, writeFile } from "node:fs/promises";
import { Option } from "commander";
import { readConfig, type MemsphereConfig } from "../config.js";
import { findRetiredFlowRun, listRetiredFlowRuns, RetiredFlowRunError, retiredFlowRoots } from "../run/retired-flow-run.js";
import { openContextControl } from "../project/context-control.js";
import { locateRun, openRunArchive } from "../project/run-archive.js";
import { decodeArchivePosition, encodeArchivePosition, listArchivedRuns } from "../project/archived-runs.js";
import { decodeListCursor, encodeListCursor, pageLimit } from "../pagination.js";
import { failure, type ContextControl } from "../context_control/service.js";
import { runNotFound } from "../context_control/errors.js";
import { textContent, type Body, type ReportInput } from "../context_control/types.js";
import { downstream, scopedSnapshot } from "../context_control/graph.js";
import { emitReviewNodeList, emitReviewNodeResult } from "./review-node-output.js";
import { registerResultAction, CliOutputError, cliCommand, cliPageBudget, commandFacts, paginateCliItems, previewText } from "./output.js";
import { runOverviewSchema, runPageSchema, runProgressSchema, runSnapshotSource } from "./run-result.js";
import { graphCommand } from "./procedure-graph.js";
import { isGraphRun } from "../context_control/graph-runtime.js";
import { explorationReviewerConfigError, explorationReviewerOptions, explorationRules, freezeExplorationSchema } from "../context_control/exploration-contract.js";
import { ExplorationReviews, explorationReviewHandle, explorationReviewIdentity } from "../context_control/exploration-review.js";
import { explorationReviewView, readArtifactReviewForRunner } from "../context_control/review-repository.js";
import { dispatchArtifactReviewAgents } from "../acp/dispatcher.js";
import { reviewNodeProgress } from "../review-nodes.js";

export type Options = { search?: string; archived?: boolean; candidates?: boolean; checkpoint?: string; position?: string; count?: string; force?: boolean; authorization?: string; sessionStateId?: string; add?: string[]; remove?: string[]; run?: string; name?: string; target?: string; artifact?: string | string[]; artifactFile?: string; file?: string; content?: string; contentType?: string; revisedFrom?: string; tag?: string[]; dependsOn?: string[]; external?: string; review?: string; reviewer?: string; comment?: string[]; commentFile?: string; source?: string; reason?: string; reasonFile?: string; root?: string; for?: string; out?: string; output?: "text" | "json"; change?: string; reviewConfig?: string; step?: string; assignment?: string; writeOptions?: string; revisionSummary?: string; revisionSummaryFile?: string; actor?: string;
  schemaName?: string; asserts?: string[]; suggests?: string[]; clearAsserts?: boolean; clearSuggests?: boolean; clearReviewer?: boolean; progressive?: boolean; node?: string; all?: boolean; commentId?: string; sessionRow?: CommandStateRow; limit?: string; cursor?: string };
export type ContextCommandScope = { config: MemsphereConfig; service: ContextControl };
const requireOption = (value: string | undefined, name: string) => { if (!value?.trim()) throw invalidCliOptions("required", name); return value; };
/** Names of the given options, so an argument error can say which ones conflict. */
const given = (options: Record<string, unknown>) => Object.entries(options).filter(([, value]) => value !== undefined && value !== false && !(Array.isArray(value) && !value.length)).map(([name]) => name);
function strictObject(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure("INVALID_ARGUMENT", "Expected an object");
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw failure("INVALID_ARGUMENT", `Unknown/system field: ${key}`);
  return value as Record<string, unknown>;
}
async function reportInput(o: Options): Promise<ReportInput> {
  if (o.target !== undefined) throw invalidCliOptions("not_allowed", "--target");
  if ([o.file, o.artifact, o.artifactFile].filter(x => x !== undefined).length !== 1) throw invalidCliOptions("exactly_one_required", "--artifact", "--artifact-file", "--file");
  const procedureOnly = given({ "--write-options": o.writeOptions, "--revision-summary": o.revisionSummary, "--revision-summary-file": o.revisionSummaryFile });
  if (procedureOnly.length) throw invalidCliOptions("not_allowed", ...procedureOnly);
  const input = o.file ? strictObject(JSON.parse(await readFile(o.file, "utf8")), ["name", "content", "contentRef", "dependencies", "tags", "revisedFrom", "revisedSummary"]) as ReportInput : { content: textContent(typeof o.artifact === "string" ? o.artifact : await readFile(o.artifactFile!, "utf8"), o.contentType) };
  if (o.file && o.contentType !== undefined) throw invalidCliOptions("mutually_exclusive", "--file", "--content-type");
  for (const [key, value] of Object.entries({ name: o.name, revisedFrom: o.revisedFrom, tags: o.tag?.length ? o.tag : undefined })) {
    if (value === undefined) continue;
    if (Object.hasOwn(input, key)) throw failure("INVALID_ARGUMENT", `Duplicate field: ${key}`);
    Object.assign(input, { [key]: value });
  }
  if (o.dependsOn?.length && input.dependencies !== undefined) throw invalidCliOptions("mutually_exclusive", "dependencies", "--depends-on");
  return { ...input, ...(o.target ? { target: o.target } : {}), ...(o.dependsOn?.length ? { dependsOn: o.dependsOn } : {}) };
}

export async function explorationStepConfiguration(service: ContextControl, config: MemsphereConfig, runId: string, stepId: string) {
  const step = await service.explorationStep(runId, stepId);
  const configuration = step.reviewConfiguration ?? {}, reviewers = explorationReviewerOptions(config);
  const missing: string[] = [];
  let rulesError: string | undefined;
  try {
    const rules = await explorationRules(config, configuration);
    if (!rules.asserts.count && !rules.suggests.count) missing.push("asserts/suggests");
  } catch (error) { rulesError = error instanceof Error ? error.message : String(error); missing.push("asserts/suggests"); }
  if (!reviewers.some(r => r.value === configuration.reviewer)) missing.push("reviewer");
  if (step.status !== "done") missing.push("submitted Artifact");
  return { runId, step, configuration, reviewers, missing, ...(rulesError ? { rulesError } : {}) };
}

export async function configureExplorationStep(service: ContextControl, config: MemsphereConfig, runId: string, stepId: string, options: Options) {
  const conflicting = [[options.asserts, options.clearAsserts, "--asserts", "--clear-asserts"], [options.suggests, options.clearSuggests, "--suggests", "--clear-suggests"], [options.reviewer, options.clearReviewer, "--reviewer", "--clear-reviewer"]] as const;
  for (const [value, clear, setName, clearName] of conflicting) if (value !== undefined && clear) throw invalidCliOptions("mutually_exclusive", setName, clearName);
  if (options.reviewer !== undefined && !explorationReviewerOptions(config).some(r => r.value === options.reviewer)) {
    throw failure("INVALID_REVIEWER", explorationReviewerConfigError(config, options.reviewer) ?? "Select an available reviewer from run step show");
  }
  const rules = options.asserts || options.suggests ? await explorationRules(config, options) : undefined;
  await service.configureExplorationStep(runId, stepId, {
    ...(options.clearAsserts || options.asserts ? { asserts: rules?.asserts.references ?? [] } : {}),
    ...(options.clearSuggests || options.suggests ? { suggests: rules?.suggests.references ?? [] } : {}),
    ...(options.clearReviewer ? { reviewer: null } : options.reviewer !== undefined ? { reviewer: options.reviewer } : {})
  });
  return explorationStepConfiguration(service, config, runId, stepId);
}

const schemaOperations = new Set(["schema-enter", "schema-show", "schema-report", "schema-repeat", "schema-skip", "schema-export"]);

async function inputText(options: Options, required = false) {
  const count = Number(options.artifact !== undefined) + Number(options.artifactFile !== undefined);
  if (count > 1) throw invalidCliOptions("mutually_exclusive", "--artifact", "--artifact-file");
  if (required && count !== 1) throw invalidCliOptions("exactly_one_required", "--artifact", "--artifact-file");
  return options.artifactFile !== undefined ? readFile(options.artifactFile, "utf8") : options.artifact as string | undefined;
}

async function explorationSchema(operation: string, s: ContextControl, config: MemsphereConfig, runId: string, o: Options) {
  const project = config.project!.name;
  if (operation === "schema-enter") {
    if ([o.step, o.revisedFrom, o.schemaName].filter(x => x !== undefined).length !== 1 || !o.schemaName && (o.name !== undefined || o.contentType !== undefined)) {
      throw failure("INVALID_ARGUMENT", "Specify a Schema name with --name and --content-type, --step, or --revised-from");
    }
    const expected = { row: o.sessionRow ?? await currentCommandState() };
    const contract = o.schemaName ? await freezeExplorationSchema(config, requireOption(o.name, "--name"), o.schemaName, requireOption(o.contentType, "--content-type")) : undefined;
    const result = await s.enterExplorationSchema(runId, { stepId: o.step, revisedFrom: o.revisedFrom, name: o.name, contentType: o.contentType, contract });
    try {
      if (result.phase === "submitted") await releaseCommandTarget(expected.row, project, runId, { step: result.stepId });
      else await createCommandState(project, runId, result.stepId, undefined, expected);
    } catch {
      const recovery = result.phase === "submitted" ? `run enter --run ${runId}` : `run enter-schema --run ${runId} --step ${result.stepId}`;
      return { ...result, warnings: [`${result.phase === "submitted" ? "Artifact" : "Draft"} saved. Resume with: memsphere ${recovery}`] };
    }
    return result;
  }
  const step = requireOption(o.step, "--step");
  if (operation === "schema-show") return s.explorationSchemaShow(runId, step);
  if (operation === "schema-export") {
    const { draft, phase } = await s.explorationSchemaShow(runId, step);
    const { bytes } = await s.body(draft);
    const { exportArtifactBytes } = await import("./run.js");
    await exportArtifactBytes(bytes, requireOption(o.file, "--file"), Boolean(o.force), [config.runsRoot, config.archiveRoot, join(config.scopeRoot, "data", "context_control"), join(config.scopeRoot, "data", "context_control_archive")]);
    return { runId, stepId: step, artifactId: draft.id, exported: o.file!, exportPhase: phase };
  }
  await assertSessionTarget(project, runId);
  if (operation === "schema-repeat" && (!/^\d+$/.test(o.count ?? "") || !Number.isSafeInteger(Number(o.count)))) throw failure("INVALID_ARGUMENT", "Repeat count must be a non-negative safe integer");
  return s.writeExplorationSchema(runId, step, operation === "schema-report" ? "report" : operation === "schema-repeat" ? "repeat" : "skip", o.position,
    operation === "schema-report" ? await inputText(o, true) : operation === "schema-repeat" ? Number(o.count) : undefined);
}

/** Return false only when no --run was given; a Run outside the active Store is refused, never passed on. */
/** Graph-only commands: a flow Run gets FLOW_RUN_RETIRED; any other id has no such resource. */
export async function refuseNonGraphRun(runId: string, config?: MemsphereConfig, notGraph: Error = runNotFound(runId)): Promise<never> {
  config ??= await readConfig();
  const retired = await findRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), runId);
  if (retired) throw new RetiredFlowRunError(retired);
  throw notGraph;
}

export async function tryContextCommand(operation: string, options: object, scope?: ContextCommandScope) {
  const o = options as Options;
  const resourceResult = ["artifact-show", "external-show", "review-show", "review-list"].includes(operation) && await tryReviewerResource(operation, o);
  if (resourceResult) return resourceResult;
  const newFlags = [o.target, o.for, o.out, o.root, o.revisedFrom, operation === "schema-export" ? undefined : o.file].some(v => v !== undefined) || !!o.dependsOn?.length || !!o.tag?.length || operation === "artifact-show" && o.artifact !== undefined;
  if (!o.run) { if (newFlags) throw invalidCliOptions("required", "--run"); return false; }
  const config = scope?.config ?? await readConfig();
  const located = scope?.service ? undefined : await locateRun(config.scopeRoot, o.run, Boolean(o.archived));
  const service = scope?.service ?? located?.service;
  const run = located?.run ?? await scope?.service?.findRun(o.run);
  if (o.candidates && (!run || isGraphRun(run))) throw failure("INVALID_ARGUMENT", "Candidate lists require a free exploration Step");
  const graphResult = service && run && isGraphRun(run) && await graphCommand(operation, o, { config, service, run });
  if (graphResult) return graphResult;
  const retired = await findRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), o.run);
  if (run && retired) throw failure("AMBIGUOUS_RUN", "Run ID exists in both storage sources");
  if (retired) throw new RetiredFlowRunError(retired);
  if (!run) throw runNotFound(o.run);
  const stepTarget = schemaOperations.has(operation) || ["step-show", "step-configure", "report"].includes(operation);
  const unsupported = given({ "--step": stepTarget ? undefined : o.step, "--assignment": o.assignment, "--actor": o.actor });
  if (unsupported.length) throw invalidCliOptions("not_allowed", ...unsupported);
  const s = service!;
  const runId = run.id;
  const project = config.project!.name;
  const display = { locale: run.language, project };
  const invoke = (...args: string[]) => cliCommand(["--project", project, "run", ...args, "--run", runId]);
  if (["report", "external-add", "artifact-tag", "outputs-update", "finish", "abandon", "review-create"].includes(operation)) await assertSessionTarget(config.project!.name, runId);
  if (operation === "enter") {
    const expected = { row: await currentCommandState() };
    const identity = o.review ? explorationReviewIdentity(o.review) : undefined;
    if (identity && identity.runId !== runId) throw failure("INVALID_ARGUMENT", "Review does not belong to this Run");
    if (o.review && !identity && !(await s.inspect(runId)).reviews.some(r => !r.exploration && r.id === o.review)) throw failure("INVALID_ARGUMENT", "Review does not belong to this Run");
    const review = identity ? await new ExplorationReviews(s).locate(runId, identity.recordId) : undefined;
    if (review && !review.permissions.runner.permissions.includes("artifact.read")) throw failure("PERMISSION_DENIED", "Runner requires artifact.read");
    const context = await createCommandState(config.project!.name, runId, undefined, o.review, expected);
    if (!context) throw failure("AGENT_SESSION_REQUIRED", "Enable Agent identity to bind this Run");
    return commandFacts(() => runReference.parse({ runId, reviewId: o.review,
      nextAction: cliCommand(o.review ? ["continue", "review", "show"] : ["continue", "--help"])
    }), { ...display, saved: { id: runId, inspect: invoke("show") } });
  }
  if (schemaOperations.has(operation)) {
    const schema = await explorationSchema(operation, s, config, runId, o);
    const command = operation.replace("schema-enter", "enter-schema").replace("schema-skip", "skip")
      .replace("schema-repeat", "repeat").replace("schema-", "schema ");
    if ("phase" in schema) return emitSchemaWriting(`run ${command}`, schema, {
      project: config.project!.name, locale: run.language
    });
    else {
      const { exportPhase, ...receipt } = schema;
      return emitSchemaExport(receipt, { project, phase: exportPhase, locale: run.language });
    }

  } else if (operation === "step-show") {
    if (o.candidates) {
      const step = await s.explorationStep(runId, requireOption(o.step, "--step"));
      const candidates = await readReportCandidates(project, runId, step.id);
      return commandFacts(() => ({ runId, stepId: step.id, candidates }), display);
    }
    return emitExplorationStep("run step show", await explorationStepConfiguration(s, config, runId, requireOption(o.step, "--step")), display);
  } else if (operation === "step-configure") {
    await assertSessionTarget(config.project!.name, runId);
    return emitExplorationStep("run step configure", await configureExplorationStep(s, config, runId, requireOption(o.step, "--step"), o), display);
  } else if (operation === "report" && o.step) {
    const notForSchema = given({ "--name": o.name, "--revised-from": o.revisedFrom, "--file": o.file, "--content-type": o.contentType, "--target": o.target, "--write-options": o.writeOptions, "--revision-summary": o.revisionSummary, "--revision-summary-file": o.revisionSummaryFile, "--tag": o.tag });
    if (notForSchema.length) throw invalidCliOptions("not_allowed", ...notForSchema);
    const previous = o.sessionRow ?? await currentCommandState();
    const { step, artifact } = await s.submitExplorationSchema(runId, o.step, { text: await inputText(o), dependsOn: o.dependsOn });
    const warnings = [];
    try { await releaseCommandTarget(previous, config.project!.name, runId, { step: step.id }); }
    catch { warnings.push(`Artifact saved. Use run enter --run ${runId} to restore the Run context.`); }
    const inspect = invoke("step", "show", "--step", step.id);
    return commandFacts(() => explorationReceipt.parse({
      runId, stepId: step.id, artifactId: artifact.id, artifactStatus: artifact.status, stepStatus: step.status,
      warningCount: warnings.length, nextAction: warnings.length ? invoke("enter") : inspect
    }), { ...display, saved: { id: artifact.id, inspect } });
  } else if (operation === "report") {
    let window: CommandStateRow | undefined;
    try {
      if (o.sessionStateId) window = await requireCommandState(o.sessionStateId);
      else window = await currentCommandState();
      if (window && (window.value.status !== "active" || window.value.groupId !== runId ||
          window.value.parameters.project !== project)) window = undefined;
    } catch { /* Auxiliary window never blocks submission. */ }
    let r: Awaited<ReturnType<typeof s.report>>;
    try { r = await s.report(runId, await reportInput(o)); }
    catch (error) {
      const details = (error as { details?: { artifactId?: string; stepId?: string; recoveryCommand?: string } }).details;
      if (error instanceof Error && details?.artifactId) {
        details.recoveryCommand = `memsphere --project ${config.project!.name} run status --run ${runId}`;
        error.message += `. Artifact ${details.artifactId} (Step ${details.stepId}) was saved. Recover with: ${details.recoveryCommand}. Repeating report creates a new Artifact.`;
      }
      throw error;
    }
    const warnings: string[] = [];
    const inspect = invoke("step", "show", "--step", r.step.id);
    if (window) {
      r.candidates = [...new Set([...Object.keys(window.value.state.reads ?? {}), ...(window.value.state.lastArtifactId ? [`artifact:${window.value.state.lastArtifactId}`] : [])])].filter(key => !r.artifact.dependencies.some(ref => `${ref.kind}:${ref.id}` === key));
      try { await saveReportCandidates(project, runId, r.step.id, window.value.id, r.candidates); }
      catch (error) { throw new CliOutputError({ id: r.artifact.id, inspect }, error); }
      try { if (Object.keys(window.value.state.reads ?? {}).length) await s.productionReads(runId, r.step.id, window.value.state.reads); }
      catch { warnings.push("Artifact saved; auxiliary Step reads were not recorded"); }
      try { await updateCommandState(window, { ...window.value, state: { lastArtifactId: r.artifact.id, reads: {} } }); }
      catch { warnings.push("Artifact saved; auxiliary reading window was not advanced"); }
    }
    if (r.candidates.length) warnings.push("Some previous/read materials are not declared dependencies; review candidates if relevant");
    return commandFacts(() => explorationReceipt.parse({
      runId, artifactId: r.artifact.id, stepId: r.step.id, artifactStatus: r.artifact.status, stepStatus: r.step.status,
      tags: r.artifact.tags, candidates: r.candidates.slice(0, 20), candidateCount: r.candidates.length,
      candidateDetails: window && r.candidates.length > 20 ? invoke("step", "show", "--step", r.step.id, "--candidates") : undefined,
      warningCount: warnings.length, nextAction: inspect
    }), { ...display, saved: { id: r.artifact.id, inspect } });
  } else if (operation === "status" || operation === "show") {
    if (operation === "status") {
      const snapshot = await s.snapshot(runId);
      const open = snapshot.steps.find(step => step.status === "running" || step.status === "awaiting_review");
      const binding = (await currentCommandState().catch(() => undefined))?.value;
      const available = binding?.status === "active" && binding.groupId === runId && binding.parameters.project === project;
      return commandFacts(() => runProgressSchema.parse({
        runId, name: previewText(run.name, 160).text, status: snapshot.run.status,
        completedSteps: snapshot.steps.filter(step => step.status === "done").length,
        stepId: run.status === "running" ? open?.id : undefined, stepStatus: run.status === "running" ? open?.status : undefined, details: cliCommand(["--project", project, "run", "show", "--run", runId]),
        ...(snapshot.run.status === "running" && available ? { nextAction: cliCommand(["continue", "--help"]) } : {})
      }), { locale: run.language, receiptContext: "exploration-run" });
    }
    const inspected = await s.inspect(runId);
    const snapshot = o.root !== undefined ? scopedSnapshot(inspected, [requireOption(o.root, "--root")]) : inspected;
    const steps = snapshot.steps.map(step => ({
      id: step.id, status: step.status, actionId: step.source?.actionId,
      artifactId: step.artifact?.mode === "produce" ? step.artifact.id : undefined
    }));
    const page = paginateCliItems(steps, { limit: o.limit, cursor: o.cursor }, {
      command: "run.show", scope: { project, runId, root: o.root }
    }, "summary");
    return commandFacts(() => runOverviewSchema.parse({
      run: { id: runId, name: previewText(run.name, 160).text, status: run.status, ...runSnapshotSource(run) },
      steps: page.items, stepCount: steps.length,
      outputArtifactIds: snapshot.outputArtifactIds.slice(0, 20), outputArtifactCount: snapshot.outputArtifactIds.length,
      nextCursor: page.nextCursor
    }), { locale: run.language });
  } else if (operation === "artifact-show" || operation === "external-show") {
    const ref = operation === "artifact-show" ? { kind: "artifact" as const, id: requireOption(typeof o.artifact === "string" ? o.artifact : undefined, "--artifact") } : { kind: "external" as const, id: requireOption(o.external, "--external") };
    const body = ref.kind === "artifact" ? await s.readArtifact(runId, ref.id) : await s.readExternal(runId, ref.id);
    if (o.for !== undefined) throw invalidCliOptions("not_allowed", "--for");
    const text = /^(text\/|application\/(?:json|yaml|x-yaml|xml|javascript))/.test(body.contentType);
    const preview = text ? previewText(Buffer.from(body.bytes).toString("utf8"), 200) : undefined;
    if (o.out !== undefined) await writeFile(requireOption(o.out, "--out"), body.bytes, { flag: "wx" });
    await accountRead(project, runId, `${ref.kind}:${ref.id}`).catch(() => undefined);
    return commandFacts(() => previewResult.parse({
      runId, id: ref.id, contentType: body.contentType, out: o.out,
      content: o.out === undefined ? preview?.text : undefined, truncated: o.out === undefined ? preview?.truncated : undefined,
      nextAction: o.out === undefined && (!preview || preview.truncated)
        ? invoke(ref.kind, "show", "--" + ref.kind, ref.id, "--out", "<file>") : undefined
    }), display);
  } else if (operation === "artifact-create") {
    throw failure("INVALID_ARGUMENT", "Prepare the content and report it directly; artifact create is not supported");
  } else if (operation === "artifact-tag") {
    const artifact = await s.tag(runId, requireOption(typeof o.artifact === "string" ? o.artifact : undefined, "--artifact"), o.tag ?? []);
    return commandFacts(() => explorationReceipt.parse({ runId, artifactId: artifact.id, tags: artifact.tags }), { ...display, saved: { id: artifact.id, inspect: invoke("artifact", "show", "--artifact", artifact.id) } });
  } else if (operation === "artifact-impact") {
    const id = requireOption(typeof o.artifact === "string" ? o.artifact : undefined, "--artifact");
    const ids = downstream(await s.snapshot(runId), id);
    const page = paginateCliItems(ids, o, { command: "run artifact impact", scope: { project, runId }, filters: { id } }, "summary");
    return commandFacts(() => artifactImpact.parse({ runId, artifactIds: page.items, nextCursor: page.nextCursor }), display);
  }
  else if (operation === "external-add") {
    if (o.change !== undefined || o.checkpoint !== undefined) {
      if (!o.change || !o.checkpoint) throw invalidCliOptions("required", !o.change ? "--change" : "--checkpoint");
      const withChange = given({ "--file": o.file, "--source": o.source, "--content": o.content, "--content-type": o.contentType });
      if (withChange.length) throw invalidCliOptions("mutually_exclusive", "--change", ...withChange);
      const { captureMemoryChange } = await import("./memory-change-show.js");
      const captured = await captureMemoryChange(o.change, o.checkpoint);
      const external = await s.addExternal(runId, `memsphere:changeset:${o.change}@${o.checkpoint}`, { content: textContent(JSON.stringify(captured), "application/json") });
      return commandFacts(() => explorationReceipt.parse({
        runId, externalId: external.id, source: external.source, checkpointDigest: o.checkpoint
      }), { ...display, saved: { id: external.id, inspect: invoke("external", "show", "--external", external.id) } });
    }
    const withFile = given({ "--source": o.source, "--content": o.content, "--content-type": o.contentType });
    if (o.file && withFile.length) throw invalidCliOptions("mutually_exclusive", "--file", ...withFile);
    const input = o.file ? strictObject(JSON.parse(await readFile(o.file, "utf8")), ["source", "content", "contentRef"]) : { source: o.source, content: textContent(requireOption(o.content, "--content"), o.contentType) };
    const external = await s.addExternal(runId, requireOption(input.source as string, "--source"), input as Body);
    return commandFacts(() => explorationReceipt.parse({
      runId, externalId: external.id, source: previewText(external.source, 256).text
    }), { ...display, saved: { id: external.id, inspect: invoke("external", "show", "--external", external.id) } });
  } else if (operation === "review-create") {
    if (o.commentFile && o.comment?.length) throw invalidCliOptions("mutually_exclusive", "--comment", "--comment-file");
    const comments = o.commentFile ? [await readFile(o.commentFile, "utf8")] : o.comment ?? [];
    if (o.reviewer !== "human" && o.reviewer !== "agent") throw invalidCliOptions("invalid_value", "--reviewer");
    const review = await s.review(runId, requireOption(typeof o.artifact === "string" ? o.artifact : undefined, "--artifact"), o.reviewer, comments);
    const details = invoke("review", "show", "--review", review.id);
    const { comments: savedComments, ...receipt } = publicLightReview(review);
    return commandFacts(() => ({ runId, ...receipt, commentIds: savedComments.map(item => item.commentId), details }),
      { ...display, saved: { id: review.id, inspect: details } });
  } else if (operation === "outputs-list" || operation === "outputs-update") {
    if (operation === "outputs-update") await s.updateOutputs(runId, o.add ?? [], o.remove ?? []);
    const snapshot = await s.snapshot(runId);
    const page = paginateCliItems(snapshot.outputArtifactIds, o, { command: "run outputs list", scope: { project, runId } }, "summary");
    return commandFacts(() => artifactItems.parse({
      runId, nextCursor: page.nextCursor, items: page.items.map(id => {
        const artifact = snapshot.artifacts.find(a => a.id === id)!;
        return { id, name: previewText(artifact.name, 160).text, status: artifact.status };
      })
    }), { ...display, saved: operation === "outputs-update" ? { id: runId, inspect: invoke("show") } : undefined });
  } else if (operation === "review-start") {
    const expected = { row: o.sessionRow ?? await currentCommandState() };
    await assertSessionTarget(config.project!.name, runId);
    const repository = new ExplorationReviews(s);
    const review = await repository.start(config, runId, requireOption(typeof o.artifact === "string" ? o.artifact : undefined, "--artifact"));
    const view = await explorationReviewView(repository, runId, review);
    const warnings: ("REVIEW_SESSION_NOT_BOUND" | "REVIEW_DISPATCH_PENDING")[] = [];
    try { await createCommandState(config.project!.name, runId, undefined, view.reviewId, expected); }
    catch { warnings.push("REVIEW_SESSION_NOT_BOUND"); }
    if (review.attempts) {
      try {
        const { run } = await readArtifactReviewForRunner({ runsRoot: config.runsRoot, reviewId: view.reviewId });
        await dispatchArtifactReviewAgents({ config, run });
      } catch { warnings.push("REVIEW_DISPATCH_PENDING"); }
    }
    return emitReviewNodeResult("start", view, { ...display, warnings });
  } else if (operation === "review-list" || operation === "review-show") {
    const repository = new ExplorationReviews(s);
    if (operation === "review-list") {
      const artifact = requireOption(typeof o.artifact === "string" ? o.artifact : undefined, "--artifact");
      if (o.progressive) {
        const items = (await repository.list(runId, artifact)).map(review => {
          const status = run.status !== "running" && review.status !== "submitted" ? "cancelled" : review.status;
          return {
            reviewId: explorationReviewHandle(runId, review.id), roundId: review.roundId,
            artifactId: review.artifactId, stepId: review.exploration!.stepId, createdAt: review.createdAt,
            reviewer: review.exploration!.configuration.reviewer, status, progress: reviewNodeProgress(review, status)
          };
        });
        return emitReviewNodeList(runId, artifact, items, { ...display, limit: o.limit, cursor: o.cursor });
      }
      else {
        const reviews = (await s.inspect(runId)).reviews.filter(r => !r.exploration && r.artifactId === artifact).map(review => ({
          reviewId: review.id, artifactId: review.artifactId, status: review.status, source: review.reviewer.source,
          commentCount: review.comments.length,
          details: cliCommand(["--project", project, "run", "review", "show", "--run", runId, "--review", review.id])
        }));
        const page = paginateCliItems(reviews, o, { command: "run review list", scope: { project, runId }, filters: { artifact } }, "summary");
        return commandFacts(() => lightReviewPage.parse({ runId, items: page.items, nextCursor: page.nextCursor }), display);
      }
    } else {
      const review = requireOption(o.review, "--review"), identity = explorationReviewIdentity(review);
      if (identity) {
        if (identity.runId !== runId) throw failure("INVALID_ARGUMENT", "Review does not belong to this Run");
        if (o.node && o.all) throw invalidCliOptions("mutually_exclusive", "--node", "--all");
        const { row, permissions } = await repository.locate(runId, identity.recordId);
        if (!permissions.runner.permissions.includes("artifact.read")) throw failure("PERMISSION_DENIED", "Runner requires artifact.read");
        const result = await explorationReviewView(repository, runId, row.value, { nodeId: o.node, all: o.all });
        return emitReviewNodeResult("show", result, display);
      } else {
        if (o.node || o.all) throw invalidCliOptions("not_allowed", ...given({ "--node": o.node, "--all": o.all }));
        const light = (await s.inspect(runId)).reviews.find(r => !r.exploration && r.id === review);
        if (!light) throw failure("NOT_FOUND", "Review not found");
        return commandFacts(() => lightReviewDetail.parse({ runId, ...publicLightReview(light) }), display);
      }
    }
  } else if (operation === "finish") {
    if (!isGraphRun(run) && !o.authorization?.trim()) {
      throw Object.assign(failure("HUMAN_CONFIRMATION_REQUIRED", "Finishing free exploration requires explicit Human confirmation"), {
        details: { runId, artifactIds: Array.isArray(o.artifact) ? o.artifact : o.artifact ? [o.artifact] : [] }
      });
    }
    const finished = await s.finish(runId, Array.isArray(o.artifact) ? o.artifact : o.artifact ? [o.artifact] : undefined);
    const warnings = await closeRunCommandStates(project, runId, config.homeRoot);
    return commandFacts(() => runProgressSchema.parse({
      runId, name: previewText(finished.name, 160).text, status: finished.status, warningCount: warnings.length
    }), { ...display, saved: { id: runId, inspect: invoke("show") } });
  } else if (operation === "abandon") {
    if (o.reason !== undefined && o.reasonFile) throw invalidCliOptions("mutually_exclusive", "--reason", "--reason-file");
    const abandoned = await s.abandon(runId, o.reasonFile ? await readFile(o.reasonFile, "utf8") : o.reason);
    const warnings = await closeRunCommandStates(project, runId, config.homeRoot);
    return commandFacts(() => runProgressSchema.parse({
      runId, name: previewText(abandoned.name, 160).text, status: abandoned.status, warningCount: warnings.length
    }), { ...display, saved: { id: runId, inspect: invoke("show") } });
  } else throw failure("INVALID_ARGUMENT", `Unknown context control operation: ${operation}`);

}

export async function contextOnlyCommand(operation: string, options: object, scope?: ContextCommandScope) {
  const result = await tryContextCommand(operation, options, scope);
  if (!result) {
    const runId = (options as { run?: unknown }).run;
    throw typeof runId === "string" ? runNotFound(runId) : failure("NOT_FOUND", "Free exploration Run not found");
  }
  return result;
}
export async function startExploration(options: object) {
  const o = options as Options;
  if (o.change || o.reviewConfig) throw invalidCliOptions("not_allowed", ...given({ "--change": o.change, "--review-config": o.reviewConfig }));
  const config = await readConfig(); await openCommandStates(true);
  const s = (await openContextControl(config.scopeRoot, true))!;
  const run = await s.start(requireOption(o.name, "--name"), config.language, (options as { classification?: RunClassification }).classification);
  const inspect = cliCommand(["--project", config.project!.name, "run", "show", "--run", run.id]);
  try {
    const context = await createCommandState(config.project!.name, run.id);
    return commandFacts(() => runProgressSchema.parse({
      runId: run.id, name: previewText(run.name, 160).text, status: run.status,
      nextAction: context ? cliCommand(["continue", "--help"]) : inspect
    }), { receiptContext: "exploration-run", locale: run.language, saved: { id: run.id, inspect } });
  } catch (error) {
    if (error instanceof CliOutputError) throw error;
    throw new CliOutputError({ id: run.id, inspect }, error);
  }
}

export function registerExplorationCommands(run: import("commander").Command) {
  const find = (parent: import("commander").Command, name: string) => parent.commands.find(c => c.name() === name)!;
  const output = (c: import("commander").Command) => { if (!c.options.some(o => o.long === "--output")) c.addOption(new Option("--output <format>", "text or json").choices(["text", "json"]).default("text")); return c; };
  const repeated = (value: string, previous: string[] = []) => [...previous, value];
  const scoped = (c: import("commander").Command) => output(c.requiredOption("--run <id>"));
  registerResultAction(scoped(find(run, "step").command("configure").description("Configure a free exploration Step's review rules and reviewer."))
    .requiredOption("--step <id>").option("--asserts <reference>", "Replace the required Statement references; repeat for multiple", repeated)
    .option("--suggests <reference>", "Replace the advisory Statement references; repeat for multiple", repeated).option("--reviewer <value>", "runner or project:ID")
    .option("--clear-asserts").option("--clear-suggests").option("--clear-reviewer"), o => contextOnlyCommand("step-configure", o));
  output(find(run, "start"));
  registerResultAction(scoped(run.command("enter").description("Bind this Agent session to an existing free exploration Run or Review.")).option("--review <id>"), o => contextOnlyCommand("enter", o));
  output(find(run, "report"))
    .option("--name <name>", "free exploration Artifact name")
    .option("--file <path>", "structured Artifact report; graph accepts content/contentRef and supplemental dependencies; exclusive with --artifact/--artifact-file")
    .option("--content-type <mime>", "free exploration text content type")
    .option("--revised-from <id>", "free exploration Artifact ID being revised")
    .option("--depends-on <selector>", "artifact:ID, external:ID or tag:NAME", repeated)
    .option("--tag <tag>", "Run-scoped Artifact tag", repeated);
  output(find(run, "status")).option("--limit <n>", "maximum Runs in the list").option("--cursor <token>");
  output(find(run, "abandon"));
  find(run, "show").option("--root <id>").option("--limit <n>", "maximum Steps in the overview").option("--cursor <token>");
  const artifact = find(run, "artifact");
  find(artifact, "show").option("--artifact <id>").option("--out <path>", "Exclusive body output file");
  registerResultAction(scoped(artifact.command("tag").description("Add tags to a free exploration Artifact.").requiredOption("--artifact <id>").option("--tag <tag>", "Tag", repeated)), o => contextOnlyCommand("artifact-tag", o));
  registerResultAction(scoped(artifact.command("impact").description("Show free exploration Artifact dependents and output impact.").requiredOption("--artifact <id>"))
    .option("--limit <n>", "maximum Artifacts per page").option("--cursor <token>"), o => contextOnlyCommand("artifact-impact", o));
  const outputs = run.command("outputs").description("Inspect or adjust free exploration output roots.");
  registerResultAction(scoped(outputs.command("list").description("List current free exploration output roots.")).option("--limit <n>").option("--cursor <token>"), o => contextOnlyCommand("outputs-list", o));
  registerResultAction(scoped(outputs.command("update").description("Add or remove free exploration output roots.").option("--add <id>", "Add an output", repeated).option("--remove <id>", "Remove an output", repeated)), o => contextOnlyCommand("outputs-update", o));
  const external = run.command("external").description("Record or read fixed Run source material.");
  registerResultAction(scoped(external.command("add").description("Add source material; use --source/--content or structured --file.").option("--source <text>").option("--content <text>").option("--content-type <mime>").option("--file <path>").option("--change <id>", "Capture a validated ChangeSet as fixed External evidence").option("--checkpoint <digest>")), o => contextOnlyCommand("external-add", o));
  registerResultAction(scoped(external.command("show").description("Preview an External; --out writes its complete original content.").requiredOption("--external <id>").option("--out <path>", "Write original content to a new file")), o => contextOnlyCommand("external-show", o));
  const review = find(run, "review");
  registerResultAction(scoped(review.command("start").description("Start a progressive Review of a submitted free exploration Artifact.").requiredOption("--artifact <id>")), o => contextOnlyCommand("review-start", o));
  registerResultAction(scoped(review.command("create").description("Record light feedback on a free exploration Artifact; no formal gate.").requiredOption("--artifact <id>").requiredOption("--reviewer <source>", "human or agent")
    .option("--comment <text>", "Comment, repeatable", repeated).option("--comment-file <path>")), o => contextOnlyCommand("review-create", o));
  registerResultAction(scoped(review.command("list").description("List an Artifact's Review history, or the node tree and progress of a node-by-node review.").requiredOption("--artifact <id>").option("--progressive"))
    .option("--limit <n>").option("--cursor <token>"), o => contextOnlyCommand("review-list", o));
  registerResultAction(scoped(review.command("show").description("Show a Review, or in a node-by-node review the current node, one node (--node) or all saved results (--all).").requiredOption("--review <id>")), o => contextOnlyCommand("review-show", o));
  registerResultAction(scoped(run.command("finish").description("Finish a graph Procedure, or finish free exploration after Human confirmation.").option("--artifact <id>", "Final Artifact, repeatable", repeated)
    .option("--authorization <text>", "State the Human's explicit confirmation for free exploration")), o => contextOnlyCommand("finish", o));
}

/** Archived Runs are listed page by page: nothing beyond the page is read, so there is no total. */
async function archivedRunList(o: Options, config: Awaited<ReturnType<typeof readConfig>>) {
  const filter = parseRunListFilter({ tags: o.tag, search: o.search, archived: true });
  const limit = pageLimit(o.limit, cliPageBudget("summary"));
  const scope = { command: "run.status", scope: { project: config.project?.name ?? null }, filters: runListFilterScope(filter) };
  const after = decodeArchivePosition(decodeListCursor(o.cursor, scope));
  const page = await listArchivedRuns(config, await openRunArchive(config.scopeRoot), filter, limit, after);
  return commandFacts(() => runPageSchema.parse({
    runs: page.rows.map(run => ({ runId: run.id, name: previewText(run.name, 110).text, status: run.status, ...(run.retiredFlow ? { retiredFlow: true as const } : {}) })),
    nextCursor: page.next && encodeListCursor(scope, encodeArchivePosition(page.next)), searchScope: page.searchScope,
    ...(page.unmigrated ? { nextAction: cliCommand(["--project", config.project!.name, "archive", "migrate"]) } : {})
  }), { locale: config.language });
}

export async function contextRunList(options: object) {
  const o = options as Options; const config = await readConfig();
  if (o.archived) return archivedRunList(o, config);
  const service = await openContextControl(config.scopeRoot);
  const [retired, current] = await Promise.all([listRetiredFlowRuns(retiredFlowRoots(config.runsRoot, config.archiveRoot)), service?.listRunEntries() ?? []]);
  if (current.some(entry => retired.some(old => old.id === entry.id))) throw failure("AMBIGUOUS_RUN", "Run ID exists in both storage sources");
  const filter = parseRunListFilter({ tags: o.tag, search: o.search, archived: undefined });
  // Retired flow Runs are listed as needing migration.
  const flowRows: RunListRow[] = retired.filter(run => run.state !== "archived").map(run => ({
    id: run.id, name: run.name ?? run.id, status: run.status ?? "unknown", createdAt: run.createdAt ?? "", retiredFlow: true
  }));
  const rows: RunListRow[] = [...flowRows, ...current.filter(e => !e.run?.archived).map(e =>
    e.run ?? { id: e.id, name: e.id, status: "unavailable", createdAt: "" }
  )].map(run => ({ ...run, name: run.name ?? run.id }));
  const filtered = filterRuns(rows, filter).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  const page = paginateCliItems(filtered.map(run => ({
    runId: run.id, name: previewText(run.name, 110).text, status: run.status, ...(run.retiredFlow ? { retiredFlow: true as const } : {})
  })), { limit: o.limit, cursor: o.cursor }, { command: "run.status", scope: { project: config.project?.name ?? null }, filters: runListFilterScope(filter) }, "summary");
  // The total adds information only for a filtered or paginated list (every page of it, including the last); an unfiltered single page already shows every Run.
  const total = page.nextCursor || o.cursor || !isFilterEmpty(filter) ? { total: filtered.length } : {};
  return commandFacts(() => runPageSchema.parse({ runs: page.items, ...total, nextCursor: page.nextCursor }), { locale: config.language });

}
