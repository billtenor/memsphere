import { createHash } from "node:crypto";
import { MemoryValueStore } from "../data/memory-value-store.js";
import { ContextControl, type Stores } from "../context_control/service.js";
import { ENTITIES, modelId, readContextControlModels, storeId, type Entity } from "../context_control/model-assets.js";
import { checkModelDefinition } from "../project/model-validation.js";
import { validateGraphBody } from "../context_control/graph-content.js";
import { projectGraphRound } from "../context_control/graph-review.js";
import { Records } from "../context_control/records.js";
import { resolvedArtifact } from "../context_control/schema-contract.js";
import { ensureRecord, publishImportedRun, recordDigest, recordKey, recordPlan, type ImportedRunRecords, type ImportStores, type PlannedRecord, type PublishErrors } from "../context_control/import-publish.js";
import { textContent, type Artifact, type External, type Review, type Run, type Step } from "../context_control/types.js";
import { discoverLegacyRuns, readLegacyRun, type LegacyRoots, type LegacyRunEntry, type LegacyRunSource } from "./legacy-flow-run-source.js";
import { selectGraphProcedure, type ProcedureInput } from "./run-flow-graph-procedure.js";
import { rebuildHistory, type HistoryNotice, type RunHistory } from "./run-flow-graph-history.js";

/**
 * Use case of `memsphere migrate run-flow-graph`: per legacy flow Run of the source Project, check, build the graph
 * Run in memory and publish it, under a new Run id, into the graph Run Stores of another Project (Run record last).
 * The source is only read. Each Run is independent. A Run becomes visible only when its Run record is written, after
 * every planned record; a failed attempt can leave the claim and some child records behind, invisible to Run reads,
 * which the next run of the same source reuses or cleans from the claim. The claim External names the legacy source,
 * so a rerun of the same source is recognised and anything else under that id conflicts. Runs on the same target Run
 * are expected one at a time; concurrent writers of one target Run are not guarded against.
 */

export type MigrationIssue = { code: string; path?: string; detail?: string };
export type MigrationStatus = "ready" | "blocked" | "converted" | "failed";
export type MigrationStage = "check" | "publish";
export type RunOutcome = {
  /** The legacy Run id in the source Project. */
  runId: string; status: MigrationStatus; issues: MigrationIssue[]; notices: HistoryNotice[];
  /** The graph Run id in the target (derived from the source; set once known). */
  targetRunId?: string;
  /** converted: the target already held this conversion of the same source and plan. */
  reused?: boolean;
  archived?: boolean;
  stage?: MigrationStage; effects?: { graphPublished: boolean | "unknown" };
};
export type MigrationResult = { mode: "check" | "write"; runs: RunOutcome[] };

/**
 * The target graph Run Stores. `open(false)` never creates anything (undefined: no Stores there yet);
 * `open(true)` may create them and is called only right before the first publication.
 * `baseline` is the target Project's Store configuration fingerprint, sampled before the target StoreSet was resolved;
 * `fingerprint()` samples it again.
 */
export type GraphTarget = { baseline: string; open(write: boolean): Promise<ImportStores | undefined>; fingerprint(): Promise<string>;
  /** The target Project's archive Stores, when it has any: an exported Run may have been archived since. */
  archive?(): Promise<ImportStores | undefined>;
};
/** Test-only fault points; production callers never pass them. */
export type MigrationHooks = {
  stores?: (stores: ImportStores) => ImportStores;
  beforePublish?: (runId: string) => Promise<void> | void;
};
export type MigrationEnv = LegacyRoots & {
  /** Identity of the source Project; with the legacy Run id it derives the target Run id. */
  sourceProject: string;
  target: GraphTarget; procedure: Omit<ProcedureInput, "file">;
  probe?: (pid: number) => void; hooks?: MigrationHooks;
};
export type MigrationOptions = { mode: "check" | "write"; runIds?: string[]; procedureFile?: { path: string; text: string } };

