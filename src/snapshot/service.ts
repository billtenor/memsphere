import { createHash } from "node:crypto";
import { z } from "zod";
import { failure } from "../context_control/errors.js";
import { parseRunClassification } from "../context_control/purpose.js";
import { readStableRun } from "../context_control/stable-read.js";
import { claimExternalId, publishSnapshot, requestDigest, type Claim, type ClaimContent, type SnapshotManifest, type SnapshotRequest } from "./publish.js";
import { replaySnapshot } from "./replay.js";
import { parseLocator, reconcileManifest, selectSnapshot, SNAPSHOT_TIERS, type SnapshotTier } from "./select.js";
import { groupIdentity, groupsOverlap, openResolvedGroup, resolveStoreSetGroup, storeConfigFingerprint, type ResolvedGroup, type StoreSetRef } from "./stores.js";

export type CreateSnapshotInput = {
  home?: string; currentProject?: string; now: string;
  from: StoreSetRef; to?: StoreSetRef;
  sourceRunId: string; at: unknown; tier: string;
  requestId: string; name?: string; purpose?: string; tags?: string[];
  /** Caller-provided origin (batch, task, parent Run); the snapshot source is recorded by the command itself. */
  origin?: { batchId?: string; taskId?: string; parentRunId?: string };
  /** Test hook: runs after all child records are written, before the Run record. */
  beforePublish?: () => Promise<void>;
};

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
const storeSetRef = z.object({ project: z.string().trim().min(1).optional(), storeSet: z.string().trim().min(1).optional() }).strict();

/** The one create-request shape shared by the CLI and the View API; unknown or mistyped fields are rejected, never coerced. */
const createRequestSchema = z.object({
  from: storeSetRef.extend({ project: z.string().trim().min(1) }), to: storeSetRef.optional(),
  sourceRunId: z.string().trim().min(1), at: z.unknown(), tier: z.string().optional(), requestId: z.string(),
  name: z.string().optional(), purpose: z.string().optional(), tags: z.array(z.string()).optional(),
  origin: z.object({ batchId: z.string().optional(), taskId: z.string().optional(), parentRunId: z.string().optional() }).strict().optional()
}).strict();
export type SnapshotCreateRequest = Omit<CreateSnapshotInput, "home" | "currentProject" | "now" | "beforePublish">;
export function parseSnapshotCreateRequest(value: unknown): SnapshotCreateRequest {
  const parsed = createRequestSchema.safeParse(value);
  if (!parsed.success) throw failure("INVALID_ARGUMENT", `Invalid snapshot request: ${parsed.error.issues.map(i => `${i.path.join(".") || "(request)"}: ${i.message}`).join("; ")}`);
  const r = parsed.data;
  return { from: r.from, ...(r.to ? { to: r.to } : {}), sourceRunId: r.sourceRunId, at: r.at, tier: r.tier ?? "full", requestId: r.requestId,
    ...(r.name !== undefined ? { name: r.name } : {}), ...(r.purpose !== undefined ? { purpose: r.purpose } : {}), ...(r.tags !== undefined ? { tags: r.tags } : {}), ...(r.origin !== undefined ? { origin: r.origin } : {}) };
}

/** Parse the --snapshot-at JSON text. */
export function parseSnapshotAt(text: string | undefined): unknown {
  if (!text?.trim()) throw failure("INVALID_ARGUMENT", "--snapshot-at is required");
  try { return JSON.parse(text); } catch { throw failure("INVALID_ARGUMENT", "--snapshot-at must be a JSON object, for example {\"kind\":\"step\",\"stepId\":\"step-…\",\"attempt\":\"first\"}"); }
}

