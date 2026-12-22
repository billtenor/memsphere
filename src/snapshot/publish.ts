import { createHash } from "node:crypto";
import { failure } from "../context_control/errors.js";
import { ENTITIES, type Entity } from "../context_control/model-assets.js";
import { textContent, type External, type Run } from "../context_control/types.js";
import type { ValueStore } from "../data/api/value-store.js";
import { publishImportedRun, recordDigest, type PublishErrors } from "../context_control/import-publish.js";
import type { RunRecords } from "./replay.js";
import type { SnapshotCut, SnapshotMode } from "./select.js";

export const CLAIM_EXTERNAL_PREFIX = "external-snapshot-claim";
export const claimExternalId = (runId: string) => `${CLAIM_EXTERNAL_PREFIX}-${runId.replace(/^run-/, "")}`;

/** Normalized request: what makes two create calls "the same request". */
export type SnapshotRequest = {
  sourceRunId: string; sourceStores: Record<Entity, string>;
  /** The caller named an archived source Run. `sourceStores` stays the current Stores, so moving the source keeps a retry the same request. */
  archived?: true; cuts: SnapshotCut[]; mode: SnapshotMode;
  name?: string; tags?: string[];
};

export type SnapshotManifest = {
  format: "memsphere-run-snapshot"; formatVersion: 1;
  request: SnapshotRequest; requestDigest: string; claimedAt: string;
};
/**
 * Claim content: the manifest plus a full copy of every record written at publication.
 * It is internal: it lets a retry with the same request finish or reuse the same
 * snapshot without reading the source again. Stored in original key order; the digest
 * and retry equality use that same ordered representation.
 */
export type ClaimContent = { manifest: SnapshotManifest; records: RunRecords };
export type Claim = ClaimContent & { claimDigest: string };

