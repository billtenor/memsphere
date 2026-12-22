import { z } from "zod";
import { readConfig } from "../config.js";
import { failure, runNotFound } from "../context_control/errors.js";
import { exportRun, verifyRunExport } from "../context_control/run-export.js";
import { locateRun } from "../project/run-archive.js";
import { withContextControlAccess } from "../project/context-control-access.js";
import { createSnapshot, parseSnapshotAt, parseSnapshotCreateRequest, summarizeClaim } from "../snapshot/service.js";
import { cliCommand, commandFacts } from "./output.js";
import { assertNotRetiredFlowRun, retiredFlowRoots } from "../run/retired-flow-run.js";

export type SnapshotCreateOptions = {
  fromProject?: string; fromStoreSet?: string; toProject?: string; toStoreSet?: string;
  sourceRun?: string; archived?: boolean; snapshotAt?: string; mode?: string; requestId?: string;
  name?: string; tag?: string[];
  output?: "text" | "json";
};
export type RunExportOptions = { run?: string; archived?: boolean; out?: string; output?: "text" | "json" };
export type RunExportVerifyOptions = { dir?: string; output?: "text" | "json" };

export const snapshotCreateSchema = z.object({ runId: z.string(), project: z.string(), storeSet: z.string(), reused: z.boolean(), mode: z.string(), nextAction: z.unknown().optional() }).strict();
export const runExportSchema = z.object({ runId: z.string(), digest: z.string(), materialCount: z.number().int().nonnegative() }).strict();
export const runExportVerifySchema = z.object({ runId: z.string(), digest: z.string(), materialCount: z.number().int().nonnegative(), valid: z.literal(true) }).strict();

const required = (value: string | undefined, name: string) => { if (!value?.trim()) throw failure("INVALID_ARGUMENT", `${name} is required`); return value; };

export async function snapshotCreateFacts(options: SnapshotCreateOptions) {
  const config = await readConfig();
  const request = parseSnapshotCreateRequest({
    from: { project: required(options.fromProject, "--from-project"), ...(options.fromStoreSet !== undefined ? { storeSet: options.fromStoreSet } : {}) },
    ...(options.toProject !== undefined || options.toStoreSet !== undefined ? { to: { ...(options.toProject !== undefined ? { project: options.toProject } : {}), ...(options.toStoreSet !== undefined ? { storeSet: options.toStoreSet } : {}) } } : {}),
    sourceRunId: required(options.sourceRun, "--source-run"), ...(options.archived ? { archived: true } : {}), at: parseSnapshotAt(options.snapshotAt), mode: required(options.mode, "--mode"), requestId: required(options.requestId, "--request-id"),
    ...(options.name !== undefined ? { name: options.name } : {}), ...(options.tag !== undefined ? { tags: options.tag } : {})
  });
  // Flow Runs live only in the current Project's file storage; they cannot be a snapshot source.
  if (request.from.project === config.project?.name) await assertNotRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), request.sourceRunId);
  const result = await createSnapshot({ home: config.homeRoot, currentProject: config.project?.name, now: new Date().toISOString(), ...request });
  const summary = summarizeClaim(result.claim);
  return commandFacts(() => snapshotCreateSchema.parse({ runId: result.runId, project: result.project, storeSet: result.storeSet, reused: result.reused, mode: summary.mode,
    // The Run is readable through ordinary Run commands only while its StoreSet is the active one.
    ...(result.active ? { nextAction: cliCommand(["--project", result.project, "run", "show", "--run", result.runId, ...(result.archived ? ["--archived"] : [])]) } : {}) }), { locale: config.language });
}

export async function runExportFacts(options: RunExportOptions) {
  const runId = required(options.run, "--run"), out = required(options.out, "--out");
  const config = await readConfig();
  await assertNotRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), runId);
  const located = await locateRun(config.scopeRoot, runId, Boolean(options.archived));
  if (!located) throw runNotFound(runId);
  const result = await withContextControlAccess(config.scopeRoot, () => exportRun(located.service.stores, runId, out));
  return commandFacts(() => runExportSchema.parse({ runId: result.runId, digest: result.digest, materialCount: result.materialCount }), { locale: config.language });
}

export async function runExportVerifyFacts(options: RunExportVerifyOptions) {
  const result = await verifyRunExport(required(options.dir, "--dir"));
  return commandFacts(() => runExportVerifySchema.parse({ ...result, valid: true }));
}
