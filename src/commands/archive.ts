import {
  archiveRun,
  listArchived,
  restoreRun,
  type ArchiveKind
} from "../archive/store.js";
import { readConfig } from "../config.js";
import { resolve } from "node:path";
import { compareStrings, parseListLimit, type PaginationOptions } from "../pagination.js";
import { z } from "zod";
import { savedResult, commandFacts, paginateCliItems } from "./output.js";

const archiveListResult = z.object({
  items: z.array(z.object({
    kind: z.enum(["runs", "changes"]),
    id: z.string(),
    archivedAt: z.string().optional(),
    retiredFlow: z.literal(true).optional()
  }).strict()),
  nextCursor: z.string().optional()
}).strict();

const archiveRunResult = z.object({ runId: z.string(), archived: z.boolean(), moved: z.boolean() }).strict();
const archiveMigrateResult = z.object({
  movedCount: z.number().int(), remainingCount: z.number().int(),
  failures: z.array(z.object({ runId: z.string(), reason: z.string() }).strict()).optional()
}).strict();
import { findRetiredFlowRun, retiredFlowRoots } from "../run/retired-flow-run.js";
import { openContextControl } from "../project/context-control.js";
import { archiveRunRecords, migrateArchivedRuns, openRunArchive, restoreRunRecords } from "../project/run-archive.js";
import type { MemsphereConfig } from "../config.js";

async function contextArchiveRun(config: MemsphereConfig, id: string) {
  const service = config.project && await openContextControl(config.scopeRoot);
  const run = service && await service.findRun(id);
  if (!run) return undefined;
  if (await findRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), id)) throw new Error("Run ID exists in both storage sources");
  return { service: service!, run };
}

export async function archiveListCommand(kind?: string, options: PaginationOptions & { output?: "text" | "json" } = {}) {
  parseListLimit(options.limit);
  const normalizedKind = normalizeArchiveKind(kind);
  const config = await readConfig();
  // File archives hold only retired flow Runs, listed as needing migration.
  const entries: Array<Awaited<ReturnType<typeof listArchived>>[number] & { retiredFlow?: true }> = (await listArchived({
    archiveRoot: config.archiveRoot,
    kind: normalizedKind
  })).map(entry => entry.kind === "runs" ? { ...entry, retiredFlow: true as const } : entry);
  if (!normalizedKind || normalizedKind === "runs") {
    const service = config.project && await openContextControl(config.scopeRoot);
    if (service) for (const run of await service.listRuns()) {
      await contextArchiveRun(config, run.id);
      if (run.archived) entries.push({ kind: "runs", id: run.id, path: `context_control/runs/${run.id}` });
    }
  }
  const page = paginateCliItems(entries.sort((a, b) => compareStrings(b.archivedAt ?? b.id, a.archivedAt ?? a.id)
    || compareStrings(a.kind, b.kind) || compareStrings(a.id, b.id)), options, {
    command: "archive list", scope: { archiveRoot: resolve(config.archiveRoot) }, filters: { kind: normalizedKind }
  }, "established");
  return commandFacts(() => archiveListResult.parse({
    items: page.items.map(({ kind, id, archivedAt, retiredFlow }) => ({ kind, id, archivedAt, ...(retiredFlow ? { retiredFlow } : {}) })),
    nextCursor: page.nextCursor
  }));
}

/** A retired flow Run is a file archive of its own; every other Run belongs to the Project's Run Stores. */
async function retiredRunOnly(config: MemsphereConfig, id: string) {
  const retired = await findRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), id);
  if (retired) await contextArchiveRun(config, id);
  return retired;
}

export async function archiveRunCommand(id: string) {
  const config = await readConfig();
  const retired = await retiredRunOnly(config, id);
  const { moved } = config.project && !retired ? await archiveRunRecords(await openRunArchive(config.scopeRoot), id)
    : (await archiveRun({ archiveRoot: config.archiveRoot, runsRoot: config.runsRoot, id }), { moved: retired?.state !== "archived" });
  return commandFacts(() => archiveRunResult.parse({ runId: id, archived: true, moved }), { saved: savedResult(id, ["archive", "list"]) });
}

export async function archiveRestoreRunCommand(id: string) {
  const config = await readConfig();
  const retired = await retiredRunOnly(config, id);
  const context = config.project && !retired;
  const { moved } = context ? await restoreRunRecords(await openRunArchive(config.scopeRoot), id)
    : (await restoreRun({ archiveRoot: config.archiveRoot, runsRoot: config.runsRoot, id }), { moved: retired?.state === "archived" });
  // A restored flow Run cannot be shown; it is listed again as needing migration.
  return commandFacts(() => archiveRunResult.parse({ runId: id, archived: false, moved }), { saved: savedResult(id, context ? ["run", "show", "--run", id] : ["run", "status"]) });
}

/** Move archived Runs still in the current Stores to the archive Stores. Exits with 1 while any is left. */
export async function archiveMigrateCommand() {
  const config = await readConfig();
  const result = await migrateArchivedRuns(await openRunArchive(config.scopeRoot));
  if (result.remainingCount) process.exitCode = 1;
  return commandFacts(() => archiveMigrateResult.parse(result), { locale: config.language });
}

function normalizeArchiveKind(kind: string | undefined): ArchiveKind | undefined {
  if (kind === undefined) return undefined;
  if (kind === "runs" || kind === "changes") return kind;
  throw new TypeError(`unknown archive kind "${kind}". Expected: runs or changes`);
}
