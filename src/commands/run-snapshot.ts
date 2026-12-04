import { readFile, stat, writeFile } from "node:fs/promises";
import { z } from "zod";
import { readConfig } from "../config.js";
import { failure } from "../context_control/errors.js";
import { openContextControl } from "../project/context-control.js";
import { createSnapshot, exportSnapshot, openSnapshot, parseExportState, parseSnapshotCreateRequest, summarizeClaim, verifyPackage } from "../snapshot/service.js";
import { parseSnapshotRef, parseStoreAssignments } from "../snapshot/stores.js";
import { cliCommand, commandFacts } from "./output.js";

export type SnapshotCreateOptions = { sourceStore?: string[]; targetStore?: string[]; sourceRun?: string; atFile?: string; tier?: string; requestId?: string; name?: string; purpose?: string; tag?: string[]; originBatch?: string; originTask?: string; parentRun?: string; refOut?: string; output?: "text" | "json" };
export type SnapshotRefOptions = { refFile?: string; out?: string; state?: string; output?: "text" | "json" };
export type SnapshotVerifyOptions = { dir?: string; output?: "text" | "json" };
export type BusinessBindOptions = { run?: string; action?: string; output?: "text" | "json" };

const storeRef = z.object({ storeId: z.string(), identity: z.string() }).strict();
export const snapshotRefSchema = z.object({ format: z.literal("memsphere-run-snapshot-ref"), formatVersion: z.literal(1), runId: z.string(),
  stores: z.object({ run: storeRef, step: storeRef, artifact: storeRef, external: storeRef, review: storeRef }).strict() }).strict();
export const snapshotCreateSchema = z.object({ runId: z.string(), reused: z.boolean(), tier: z.string(), completeness: z.string(), initialDigest: z.string(), ref: snapshotRefSchema, nextAction: z.unknown().optional() }).strict();
export const snapshotShowSchema = z.object({ runId: z.string(), sourceRunId: z.string(), tier: z.string(), start: z.string(), completeness: z.string(), initialDigest: z.string(),
  included: z.number().int().nonnegative(), trimmed: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), missing: z.number().int().nonnegative() }).strict();
export const snapshotExportSchema = z.object({ runId: z.string(), state: z.string(), materialCount: z.number().int().nonnegative(), initialDigest: z.string() }).strict();
export const snapshotVerifySchema = z.object({ runId: z.string(), state: z.string(), materialCount: z.number().int().nonnegative(), initialDigest: z.string(), valid: z.literal(true) }).strict();
export const businessBindSchema = z.object({ runId: z.string(), actionId: z.string(), storeId: z.string() }).strict();

const required = (value: string | undefined, name: string) => { if (!value?.trim()) throw failure("INVALID_ARGUMENT", `${name} is required`); return value; };

async function readRefFile(path: string | undefined) {
  const text = await readFile(required(path, "--ref-file"), "utf8");
  try { return parseSnapshotRef(JSON.parse(text)); } catch (error) { if (error instanceof SyntaxError) throw failure("INVALID_ARGUMENT", "--ref-file is not JSON"); throw error; }
}

export async function snapshotCreateFacts(options: SnapshotCreateOptions) {
  const config = await readConfig();
  const locator = JSON.parse(await readFile(required(options.atFile, "--at-file"), "utf8"));
  const request = parseSnapshotCreateRequest({
    sourceStores: parseStoreAssignments(options.sourceStore, "--source-store"), targetStores: parseStoreAssignments(options.targetStore, "--target-store"),
    sourceRunId: required(options.sourceRun, "--source-run"), locator, tier: options.tier, requestId: required(options.requestId, "--request-id"),
    ...(options.name !== undefined ? { name: options.name } : {}), ...(options.purpose !== undefined ? { purpose: options.purpose } : {}), ...(options.tag !== undefined ? { tags: options.tag } : {}),
    ...(options.originBatch !== undefined || options.originTask !== undefined || options.parentRun !== undefined
      ? { origin: { ...(options.originBatch !== undefined ? { batchId: options.originBatch } : {}), ...(options.originTask !== undefined ? { taskId: options.originTask } : {}), ...(options.parentRun !== undefined ? { parentRunId: options.parentRun } : {}) } } : {})
  });
  // Fail before publishing when the reference file cannot be written as a new file.
  if (options.refOut && await stat(options.refOut).then(() => true, () => false)) throw failure("ALREADY_EXISTS", `--ref-out already exists: ${options.refOut}`);
  const result = await createSnapshot({ root: config.scopeRoot, now: new Date().toISOString(), ...request });
  if (options.refOut) {
    try { await writeFile(options.refOut, JSON.stringify(result.ref, null, 2) + "\n", { flag: "wx" }); }
    catch (error) {
      throw Object.assign(failure("SNAPSHOT_REF_WRITE_FAILED", `Snapshot ${result.runId} is published, but --ref-out could not be written (${(error as NodeJS.ErrnoException).code ?? "error"}); rerun with the same --request-id and another --ref-out to receive its reference`), { details: { runId: result.runId } });
    }
  }
  const summary = summarizeClaim(result.claim);
  return commandFacts(() => snapshotCreateSchema.parse({ runId: result.runId, reused: result.reused, tier: summary.tier, completeness: summary.completeness, initialDigest: summary.initialDigest, ref: result.ref,
    ...(options.refOut ? { nextAction: cliCommand(["--project", config.project!.name, "run", "snapshot", "show", "--ref-file", options.refOut]) } : {}) }), { locale: config.language });
}

export async function snapshotShowFacts(options: SnapshotRefOptions) {
  const config = await readConfig();
  const { run, claim } = await openSnapshot(config.scopeRoot, await readRefFile(options.refFile));
  const summary = summarizeClaim(claim);
  return commandFacts(() => snapshotShowSchema.parse({ runId: run.id, sourceRunId: summary.sourceRunId, tier: summary.tier, start: summary.start.mode, completeness: summary.completeness, initialDigest: summary.initialDigest,
    included: summary.counts.included, trimmed: summary.counts.trimmed, skipped: summary.counts.skipped_content_ref, missing: summary.counts.missing + summary.counts.not_frozen_by_source }), { locale: config.language });
}

export async function snapshotExportFacts(options: SnapshotRefOptions) {
  const config = await readConfig();
  const result = await exportSnapshot(config.scopeRoot, await readRefFile(options.refFile), required(options.out, "--out"), parseExportState(options.state));
  return commandFacts(() => snapshotExportSchema.parse({ runId: result.runId, state: result.state, materialCount: result.materialCount, initialDigest: result.initialDigest }), { locale: config.language });
}

export async function snapshotVerifyFacts(options: SnapshotVerifyOptions) {
  const result = await verifyPackage(required(options.dir, "--dir"));
  return commandFacts(() => snapshotVerifySchema.parse({ ...result, valid: true }));
}

export async function businessBindFacts(options: BusinessBindOptions) {
  const config = await readConfig();
  const service = await openContextControl(config.scopeRoot);
  if (!service) throw failure("NOT_FOUND", "This Project has no Run Stores");
  const runId = required(options.run, "--run"), actionId = required(options.action, "--action");
  const bound = await service.withGraph(g => g.bindBusinessTarget(runId, actionId));
  return commandFacts(() => businessBindSchema.parse({ runId, actionId, storeId: bound.storeId }), { locale: config.language });
}
