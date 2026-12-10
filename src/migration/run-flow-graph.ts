import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { appendFile, link, lstat, mkdir, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { MemoryValueStore } from "../data/memory-value-store.js";
import { ContextControl, type Stores } from "../context_control/service.js";
import { ENTITIES, modelId, readContextControlModels, storeId, type Entity } from "../context_control/model-assets.js";
import { checkModelDefinition } from "../project/model-validation.js";
import { validateGraphBody } from "../context_control/graph-content.js";
import { projectGraphRound } from "../context_control/graph-review.js";
import { resolvedArtifact } from "../context_control/schema-contract.js";
import { ensureRecord, publishImportedRun, recordDigest, recordKey, recordPlan, type ImportedRunRecords, type ImportStores, type PlannedRecord, type PublishErrors } from "../context_control/import-publish.js";
import { textContent, type External, type Run, type Step } from "../context_control/types.js";
import { currentFingerprint, discoverLegacyRuns, readLegacyRun, type LegacyRoots, type LegacyRunEntry, type LegacyRunSource } from "./legacy-flow-run-source.js";
import { selectGraphProcedure, type ProcedureInput } from "./run-flow-graph-procedure.js";
import { rebuildHistory, type HistoryNotice, type RunHistory } from "./run-flow-graph-history.js";

/**
 * Use case of `memsphere migrate run-flow-graph`: per legacy flow Run, check, build the graph Run in memory,
 * publish it into the Project's graph Run Stores (Run record last) and move the legacy Run into the backup.
 * Each Run is independent and all-or-nothing; a published Run carries a claim External that proves which
 * legacy source it came from, which is what makes an interrupted Run resumable.
 */

export type MigrationIssue = { code: string; path?: string; detail?: string };
export type MigrationStatus = "ready" | "resumable" | "blocked" | "converted" | "resumed" | "failed";
export type MigrationStage = "check" | "build" | "publish" | "move";
export type RunOutcome = {
  runId: string; status: MigrationStatus; issues: MigrationIssue[]; notices: HistoryNotice[];
  archived?: boolean; backup?: string;
  stage?: MigrationStage; effects?: { graphPublished: boolean | "unknown"; sourceLocation: "original" | "partial" | "backup" };
};
export type MigrationResult = { mode: "check" | "write"; runs: RunOutcome[]; manifest?: string };

/**
 * The graph Run Stores of the Project. `open(false)` never creates anything (undefined: no Stores exist yet);
 * `open(true)` creates them and is called only right before the first publication.
 */
export type GraphTarget = { open(write: boolean): Promise<ImportStores | undefined>; fingerprint(): Promise<string> };
/** Test-only fault points; production callers never pass them. */
export type MigrationHooks = {
  stores?: (stores: ImportStores) => ImportStores;
  beforePublish?: (runId: string) => Promise<void> | void;
  afterPublish?: (runId: string) => Promise<void> | void;
  beforeMove?: (runId: string) => Promise<void> | void;
  betweenMoves?: (runId: string) => Promise<void> | void;
};
export type MigrationEnv = LegacyRoots & {
  projectRoot: string; target: GraphTarget; procedure: Omit<ProcedureInput, "file">;
  now: () => Date; probe?: (pid: number) => void; hooks?: MigrationHooks;
};
export type MigrationOptions = { mode: "check" | "write"; runIds?: string[]; procedureFile?: { path: string; text: string } };

export class MigrationCommandError extends Error {
  constructor(readonly code: "INVALID_ARGUMENT" | "MIGRATION_LOCKED", message: string, readonly details?: Record<string, unknown>) { super(message); }
}

export const MIGRATION_SOURCE_KIND = "legacy-flow-run";
export const migrationClaimId = (runId: string) => `external-flow-run-migration-${createHash("sha256").update(runId).digest("hex").slice(0, 32)}`;
/** The provenance and publication plan of one converted Run, stored as its claim External. */
export type MigrationClaim = { kind: typeof MIGRATION_SOURCE_KIND; sourceRunId: string; sourceFingerprint: string; archived: boolean; planDigest: string; plan: PlannedRecord[] };

export function lockPath(projectRoot: string) { return join(projectRoot, "migrations", "run-flow-graph.lock"); }

// ---------------------------------------------------------------------------
// Building one graph Run in memory.
// ---------------------------------------------------------------------------

const validators = (async () => new Map(await Promise.all(readContextControlModels().map(async asset =>
  [asset.entity, (await checkModelDefinition({}, { modelRef: asset.id, source: asset.source, definition: asset.definition })).runtime!] as const))))();

async function memoryStores(): Promise<Stores> {
  const runtimes = await validators;
  return Object.fromEntries(ENTITIES.map(entity => [entity, new MemoryValueStore(storeId(entity), modelId(entity), value => { runtimes.get(entity)!.reflect(value); })])) as unknown as Stores;
}
const noContent = async () => { throw new Error("A converted Run carries only inline content"); };
/** Imports never read the clock or start workers; either would be a defect that leaks the current time or a process. */
const importRuntime = {
  now: () => { throw new Error("A history import must not read the current time"); },
  workers: new Proxy({}, { get() { throw new Error("A history import must not start a Worker"); } })
} as unknown as ConstructorParameters<typeof ContextControl>[2];

async function readAll(stores: Stores, runId: string): Promise<ImportedRunRecords> {
  const rows = async <T>(entity: Entity): Promise<T[]> => {
    const out: T[] = []; let cursor: string | undefined;
    do {
      const page = await stores[entity].list({}, { limit: 1000, cursor });
      for (const item of page.items) if (entity === "run" ? item.id === runId : item.id.startsWith(`${runId}/`)) out.push((await stores[entity].get({}, item.id))!.value as T);
      cursor = page.nextCursor;
    } while (cursor);
    return out;
  };
  const [run] = await rows<Run>("run");
  return { run, steps: await rows("step"), artifacts: await rows("artifact"), externals: await rows("external"), reviews: await rows("review") };
}

type Built = { ok: true; records: ImportedRunRecords; notices: HistoryNotice[] } | { ok: false; issues: MigrationIssue[] };

/** Select the Procedure, rebuild the history, check every accepted Artifact, import into validating memory Stores and read the result back. */
export async function buildGraphRun(source: LegacyRunSource, procedure: ProcedureInput): Promise<Built> {
  const selection = await selectGraphProcedure(source, procedure);
  if (!selection.ok) return selection;
  const selected = selection.selected;
  const rebuilt = await rebuildHistory(source, selected);
  if (!rebuilt.ok) return rebuilt;
  const history = rebuilt.history;
  const runShape = { id: source.run.id, schemaContracts: history.run.schemaContracts } as Run;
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
      ...(completion.history ? { history: completion.history } : {}), ...(completion.businessReceipt ? { businessReceipt: completion.businessReceipt } : {}) });
    if (history.unfinished) {
      const u = history.unfinished;
      await graph.importUnfinished(runId, u.stepId, u.state === "running" ? { state: "running" } : { state: u.state, artifact: u.artifact, history: u.history });
    }
    await graph.finishImport(runId, history.terminal);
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
  constructor(readonly stage: MigrationStage, message: string, readonly graphPublished: boolean | "unknown" = false, readonly sourceLocation: "original" | "partial" | "backup" = "original") { super(message); }
}
const publishErrors = (stage: MigrationStage): PublishErrors => ({
  conflict: message => new RunFailure(stage, message),
  unknown: (what, cause) => new RunFailure(stage, `Write result unknown while ${what}: ${(cause as Error)?.message ?? String(cause)}`, what === "publishing the Run record" ? "unknown" : false)
});

