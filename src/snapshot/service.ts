import { createHash } from "node:crypto";
import { z } from "zod";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { failure } from "../context_control/errors.js";
import { ENTITIES, type Entity } from "../context_control/model-assets.js";
import { Records } from "../context_control/records.js";
import { parseRunClassification } from "../context_control/purpose.js";
import type { Artifact, External, Review, Run, Step } from "../context_control/types.js";
import type { ValueStore } from "../data/api/value-store.js";
import { claimExternalId, canonicalJson, initialDigest, orderedJson, publishSnapshot, readClaim, requestDigest, sha256, type Claim, type InitialContent, type SnapshotManifest, type SnapshotRequest } from "./publish.js";
import { replaySnapshot } from "./replay.js";
import { parseLocator, reconcileManifest, selectSnapshot, SNAPSHOT_TIERS, type SnapshotTier, type SourceRecords } from "./select.js";
import { currentConfigFingerprint, groupIdentity, openStoreGroups, parseStoreGroup, resolveSnapshotRef, snapshotRef, type OpenedGroup, type SnapshotRef, type StoreGroup } from "./stores.js";

export type CreateSnapshotInput = {
  root: string; now: string;
  sourceStores: StoreGroup; targetStores: StoreGroup;
  sourceRunId: string; locator: unknown; tier: string;
  requestId: string; name?: string; purpose?: string; tags?: string[];
  /** Caller-provided origin (batch, task, parent Run); the snapshot source is recorded by the command itself. */
  origin?: { batchId?: string; taskId?: string; parentRunId?: string };
  /** Test hook: runs after all child records are written, before the Run record. */
  beforePublish?: () => Promise<void>;
};

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** The one create-request shape shared by the CLI and the View API; unknown or mistyped fields are rejected, never coerced. */
const createRequestSchema = z.object({
  sourceStores: z.record(z.unknown()), targetStores: z.record(z.unknown()),
  sourceRunId: z.string().trim().min(1), locator: z.unknown(), tier: z.string().optional(), requestId: z.string(),
  name: z.string().optional(), purpose: z.string().optional(), tags: z.array(z.string()).optional(),
  origin: z.object({ batchId: z.string().optional(), taskId: z.string().optional(), parentRunId: z.string().optional() }).strict().optional()
}).strict();
export type SnapshotCreateRequest = Omit<CreateSnapshotInput, "root" | "now" | "beforePublish">;
export function parseSnapshotCreateRequest(value: unknown): SnapshotCreateRequest {
  const parsed = createRequestSchema.safeParse(value);
  if (!parsed.success) throw failure("INVALID_ARGUMENT", `Invalid snapshot request: ${parsed.error.issues.map(i => `${i.path.join(".") || "(request)"}: ${i.message}`).join("; ")}`);
  const r = parsed.data;
  return { sourceStores: parseStoreGroup(r.sourceStores, "sourceStores"), targetStores: parseStoreGroup(r.targetStores, "targetStores"), sourceRunId: r.sourceRunId, locator: r.locator,
    tier: r.tier ?? "full", requestId: r.requestId, ...(r.name !== undefined ? { name: r.name } : {}), ...(r.purpose !== undefined ? { purpose: r.purpose } : {}), ...(r.tags !== undefined ? { tags: r.tags } : {}), ...(r.origin !== undefined ? { origin: r.origin } : {}) };
}
export function parseExportState(value: unknown): "initial" | "current" {
  if (value === undefined) return "initial";
  if (value !== "initial" && value !== "current") throw failure("INVALID_ARGUMENT", "state must be initial or current");
  return value;
}