export class MigrationCommandError extends Error {
  constructor(readonly code: "INVALID_ARGUMENT", message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export const MIGRATION_SOURCE_KIND = "legacy-flow-run";
/** The target Run id: the same source Project and legacy Run always land on the same id. */
export function migratedRunId(sourceProject: string, sourceRunId: string): string {
  const hex = createHash("sha256").update(JSON.stringify(["legacy-flow-run", sourceProject, sourceRunId])).digest("hex");
  return `run-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
export const migrationClaimId = (runId: string) => `external-flow-run-migration-${createHash("sha256").update(runId).digest("hex").slice(0, 32)}`;
/** The provenance and publication plan of one converted Run, stored as its claim External. */
export type MigrationClaim = { kind: typeof MIGRATION_SOURCE_KIND; sourceProject: string; sourceRunId: string; sourceFingerprint: string; planDigest: string; plan: PlannedRecord[] };

// ---------------------------------------------------------------------------
// Building one graph Run in memory.
// ---------------------------------------------------------------------------

// Built on first use, so loading this module (every CLI start does) never reads the release models.
let validatorsOnce: Promise<Map<Entity, NonNullable<Awaited<ReturnType<typeof checkModelDefinition>>["runtime"]>>> | undefined;
const validators = () => validatorsOnce ??= (async () => new Map(await Promise.all(readContextControlModels().map(async asset =>
  [asset.entity, (await checkModelDefinition({}, { modelRef: asset.id, source: asset.source, definition: asset.definition })).runtime!] as const))))();

async function memoryStores(): Promise<Stores> {
  const runtimes = await validators();
  return Object.fromEntries(ENTITIES.map(entity => [entity, new MemoryValueStore(storeId(entity), modelId(entity), value => { runtimes.get(entity)!.reflect(value); })])) as unknown as Stores;
}
const noContent = async () => { throw new Error("A converted Run carries only inline content"); };
/** Imports never read the clock or start workers; either would be a defect that leaks the current time or a process. */
const importRuntime = {
  now: () => { throw new Error("A history import must not read the current time"); },
  workers: new Proxy({}, { get() { throw new Error("A history import must not start a Worker"); } })
} as unknown as ConstructorParameters<typeof ContextControl>[2];

async function readAll(stores: Stores, runId: string): Promise<ImportedRunRecords> {
  const records = new Records(stores);
  const run = (await records.require<Run>("run", runId, runId)).value;
  return { run, steps: await records.list<Step>("step", runId), artifacts: await records.list<Artifact>("artifact", runId), externals: await records.list<External>("external", runId), reviews: await records.list<Review>("review", runId) };
}

type Built = { ok: true; records: ImportedRunRecords; notices: HistoryNotice[] } | { ok: false; issues: MigrationIssue[] };

/** Select the Procedure, rebuild the history, check every accepted Artifact, import into validating memory Stores and read the result back. */
export async function buildGraphRun(source: LegacyRunSource, procedure: ProcedureInput, runId: string): Promise<Built> {
  const selection = await selectGraphProcedure(source, procedure);
  if (!selection.ok) return selection;
  const selected = selection.selected;
  const rebuilt = await rebuildHistory(source, selected, runId);
  if (!rebuilt.ok) return rebuilt;
  const history = rebuilt.history;
  const runShape = { id: runId, schemaContracts: history.run.schemaContracts } as Run;
  const issues: MigrationIssue[] = [];
  for (const completion of history.completions) {
    const action = selected.procedure.actions.find(a => a.id === selected.actionOf.get(completion.flowStepId))!;
    try { await validateGraphBody(completion.artifact, resolvedArtifact(runShape, action.id, action.artifact!), noContent); }
    catch (error) { issues.push({ code: "procedure_mismatch", path: `${completion.flowStepId} -> ${action.id}`, detail: `The accepted Artifact (event ${completion.eventIndex}) does not satisfy the Action contract: ${(error as Error).message}` }); }
  }
  if (issues.length) return { ok: false, issues };
  try { return { ok: true, records: await importHistory(history), notices: history.notices }; }
  catch (error) { return { ok: false, issues: [{ code: "invalid_run_record", path: `${source.run.id}.json`, detail: `The rebuilt history cannot be imported: ${(error as Error).message}` }] }; }
}

async function importHistory(history: RunHistory): Promise<ImportedRunRecords> {
  const stores = await memoryStores();
  const service = new ContextControl(stores, noContent, importRuntime);
  const runId = history.run.id;
  await service.withGraph(async graph => {
    await graph.importRun(history.run);
    const steps = new Set<string>(), triggers = new Set(history.triggers.map(t => t.trigger.id));
    for (const { step, trigger } of history.triggers) {
      await graph.importStep(runId, { ...(step ? { step } : {}), trigger, importedStepIds: steps, importedTriggerIds: triggers });
      if (step) steps.add(step.id);
    }
    for (const completion of history.completions) await graph.importAccepted(runId, completion.stepId, { artifact: completion.artifact, endedAt: completion.endedAt,
      ...(completion.history ? { history: completion.history } : {}), ...(completion.businessReceipt ? { businessReceipt: { ...completion.businessReceipt, artifactId: completion.artifact.id } } : {}) });
    if (history.unfinished) {
      const u = history.unfinished;
      await graph.importUnfinished(runId, u.stepId, u.state === "running" ? { state: "running" } : { state: u.state, artifact: u.artifact, history: u.history });
    }
    await graph.finishTerminalImport(runId, history.terminal);
    // Each Round must project to the result flow recorded: passed, changes_requested, or no result.
    const snapshot = await graph.snapshot(runId);
    for (const expected of history.expectedRounds) {
      const step = snapshot.steps.find(s => s.id === expected.stepId) as Step;
      const round = step.reviewRounds!.find(r => r.id === expected.roundId)!;
      const status = projectGraphRound(snapshot.run, step, round, snapshot.reviews).status;
      const terminal = (value: string) => value === "passed" || value === "changes_requested";
      if (terminal(expected.flowStatus) ? status !== expected.flowStatus : terminal(status))
        throw new Error(`Round ${expected.path} was ${expected.flowStatus} in flow but projects to ${status} in graph`);
    }
  });
  return readAll(stores, runId);
}

// ---------------------------------------------------------------------------
// Publication with the migration claim.
// ---------------------------------------------------------------------------

class RunFailure extends Error {
  constructor(readonly stage: MigrationStage, message: string, readonly graphPublished: boolean | "unknown" = false) { super(message); }
}
const publishErrors: PublishErrors = {
  conflict: message => new RunFailure("publish", message),
  unknown: (operation, cause, effect) => new RunFailure("publish", `Write result unknown while ${operation}: ${(cause as Error)?.message ?? String(cause)}`, effect.runRecord ? "unknown" : false)
};

export function migrationClaim(sourceProject: string, source: LegacyRunSource, records: ImportedRunRecords): MigrationClaim {
  const plan = recordPlan(records);
  return { kind: MIGRATION_SOURCE_KIND, sourceProject, sourceRunId: source.run.id, sourceFingerprint: source.fingerprint, planDigest: recordDigest(plan), plan };
}
export function claimExternal(runId: string, claim: MigrationClaim, capturedAt: string): External {
  return { id: migrationClaimId(runId), runId, source: `memsphere migrate run-flow-graph · ${claim.sourceProject} · ${claim.sourceRunId}`, capturedAt,
    content: textContent(JSON.stringify(claim), "application/json") };
}
export function readMigrationClaim(external: External | undefined): MigrationClaim | undefined {
  try {
    const value = JSON.parse(external?.content?.payload.content ?? "") as MigrationClaim;
    return value?.kind === MIGRATION_SOURCE_KIND && typeof value.sourceProject === "string" && typeof value.sourceRunId === "string"
      && typeof value.sourceFingerprint === "string" && typeof value.planDigest === "string" && Array.isArray(value.plan) ? value : undefined;
  } catch { return undefined; }
}
const sameSource = (claim: MigrationClaim | undefined, expected: Pick<MigrationClaim, "sourceProject" | "sourceRunId" | "sourceFingerprint">) =>
  claim !== undefined && claim.sourceProject === expected.sourceProject && claim.sourceRunId === expected.sourceRunId && claim.sourceFingerprint === expected.sourceFingerprint;

async function targetState(stores: ImportStores | undefined, runId: string) {
  if (!stores) return { run: undefined, claim: undefined, external: undefined };
  const run = (await stores.run.get({}, runId))?.value as Run | undefined;
  const external = (await stores.external.get({}, recordKey("external", runId, migrationClaimId(runId))))?.value as External | undefined;
  return { run, external, claim: readMigrationClaim(external) };
}

/**
 * Write the claim first, then the planned records, then the Run record. A claim left by an unpublished earlier
 * attempt for the same source but another plan (for example another --procedure, or a changed source) is cleaned
 * up record by record from its own plan; records it does not list are never deleted.
 */
async function publish(stores: ImportStores, claim: MigrationClaim, records: ImportedRunRecords, capturedAt: string, beforePublish: () => Promise<void>): Promise<void> {
  const runId = records.run.id;
  const external = claimExternal(runId, claim, capturedAt);
  const existing = await targetState(stores, runId);
  if (existing.external && existing.claim?.planDigest !== claim.planDigest) {
    if (!existing.claim || existing.claim.sourceProject !== claim.sourceProject || existing.claim.sourceRunId !== claim.sourceRunId)
      throw new RunFailure("publish", `Records under Run ${runId} were left by a different source; they are kept, resolve them by hand`);
    for (const planned of existing.claim.plan) {
      if (planned.entity === "run") continue;
      const key = recordKey(planned.entity, runId, planned.id);
      const row = await stores[planned.entity].get({}, key);
      if (!row) continue;
      if (recordDigest(row.value) !== planned.digest) throw new RunFailure("publish", `${planned.entity} ${planned.id} changed after an earlier attempt; it is kept, resolve it by hand`);
      await stores[planned.entity].delete({}, key);
    }
    await stores.external.delete({}, recordKey("external", runId, external.id));
  }
  await ensureRecord(stores, "external", runId, external, publishErrors);
  await publishImportedRun(stores, records, { errors: publishErrors, extra: [{ entity: "external", id: external.id, digest: recordDigest(external) }], beforePublish });
}

// ---------------------------------------------------------------------------
// The batch.
// ---------------------------------------------------------------------------

export async function migrateRunFlowGraph(env: MigrationEnv, options: MigrationOptions): Promise<MigrationResult> {
  const discovered = await discoverLegacyRuns(env);
  const byId = new Map(discovered.map(entry => [entry.id, entry]));
  const unknown = (options.runIds ?? []).filter(id => !byId.has(id));
  if (unknown.length) throw new MigrationCommandError("INVALID_ARGUMENT", `No legacy flow Run ${unknown.join(", ")} in this Project`, { runIds: unknown });
  const selected = options.runIds?.length ? [...new Set(options.runIds)].map(id => byId.get(id)!) : discovered;
  const procedure: ProcedureInput = { ...env.procedure, ...(options.procedureFile ? { file: options.procedureFile } : {}) };
  const write = options.mode === "write";
  const withStoreHooks = (opened: ImportStores | undefined) => opened && env.hooks?.stores ? env.hooks.stores(opened) : opened;
  // Target Stores are created only when a Run is actually published; --check never creates them.
  // Every write is checked against the configuration seen before the target was resolved, so a switch at any
  // later point (before or after opening) stops the batch before that write.
  const storeConfigBaseline = env.target.baseline;
  const switched = async () => {
    if (await env.target.fingerprint() === storeConfigBaseline) return;
    stopped = "The target StoreSet configuration changed during the migration; rerun it";
    throw new RunFailure("publish", stopped);
  };
  const archive = await env.target.archive?.();
  // An unreachable archive cannot tell a first export from one archived since: stop before writing anything.
  if (write && selected.length) await archive?.run.get({}, migratedRunId(env.sourceProject, selected[0].id));
  let stores = withStoreHooks(await env.target.open(false));
  // Writes always go through a write open, which runs the target's placement and activation checks even when
  // the target already exists; the read handle above is only used to look for earlier exports.
  let writable: ImportStores | undefined;
  const writableStores = async () => {
    // Checked before opening too: opening for writing may create the target's Store locations.
    await switched();
    if (!writable) writable = withStoreHooks(await env.target.open(true));
    if (!writable) throw new RunFailure("publish", "The target has no graph Run Stores to publish into");
    stores = writable;
    await switched();
    return writable;
  };
  const runs: RunOutcome[] = [];
  let stopped: string | undefined;
  for (const entry of selected) {
    runs.push(stopped
      ? { runId: entry.id, status: "failed", issues: [{ code: "store_set_changed", detail: stopped }], notices: [], stage: "check", effects: { graphPublished: false } }
      : await processRun(entry).catch((error: unknown): RunOutcome => ({
        // Anything thrown before publishing (a target read, the conversion) fails this Run only; finished Runs keep their results.
        runId: entry.id, targetRunId: migratedRunId(env.sourceProject, entry.id), status: "failed", notices: [], stage: "check", effects: { graphPublished: false },
        issues: [{ code: "check_failed", detail: (error as Error)?.message ?? String(error) }]
      })));
  }
  return { mode: options.mode, runs };

  async function processRun(entry: LegacyRunEntry): Promise<RunOutcome> {
    const targetRunId = migratedRunId(env.sourceProject, entry.id);
    const base = { runId: entry.id, targetRunId, issues: [] as MigrationIssue[], notices: [] as HistoryNotice[], ...(entry.location === "archived" ? { archived: true } : {}) };
    const read = await readLegacyRun(entry, { probe: env.probe });
    if (!read.ok) return { ...base, status: "blocked", issues: read.issues };
    const conflict = (detail: string): RunOutcome => ({ ...base, status: "blocked", issues: [{ code: "run_id_conflict", path: targetRunId, detail }] });
    // The target first: archiving writes the archive before it removes the target's Run, so one of the two reads finds it.
    const current = await targetState(stores, targetRunId), archived = current.run ? undefined : await targetState(archive, targetRunId);
    const target = archived?.run ? archived : current;
    const expected = { sourceProject: env.sourceProject, sourceRunId: entry.id, sourceFingerprint: read.source.fingerprint };
    if (target.run && !sameSource(target.claim, expected)) return conflict(target.claim
      ? "The target Run was converted from this legacy Run before it changed; the target is kept as it is"
      : "The target already holds a Run with this id that was not converted from this legacy Run; it is kept as it is");
    if (!target.run && target.external && (!target.claim || target.claim.sourceProject !== env.sourceProject || target.claim.sourceRunId !== entry.id))
      return conflict("The target holds unpublished records under this Run id that another source left; they are kept as they are");
    const built = await buildGraphRun(read.source, procedure, targetRunId);
    if (!built.ok) return { ...base, status: "blocked", issues: built.issues };
    const claim = migrationClaim(env.sourceProject, read.source, built.records);
    if (target.run) {
      if (target.claim!.planDigest !== claim.planDigest) return conflict("The target Run was converted from this legacy Run with another Procedure or history; the target is kept as it is");
      return { ...base, notices: built.notices, status: "converted", reused: true };
    }
    if (!write) return { ...base, notices: built.notices, status: "ready" };
    try {
      await publish(await writableStores(), claim, built.records, read.source.run.endedAt, async () => {
        await switched();
        await env.hooks?.beforePublish?.(entry.id);
      });
    } catch (error) {
      const failure = error instanceof RunFailure ? error : new RunFailure("publish", (error as Error)?.message ?? String(error));
      return { ...base, notices: built.notices, status: "failed", stage: failure.stage, issues: [{ code: "write_failed", detail: failure.message }], effects: { graphPublished: failure.graphPublished } };
    }
    return { ...base, notices: built.notices, status: "converted" };
  }
}

export function summarize(result: MigrationResult): Record<string, number> {
  const count = (status: MigrationStatus) => result.runs.filter(run => run.status === status).length;
  return result.mode === "check"
    ? { ready: count("ready"), converted: count("converted"), blocked: count("blocked"), failed: count("failed") }
    : { converted: count("converted"), blocked: count("blocked"), failed: count("failed") };
}
/** Non-zero whenever a Run still needs attention. */
export const exitCode = (result: MigrationResult) => result.runs.some(run => run.status === "blocked" || run.status === "failed") ? 1 : 0;