/** Run ID derived from the target storage and the request ID; the request ID is scoped to that storage. */
export function snapshotRunId(target: Pick<ResolvedGroup, "identities">, requestId: string): string {
  const hex = createHash("sha256").update(JSON.stringify([groupIdentity(target), requestId])).digest("hex");
  return `run-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function createSnapshot(input: CreateSnapshotInput) {
  if (!REQUEST_ID.test(input.requestId)) throw failure("INVALID_ARGUMENT", "--request-id must be 1–128 characters of letters, digits, '.', '_' or '-'");
  if (!SNAPSHOT_TIERS.includes(input.tier as SnapshotTier)) throw failure("INVALID_ARGUMENT", `--tier must be one of ${SNAPSHOT_TIERS.join(", ")}`);
  const tier = input.tier as SnapshotTier;
  const locator = parseLocator(input.at);
  const classification = parseRunClassification({ purpose: input.purpose, tags: input.tags, origin: input.origin });
  const sourceGroup = await resolveStoreSetGroup(input.from, { home: input.home, currentProject: input.currentProject, label: "Source" });
  const targetGroup = await resolveStoreSetGroup(input.to ?? {}, { home: input.home, currentProject: input.currentProject, label: "Target" });
  // Checked before anything is opened or created: a snapshot never writes into, under or above its source storage.
  if (groupsOverlap(sourceGroup, targetGroup)) throw failure("SNAPSHOT_STORE_SET_INVALID", `The target StoreSet ${targetGroup.storeSet} overlaps the storage of the source StoreSet ${sourceGroup.storeSet}; a snapshot never writes back to its source`);
  const sourcePrint = await storeConfigFingerprint(sourceGroup.project, input.home), targetPrint = await storeConfigFingerprint(targetGroup.project, input.home);
  const source = await openResolvedGroup(sourceGroup, false), target = await openResolvedGroup(targetGroup, true);
  const runId = snapshotRunId(target, input.requestId);
  const name = input.name?.trim();
  const request: SnapshotRequest = { sourceRunId: input.sourceRunId, sourceStores: source.identities, locator, tier, ...name ? { name } : {}, ...classification.purpose ? { purpose: classification.purpose } : {}, ...classification.tags ? { tags: classification.tags } : {}, ...classification.origin ? { origin: classification.origin } : {} };
  const result = await publishSnapshot(target.stores, runId, request, async (): Promise<ClaimContent> => {
    const records = await readStableRun(source.stores, input.sourceRunId, () => failure("SNAPSHOT_SOURCE_NOT_FOUND", `Run ${input.sourceRunId} is not in StoreSet ${source.storeSet} of Project ${source.project}; snapshots support Store-backed graph and free exploration Runs`));
    const plan = selectSnapshot(records, locator, tier);
    const run = await replaySnapshot({ source: records, plan, runId, name: request.name ?? `${records.run.name} · snapshot`, createdAt: input.now,
      extra: { ...classification, origin: { ...classification.origin, snapshot: { sourceProject: source.project, sourceStoreSet: source.storeSet, sourceRunId: input.sourceRunId, sourceStores: source.identities,
        start: plan.start.mode, at: JSON.stringify(locator), tier, completeness: "pending", claimExternalId: claimExternalId(runId), claimDigest: "", requestDigest: requestDigest(request) } } } });
    const actual = reconcileManifest(plan.items, run);
    run.run.origin!.snapshot!.completeness = actual.completeness.result;
    const manifest: SnapshotManifest = { format: "memsphere-run-snapshot", formatVersion: 1, request, requestDigest: requestDigest(request), claimedAt: input.now,
      start: plan.start, completeness: actual.completeness, items: actual.items, edges: plan.edges };
    return { manifest, records: run };
  }, async () => {
    if (await storeConfigFingerprint(source.project, input.home) !== sourcePrint || await storeConfigFingerprint(target.project, input.home) !== targetPrint)
      throw failure("SNAPSHOT_STORE_SET_CHANGED", "A StoreSet configuration changed during creation; nothing was published, retry with the same --request-id");
    await input.beforePublish?.();
  });
  return { runId, reused: result.reused, project: target.project, storeSet: target.storeSet, active: target.active, claim: result.claim };
}

export function summarizeClaim(claim: Claim) {
  return { start: claim.manifest.start.mode, tier: claim.manifest.request.tier, sourceRunId: claim.manifest.request.sourceRunId,
    completeness: claim.manifest.completeness.result, counts: claim.manifest.completeness.counts };
}