/** Run ID derived from the target Store group and request ID; the request ID is scoped to that group. */
export function snapshotRunId(target: OpenedGroup, requestId: string): string {
  const hex = createHash("sha256").update(JSON.stringify([groupIdentity(target), requestId])).digest("hex");
  return `run-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

async function readSource(stores: Record<Entity, ValueStore>, runId: string): Promise<{ records: SourceRecords; revisions: string }> {
  const records = new Records(stores);
  const run = await records.get<Run>("run", runId, runId);
  if (!run) throw failure("SNAPSHOT_SOURCE_NOT_FOUND", `Run ${runId} is not in the given source Stores; snapshots support Store-backed graph and free exploration Runs (legacy flow Runs are not in these Stores)`);
  const [steps, artifacts, externals, reviews] = await Promise.all([
    records.listRows<Step>("step", runId), records.listRows<Artifact>("artifact", runId), records.listRows<External>("external", runId), records.listRows<Review>("review", runId)
  ]);
  const revisions = JSON.stringify([run.revision, ...[steps, artifacts, externals, reviews].flatMap(rows => (rows as Array<{ value: { id: string }; revision: string }>).map(r => [r.value.id, r.revision]))]);
  return { records: { run: run.value, steps: steps.map(r => r.value), artifacts: artifacts.map(r => r.value), externals: externals.map(r => r.value), reviews: reviews.map(r => r.value) }, revisions };
}

/** Read every source record twice; only two identical reads are used, so records of different moments are never mixed. */
async function readStableSource(stores: Record<Entity, ValueStore>, runId: string, label = "Source Run"): Promise<SourceRecords> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await readSource(stores, runId);
    const second = await readSource(stores, runId);
    if (first.revisions === second.revisions) return first.records;
  }
  throw failure("SNAPSHOT_SOURCE_CHANGING", `${label} ${runId} kept changing while it was read; retry when it is idle`);
}

export async function createSnapshot(input: CreateSnapshotInput) {
  if (!REQUEST_ID.test(input.requestId)) throw failure("INVALID_ARGUMENT", "--request-id must be 1–128 characters of letters, digits, '.', '_' or '-'");
  if (!SNAPSHOT_TIERS.includes(input.tier as SnapshotTier)) throw failure("INVALID_ARGUMENT", `--tier must be one of ${SNAPSHOT_TIERS.join(", ")}`);
  const tier = input.tier as SnapshotTier;
  const locator = parseLocator(input.locator);
  const classification = parseRunClassification({ purpose: input.purpose, tags: input.tags, origin: input.origin });
  const { groups: [source, target], configFingerprint } = await openStoreGroups(input.root, [input.sourceStores, input.targetStores]);
  for (const entity of ENTITIES) for (const other of ENTITIES)
    if (source.identities[entity] === target.identities[other]) throw failure("SNAPSHOT_STORE_INVALID", `Target ${other} Store is the same storage as source ${entity} Store; a snapshot never writes back to its source`);
  const runId = snapshotRunId(target, input.requestId);
  const name = input.name?.trim();
  const request: SnapshotRequest = { sourceRunId: input.sourceRunId, sourceStores: source.identities, locator, tier, ...name ? { name } : {}, ...classification.purpose ? { purpose: classification.purpose } : {}, ...classification.tags ? { tags: classification.tags } : {}, ...classification.origin ? { origin: classification.origin } : {} };
  const result = await publishSnapshot(target.stores, runId, request, async (): Promise<InitialContent> => {
    const records = await readStableSource(source.stores, input.sourceRunId);
    const plan = selectSnapshot(records, locator, tier);
    const run = await replaySnapshot({ source: records, plan, runId, name: request.name ?? `${records.run.name} · snapshot`, createdAt: input.now,
      extra: { ...classification, origin: { ...classification.origin, snapshot: { sourceRunId: input.sourceRunId, sourceStores: source.identities, claimExternalId: claimExternalId(runId), initialDigest: "", requestDigest: requestDigest(request) } } } });
    const actual = reconcileManifest(plan.items, run);
    const manifest: SnapshotManifest = { format: "memsphere-run-snapshot", formatVersion: 1, request, requestDigest: requestDigest(request), claimedAt: input.now,
      start: plan.start, completeness: actual.completeness, items: actual.items, edges: plan.edges };
    return { manifest, records: run };
  }, async () => {
    if (await currentConfigFingerprint(input.root) !== configFingerprint) throw failure("SNAPSHOT_STORE_CHANGED", "Store registrations changed during creation; nothing was published, retry with the same --request-id");
    await input.beforePublish?.();
  });
  return { ref: snapshotRef(runId, target), runId, reused: result.reused, claim: result.claim };
}

export async function openSnapshot(root: string, ref: SnapshotRef) {
  const group = await resolveSnapshotRef(root, ref);
  const run = (await group.stores.run.get({}, ref.runId))?.value as Run | undefined;
  if (!run) throw failure("NOT_FOUND", `Snapshot Run ${ref.runId} is not published in these Stores`);
  return { group, run, claim: await readClaim(group.stores, run) };
}

/** Files of an offline package. Each material is the exact UTF-8 bytes of an inline body. */
type Material = { path: string; bytes: Buffer; contentType: string; sha256: string };
type BodyEntry = { kind: "artifact" | "external"; id: string; path: string; contentType: string; bytes: number; sha256: string };

/** The material index is derived from the (digest-covered) records, so packaging and verification share one definition. */
function bodyIndex(records: Pick<InitialContent["records"], "artifacts" | "externals">): BodyEntry[] {
  return [...records.artifacts.map(r => ["artifact", r] as const), ...records.externals.map(r => ["external", r] as const)].filter(([, r]) => r.content).map(([kind, r]) => {
    const bytes = Buffer.from(r.content!.payload.content, "utf8"), hex = createHash("sha256").update(bytes).digest("hex");
    return { kind, id: r.id, path: `materials/${hex}`, contentType: r.content!.payload.contentType, bytes: bytes.length, sha256: hex };
  });
}

function packageMaterials(content: InitialContent): Material[] {
  const materials = new Map<string, Material>();
  for (const r of [...content.records.artifacts, ...content.records.externals]) if (r.content) {
    const bytes = Buffer.from(r.content.payload.content, "utf8"), hex = createHash("sha256").update(bytes).digest("hex");
    materials.set(hex, { path: `materials/${hex}`, bytes, contentType: r.content.payload.contentType, sha256: hex });
  }
  return [...materials.values()];
}

/** Initial content comes from the verified claim; current content from the Run's Stores now. */
export async function snapshotContent(root: string, ref: SnapshotRef, state: "initial" | "current" = "initial") {
  const { group, run, claim } = await openSnapshot(root, ref);
  if (state === "initial") return { run, claim, content: claim as InitialContent };
  // The current state is one consistent read of the Run and its records: two identical reads, or a retryable error.
  const now = await readStableSource(group.stores, run.id, "Snapshot Run");
  const content: InitialContent = { manifest: claim.manifest, records: { run: now.run, steps: now.steps, artifacts: now.artifacts, externals: now.externals.filter(e => e.id !== claimExternalId(run.id)), reviews: now.reviews } };
  return { run: now.run, claim, content, currentDigest: sha256(orderedJson(content)) };
}

/** One package's manifest: records, the derived material index and digests. */
export function packageManifest(run: Run, claim: Claim, content: InitialContent, state: "initial" | "current") {
  return { format: "memsphere-run-snapshot-package", formatVersion: 1, state, runId: run.id, initialDigest: claim.initialDigest,
    ...(state === "current" ? { currentDigest: sha256(orderedJson(content)) } : {}),
    // The snapshot manifest (items, edges, completeness) always describes the initial content; current records may hold later objects.
    snapshot: content.manifest, records: content.records, bodies: bodyIndex(content.records) };
}

/**
 * One material of a package state, by SHA-256 (and the entry's media type when
 * the same bytes are listed under several), read from the same records an
 * export would write.
 */
export async function snapshotMaterial(root: string, ref: SnapshotRef, state: "initial" | "current", hex: string, contentType?: string) {
  if (!/^[0-9a-f]{64}$/.test(hex)) throw failure("INVALID_ARGUMENT", "Material address must be a lowercase SHA-256");
  const { content } = await snapshotContent(root, ref, state);
  const entry = bodyIndex(content.records).find(b => b.sha256 === hex && (contentType === undefined || b.contentType === contentType));
  const material = entry && packageMaterials(content).find(m => m.sha256 === hex);
  if (!entry || !material) throw failure("NOT_FOUND", `Material ${hex} is not part of this snapshot's ${state} package`);
  return { ...material, contentType: entry.contentType };
}