export function migrationClaim(source: LegacyRunSource, records: ImportedRunRecords): MigrationClaim {
  const plan = recordPlan(records);
  return { kind: MIGRATION_SOURCE_KIND, sourceRunId: source.run.id, sourceFingerprint: source.fingerprint, archived: source.entry.location === "archived",
    planDigest: recordDigest(plan), plan };
}
function claimExternal(runId: string, claim: MigrationClaim, capturedAt: string): External {
  return { id: migrationClaimId(runId), runId, source: `memsphere migrate run-flow-graph · ${runId}`, capturedAt, content: textContent(JSON.stringify(claim), "application/json") };
}
export function readMigrationClaim(external: External | undefined): MigrationClaim | undefined {
  try {
    const value = JSON.parse(external?.content?.payload.content ?? "") as MigrationClaim;
    return value?.kind === MIGRATION_SOURCE_KIND && typeof value.sourceRunId === "string" && typeof value.sourceFingerprint === "string" && Array.isArray(value.plan) ? value : undefined;
  } catch { return undefined; }
}
const sameSource = (claim: MigrationClaim | undefined, runId: string, fingerprint: string, archived: boolean) =>
  claim !== undefined && claim.sourceRunId === runId && claim.sourceFingerprint === fingerprint && claim.archived === archived;

