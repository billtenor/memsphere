import type { GraphBusinessStores } from "./business-artifact.js";
import { applyPurposeBackfill, type RunClassification } from "./purpose.js";
import { automaticOutputs, deriveOutputs, outputOverrides } from "./outputs.js";
import { createHash, randomUUID } from "node:crypto";
import type { Context } from "../data/api/context.js";
import type { ValueStore, StoredValue } from "../data/api/value-store.js";
import type { Entity } from "./model-assets.js";
import type { Artifact, Body, External, NewReviewComment, Ref, ReportInput, Review, Run, Snapshot, Step, StepReviewConfiguration } from "./types.js";
import { failure, runNotFound } from "./errors.js";
import { effectiveStep } from "./graph-rewind.js";
import { GraphRuntime, isGraphRun } from "./graph-runtime.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../memory/schema-model.js";
import { assembleSchemaDraft, checkWritingPosition, repeatSchemaItem, reportSchemaItem, skipSchemaItem, startSchemaWriting, writingPosition } from "./schema-writing.js";
import { decodeGraphContent, validateGraphBody, validateGraphSpec } from "./graph-content.js";
import type { FrozenSchemaContract } from "./schema-contract.js";
export { failure } from "./errors.js";

export type Stores = Record<Entity, ValueStore>;
export type ContentReader = (ref: { storeId: string; dataId: string }, context: Context) => Promise<{ bytes: Uint8Array; contentType: string }>;
import { systemContextRuntime, type ContextRuntime } from "./runtime.js";
const id = (kind: string) => `${kind}-${randomUUID()}`;
const nonblank = (s: string | undefined, label: string): string => { if (typeof s !== "string" || !s.trim()) throw failure("INVALID_ARGUMENT", `${label} must be nonblank`); return s; };
const tags = (input: string[] = []) => [...new Set(["default", ...input.map(v => nonblank(v, "tag"))])];
const refKey = (ref: Ref) => `${ref.kind}:${ref.id}`;
const uniqueRefs = (refs: Ref[]) => [...new Map(refs.map(r => [refKey(r), r])).values()];

