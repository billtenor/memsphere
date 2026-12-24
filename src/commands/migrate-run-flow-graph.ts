import { readFile } from "node:fs/promises";
import { readConfig } from "../config.js";
import { createMemoryCatalogForConfig } from "../memory/factory.js";
import { MemoryNotFoundError } from "../memory/catalog.js";
import type { MemoryKind } from "../memory/kinds.js";
import { openResolvedGroup, resolveStoreSetGroup, storeConfigFingerprint } from "../snapshot/stores.js";
import { openContextControlArchive } from "../project/context-control.js";
import { exitCode, migrateRunFlowGraph, MigrationCommandError, summarize, type MigrationResult, type RunOutcome } from "../migration/run-flow-graph.js";
import type { ProjectMemory } from "../migration/run-flow-graph-procedure.js";
import { cliCommand, commandFacts } from "./output.js";
import { ProcedureFlowGraphError } from "./migrate-procedure-flow-graph.js";

/**
 * `memsphere migrate run-flow-graph --check|--write --to-project <name> [--to-store-set <id>] [--run <id>]... [--procedure <file>]`:
 * exports finished legacy flow Runs of the current Project, converted to graph Runs under new Run ids, into the Run
 * Stores of another Project. The legacy Runs are only read.
 *
 * Kept apart from commands/migrate.ts and commands/run.ts on purpose: those load the flow runtime, which this
 * command must not depend on so it keeps working after flow is removed.
 */

export type RunFlowGraphOptions = { check?: boolean; write?: boolean; toProject?: string; toStoreSet?: string; run?: string[]; procedure?: string };
export type RunFlowGraphTarget = { project: string; storeSet: string };

const invalid = (message: string, code: string, path: string) =>
  Object.assign(new Error(message), { code: "INVALID_ARGUMENT", issues: [{ code, path: [path] }] });

export async function migrateRunFlowGraphCommand(options: RunFlowGraphOptions) {
  if (Boolean(options.check) === Boolean(options.write)) throw invalid("choose exactly one of --check or --write", "mode_required", "--check");
  const toProject = options.toProject?.trim();
  if (!toProject) throw invalid("--to-project is required", "target_required", "--to-project");
  const runIds = options.run ?? [];
  if (options.procedure !== undefined && runIds.length !== 1) throw invalid("--procedure needs exactly one --run", "procedure_needs_one_run", "--procedure");
  let procedureFile: { path: string; text: string } | undefined;
  if (options.procedure !== undefined) {
    try { procedureFile = { path: options.procedure, text: await readFile(options.procedure, "utf8") }; }
    catch (error) { throw new ProcedureFlowGraphError("INPUT_UNREADABLE", `Cannot read ${options.procedure}`, { cause: (error as NodeJS.ErrnoException).code }, { cause: error }); }
  }
  const config = await readConfig();
  if (!config.project) throw invalid("run this command inside a Project", "project_required", "--project");
  const sourceProject = config.project.name;
  if (toProject === sourceProject) throw invalid("--to-project must name another Project; the source Project is never written", "target_is_source", "--to-project");
  // The same target resolution and opening as run snapshot; the configuration is fingerprinted before resolving.
  const baseline = await storeConfigFingerprint(toProject, config.homeRoot);
  const group = await resolveStoreSetGroup({ project: toProject, ...(options.toStoreSet !== undefined ? { storeSet: options.toStoreSet } : {}) },
    { home: config.homeRoot, currentProject: sourceProject, label: "Target" });
  const catalog = createMemoryCatalogForConfig(config);
  const project: ProjectMemory = {
    async read(reference, kind) {
      try { return await catalog.read(reference, { kind: kind as MemoryKind }); }
      catch (error) { if (error instanceof MemoryNotFoundError) return undefined; throw error; }
    }
  };
  const mode = options.write ? "write" as const : "check" as const;
  let result: MigrationResult;
  try {
    result = await migrateRunFlowGraph({
      sourceProject, runsRoot: config.runsRoot, archiveRoot: config.archiveRoot,
      target: {
        // Reading never creates a Store location: a target StoreSet whose locations do not exist yet holds nothing.
        open: async write => write ? (await openResolvedGroup(group, true)).stores
          : (await openResolvedGroup(group, false).catch((error: { code?: string }) => { if (error?.code === "SNAPSHOT_SOURCE_NOT_FOUND") return undefined; throw error; }))?.stores,
        archive: async () => (await openContextControlArchive(group.root))?.stores,
        baseline,
        fingerprint: () => storeConfigFingerprint(group.project, config.homeRoot)
      },
      procedure: { project }
    }, { mode, ...(runIds.length ? { runIds } : {}), ...(procedureFile ? { procedureFile } : {}) });
  } catch (error) {
    if (error instanceof MigrationCommandError) throw invalid(error.message, "unknown_run", "--run");
    throw error;
  }
  if (exitCode(result)) process.exitCode = 1;
  return commandFacts(() => runFlowGraphReceipt(result, { project: group.project, storeSet: group.storeSet }, sourceProject,
    { runIds, ...(options.procedure !== undefined ? { procedure: options.procedure } : {}) }), { locale: config.language });
}

/** What the invocation selected; follow-up commands keep it, and always name the resolved StoreSet. */
export type RunFlowGraphScope = { runIds?: string[]; procedure?: string };

export function runFlowGraphReceipt(result: MigrationResult, target: RunFlowGraphTarget, project?: string, scope: RunFlowGraphScope = {}) {
  const procedure = scope.procedure !== undefined ? ["--procedure", scope.procedure] : [];
  const command = (mode: "--check" | "--write", runId?: string) => cliCommand([...(project ? ["--project", project] : []), "migrate", "run-flow-graph", mode,
    "--to-project", target.project, "--to-store-set", target.storeSet,
    ...(runId ? ["--run", runId] : (scope.runIds ?? []).flatMap(id => ["--run", id])), ...procedure]);
  const pending = result.runs.some(run => run.status === "ready");
  const retry = result.runs.some(run => run.status === "failed");
  // A --check whose checks did not all finish is checked again before anything is written.
  const next = retry ? command("--check") : result.mode === "check" && pending ? command("--write") : undefined;
  return {
    mode: result.mode, target, runCount: result.runs.length, summary: summarize(result),
    runs: result.runs.map(run => publicRun(run, result.mode, command)),
    ...(next ? { nextAction: next } : {})
  };
}

function publicRun(run: RunOutcome, mode: MigrationResult["mode"], command: (mode: "--check" | "--write", runId?: string) => ReturnType<typeof cliCommand>) {
  // An unknown Run record write is verified with --check first; any other failure is retried for that Run.
  // A --check stays read-only: its failures are retried with --check.
  const retry = run.status !== "failed" ? undefined : command(mode === "check" || run.effects?.graphPublished === "unknown" ? "--check" : "--write", run.runId);
  return {
    runId: run.runId, status: run.status, ...(run.targetRunId ? { targetRunId: run.targetRunId } : {}),
    ...(run.reused ? { reused: true } : {}), ...(run.archived ? { archived: true } : {}),
    issues: run.issues.map(issue => ({ code: issue.code, ...(issue.path ? { path: issue.path } : {}), ...(issue.detail ? { detail: issue.detail } : {}) })),
    notices: run.notices.map(notice => ({ code: notice.code, message: notice.message, paths: notice.paths })),
    ...(run.stage ? { stage: run.stage } : {}),
    ...(run.effects ? { graphPublished: run.effects.graphPublished } : {}),
    ...(retry ? { nextAction: retry } : {})
  };
}