async function targetState(stores: ImportStores | undefined, runId: string) {
  if (!stores) return { run: undefined, claim: undefined, external: undefined };
  const run = (await stores.run.get({}, runId))?.value as Run | undefined;
  const external = (await stores.external.get({}, recordKey("external", runId, migrationClaimId(runId))))?.value as External | undefined;
  return { run, external, claim: readMigrationClaim(external) };
}

/**
 * Write the claim first, then the planned records, then the Run record. A claim left by an earlier attempt for the
 * same source but another plan (for example another --procedure) is cleaned up record by record from its own plan.
 */
async function publish(stores: ImportStores, source: LegacyRunSource, records: ImportedRunRecords, beforePublish: () => Promise<void>): Promise<void> {
  const runId = source.run.id, claim = migrationClaim(source, records);
  const external = claimExternal(runId, claim, source.run.endedAt);
  const errors = publishErrors("publish");
  const existing = await targetState(stores, runId);
  if (existing.external) {
    if (!sameSource(existing.claim, runId, source.fingerprint, claim.archived))
      throw new RunFailure("publish", `Records under Run ${runId} were left by a different source; they are kept, resolve them by hand`);
    if (existing.claim!.planDigest !== claim.planDigest) {
      for (const planned of existing.claim!.plan) {
        if (planned.entity === "run") continue;
        const key = recordKey(planned.entity, runId, planned.id);
        const row = await stores[planned.entity].get({}, key);
        if (!row) continue;
        if (recordDigest(row.value) !== planned.digest) throw new RunFailure("publish", `${planned.entity} ${planned.id} changed after an earlier attempt; it is kept, resolve it by hand`);
        await stores[planned.entity].delete({}, key);
      }
      await stores.external.delete({}, recordKey("external", runId, external.id));
    }
  }
  await ensureRecord(stores, "external", runId, external, errors);
  await publishImportedRun(stores, records, { errors, extra: [{ entity: "external", id: external.id, digest: recordDigest(external) }], beforePublish });
}

// ---------------------------------------------------------------------------
// Moving the legacy Run into the backup without ever overwriting.
// ---------------------------------------------------------------------------

const missing = async (path: string) => lstat(path).then(() => false, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return true; throw error; });
async function sameFile(a: string, b: string) {
  try { const [x, y] = [await lstat(a, { bigint: true }), await lstat(b, { bigint: true })]; return x.ino === y.ino && x.dev === y.dev; }
  catch { return false; }
}

/** Commit a directory rename only when the target does not exist; an existing target is never replaced. */
export async function renameDirectoryExclusive(from: string, to: string): Promise<void> {
  if (!await missing(to)) throw Object.assign(new Error(`Target already exists: ${to}`), { code: "EEXIST" });
  if (process.platform === "win32") { await rename(from, to); return; } // Windows never replaces a directory on rename.
  // POSIX rename replaces an empty directory: reserve the name exclusively first, so an existing one fails here.
  await mkdir(to);
  try { await rename(from, to); }
  catch (error) { await rmdir(to).catch(() => undefined); throw error; }
}

/** Commit a file move only when the target does not exist (link fails on an existing name), then drop the source name. */
export async function moveFileExclusive(from: string, to: string): Promise<void> {
  if (!await sameFile(from, to)) await link(from, to);
  await unlink(from);
}

