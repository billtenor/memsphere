import { readFile } from "node:fs/promises";
import { readConfig } from "../config.js";
import { createMemoryCatalogForConfig } from "../memory/factory.js";
import { MemoryNotFoundError } from "../memory/catalog.js";
import type { MemoryKind } from "../memory/kinds.js";
import { openContextControl } from "../project/context-control.js";
import { storeConfigFingerprint } from "../snapshot/stores.js";
import { exitCode, migrateRunFlowGraph, MigrationCommandError, summarize, type MigrationResult, type RunOutcome } from "../migration/run-flow-graph.js";
import type { ProjectMemory } from "../migration/run-flow-graph-procedure.js";
import { cliCommand, commandFacts, savedResult } from "./output.js";
import { ProcedureFlowGraphError } from "./migrate-procedure-flow-graph.js";

/**
 * `memsphere migrate run-flow-graph --check|--write [--run <id>]... [--procedure <file>]`: converts finished legacy
 * flow Runs of the current Project into graph Runs and moves each converted legacy Run into a backup.
 *
 * Kept apart from commands/migrate.ts and commands/run.ts on purpose: those load the flow runtime, which this
 * command must not depend on so it keeps working after flow is removed.
 */

export type RunFlowGraphOptions = { check?: boolean; write?: boolean; run?: string[]; procedure?: string };

const invalid = (message: string, code: string, path: string) =>
  Object.assign(new Error(message), { code: "INVALID_ARGUMENT", issues: [{ code, path: [path] }] });

export async function migrateRunFlowGraphCommand(options: RunFlowGraphOptions) {
  if (Boolean(options.check) === Boolean(options.write)) throw invalid("choose exactly one of --check or --write", "mode_required", "--check");
  const runIds = options.run ?? [];
  if (options.procedure !== undefined && runIds.length !== 1) throw invalid("--procedure needs exactly one --run", "procedure_needs_one_run", "--procedure");
  let procedureFile: { path: string; text: string } | undefined;
  if (options.procedure !== undefined) {
    try { procedureFile = { path: options.procedure, text: await readFile(options.procedure, "utf8") }; }
    catch (error) { throw new ProcedureFlowGraphError("INPUT_UNREADABLE", `Cannot read ${options.procedure}`, { cause: (error as NodeJS.ErrnoException).code }, { cause: error }); }
  }
  const config = await readConfig();
  if (!config.project) throw invalid("run this command inside a Project", "project_required", "--project");
  const catalog = createMemoryCatalogForConfig(config);
  const project: ProjectMemory = {
    async read(reference, kind) {
      try { return await catalog.read(reference, { kind: kind as MemoryKind }); }
      catch (error) { if (error instanceof MemoryNotFoundError) return undefined; throw error; }
    }
  };
  const projectName = config.project.name;
  const mode = options.write ? "write" as const : "check" as const;
  let result: MigrationResult;
  try {
    result = await migrateRunFlowGraph({
      projectRoot: config.scopeRoot, runsRoot: config.runsRoot, archiveRoot: config.archiveRoot,
      target: {
        // --check never creates Stores: without an active context_control StoreSet nothing can conflict yet.
        open: async write => write ? (await openContextControl(config.scopeRoot, true))!.stores
          : (await openContextControl(config.scopeRoot, false).catch(() => undefined))?.stores,
        fingerprint: () => storeConfigFingerprint(projectName, config.homeRoot)
      },
      procedure: { project }, now: () => new Date()
    }, { mode, ...(runIds.length ? { runIds } : {}), ...(procedureFile ? { procedureFile } : {}) });
  } catch (error) {
    if (error instanceof MigrationCommandError && error.code === "INVALID_ARGUMENT") throw invalid(error.message, "unknown_run", "--run");
    if (error instanceof MigrationCommandError) throw Object.assign(new Error(error.message), { code: error.code, details: { path: (error.details as { lockPath?: string }).lockPath } });
    throw error;
  }
  if (exitCode(result)) process.exitCode = 1;
  // When the receipt cannot be printed after writing, the read-only way back is --check plus the manifest.
  const saved = result.manifest ? savedResult(result.manifest, ["migrate", "run-flow-graph", "--check"], projectName) : undefined;
  return commandFacts(() => runFlowGraphReceipt(result, projectName), saved ? { saved } : {});
}

export function runFlowGraphReceipt(result: MigrationResult, project?: string) {
  const scope = project ? ["--project", project] : [];
  const pending = result.runs.some(run => run.status === "ready" || run.status === "resumable");
  const retry = result.runs.some(run => run.status === "failed");
  const next = result.mode === "check" && pending ? cliCommand([...scope, "migrate", "run-flow-graph", "--write"])
    : result.mode === "write" && retry ? cliCommand([...scope, "migrate", "run-flow-graph", "--check"]) : undefined;
  return {
    mode: result.mode, runCount: result.runs.length, summary: summarize(result),
    runs: result.runs.map(run => publicRun(run, scope)),
    ...(result.manifest ? { manifest: result.manifest } : {}),
    ...(next ? { nextAction: next } : {})
  };
}

function publicRun(run: RunOutcome, scope: string[]) {
  // An unknown Run record write is verified with --check first; any other failure is retried for that Run.
  const retry = run.status !== "failed" ? undefined : run.effects?.graphPublished === "unknown"
    ? cliCommand([...scope, "migrate", "run-flow-graph", "--check", "--run", run.runId])
    : cliCommand([...scope, "migrate", "run-flow-graph", "--write", "--run", run.runId]);
  return {
    runId: run.runId, status: run.status, ...(run.archived ? { archived: true } : {}),
    issues: run.issues.map(issue => ({ code: issue.code, ...(issue.path ? { path: issue.path } : {}), ...(issue.detail ? { detail: issue.detail } : {}) })),
    notices: run.notices.map(notice => ({ code: notice.code, message: notice.message, paths: notice.paths })),
    ...(run.stage ? { stage: run.stage } : {}),
    ...(run.effects ? { effects: { graphPublished: run.effects.graphPublished, sourceLocation: run.effects.sourceLocation } } : {}),
    ...(run.backup ? { backup: run.backup } : {}),
    ...(retry ? { nextAction: retry } : {})
  };
}
