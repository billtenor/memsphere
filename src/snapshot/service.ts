import { createHash } from "node:crypto";
import { z } from "zod";
import { failure } from "../context_control/errors.js";
import { MAX_RUN_TAGS, parseRunClassification } from "../context_control/labels.js";
import { readStableRun } from "../context_control/stable-read.js";
import { systemContextRuntime } from "../context_control/runtime.js";
import { readProjectConfig } from "../config.js";
import { claimExternalId, publishSnapshot, requestDigest, type Claim, type ClaimContent, type SnapshotManifest, type SnapshotRequest } from "./publish.js";
import { replaySnapshot, verifyReplay } from "./replay.js";
import { parseCuts, selectSnapshot, SNAPSHOT_MODES, type SnapshotMode } from "./select.js";
import { openContextControlArchive } from "../project/context-control.js";
import { groupIdentity, groupsOverlap, openArchiveGroup, openResolvedGroup, resolveStoreSetGroup, storeConfigFingerprint, type ResolvedGroup, type StoreSetRef } from "./stores.js";

export type CreateSnapshotInput = {
  home?: string; currentProject?: string; now: string;
  from: StoreSetRef; to?: StoreSetRef;
  sourceRunId: string;
  /** The source Run is archived. Not combined with an explicit source StoreSet, which is read as it is. */
  archived?: boolean; at: unknown; mode: string;
  requestId: string; name?: string; tags?: string[];
  /** Test hook: runs after the StoreSets are resolved and checked, before the target is opened. */
  afterResolve?: () => Promise<void>;
  /** Test hook: runs after all child records are written, before the Run record. */
  beforePublish?: () => Promise<void>;
};

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;
const storeSetRef = z.object({ project: z.string().trim().min(1).optional(), storeSet: z.string().trim().min(1).optional() }).strict();

/** The one create-request shape shared by the CLI and the View API; unknown or mistyped fields are rejected, never coerced. */
const createRequestSchema = z.object({
  from: storeSetRef.extend({ project: z.string().trim().min(1) }), to: storeSetRef.optional(),
  sourceRunId: z.string().trim().min(1), archived: z.boolean().optional(), at: z.unknown(), mode: z.string(), requestId: z.string(),
  name: z.string().optional(), tags: z.array(z.string()).optional()
}).strict();
export type SnapshotCreateRequest = Omit<CreateSnapshotInput, "home" | "currentProject" | "now" | "afterResolve" | "beforePublish">;
export function parseSnapshotCreateRequest(value: unknown): SnapshotCreateRequest {
  const parsed = createRequestSchema.safeParse(value);
  if (!parsed.success) throw failure("INVALID_ARGUMENT", `Invalid snapshot request: ${parsed.error.issues.map(i => `${i.path.join(".") || "(request)"}: ${i.message}`).join("; ")}`);
  const r = parsed.data;
  return { from: r.from, ...(r.to ? { to: r.to } : {}), sourceRunId: r.sourceRunId, ...(r.archived ? { archived: true } : {}), at: r.at, mode: r.mode, requestId: r.requestId,
    ...(r.name !== undefined ? { name: r.name } : {}), ...(r.tags !== undefined ? { tags: r.tags } : {}) };
}

/** Parse the --snapshot-at JSON text. */
export function parseSnapshotAt(text: string | undefined): unknown {
  if (!text?.trim()) throw failure("INVALID_ARGUMENT", "--snapshot-at is required");
  try { return JSON.parse(text); } catch { throw failure("INVALID_ARGUMENT", "--snapshot-at must be a JSON list, for example [{\"artifactId\":\"artifact-…\",\"stage\":\"reviewed\"}]"); }
}