async function moveToBackup(entry: LegacyRunEntry, backup: string, hooks: MigrationHooks | undefined): Promise<void> {
  if (!await missing(backup)) throw new RunFailure("move", `The backup target already exists: ${backup}`, true);
  await mkdir(dirname(backup), { recursive: true });
  const legacyMain = join(entry.root, `${entry.id}.json`), directoryMain = join(entry.directory, `${entry.id}.json`);
  try {
    if (entry.layout === "legacy-file" || await sameFile(legacyMain, directoryMain)) {
      // In place to the directory layout first; flow reads it, so an interruption leaves a complete legacy Run.
      await mkdir(entry.directory, { recursive: true });
      await moveFileExclusive(legacyMain, directoryMain);
      await hooks?.betweenMoves?.(entry.id);
    }
  } catch (error) { throw new RunFailure("move", `Cannot move ${legacyMain} into its Run directory: ${(error as Error).message}`, true, "original"); }
  try { await renameDirectoryExclusive(entry.directory, backup); }
  catch (error) { throw new RunFailure("move", `Cannot move ${entry.directory} to ${backup}: ${(error as Error).message}`, true, entry.layout === "legacy-file" ? "partial" : "original"); }
}

// ---------------------------------------------------------------------------
// The batch.
// ---------------------------------------------------------------------------

