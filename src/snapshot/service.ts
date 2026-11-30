import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { failure } from "../context_control/errors.js";
import { ENTITIES, type Entity } from "../context_control/model-assets.js";
import { Records } from "../context_control/records.js";
import { parseRunClassification } from "../context_control/purpose.js";
import type { Artifact, External, Review, Run, Step } from "../context_control/types.js";
import type { ValueStore } from "../data/api/value-store.js";
import { claimExternalId, canonicalJson, initialDigest, publishSnapshot, readClaim, requestDigest, sha256, type Claim, type InitialContent, type SnapshotManifest, type SnapshotRequest } from "./publish.js";
import { replaySnapshot } from "./replay.js";
import { parseLocator, selectSnapshot, SNAPSHOT_TIERS, type SnapshotTier, type SourceRecords } from "./select.js";
import { currentConfigFingerprint, groupIdentity, openStoreGroups, resolveSnapshotRef, snapshotRef, type OpenedGroup, type SnapshotRef, type StoreGroup } from "./stores.js";

export type CreateSnapshotInput = {
  root: string; now: string;
  sourceStores: StoreGroup; targetStores: StoreGroup;
  sourceRunId: string; locator: unknown; tier: string;
  requestId: string; name?: string; purpose?: string; tags?: string[];
  /** Test hook: runs after all child records are written, before the Run record. */
  beforePublish?: () => Promise<void>;
};

const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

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
  const revisions = JSON.stringify([run.revision, ...[steps, reviews].flatMap(rows => rows.map(r => [r.value.id, r.revision]))]);
  return { records: { run: run.value, steps: steps.map(r => r.value), artifacts: artifacts.map(r => r.value), externals: externals.map(r => r.value), reviews: reviews.map(r => r.value) }, revisions };
}

/** Read the source twice around the selection; a source that keeps changing is reported, not mixed. */
async function readStableSource(stores: Record<Entity, ValueStore>, runId: string): Promise<SourceRecords> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await readSource(stores, runId);
    const second = await readSource(stores, runId);
    if (first.revisions === second.revisions) return first.records;
  }
  throw failure("SNAPSHOT_SOURCE_CHANGING", `Source Run ${runId} kept changing while it was read; retry when it is idle`);
}