export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().filter(k => (v as Record<string, unknown>)[k] !== undefined).map(k => [k, normalize((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(normalize(value));
}
/**
 * Content JSON keeps key order: Step input groups and other maps are delivered in
 * that order, so two contents that differ only in order are different contents.
 * Only the request digest is order-free (its fields carry no order meaning).
 */
export function orderedJson(value: unknown): string { return JSON.stringify(value); }
export const sha256 = (text: string) => "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
export const requestDigest = (request: SnapshotRequest) => sha256(canonicalJson(request));

/** The Run record carries claimDigest itself, so the digest preimage leaves that one field out. */
function withoutRunDigest(content: ClaimContent): ClaimContent {
  const records = structuredClone(content.records);
  if (records.run.origin?.snapshot) delete (records.run.origin.snapshot as Partial<NonNullable<NonNullable<Run["origin"]>["snapshot"]>>).claimDigest;
  return { manifest: content.manifest, records };
}
export const claimDigest = (content: ClaimContent) => sha256(orderedJson(withoutRunDigest(content)));

/** Verify a claim read back from a Store; any change is reported, never repaired. */
export function verifyClaim(external: External, expected?: { runId: string; claimDigest?: string }): Claim {
  let claim: Claim;
  try { claim = JSON.parse(external.content!.payload.content) as Claim; }
  catch { throw failure("SNAPSHOT_CLAIM_CORRUPTED", `Snapshot claim ${external.id} is not readable JSON`); }
  if (claim?.manifest?.format !== "memsphere-run-snapshot" || !claim.records?.run) throw failure("SNAPSHOT_CLAIM_CORRUPTED", `Snapshot claim ${external.id} has an unknown format`);
  const digest = claimDigest(claim);
  // The Run record inside the claim repeats the digest; both copies must agree or a resumed publish would write an unreadable Run.
  if (digest !== claim.claimDigest || claim.records.run.origin?.snapshot?.claimDigest !== digest) throw failure("SNAPSHOT_CLAIM_CORRUPTED", `Snapshot claim ${external.id} does not match its digest`);
  if (expected && (claim.records.run.id !== expected.runId || (expected.claimDigest !== undefined && expected.claimDigest !== digest))) throw failure("SNAPSHOT_CLAIM_CORRUPTED", `Snapshot claim ${external.id} does not belong to Run ${expected.runId}`);
  return claim;
}

type Stores = Record<Entity, ValueStore>;
const key = (entity: Entity, runId: string, id: string) => entity === "run" ? id : `${runId}/${id}`;
const errorCode = (error: unknown) => (error as { code?: string }).code;

function unknownOutcome(error: unknown, stage: string) {
  const code = errorCode(error);
  if (code && ["REVISION_CONFLICT", "INVALID_ARGUMENT", "STORE_INCOMPATIBLE", "PERMISSION_DENIED", "EACCES"].includes(code)) return error;
  return Object.assign(failure("SNAPSHOT_RESULT_UNKNOWN", `Write result unknown while ${stage}; retry with the same --request-id`), { cause: error });
}
const publishErrors: PublishErrors = {
  conflict: message => failure("SNAPSHOT_REQUEST_CONFLICT", message),
  unknown: (operation, cause) => unknownOutcome(cause, operation) as Error
};

export type PublishResult = { runId: string; reused: boolean; archived: boolean; claim: Claim };

/**
 * Publish one snapshot into the target Stores. The claim (an immutable External)
 * binds the request and the planned records first; the Run record is created last
 * and is the publication point. A retry with the same request reuses the claim
 * and never re-reads the source. A snapshot archived since is found in `archive`.
 */
export async function publishSnapshot(stores: Stores, runId: string, request: SnapshotRequest, plan: () => Promise<ClaimContent>, archive: Stores | undefined, beforePublish: () => Promise<void> = async () => {}): Promise<PublishResult> {
  const digest = requestDigest(request);
  const published = async (from = stores): Promise<PublishResult | undefined> => {
    const run = (await from.run.get({}, runId))?.value as Run | undefined;
    if (!run) return undefined;
    if (run.origin?.snapshot?.requestDigest !== digest) throw failure("SNAPSHOT_REQUEST_CONFLICT", `Run ${runId} was published for a different request with this --request-id`);
    return { runId, reused: true, archived: Boolean(run.archived), claim: await readClaim(from, run) };
  };
  // The target first: archiving writes the archive before it removes the target's Run, so one of the two reads finds it.
  const done = await published() ?? (archive && await published(archive)); if (done) return done;

  const claimId = claimExternalId(runId);
  let claim: Claim;
  const existing = (await stores.external.get({}, key("external", runId, claimId)))?.value as External | undefined;
  if (existing) {
    claim = verifyClaim(existing, { runId });
    if (claim.manifest.requestDigest !== digest) throw failure("SNAPSHOT_REQUEST_CONFLICT", `--request-id already claimed for a different request`);
  } else {
    const content = await plan();
    claim = { ...content, claimDigest: claimDigest(content) };
    claim.records.run.origin!.snapshot!.claimDigest = claim.claimDigest;
    const external: External = { id: claimId, runId, source: `memsphere run snapshot · ${request.sourceRunId}`, capturedAt: claim.manifest.claimedAt, content: textContent(JSON.stringify(claim), "application/json") };
    try { await stores.external.create({}, key("external", runId, claimId), external); }
    catch (error) {
      // Read the key back: our own write that reported an error, or a concurrent identical request, both continue from the stored claim.
      const raced = (await stores.external.get({}, key("external", runId, claimId)).catch(() => undefined))?.value as External | undefined;
      if (!raced) throw unknownOutcome(error, "claiming the request");
      claim = verifyClaim(raced, { runId });
      if (claim.manifest.requestDigest !== digest) throw failure("SNAPSHOT_REQUEST_CONFLICT", `--request-id already claimed for a different request`);
    }
  }

  const { records } = claim;
  // The claim is the only child record written outside the plan; the shared publication contract reads every
  // planned key (and the claim) back before the Run record is written.
  const stored = (await stores.external.get({}, key("external", runId, claimId)))?.value;
  let outcome: "created" | "existing";
  try {
    outcome = await publishImportedRun(stores, records, { errors: publishErrors, beforePublish,
      extra: stored === undefined ? [] : [{ entity: "external", id: claimId, digest: recordDigest(stored) }] });
  } catch (error) {
    const raced = await published(); if (raced) return raced;
    throw error;
  }
  if (outcome === "existing") return (await published())!;
  return { runId, reused: false, archived: false, claim };
}

export async function readClaim(stores: Stores, run: Run): Promise<Claim> {
  const id = run.origin?.snapshot?.claimExternalId;
  if (!id) throw failure("SNAPSHOT_NOT_A_SNAPSHOT", `Run ${run.id} was not created by run snapshot`);
  const external = (await stores.external.get({}, key("external", run.id, id)))?.value as External | undefined;
  if (!external) throw failure("SNAPSHOT_CLAIM_CORRUPTED", `Snapshot claim ${id} is missing`);
  return verifyClaim(external, { runId: run.id, claimDigest: run.origin!.snapshot!.claimDigest });
}

export { ENTITIES };