async function acquireLock(projectRoot: string, startedAt: string) {
  const path = lockPath(projectRoot);
  await mkdir(dirname(path), { recursive: true });
  const holder = { pid: process.pid, hostname: hostname(), startedAt };
  let handle;
  try { handle = await open(path, "wx"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const current = await readFile(path, "utf8").then(text => JSON.parse(text) as unknown, () => undefined);
    throw new MigrationCommandError("MIGRATION_LOCKED", `Another run-flow-graph migration holds ${path}; if that process no longer exists, delete the lock file and run again`, { lockPath: path, holder: current });
  }
  try { await handle.writeFile(JSON.stringify(holder)); } finally { await handle.close(); }
  return async () => {
    const current = await readFile(path, "utf8").catch(() => undefined);
    if (current === JSON.stringify(holder)) await unlink(path).catch(() => undefined);
  };
}

const stamp = (date: Date) => date.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

export async function migrateRunFlowGraph(env: MigrationEnv, options: MigrationOptions): Promise<MigrationResult> {
  const discovered = await discoverLegacyRuns(env);
  const byId = new Map(discovered.map(entry => [entry.id, entry]));
  const unknown = (options.runIds ?? []).filter(id => !byId.has(id));
  if (unknown.length) throw new MigrationCommandError("INVALID_ARGUMENT", `No legacy flow Run ${unknown.join(", ")} in this Project`, { runIds: unknown });
  const selected = options.runIds?.length ? [...new Set(options.runIds)].map(id => byId.get(id)!) : discovered;
  const procedure: ProcedureInput = { ...env.procedure, ...(options.procedureFile ? { file: options.procedureFile } : {}) };
  const write = options.mode === "write";
  const startedAt = env.now();
  const release = write ? await acquireLock(env.projectRoot, startedAt.toISOString()) : undefined;
  try {
    const wrap = (opened: ImportStores | undefined) => opened && env.hooks?.stores ? env.hooks.stores(opened) : opened;
    // Stores are created only when a Run is actually published, so a write that converts nothing leaves no trace.
    let stores = wrap(await env.target.open(false));
    let storeSet = write && stores ? await env.target.fingerprint() : undefined;
    const writableStores = async () => {
      if (!stores) { stores = wrap(await env.target.open(true)); storeSet = await env.target.fingerprint(); }
      if (!stores) throw new RunFailure("publish", "The Project has no graph Run Stores to publish into");
      return stores;
    };
    const folder = join(env.projectRoot, "migrations", "run-flow-graph", stamp(startedAt));
    const manifest = join(folder, "manifest.jsonl");
    const runs: RunOutcome[] = [];
    let stopped: string | undefined;
    for (const entry of selected) {
      const outcome = stopped
        ? { runId: entry.id, status: "failed" as const, issues: [{ code: "store_set_changed", detail: stopped }], notices: [], stage: "check" as const, effects: { graphPublished: false, sourceLocation: "original" as const } }
        : await processRun(entry);
      runs.push(outcome);
      if (write && (outcome.status === "converted" || outcome.status === "resumed" || outcome.status === "failed")) {
        await mkdir(folder, { recursive: true });
        await appendFile(manifest, JSON.stringify({ at: env.now().toISOString(), ...outcome }) + "\n");
      }
    }
    return { mode: options.mode, runs, ...(write && runs.some(r => r.status !== "blocked") ? { manifest } : {}) };

    async function processRun(entry: LegacyRunEntry): Promise<RunOutcome> {
      const base = { runId: entry.id, issues: [] as MigrationIssue[], notices: [] as HistoryNotice[], ...(entry.location === "archived" ? { archived: true } : {}) };
      const read = await readLegacyRun(entry, { probe: env.probe });
      const fingerprint = read.ok ? read.source.fingerprint : read.fingerprint;
      const target = await targetState(stores, entry.id);
      let resumable = false;
      if (target.run) {
        if (fingerprint && sameSource(target.claim, entry.id, fingerprint, entry.location === "archived")) resumable = true;
        else return { ...base, status: "blocked", issues: [{ code: "run_id_conflict", path: entry.id,
          detail: target.claim ? "A graph Run with this id was converted from a different legacy record (its content or archive state changed); both are kept"
            : "A graph Run with this id already exists and was not converted from this legacy Run; both are kept" }] };
      }
      if (!resumable && !read.ok) return { ...base, status: "blocked", issues: read.issues };
      let notices: HistoryNotice[] = [];
      if (!resumable) {
        const built = await buildGraphRun((read as { source: LegacyRunSource }).source, procedure);
        if (!built.ok) return { ...base, status: "blocked", issues: built.issues };
        notices = built.notices;
        if (!write) return { ...base, notices, status: "ready" };
        const failed = (error: unknown): RunOutcome => {
          const failure = error instanceof RunFailure ? error : new RunFailure("publish", (error as Error)?.message ?? String(error));
          return { ...base, notices, status: "failed", stage: failure.stage, issues: [{ code: "write_failed", detail: failure.message }], effects: { graphPublished: failure.graphPublished, sourceLocation: failure.sourceLocation } };
        };
        try {
          await publish(await writableStores(), (read as { source: LegacyRunSource }).source, built.records, async () => {
            if (await env.target.fingerprint() !== storeSet) { stopped = "The Project's StoreSet configuration changed during the migration; rerun it"; throw new RunFailure("publish", stopped); }
            await env.hooks?.beforePublish?.(entry.id);
          });
        } catch (error) { return failed(error); }
        try { await env.hooks?.afterPublish?.(entry.id); }
        catch (error) { return failed(new RunFailure("move", (error as Error).message, true)); }
      } else if (!write) return { ...base, status: "resumable", notices: [] };
      // Published (now or by an interrupted earlier run): move the legacy Run into the backup.
      const backup = join(folder, "backup", entry.id);
      try {
        await env.hooks?.beforeMove?.(entry.id);
        if (await env.target.fingerprint() !== storeSet) { stopped = "The Project's StoreSet configuration changed during the migration; rerun it"; throw new RunFailure("move", stopped, true); }
        if (await currentFingerprint(entry).catch(() => undefined) !== fingerprint) throw new RunFailure("move", "The legacy Run changed or moved after it was checked; it is kept where it is", true);
        await moveToBackup(entry, backup, env.hooks);
      } catch (error) {
        const failure = error instanceof RunFailure ? error : new RunFailure("move", (error as Error).message, true);
        return { ...base, notices, status: "failed", stage: failure.stage, issues: [{ code: "write_failed", detail: failure.message }], effects: { graphPublished: failure.graphPublished, sourceLocation: failure.sourceLocation } };
      }
      return { ...base, notices, status: resumable ? "resumed" : "converted", backup };
    }
  } finally { await release?.(); }
}

export function summarize(result: MigrationResult): Record<string, number> {
  const count = (status: MigrationStatus) => result.runs.filter(run => run.status === status).length;
  return result.mode === "check"
    ? { ready: count("ready"), resumable: count("resumable"), blocked: count("blocked"), failed: count("failed") }
    : { converted: count("converted"), resumed: count("resumed"), blocked: count("blocked"), failed: count("failed") };
}
/** Non-zero whenever a Run still needs attention. */
export const exitCode = (result: MigrationResult) => result.runs.some(run => run.status === "blocked" || run.status === "failed") ? 1 : 0;