/**
 * Export the initial (default) or current package into a new directory. The
 * directory is created exclusively, so an existing or concurrently created
 * target is never overwritten. The manifest is written under a staging name,
 * verified, and only then renamed to manifest.json, so a package without
 * manifest.json was never completed. A failed export removes the directory
 * only while it is still the one this call created (same device and inode).
 */
export async function exportSnapshot(root: string, ref: SnapshotRef, out: string, state: "initial" | "current" = "initial") {
  const { run, claim, content } = await snapshotContent(root, ref, state);
  const materials = packageMaterials(content);
  const manifest = packageManifest(run, claim, content, state);
  const target = resolve(out);
  await mkdir(dirname(target), { recursive: true });
  try { await mkdir(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw failure("ALREADY_EXISTS", `Export directory already exists: ${out}`); throw error; }
  let created: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    created = await lstat(target);
    await mkdir(join(target, "materials"));
    for (const m of materials) await writeFile(join(target, m.path), m.bytes, { flag: "wx" });
    await writeFile(join(target, STAGED_MANIFEST), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    await verifyPackage(target, STAGED_MANIFEST);
    await rename(join(target, STAGED_MANIFEST), join(target, "manifest.json"));
  } catch (error) {
    const current = await lstat(target).catch(() => undefined);
    if (created && current?.isDirectory() && current.dev === created.dev && current.ino === created.ino) await rm(target, { recursive: true, force: true });
    else if (!created) throw Object.assign(failure("SNAPSHOT_PACKAGE_INVALID", `Export directory ${out} was created but could not be inspected; remove it and export again`), { cause: error });
    throw error;
  }
  return { runId: run.id, out: target, state, initialDigest: claim.initialDigest, materialCount: materials.length };
}

/**
 * Verify an offline package using only its own files. The material index must
 * equal the one derived from the records (both directions), every material must
 * match size and SHA-256, and the records must match the declared digest.
 */
const STAGED_MANIFEST = ".manifest.json.staged";

export async function verifyPackage(dir: string, manifestName = "manifest.json") {
  const invalid = (message: string, problems?: string[]) => Object.assign(failure("SNAPSHOT_PACKAGE_INVALID", message), problems ? { details: { problems } } : {});
  let base: string, manifest: Record<string, any>;
  try { base = await realpath(dir); manifest = JSON.parse(await readFile(join(base, manifestName), "utf8")); }
  catch { throw invalid("Package has no readable manifest.json"); }
  if (manifest?.format !== "memsphere-run-snapshot-package" || manifest.formatVersion !== 1) throw invalid("Not a memsphere Run snapshot package");
  if (manifest.state !== "initial" && manifest.state !== "current") throw invalid(`Unknown package state: ${String(manifest.state)}`);
  const records = manifest.records as InitialContent["records"] | undefined;
  if (!records?.run || !Array.isArray(records.artifacts) || !Array.isArray(records.externals) || !Array.isArray(records.steps) || !Array.isArray(records.reviews) || !Array.isArray(manifest.bodies))
    throw invalid("Package manifest has no records or material index");
  const problems: string[] = [];
  if (manifest.runId !== records.run.id) problems.push("runId does not match the digested Run record");
  const content = { manifest: manifest.snapshot, records } as InitialContent;
  if (manifest.state === "initial" && initialDigest(content) !== manifest.initialDigest) problems.push("initialDigest mismatch");
  if (manifest.state === "current" && sha256(orderedJson(content)) !== manifest.currentDigest) problems.push("currentDigest mismatch");
  if (records.run.origin?.snapshot?.initialDigest !== manifest.initialDigest) problems.push("initialDigest does not match the Run record");
  let expected: BodyEntry[];
  try { expected = bodyIndex(records); } catch { throw invalid("Package records hold a malformed Artifact or External body"); }
  const keyOf = (b: BodyEntry) => canonicalJson(b);
  const listed = new Set((manifest.bodies as BodyEntry[]).map(keyOf)), wanted = new Set(expected.map(keyOf));
  for (const body of expected) if (!listed.has(keyOf(body))) problems.push(`${body.kind} ${body.id}: material entry missing or different from its record`);
  for (const body of manifest.bodies as BodyEntry[]) if (!wanted.has(keyOf(body))) problems.push(`${String(body?.id)}: material entry has no matching record body`);
  for (const body of expected) {
    const file = join(base, body.path);
    try {
      const info = await lstat(file);
      if (!info.isFile()) { problems.push(`${body.id}: not a regular file`); continue; }
      const real = await realpath(file);
      if (relative(base, real).startsWith("..") || isAbsolute(relative(base, real))) { problems.push(`${body.id}: outside the package`); continue; }
      const bytes = await readFile(real);
      if (bytes.length !== body.bytes || createHash("sha256").update(bytes).digest("hex") !== body.sha256) problems.push(`${body.id}: size or SHA-256 mismatch`);
    } catch { problems.push(`${body.id}: material missing`); }
  }
  const present = await readdir(join(base, "materials")).catch(() => undefined);
  if (!present) problems.push("materials directory missing");
  else { const extra = present.filter(name => !expected.some(b => b.path === `materials/${name}`)); if (extra.length) problems.push(`unlisted materials: ${extra.join(", ")}`); }
  if (problems.length) throw invalid(`Package verification failed: ${problems.join("; ")}`, problems);
  return { state: manifest.state as "initial" | "current", runId: manifest.runId as string, materialCount: expected.length, initialDigest: manifest.initialDigest as string };
}

export function summarizeClaim(claim: Claim) {
  return { start: claim.manifest.start, tier: claim.manifest.request.tier, sourceRunId: claim.manifest.request.sourceRunId,
    completeness: claim.manifest.completeness.result, counts: claim.manifest.completeness.counts, initialDigest: claim.initialDigest };
}