/** Run ID derived from the target storage and the request ID; the request ID is scoped to that storage. */
export function snapshotRunId(target: Pick<ResolvedGroup, "identities">, requestId: string): string {
  const hex = createHash("sha256").update(JSON.stringify([groupIdentity(target), requestId])).digest("hex");
  return `run-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export async function createSnapshot(input: CreateSnapshotInput) {
  if (!REQUEST_ID.test(input.requestId)) throw failure("INVALID_ARGUMENT", "--request-id must be 1–128 characters of letters, digits, '.', '_' or '-'");
  if (!SNAPSHOT_MODES.includes(input.mode as SnapshotMode)) throw failure("INVALID_ARGUMENT", `--mode must be one of ${SNAPSHOT_MODES.join(", ")}`);
  if (input.archived && input.from.storeSet !== undefined) throw failure("INVALID_ARGUMENT", "--archived cannot be combined with --from-store-set");
  const mode = input.mode as SnapshotMode;
  const cuts = parseCuts(input.at).sort((a, b) => a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0);
  const classification = parseRunClassification({ tags: input.tags });
  // Fingerprints are taken before resolving, so a configuration change at any later point (before or after opening) is detected.
  const sourceProject = input.from.project ?? input.currentProject, targetProject = input.to?.project ?? input.currentProject;
  const sourcePrint = sourceProject ? await storeConfigFingerprint(sourceProject, input.home) : undefined;
  const targetPrint = targetProject ? await storeConfigFingerprint(targetProject, input.home) : undefined;
  const sourceGroup = await resolveStoreSetGroup(input.from, { home: input.home, currentProject: input.currentProject, label: "Source" });
  const targetGroup = await resolveStoreSetGroup(input.to ?? {}, { home: input.home, currentProject: input.currentProject, label: "Target" });
  // Checked before anything is opened or created: a snapshot never writes into, under or above its source storage.
  if (groupsOverlap(sourceGroup, targetGroup)) throw failure("SNAPSHOT_STORE_SET_INVALID", `The target StoreSet ${targetGroup.storeSet} overlaps the storage of the source StoreSet ${sourceGroup.storeSet}; a snapshot never writes back to its source`);
  const unchanged = async () => await storeConfigFingerprint(sourceGroup.project, input.home) === sourcePrint && await storeConfigFingerprint(targetGroup.project, input.home) === targetPrint;
  await input.afterResolve?.();
  // An earlier attempt of this request may have been archived since; without the archive that cannot be told, so nothing is written.
  const targetArchive = await openContextControlArchive(targetGroup.root);
  // The source is opened only when the request has no claim yet: a retry finishes from the claim without it.
  const target = await openResolvedGroup(targetGroup, true);
  // The opened target must be the one checked above; nothing has been written yet.
  if (!await unchanged()) throw failure("SNAPSHOT_STORE_SET_CHANGED", "A StoreSet configuration changed during creation; nothing was written, retry with the same --request-id");
  const runId = snapshotRunId(target, input.requestId);
  const name = input.name?.trim();
  const request: SnapshotRequest = { sourceRunId: input.sourceRunId, sourceStores: sourceGroup.identities, ...input.archived ? { archived: true as const } : {}, cuts, mode, ...name ? { name } : {}, ...classification.tags ? { tags: classification.tags } : {} };
  const result = await publishSnapshot(target.stores, runId, request, async (): Promise<ClaimContent> => {
    const { source, records } = await readSourceRun(sourceGroup, targetGroup, input);
    const plan = selectSnapshot(records, cuts, mode);
    // Source tags come along; tags given with the request are added once.
    const tags = [...new Set([...(records.run.tags ?? []), ...(classification.tags ?? [])])];
    if (tags.length > MAX_RUN_TAGS) throw failure("INVALID_ARGUMENT", `The snapshot would carry ${tags.length} tags (source and given together); a Run accepts at most ${MAX_RUN_TAGS}`);
    const run = await replaySnapshot({ source: records, plan, runId, name: request.name ?? `${records.run.name} · snapshot`, createdAt: input.now, runtime: { ...systemContextRuntime, now: () => input.now },
      controlPlane: async () => (await readProjectConfig(targetGroup.project, input.home)).controlPlane,
      extra: { ...tags.length ? { tags } : {}, origin: { snapshot: { sourceProject: source.project, sourceStoreSet: source.storeSet, sourceRunId: input.sourceRunId, sourceStores: source.identities,
        at: JSON.stringify(cuts), mode, claimExternalId: claimExternalId(runId), claimDigest: "", requestDigest: requestDigest(request) } } } });
    verifyReplay(plan, run);
    const manifest: SnapshotManifest = { format: "memsphere-run-snapshot", formatVersion: 1, request, requestDigest: requestDigest(request), claimedAt: input.now };
    return { manifest, records: run };
  }, targetArchive?.stores, async () => {
    if (!await unchanged())
      throw failure("SNAPSHOT_STORE_SET_CHANGED", "A StoreSet configuration changed during creation; nothing was published, retry with the same --request-id");
    await input.beforePublish?.();
  });
  return { runId, reused: result.reused, archived: result.archived, project: target.project, storeSet: target.storeSet, active: target.active, claim: result.claim };
}

/** Read the source Run on the side the request names: an explicit StoreSet as it is, otherwise archived or not. */
async function readSourceRun(group: ResolvedGroup, target: ResolvedGroup, input: Pick<CreateSnapshotInput, "sourceRunId" | "archived" | "from">) {
  const { sourceRunId: runId } = input;
  const missing = () => failure("SNAPSHOT_SOURCE_NOT_FOUND", `Run ${runId} is not in StoreSet ${group.storeSet} of Project ${group.project}; snapshots support Store-backed graph and free exploration Runs`);
  if (input.archived) {
    const archive = await openArchiveGroup(group);
    if (archive) {
      if (!await archive.stores.run.get({}, runId)) throw missing();
      if (groupsOverlap(archive, target)) throw failure("SNAPSHOT_STORE_SET_INVALID", `The target StoreSet ${target.storeSet} overlaps the storage of the source archive ${archive.storeSet}; a snapshot never writes back to its source`);
      return { source: archive, records: await readStableRun(archive.stores, runId, missing) };
    }
  }
  const source = await openResolvedGroup(group, false);
  const records = await readStableRun(source.stores, runId, missing);
  if (input.from.storeSet === undefined && Boolean(records.run.archived) !== Boolean(input.archived)) throw missing();
  return { source, records };
}

export function summarizeClaim(claim: Claim) {
  return { sourceRunId: claim.manifest.request.sourceRunId, at: claim.manifest.request.cuts, mode: claim.manifest.request.mode };
}