export async function createSnapshot(input: CreateSnapshotInput) {
  if (!REQUEST_ID.test(input.requestId)) throw failure("INVALID_ARGUMENT", "--request-id must be 1–128 characters of letters, digits, '.', '_' or '-'");
  if (!SNAPSHOT_TIERS.includes(input.tier as SnapshotTier)) throw failure("INVALID_ARGUMENT", `--tier must be one of ${SNAPSHOT_TIERS.join(", ")}`);
  const tier = input.tier as SnapshotTier;
  const locator = parseLocator(input.locator);
  const classification = parseRunClassification({ purpose: input.purpose, tags: input.tags });
  const { groups: [source, target], configFingerprint } = await openStoreGroups(input.root, [input.sourceStores, input.targetStores]);
  for (const entity of ENTITIES) for (const other of ENTITIES)
    if (source.identities[entity] === target.identities[other]) throw failure("SNAPSHOT_STORE_INVALID", `Target ${other} Store is the same storage as source ${entity} Store; a snapshot never writes back to its source`);
  const runId = snapshotRunId(target, input.requestId);
  const request: SnapshotRequest = { sourceRunId: input.sourceRunId, sourceStores: source.identities, locator, tier, ...classification.purpose ? { purpose: classification.purpose } : {}, ...classification.tags ? { tags: classification.tags } : {} };
  const result = await publishSnapshot(target.stores, runId, request, async (): Promise<InitialContent> => {
    const records = await readStableSource(source.stores, input.sourceRunId);
    const plan = selectSnapshot(records, locator, tier);
    const manifest: SnapshotManifest = { format: "memsphere-run-snapshot", formatVersion: 1, request, requestDigest: requestDigest(request), claimedAt: input.now,
      start: plan.start, completeness: plan.completeness, items: plan.items, edges: plan.edges };
    const run = await replaySnapshot({ source: records, plan, runId, name: input.name?.trim() || `${records.run.name} · snapshot`, createdAt: input.now,
      extra: { ...classification, origin: { snapshot: { sourceRunId: input.sourceRunId, sourceStores: source.identities, claimExternalId: claimExternalId(runId), initialDigest: "", requestDigest: requestDigest(request) } } } });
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

function packageContent(content: InitialContent, state: "initial" | "current") {
  const materials = new Map<string, Material>();
  const bodies = [...content.records.artifacts, ...content.records.externals].filter(r => r.content).map(r => {
    const bytes = Buffer.from(r.content!.payload.content, "utf8"), hex = createHash("sha256").update(bytes).digest("hex");
    materials.set(hex, { path: `materials/${hex}`, bytes, contentType: r.content!.payload.contentType, sha256: hex });
    return { kind: "stepId" in r ? "artifact" : "external", id: r.id, path: `materials/${hex}`, contentType: r.content!.payload.contentType, bytes: bytes.length, sha256: hex };
  });
  return { materials: [...materials.values()], bodies, state };
}

/** Export the initial (default) or current package into a new directory; never overwrites. */
/** Initial content comes from the verified claim; current content from the Run's Stores now. */
export async function snapshotContent(root: string, ref: SnapshotRef, state: "initial" | "current" = "initial") {
  const { group, run, claim } = await openSnapshot(root, ref);
  if (state === "initial") return { run, claim, content: claim as InitialContent };
  const records = new Records(group.stores);
  const [steps, artifacts, externals, reviews] = await Promise.all([records.list<Step>("step", run.id), records.list<Artifact>("artifact", run.id), records.list<External>("external", run.id), records.list<Review>("review", run.id)]);
  const content: InitialContent = { manifest: claim.manifest, records: { run, steps, artifacts, externals: externals.filter(e => e.id !== claimExternalId(run.id)), reviews } };
  return { run, claim, content, currentDigest: sha256(canonicalJson(content)) };
}

export async function exportSnapshot(root: string, ref: SnapshotRef, out: string, state: "initial" | "current" = "initial") {
  const { run, claim, content } = await snapshotContent(root, ref, state);
  const { materials, bodies } = packageContent(content, state);
  const manifest = { format: "memsphere-run-snapshot-package", formatVersion: 1, state, runId: run.id, initialDigest: claim.initialDigest,
    ...(state === "current" ? { currentDigest: sha256(canonicalJson(content)) } : {}),
    snapshot: content.manifest, records: content.records, bodies };
  const target = resolve(out);
  try { await lstat(target); throw failure("ALREADY_EXISTS", `Export directory already exists: ${out}`); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const staging = `${target}.memsphere-${randomUUID()}.tmp`;
  await mkdir(join(staging, "materials"), { recursive: true });
  try {
    for (const m of materials) await writeFile(join(staging, m.path), m.bytes, { flag: "wx" });
    await writeFile(join(staging, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
    await verifyPackage(staging);
    await rename(staging, target);
  } catch (error) { await rm(staging, { recursive: true, force: true }); throw error; }
  return { runId: run.id, out: target, state, initialDigest: claim.initialDigest, materialCount: materials.length };
}

/** Verify an offline package using only its own files: paths, sizes, hashes and the snapshot digest. */
export async function verifyPackage(dir: string) {
  const base = await realpath(dir);
  const manifest = JSON.parse(await readFile(join(base, "manifest.json"), "utf8"));
  if (manifest?.format !== "memsphere-run-snapshot-package" || manifest.formatVersion !== 1) throw failure("SNAPSHOT_PACKAGE_INVALID", "Not a memsphere Run snapshot package");
  const problems: string[] = [];
  for (const body of manifest.bodies ?? []) {
    if (typeof body.path !== "string" || isAbsolute(body.path) || body.path.split(/[\\/]/).includes("..")) { problems.push(`${body.id}: unsafe path`); continue; }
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
  const content = { manifest: manifest.snapshot, records: manifest.records } as InitialContent;
  if (manifest.state === "initial" && initialDigest(content) !== manifest.initialDigest) problems.push("initialDigest mismatch");
  if (manifest.state === "current" && sha256(canonicalJson(content)) !== manifest.currentDigest) problems.push("currentDigest mismatch");
  const extra = (await readdir(join(base, "materials"))).filter(name => !(manifest.bodies ?? []).some((b: { path: string }) => b.path === `materials/${name}`));
  if (extra.length) problems.push(`unlisted materials: ${extra.join(", ")}`);
  if (problems.length) throw Object.assign(failure("SNAPSHOT_PACKAGE_INVALID", `Package verification failed: ${problems.join("; ")}`), { details: { problems } });
  return { state: manifest.state as "initial" | "current", runId: manifest.runId as string, materialCount: (manifest.bodies ?? []).length, initialDigest: manifest.initialDigest as string };
}

export function summarizeClaim(claim: Claim) {
  return { start: claim.manifest.start, tier: claim.manifest.request.tier, sourceRunId: claim.manifest.request.sourceRunId,
    completeness: claim.manifest.completeness.result, counts: claim.manifest.completeness.counts, initialDigest: claim.initialDigest };
}