/** Domain writes and recovery use each ValueStore record's uniqueness and CAS. */
export class ContextControl {
  /** Read accounting is best-effort; it gives up after this budget instead of delaying the read. */
  readAccountingBudgetMs = 1000;
  constructor(readonly stores: Stores, private readonly contentReader: ContentReader, readonly runtime: ContextRuntime = systemContextRuntime, private readonly business?: GraphBusinessStores) {}
  /** Graph operations share the same model Stores. */
  async withGraph<T>(action: (runtime: GraphRuntime) => Promise<T>): Promise<T> {
    return action(new GraphRuntime(this.stores, this.contentReader, this.runtime, this.business));
  }
  private key(entity: Entity, runId: string, entityId: string) { return entity === "run" ? entityId : `${runId}/${entityId}`; }
  private async record<T>(entity: Entity, runId: string, entityId: string, context: Context = {}): Promise<(StoredValue & { value: T }) | undefined> {
    const row = await this.stores[entity].get(context, this.key(entity, runId, entityId));
    if (row && (row.value as { id: string }).id !== entityId) throw failure("INVALID_STATE", `Stored identity mismatch: ${entityId}`);
    return row as (StoredValue & { value: T }) | undefined;
  }
  private async require<T>(entity: Entity, runId: string, entityId: string, context: Context = {}) {
    const row = await this.record<T>(entity, runId, entityId, context);
    if (!row) throw entity === "run" ? runNotFound(entityId) : failure("NOT_FOUND", `${entity} not found: ${entityId}`);
    if (entity === "run" && (row.value as Run).status === "running" && (row.value as Run).archived) throw failure("INVALID_STATE", "Running Run cannot be archived");
    if ((row.value as { id: string }).id !== entityId) throw failure("INVALID_STATE", `Stored identity mismatch: ${entityId}`);
    return row;
  }
  private create<T extends { id: string }>(entity: Entity, runId: string, value: T, context: Context = {}) {
    return this.stores[entity].create(context, this.key(entity, runId, value.id), value);
  }
  private update<T extends { id: string }>(entity: Entity, runId: string, row: StoredValue, value: T, context: Context = {}) {
    if (row.revision === undefined) throw failure("UNSUPPORTED_CAPABILITY", "Context control requires revision CAS");
    return this.stores[entity].update(context, this.key(entity, runId, value.id), value, { expectedRevision: row.revision });
  }
  private async list<T>(entity: Entity, runId?: string): Promise<T[]> {
    const values: T[] = []; let cursor: string | undefined;
    do {
      const page = await this.stores[entity].list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        if (runId && !item.id.startsWith(`${runId}/`)) continue;
        const row = await this.stores[entity].get({}, item.id);
        if (row) {
          const value = row.value as { id: string; runId?: string };
          if (this.key(entity, runId ?? value.id, value.id) !== item.id || value.runId !== undefined && runId !== undefined && value.runId !== runId) throw failure("INVALID_STATE", `Stored identity/Run mismatch: ${item.id}`);
          values.push(row.value as T);
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
    return values;
  }
  /** View identity reads never recover an unfinished operation. */
  async findViewRun(runId: string): Promise<Run | undefined> {
    const row = await this.record<Run>("run", runId, runId);
    if (row?.value.status === "running" && row.value.archived) throw failure("INVALID_STATE", "Running Run cannot be archived");
    return row?.value;
  }
  async findRun(runId: string): Promise<Run | undefined> {
    const row = await this.record<Run>("run", runId, runId);
    if (row?.value.status === "running" && row.value.archived) throw failure("INVALID_STATE", "Running Run cannot be archived");
    return row?.value;
  }
  async listRuns(): Promise<Run[]> {
    const result: Run[] = [];
    for (const row of await this.list<Run>("run")) { const run = await this.findRun(row.id); if (run) result.push(run); }
    return result;
  }
  async listRunEntries(): Promise<Array<{ id: string; run?: Run; error?: string }>> {
    const entries: Array<{ id: string; run?: Run; error?: string }> = []; let cursor: string | undefined;
    do {
      const page = await this.stores.run.list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        try {
          const row = await this.record<Run>("run", item.id, item.id);
          if (!row) throw failure("NOT_FOUND", "Run disappeared while listing");
          entries.push({ id: item.id, run: row.value });
        } catch (error) { entries.push({ id: item.id, error: error instanceof Error ? error.message : String(error) }); }
      }
      cursor = page.nextCursor;
    } while (cursor);
    return entries;
  }
  async start(name: string, language: Run["language"] = "zh-CN", classification: RunClassification = {}) {
    const run: Run = { id: id("run"), name: nonblank(name, "name"), status: "running", language, createdAt: this.runtime.now(), ...structuredClone(classification) };
    await this.create("run", run.id, run); return run;
  }
  private async running(runId: string, context: Context = {}) {
    const row = await this.require<Run>("run", runId, runId, context);
    if (row.value.status !== "running" || row.value.archived) throw failure("RUN_FINISHED", `Run is ${row.value.status}`);
    return row;
  }
  /** Read only what the current View surface needs; never recover or load reviews. */
  async viewProjection(runId:string, surface:"overview"|"artifacts"|"action", actionId?:string):Promise<Snapshot|undefined> {
    const run=(await this.require<Run>("run",runId,runId)).value;
    if(!isGraphRun(run))return undefined;
    const stepIds=[...new Set(run.frames?.find(f=>f.type==="graph")?.graphFrame.triggers.flatMap(t=>t.stepId?[t.stepId]:[])??[])];
    const all=(await Promise.all(stepIds.map(id=>this.record<Step>("step",runId,id)))).flatMap(row=>row?[row.value]:[]);
    const selected=surface==="action"?all.filter(s=>s.source?.actionId===actionId):all;
    let artifacts:Artifact[]=[];
    let externals: External[] = [];
    const selectedRevisions = new Map<string, string | undefined>();
    if(surface!=="overview"){
      const ids=new Set<string>();
      const externalIds = new Set<string>();
      for(const step of selected){if(step.writing)ids.add(step.writing.draftId);if(step.artifact?.mode==="produce")ids.add(step.artifact.id);if(surface==="action")for(const round of step.reviewRounds??[])ids.add(round.artifactId);for(const ref of Object.values(step.inputs??{}).flat())(ref.kind === "external" ? externalIds : ids).add(ref.id);if(step.artifact?.mode==="collect")for(const id of Object.values(step.artifact.items).flat())ids.add(id);}
      const rows = (await Promise.all([...ids].map(id=>this.record<Artifact>("artifact",runId,id)))).filter((row): row is NonNullable<typeof row> => Boolean(row));
      artifacts = rows.map(row => { selectedRevisions.set(row.value.id, row.revision); return row.value; });
      for (const artifact of artifacts) {
        for (const dependency of artifact.dependencies) if (dependency.kind === "external") externalIds.add(dependency.id);
      }
      externals = (await Promise.all([...externalIds].map(id => this.record<External>("external", runId, id)))).flatMap(row => {
        if (!row) return [];
        const { id, runId, source, capturedAt } = row.value;
        return [{ id, runId, source, capturedAt }];
      });
    }
    // A draft changes independently from its Step. Expose only its revision in
    // the overview so visible dialogs can invalidate their lazy content cache.
    const draftRevisions = new Map(await Promise.all(all.filter(s => s.writing).map(async s => [s.id, selectedRevisions.has(s.writing!.draftId) ? selectedRevisions.get(s.writing!.draftId) : (await this.record<Artifact>("artifact", runId, s.writing!.draftId))?.revision] as const)));
    // Bodies are obtained only from the artifact content endpoint.
    artifacts=artifacts.map(({content,contentRef,writing,...a})=>{if(writing)Object.assign(a,{writingProgress:{index:writing.index,items:writing.items.map(item=>({id:item.id,path:item.schemaContext?.path})),skipped:writing.skipped,submitting:Boolean(writing.submission),validation:all.find(s=>s.id===a.stepId)?.validation?.artifactId===a.id&&all.find(s=>s.id===a.stepId)?.validation?.draftRevision===draftRevisions.get(a.stepId)?all.find(s=>s.id===a.stepId)?.validation:undefined}});if(a.revisedFrom&&!artifacts.some(other=>other.id===a.revisedFrom))delete a.revisedFrom;return a;});
    const steps=all.map(s=>({id:s.id,runId:s.runId,createdAt:s.createdAt,status:s.status,source:s.source,writing:s.writing ? {...s.writing,revision:draftRevisions.get(s.id),validation:s.validation} : undefined,startedAt:s.startedAt,endedAt:s.endedAt,artifact:s.artifact,
      ...(surface!=="overview"&&selected.some(x=>x.id===s.id)?{artifact:s.artifact,inputs:s.inputs,reviewRounds:s.reviewRounds}: {})}));
    return {run,steps,artifacts,externals,reviews:[],completeIds:all.filter(s=>s.status==="done"&&s.artifact?.mode==="produce").map(s=>(s.artifact as {id:string}).id),outputArtifactIds:[]};
  }
  async snapshot(runId: string): Promise<Snapshot> {
    const run = await this.require<Run>("run", runId, runId);
    if (isGraphRun(run.value)) return this.withGraph(graph => graph.snapshot(runId));
    if (run.value.status === "running") await this.recover(runId);
    return this.snapshotValue(runId);
  }
  async inspect(runId: string): Promise<Snapshot> { return this.snapshotValue(runId); }
  private async snapshotValue(runId: string): Promise<Snapshot> {
    const run = (await this.require<Run>("run", runId, runId)).value;
    if (isGraphRun(run)) return this.withGraph(graph => graph.snapshot(runId));
    const [steps, artifacts, externals, reviews] = await Promise.all([
      this.list<Step>("step", runId), this.list<Artifact>("artifact", runId), this.list<External>("external", runId), this.list<Review>("review", runId)
    ]);
    for (const step of steps) if (step.runId !== runId) throw failure("INVALID_STATE", `Step belongs to another Run: ${step.id}`);
    for (const e of externals) if (e.runId !== runId) throw failure("INVALID_STATE", `External belongs to another Run: ${e.id}`);
    const completeIds = artifacts.filter(a => a.status === "submitted" && steps.some(s => s.id === a.stepId && s.status === "done" && s.artifact?.mode === "produce" && s.artifact.id === a.id)).map(a => a.id);
    const selected = deriveOutputs(run, artifacts, completeIds);
    if (selected.some(id => !completeIds.includes(id))) throw failure("INCOMPLETE_ARTIFACT", "Output override references an incomplete or unknown Artifact");
    const draftRows = await Promise.all(artifacts.filter(a => a.writing).map(a => this.record<Artifact>("artifact", runId, a.id)));
    const artifactRevisions = Object.fromEntries(draftRows.flatMap(row => row?.revision ? [[row.value.id, row.revision]] : []));
    return { run, steps, artifacts, externals, reviews, artifactRevisions, completeIds, outputArtifactIds: selected };
  }
  private async complete(runId: string, artifactId: string): Promise<Artifact> {
    const a = (await this.require<Artifact>("artifact", runId, artifactId)).value;
    const step = (await this.require<Step>("step", runId, a.stepId)).value;
    if (a.status !== "submitted" || step.runId !== runId || step.status !== "done" || step.artifact?.mode !== "produce" || step.artifact.id !== a.id) throw failure("INCOMPLETE_ARTIFACT", `Artifact not completely submitted: ${artifactId}`);
    return a;
  }
  async body(body: Body, context: Context = {}) {
    if (!!body.content === !!body.contentRef) throw failure("INVALID_ARGUMENT", "Exactly one of content/contentRef is required");
    if (body.content) {
      const c = body.content;
      if (!c.model || typeof c.model.definedBy !== "string" || typeof c.model.definition !== "string" || typeof c.payload?.content !== "string" || !c.payload.contentType) throw failure("INVALID_ARGUMENT", "Invalid model/payload content");
      return { bytes: Buffer.from(c.payload.content), contentType: c.payload.contentType };
    }
    const ref = body.contentRef!;
    if (!/^[a-f0-9]{64}$/.test(ref.sha256)) throw failure("INVALID_ARGUMENT", "contentRef.sha256 must be lowercase SHA-256");
    const result = await this.contentReader(ref, context);
    if (createHash("sha256").update(result.bytes).digest("hex") !== ref.sha256) throw failure("CONTENT_CHANGED", "contentRef SHA-256 mismatch");
    return result;
  }
  private async validateRefs(runId: string, refs: Ref[], self?: string) {
    const seen = new Set<string>(); const visiting = new Set<string>();
    const visit = async (ref: Ref): Promise<void> => {
      if (ref.kind !== "artifact" && ref.kind !== "external") throw failure("INVALID_ARGUMENT", "Invalid dependency kind");
      nonblank(ref.id, "dependency id");
      const key = refKey(ref);
      if (ref.kind === "artifact" && ref.id === self || visiting.has(key)) throw failure("DEPENDENCY_CYCLE", "Cyclic or self dependency");
      if (seen.has(key)) return;
      visiting.add(key);
      if (ref.kind === "artifact") { const a = await this.complete(runId, ref.id); await this.body(a); for (const child of a.dependencies) await visit(child); }
      else { const e = (await this.require<External>("external", runId, ref.id)).value; if (e.runId !== runId) throw failure("INVALID_STATE", "External Run mismatch"); await this.body(e); }
      visiting.delete(key); seen.add(key);
    };
    for (const ref of refs) await visit(ref);
  }
  /** Recover one durable Artifact using its original Step identity and record CAS. */
  private async redoArtifact(runId: string, a: Artifact) {
    try {
      let step = await this.record<Step>("step", runId, a.stepId);
      if (step && (step.value.runId !== runId || step.value.artifact?.mode !== "produce" || step.value.artifact.id !== a.id)) throw failure("INVALID_STATE", `Conflicting Step for ${a.id}`);
      if (step?.value.status === "done") {
        if (a.status !== "submitted") throw failure("INVALID_STATE", `Completed Step references a draft: ${a.id}`);
        return;
      }
      if (a.status === "submitted") { await this.body(a); await this.validateRefs(runId, a.dependencies, a.id); }
      if (!step) {
        const value: Step = { id: a.stepId, runId, createdAt: this.runtime.now(), status: "running", artifact: { mode: "produce", id: a.id },
          ...(a.initialStepReviewConfiguration ? { reviewConfiguration: a.initialStepReviewConfiguration } : {}),
          ...(a.schemaContract ? { writing: { draftId: a.id, ...(a.revisedFrom ? { baseSubmittedArtifactId: a.revisedFrom } : {}) } } : {}) };
        await this.create("step", runId, value);
        step = await this.require<Step>("step", runId, a.stepId);
      }
      if (a.status === "submitted" && step.value.status !== "done") {
        await this.update("step", runId, step, { ...step.value, status: "done", endedAt: this.runtime.now() });
      }
    } catch (error) { throw Object.assign(error as object, { details: { runId, artifactId: a.id, stepId: a.stepId } }); }
  }
  /** Full-Run recovery; report completes only its own Artifact. */
  private async redo(runId: string) {
    if (isGraphRun((await this.require<Run>("run", runId, runId)).value)) return;
    for (const artifact of await this.list<Artifact>("artifact", runId)) await this.redoArtifact(runId, artifact);
  }
  private async recover(runId: string) {
    try { await this.redo(runId); }
    catch (cause) {
      const details = { runId, ...(cause as { details?: object }).details };
      throw Object.assign(failure("RECOVERY_REQUIRED", `Run recovery failed; retry run status --run ${runId} after correcting the storage error`), { cause, details });
    }
  }
  async outputs(runId: string) {
    return (await this.snapshot(runId)).outputArtifactIds;
  }
  async updateOutputs(runId: string, add: string[], remove: string[]) {
    if (!add.length && !remove.length) throw failure("INVALID_ARGUMENT", "Provide --add or --remove");
    if (add.some(id => remove.includes(id))) throw failure("INVALID_ARGUMENT", "An Artifact cannot be both added and removed");
    return this.writeRecord(runId, async () => {
      const added = [];
      for (const id of add) added.push(await this.complete(runId, nonblank(id, "artifact id")));
      for (const id of remove) await this.require<Artifact>("artifact", runId, nonblank(id, "artifact id"));
      const row = await this.running(runId);
      // Validate every source against the revision guarded by the output write's CAS.
      if (isGraphRun(row.value) && added.some(a => !effectiveStep(row.value, a.stepId))) throw failure("STEP_SUPERSEDED", "Cannot add a superseded Artifact to current outputs");
      const previous = row.value.outputOverrides;
      const overrides = {
        addedArtifactIds: [...new Set([...(previous?.addedArtifactIds ?? []).filter(id => !remove.includes(id)), ...add])],
        removedArtifactIds: [...new Set([...(previous?.removedArtifactIds ?? []).filter(id => !add.includes(id)), ...remove])]
      };
      if (JSON.stringify(overrides) !== JSON.stringify(previous)) await this.update("run", runId, row, { ...row.value, outputOverrides: overrides });
      return (await this.snapshotValue(runId)).outputArtifactIds;
    });
  }
  async productionReads(runId: string, stepId: string, reads: Step["reads"]) {
    const row = await this.require<Step>("step", runId, stepId);
    await this.update("step", runId, row, { ...row.value, reads });
  }
  async explorationStep(runId: string, stepId: string) {
    const run = (await this.require<Run>("run", runId, runId)).value;
    if (isGraphRun(run)) throw failure("INVALID_ARGUMENT", "Expected a free exploration Step");
    const step = (await this.require<Step>("step", runId, stepId)).value;
    if (step.runId !== runId || step.artifact?.mode !== "produce") throw failure("INVALID_STATE", "Invalid exploration Step");
    return step;
  }
  async configureExplorationStep(runId: string, stepId: string, fields: { asserts?: string[]; suggests?: string[]; reviewer?: string | null }) {
    await this.running(runId);
    await this.explorationStep(runId, stepId);
    const row = await this.require<Step>("step", runId, stepId);
    const next = { ...row.value.reviewConfiguration };
    const edited = new Set(next.edited);
    if (!Object.keys(fields).length) throw failure("INVALID_ARGUMENT", "Specify at least one configuration field");
    for (const key of ["asserts", "suggests"] as const) if (fields[key] !== undefined) {
      next[key] = [...fields[key]];
      edited.add(key);
    }
    if (fields.reviewer !== undefined) {
      if (fields.reviewer === null) delete next.reviewer;
      else next.reviewer = fields.reviewer;
      edited.add("reviewer");
    }
    next.edited = [...edited];
    const value = { ...row.value, reviewConfiguration: next };
    await this.update("step", runId, row, value);
    return value;
  }
  private async inheritedReviewConfiguration(runId: string, a: Artifact): Promise<StepReviewConfiguration> {
    const source = (await this.require<Step>("step", runId, a.stepId)).value.reviewConfiguration;
    return {
      ...(source?.asserts ? { asserts: [...source.asserts] } : {}),
      ...(source?.suggests ? { suggests: [...source.suggests] } : {}),
      ...(source?.reviewer ? { reviewer: source.reviewer } : {}),
      inheritedFrom: { stepId: a.stepId, artifactId: a.id }
    };
  }
  async enterExplorationSchema(runId: string, input: { stepId?: string; revisedFrom?: string; name?: string; contentType?: string; contract?: FrozenSchemaContract }) {
    const run = (await this.running(runId)).value;
    if (isGraphRun(run)) throw failure("INVALID_ARGUMENT", "Expected a free exploration Run");
    if (input.stepId) {
      const saved = (await this.list<Artifact>("artifact", runId)).find(a => a.stepId === input.stepId && a.schemaContract);
      if (!saved) throw failure("NOT_FOUND", `No Schema draft for Step ${input.stepId}`);
      await this.redoArtifact(runId, saved);
      return this.explorationSchemaShow(runId, input.stepId);
    }
    const previous = input.revisedFrom ? await this.complete(runId, input.revisedFrom) : undefined;
    const contract = previous ? previous.schemaContract : input.contract;
    if (!contract) throw failure("INVALID_ARGUMENT", "A frozen Schema is required");
    const name = nonblank(previous?.name ?? input.name, "name");
    const contentType = nonblank(previous?.content?.payload.contentType ?? input.contentType, "content type");
    const draft: Artifact = { id: id("artifact"), stepId: id("step"), name, status: "draft", tags: tags(), dependencies: previous?.dependencies ?? [], schemaContract: contract,
      content: { model: { definedBy: MEMSPHERE_SCHEMA_MODEL, definition: contract.definition }, payload: { contentType, content: "" } },
      writing: startSchemaWriting(contract.definition, contentType, name),
      ...(previous ? { revisedFrom: previous.id, initialStepReviewConfiguration: await this.inheritedReviewConfiguration(runId, previous) } : {}) };
    await validateGraphSpec({ name, model: draft.content!.model, payload: { contentType } });
    try {
      await this.create("artifact", runId, draft);
      await this.redoArtifact(runId, draft);
    } catch (error) {
      const saved = await this.record<Artifact>("artifact", runId, draft.id).catch(() => undefined);
      if (saved) throw this.schemaRecovery(error, runId, draft);
      throw error;
    }
    return this.explorationSchemaShow(runId, draft.stepId);
  }
  private async schemaArtifact(runId: string, stepId: string) {
    const step = await this.explorationStep(runId, stepId);
    const row = await this.require<Artifact>("artifact", runId, step.writing?.draftId ?? "");
    if (!row.value.schemaContract || row.value.stepId !== stepId || step.artifact?.mode !== "produce" || step.artifact.id !== row.value.id) throw failure("INVALID_STATE", "Invalid Schema Step target");
    return { step, row };
  }
  async explorationSchemaShow(runId: string, stepId: string) {
    const { step, row } = await this.schemaArtifact(runId, stepId);
    const draft = row.value, writing = draft.writing;
    return { runId, stepId, artifactId: draft.id, draft, requirements: draft.schemaContract?.sources,
      phase: draft.status === "submitted" ? step.status === "done" ? "submitted" : "submitting" : writing?.index === writing?.items.length ? "awaiting_finalization" : "writing",
      current: writing?.items[writing.index], position: writing && writing.index < writing.items.length ? writingPosition(draft, row.revision!) : undefined,
      validation: step.validation?.artifactId === draft.id && step.validation.draftRevision === row.revision ? step.validation : undefined,
      progress: writing ? { completed: writing.index, total: writing.items.length, remaining: writing.items.length - writing.index, skipped: writing.skipped } : undefined };
  }
  async writeExplorationSchema(runId: string, stepId: string, operation: "report" | "skip" | "repeat", position: string | undefined, value?: string | number) {
    await this.running(runId);
    const { row } = await this.schemaArtifact(runId, stepId);
    const draft = structuredClone(row.value);
    checkWritingPosition(draft, row.revision!, position);
    const writing = draft.writing!, payload = draft.content!.payload;
    if (operation === "report") {
      const item = writing.items[writing.index];
      try {
        if (item.format?.name === "json" || item.format?.name === "yaml") decodeGraphContent(Buffer.from(String(value)), `application/${item.format.name}`);
        await reportSchemaItem(writing, String(value));
      } catch (error) {
        await this.noteSchemaValidation(runId, draft, row.revision!, String(value), error, item.schemaContext?.path);
        throw error;
      }
    }
    else if (operation === "skip") skipSchemaItem(writing);
    else repeatSchemaItem(writing, Number(value));
    payload.content = assembleSchemaDraft(writing, draft.name, payload.contentType);
    await this.update("artifact", runId, row, draft);
    return this.explorationSchemaShow(runId, stepId);
  }
  async submitExplorationSchema(runId: string, stepId: string, input: { text?: string; dependsOn?: string[] }) {
    await this.running(runId);
    const { step, row } = await this.schemaArtifact(runId, stepId);
    const draft = row.value;
    if (draft.status === "submitted") {
      if (input.text !== undefined && input.text !== draft.content?.payload.content) throw failure("REVISION_CONFLICT", "Schema Artifact already submitted with different content");
      if (input.dependsOn !== undefined) {
        const refs = await this.reportDependencies(runId, input, draft.dependencies);
        if (JSON.stringify(refs) !== JSON.stringify(draft.dependencies)) throw failure("REVISION_CONFLICT", "Schema Artifact already submitted with different dependencies");
      }
      await this.redoArtifact(runId, draft);
      return { artifact: draft, step: await this.explorationStep(runId, stepId) };
    }
    if (step.status !== "running" || !draft.writing || draft.writing.index !== draft.writing.items.length) throw failure("SCHEMA_INCOMPLETE", "Complete all Schema fields before submitting");
    const content = structuredClone(draft.content!);
    if (input.text !== undefined) content.payload.content = input.text;
    try { await validateGraphBody({ content }, { name: draft.name, model: content.model, payload: { contentType: content.payload.contentType } }, this.contentReader); }
    catch (error) { await this.noteSchemaValidation(runId, draft, row.revision!, content.payload.content, error); throw error; }
    const dependencies = await this.reportDependencies(runId, input, draft.dependencies);
    await this.validateRefs(runId, dependencies, draft.id);
    const { writing: _writing, ...saved } = draft;
    const artifact: Artifact = { ...saved, content, status: "submitted", dependencies };
    try {
      await this.update("artifact", runId, row, artifact);
      await this.redoArtifact(runId, artifact);
    } catch (error) {
      const saved = await this.record<Artifact>("artifact", runId, artifact.id).catch(() => undefined);
      if (saved?.value.status === "submitted") throw this.schemaRecovery(error, runId, artifact);
      throw error;
    }
    return { artifact, step: await this.explorationStep(runId, stepId) };
  }
  private schemaRecovery(error: unknown, runId: string, artifact: Artifact) {
    const recoveryCommand = `memsphere run enter-schema --run ${runId} --step ${artifact.stepId}`;
    const cause = error instanceof Error ? error.message : String(error);
    return Object.assign(failure("SCHEMA_RECOVERY_REQUIRED", `${cause}. Saved Artifact ${artifact.id}. Recover with: ${recoveryCommand}`),
      { details: { runId, stepId: artifact.stepId, artifactId: artifact.id, recoveryCommand } });
  }
  private async noteSchemaValidation(runId: string, draft: Artifact, draftRevision: string, text: string, error: unknown, path?: string) {
    const row = await this.require<Step>("step", runId, draft.stepId);
    try {
      await this.update("step", runId, row, { ...row.value, validation: { artifactId: draft.id, draftRevision, sha256: createHash("sha256").update(text).digest("hex"),
        checkedAt: this.runtime.now(), status: "failed", issues: [{ message: error instanceof Error ? error.message : String(error), path }] } });
    } catch (saveError) {
      if ((saveError as { code?: string }).code !== "REVISION_CONFLICT") throw saveError;
    }
  }
  async createArtifact(runId: string, input: { name?: string; revisedFrom?: string; tags?: string[] }) {
    if (input.name !== undefined) nonblank(input.name, "name");
    if (input.revisedFrom !== undefined) nonblank(input.revisedFrom, "revisedFrom");
    return this.writeRecord(runId, async () => {
      const previous = input.revisedFrom ? await this.complete(runId, input.revisedFrom) : undefined;
      const artifact: Artifact = { id: id("artifact"), stepId: id("step"), name: nonblank(input.name ?? previous?.name, "name"), status: "draft", tags: tags(input.tags), dependencies: [], ...(previous ? { revisedFrom: previous.id } : {}) };
      await this.create("artifact", runId, artifact);
      await this.create("step", runId, { id: artifact.stepId, runId, createdAt: this.runtime.now(), status: "running", artifact: { mode: "produce", id: artifact.id } } satisfies Step);
      return artifact;
    });
  }
  private async reportDependencies(runId: string, input: Pick<ReportInput, "dependencies" | "dependsOn">, inherited: Ref[] = []): Promise<Ref[]> {
    if (input.dependsOn === undefined) return uniqueRefs(input.dependencies ?? inherited);
    if (input.dependencies !== undefined) throw failure("INVALID_ARGUMENT", "Cannot combine dependencies and depends-on");
    const dependencies: Ref[] = [];
    for (const selector of input.dependsOn) {
      const split = selector.indexOf(":"), kind = selector.slice(0, split), key = selector.slice(split + 1);
      if (split < 1 || !key) throw failure("INVALID_ARGUMENT", `Invalid dependency: ${selector}`);
      if (kind === "tag") {
        const snap = await this.snapshotValue(runId);
        const matches = snap.artifacts.filter(a => snap.completeIds.includes(a.id) && a.tags.includes(key));
        if (!matches.length) throw failure("NO_TAG_MATCH", `No submitted Artifact tagged ${key}`);
        dependencies.push(...matches.map(a => ({ kind: "artifact" as const, id: a.id })));
      } else if (kind === "artifact" || kind === "external") dependencies.push({ kind, id: key });
      else throw failure("INVALID_ARGUMENT", `Invalid dependency: ${selector}`);
    }
    return uniqueRefs(dependencies);
  }
  async report(runId: string, input: ReportInput) {
    if (isGraphRun((await this.require<Run>("run", runId, runId)).value)) throw failure("INVALID_ARGUMENT", "Graph report requires an explicit Step");
    for (const field of ["name", "target", "revisedFrom"] as const) if (input[field] !== undefined) nonblank(input[field], field);
    if (input.dependencies !== undefined && !Array.isArray(input.dependencies) || input.tags !== undefined && !Array.isArray(input.tags)) throw failure("INVALID_ARGUMENT", "dependencies/tags must be arrays");
    await this.body(input);
    return this.writeRecord(runId, async () => {
      const target = input.target ? await this.require<Artifact>("artifact", runId, input.target) : undefined;
      if (target?.value.status === "submitted") throw failure("ALREADY_SUBMITTED", "Artifact is submitted; create a new revision");
      if (target?.value.schemaContract) throw failure("INVALID_ARGUMENT", "Submit the Schema draft through its Step");
      if (target && (input.name !== undefined || input.revisedFrom !== undefined)) throw failure("INVALID_ARGUMENT", "target cannot redefine name/revisedFrom");
      if (input.dependencies && input.dependsOn) throw failure("INVALID_ARGUMENT", "Cannot combine dependencies and depends-on");
      const revisedFrom = target?.value.revisedFrom ?? input.revisedFrom;
      const previous = revisedFrom ? await this.complete(runId, revisedFrom) : undefined;
      if (previous?.schemaContract) throw failure("INVALID_ARGUMENT", "Use enter-schema --revised-from to revise a Schema Artifact");
      const dependencies = await this.reportDependencies(runId, input, previous?.dependencies);
      const artifact: Artifact = { id: target?.value.id ?? id("artifact"), stepId: target?.value.stepId ?? id("step"), name: target?.value.name ?? nonblank(input.name ?? previous?.name, "name"), status: "submitted", tags: tags([...(target?.value.tags ?? []), ...(input.tags ?? [])]), dependencies, ...(revisedFrom ? { revisedFrom } : {}), ...(previous ? { initialStepReviewConfiguration: target?.value.initialStepReviewConfiguration ?? await this.inheritedReviewConfiguration(runId, previous) } : {}), ...(input.revisedSummary !== undefined ? { revisedSummary: input.revisedSummary } : {}), ...(input.content ? { content: structuredClone(input.content) } : { contentRef: structuredClone(input.contentRef!) }) };
      await this.validateRefs(runId, artifact.dependencies, artifact.id);
      try {
        if (target) await this.update("artifact", runId, target, artifact); else await this.create("artifact", runId, artifact);
        await this.redoArtifact(runId, artifact);
      } catch (error) {
        try {
          const saved = await this.record<Artifact>("artifact", runId, artifact.id);
          if (saved?.value.status === "submitted") Object.assign(error as object, { details: { runId, artifactId: artifact.id, stepId: artifact.stepId, recoveryCommand: `memsphere run status --run ${runId}`, message: "Artifact saved; query status to recover. Repeating report creates a new Artifact." } });
        } catch { /* The primary error remains authoritative if storage cannot be read. */ }
        throw error;
      }
      const step = (await this.require<Step>("step", runId, artifact.stepId)).value;
      return { artifact, step, candidates: Object.keys(step.reads ?? {}).filter(key => !artifact.dependencies.some(r => refKey(r) === key)) };
    });
  }
  /** Read a frozen body without running recovery as a side effect of displaying it. */
  async readViewArtifact(runId: string, artifactId: string) {
    const run = await this.require<Run>("run", runId, runId);
    if (isGraphRun(run.value)) return this.withGraph(g => g.readArtifact(runId, artifactId));
    const artifact = (await this.require<Artifact>("artifact", runId, artifactId)).value;
    if (artifact.status === "draft" && artifact.schemaContract) {
      const { row } = await this.schemaArtifact(runId, artifact.stepId);
      if (row.value.id !== artifact.id) throw failure("INVALID_STATE", "The Schema draft belongs to another Artifact");
      return this.body(row.value);
    }
    return this.body(await this.complete(runId, artifactId));
  }
  async readArtifact(runId: string, artifactId: string) {
    const run = await this.require<Run>("run", runId, runId);
    if (isGraphRun(run.value)) return this.withGraph(g => g.readArtifact(runId, artifactId));
    return this.body(await this.complete(runId, artifactId));
  }
  async readExternal(runId: string, externalId: string) {
    await this.require<Run>("run", runId, runId); const e = (await this.require<External>("external", runId, externalId)).value;
    if (e.runId !== runId) throw failure("INVALID_STATE", "External Run mismatch"); return { ...await this.body(e), source: e.source };
  }
  async recordRead(runId: string, targetId: string, source: Ref): Promise<string[]> {
    const signal = AbortSignal.timeout(this.readAccountingBudgetMs); const context = { signal };
    try {
      await this.running(runId, context);
      const a = (await this.require<Artifact>("artifact", runId, targetId, context)).value;
      if (a.status !== "draft") throw failure("TARGET_FINISHED", "Read target is not a draft");
      if (!await this.record<Step>("step", runId, a.stepId, context)) {
        await this.create("step", runId, { id: a.stepId, runId, createdAt: this.runtime.now(), status: "running", artifact: { mode: "produce", id: a.id } } satisfies Step, context);
      }
      const step = await this.require<Step>("step", runId, a.stepId, context);
      if (step.value.status !== "running" || step.value.runId !== runId) throw failure("TARGET_FINISHED", "Read target Step is not running");
      const value: Step = { ...step.value, reads: { ...step.value.reads, [refKey(source)]: { readAt: this.runtime.now() } } };
      await this.update("step", runId, step, value, context);
      return [];
    } catch (error) { return [`Read succeeded; accounting skipped: ${error instanceof Error ? error.message : String(error)}`]; }
  }
  private async writeRecord<T>(runId: string, action: () => Promise<T>) {
    await this.running(runId);
    return action();
  }
  async tag(runId: string, artifactId: string, values: string[]) {
    if (!values.length) throw failure("INVALID_ARGUMENT", "At least one tag required");
    return this.writeRecord(runId, async () => { const a = await this.require<Artifact>("artifact", runId, artifactId); const value = { ...a.value, tags: tags([...a.value.tags, ...values]) }; await this.update("artifact", runId, a, value); return value; });
  }
  async addExternal(runId: string, source: string, body: Body) {
    await this.body(body); nonblank(source, "source");
    return this.writeRecord(runId, async () => {
      const run = (await this.require<Run>("run", runId, runId)).value;
      if (run.permissionConfig && !run.permissionConfig.runner.permissions.includes("artifact.submit")) throw failure("PERMISSION_DENIED", "Runner requires artifact.submit to register External");
      const e: External = { id: id("external"), runId, source, capturedAt: this.runtime.now(), ...structuredClone(body) }; await this.create("external", runId, e); return e; });
  }
  async review(runId: string, artifactId: string, source: "human" | "agent", comments: string[]) {
    if (!comments.length || !["human", "agent"].includes(source)) throw failure("INVALID_ARGUMENT", "Review requires source and comments");
    comments.forEach(c => nonblank(c, "comment"));
    return this.writeRecord(runId, async () => { await this.complete(runId, artifactId); const time = this.runtime.now(); const r: Review = { id: id("review"), artifactId, reviewer: { role: "reviewer", source }, status: "submitted", comments: comments.map((body): NewReviewComment => ({ commentId: id("comment"), body, createdAt: time })), createdAt: time, endedAt: time }; await this.create("review", runId, r); return r; });
  }
  async finish(runId: string, artifactIds?: string[]) {
    const row = await this.require<Run>("run", runId, runId);
    if (isGraphRun(row.value)) return this.withGraph(async graph => {
      if (artifactIds) {
        const snapshot = await graph.advance(runId);
        if (snapshot.run.frames![0].graphFrame.deferredCollects?.length || snapshot.steps.some(s => effectiveStep(snapshot.run, s.id) && s.status !== "done") || snapshot.run.frames![0].graphFrame.joins.some(j => Object.keys(j.arrivals).length)) throw failure("GRAPH_INCOMPLETE", "Graph has unfinished work or a partial join");
        await this.updateOutputs(runId, artifactIds, snapshot.outputArtifactIds.filter(id => !artifactIds.includes(id)));
      }
      return graph.finish(runId);
    });
    const snapshot = await this.snapshotValue(runId);
    const outputs = deriveOutputs(row.value, snapshot.artifacts, snapshot.completeIds);
    const roots = [...new Set(artifactIds ?? outputs)].sort();
    const matches = (ids: string[]) => JSON.stringify([...ids].sort()) === JSON.stringify(roots);
    if (row.value.status === "done" && matches(outputs)) return row.value;
    if (row.value.status !== "running" || row.value.archived) throw failure("RUN_FINISHED", `Run is ${row.value.status}`);
    await this.validateRefs(runId, roots.map(id => ({ kind: "artifact", id })));
    const value: Run = { ...row.value, status: "done", outputOverrides: outputOverrides(automaticOutputs(snapshot.artifacts, snapshot.completeIds), roots), endedAt: this.runtime.now() };
    try { await this.update("run", runId, row, value); }
    catch (error) {
      if ((error as { code?: string }).code !== "REVISION_CONFLICT") throw error;
      const current = await this.require<Run>("run", runId, runId);
      if (current.value.status === "done" && matches((await this.snapshotValue(runId)).outputArtifactIds)) return current.value;
      throw error;
    }
    return value;
  }
  async abandon(runId: string, reason?: string, source: "cli" | "view" = "cli") {
    const run = await this.require<Run>("run", runId, runId);
    if (isGraphRun(run.value)) return this.withGraph(g => g.abandon(runId, reason, source));
    const row = await this.running(runId);
    const value: Run = { ...row.value, status: "abandoned", endedAt: this.runtime.now(), abandonment: { source, ...(reason ? { reason } : {}) } };
    await this.update("run", runId, row, value);
    return value;
  }
  /** Archiving changes visibility only; all evidence remains in its bound model Stores. */
  async archive(runId: string, archived = true) {
    const row = await this.require<Run>("run", runId, runId);
    if (row.value.status === "running") throw failure("RUN_RUNNING", "Finish or abandon the Run before archiving");
    if (Boolean(row.value.archived) === archived) return row.value;
    const value = { ...row.value };
    value.archived = archived;
    await this.update("run", runId, row, value); return value;
  }
  /**
   * Snapshot import for free exploration: records keep their source IDs, their
   * Run ownership is rewritten to the new Run, and Review execution state is
   * dropped so no historical Review is treated as active.
   */
  async importExploration(input: { run: Run; steps: Step[]; artifacts: Artifact[]; externals: External[]; reviews: Review[] }): Promise<void> {
    const runId = input.run.id;
    for (const external of input.externals) await this.create("external", runId, { ...structuredClone(external), runId });
    for (const step of input.steps) await this.create("step", runId, { ...structuredClone(step), runId });
    for (const artifact of input.artifacts) await this.create("artifact", runId, structuredClone(artifact));
    for (const review of input.reviews) {
      const { attempts: _attempts, ...rest } = structuredClone(review);
      const value: Review = { ...rest, status: review.status === "submitted" ? "submitted" : "cancelled", ...(review.status === "submitted" || review.endedAt ? {} : { endedAt: review.createdAt }) };
      if (value.exploration) value.exploration = { ...value.exploration, runId };
      await this.create("review", runId, value);
    }
    await this.create("run", runId, structuredClone(input.run));
  }
  /**
   * Explicit purpose backfill. Purpose and its audit entry change in one CAS
   * update; a concurrent change fails as a whole and the caller re-reads.
   * Works for active, finished and archived Runs without restoring them.
   */
  async setPurpose(runId: string, input: Omit<Parameters<typeof applyPurposeBackfill>[1], "at">): Promise<{ run: Run; changed: boolean; previous?: string }> {
    const row = await this.require<Run>("run", runId, runId);
    const next = applyPurposeBackfill(row.value, { ...input, at: this.runtime.now() });
    if (!next) return { run: row.value, changed: false, previous: row.value.purpose };
    await this.update("run", runId, row, next);
    return { run: next, changed: true, previous: row.value.purpose };
  }
}
