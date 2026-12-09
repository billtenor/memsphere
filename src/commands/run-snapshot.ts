import { z } from "zod";
import { readConfig } from "../config.js";
import { failure } from "../context_control/errors.js";
import { exportRun, verifyRunExport } from "../context_control/run-export.js";
import { openContextControl } from "../project/context-control.js";
import { withContextControlAccess } from "../project/context-control-access.js";
import { createSnapshot, parseSnapshotAt, parseSnapshotCreateRequest, summarizeClaim } from "../snapshot/service.js";
import { cliCommand, commandFacts } from "./output.js";

export type SnapshotCreateOptions = {
  fromProject?: string; fromStoreSet?: string; toProject?: string; toStoreSet?: string;
  sourceRun?: string; snapshotAt?: string; tier?: string; requestId?: string;
  name?: string; purpose?: string; tag?: string[]; originBatch?: string; originTask?: string; parentRun?: string;
  output?: "text" | "json";
};
export type RunExportOptions = { run?: string; out?: string; output?: "text" | "json" };
export type RunExportVerifyOptions = { dir?: string; output?: "text" | "json" };
export type BusinessBindOptions = { run?: string; action?: string; output?: "text" | "json" };

export const snapshotCreateSchema = z.object({ runId: z.string(), project: z.string(), storeSet: z.string(), reused: z.boolean(), tier: z.string(), completeness: z.string(), nextAction: z.unknown().optional() }).strict();
export const runExportSchema = z.object({ runId: z.string(), digest: z.string(), materialCount: z.number().int().nonnegative() }).strict();
export const runExportVerifySchema = z.object({ runId: z.string(), digest: z.string(), materialCount: z.number().int().nonnegative(), valid: z.literal(true) }).strict();
export const businessBindSchema = z.object({ runId: z.string(), actionId: z.string(), storeId: z.string() }).strict();

const required = (value: string | undefined, name: string) => { if (!value?.trim()) throw failure("INVALID_ARGUMENT", `${name} is required`); return value; };

export async function snapshotCreateFacts(options: SnapshotCreateOptions) {
  const config = await readConfig();
  const request = parseSnapshotCreateRequest({
    from: { project: required(options.fromProject, "--from-project"), ...(options.fromStoreSet !== undefined ? { storeSet: options.fromStoreSet } : {}) },
    ...(options.toProject !== undefined || options.toStoreSet !== undefined ? { to: { ...(options.toProject !== undefined ? { project: options.toProject } : {}), ...(options.toStoreSet !== undefined ? { storeSet: options.toStoreSet } : {}) } } : {}),
    sourceRunId: required(options.sourceRun, "--source-run"), at: parseSnapshotAt(options.snapshotAt), tier: options.tier, requestId: required(options.requestId, "--request-id"),
    ...(options.name !== undefined ? { name: options.name } : {}), ...(options.purpose !== undefined ? { purpose: options.purpose } : {}), ...(options.tag !== undefined ? { tags: options.tag } : {}),
    ...(options.originBatch !== undefined || options.originTask !== undefined || options.parentRun !== undefined
      ? { origin: { ...(options.originBatch !== undefined ? { batchId: options.originBatch } : {}), ...(options.originTask !== undefined ? { taskId: options.originTask } : {}), ...(options.parentRun !== undefined ? { parentRunId: options.parentRun } : {}) } } : {})
  });
  const result = await createSnapshot({ home: config.homeRoot, currentProject: config.project?.name, now: new Date().toISOString(), ...request });
  const summary = summarizeClaim(result.claim);
  return commandFacts(() => snapshotCreateSchema.parse({ runId: result.runId, project: result.project, storeSet: result.storeSet, reused: result.reused, tier: summary.tier, completeness: summary.completeness,
    // The Run is readable through ordinary Run commands only while its StoreSet is the active one.
    ...(result.active ? { nextAction: cliCommand(["--project", result.project, "run", "show", "--run", result.runId]) } : {}) }), { locale: config.language });
}

async function runStores() {
  const config = await readConfig();
  const service = await openContextControl(config.scopeRoot);
  if (!service) throw failure("NOT_FOUND", "This Project has no Run Stores");
  return { config, stores: service.stores };
}

export async function runExportFacts(options: RunExportOptions) {
  const { config, stores } = await runStores();
  const runId = required(options.run, "--run"), out = required(options.out, "--out");
  const result = await withContextControlAccess(config.scopeRoot, () => exportRun(stores, runId, out));
  return commandFacts(() => runExportSchema.parse({ runId: result.runId, digest: result.digest, materialCount: result.materialCount }), { locale: config.language });
}

export async function runExportVerifyFacts(options: RunExportVerifyOptions) {
  const result = await verifyRunExport(required(options.dir, "--dir"));
  return commandFacts(() => runExportVerifySchema.parse({ ...result, valid: true }));
}

export async function businessBindFacts(options: BusinessBindOptions) {
  const config = await readConfig();
  const service = await openContextControl(config.scopeRoot);
  if (!service) throw failure("NOT_FOUND", "This Project has no Run Stores");
  const runId = required(options.run, "--run"), actionId = required(options.action, "--action");
  const bound = await service.withGraph(g => g.bindBusinessTarget(runId, actionId));
  return commandFacts(() => businessBindSchema.parse({ runId, actionId, storeId: bound.storeId }), { locale: config.language });
}
