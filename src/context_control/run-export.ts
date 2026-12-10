import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { failure } from "./errors.js";
import type { Entity } from "./model-assets.js";
import { readStableRun, type RunRecordSet } from "./stable-read.js";
import type { ValueStore } from "../data/api/value-store.js";

/**
 * Offline export of any Store-backed Run: its current records plus every inline body as a
 * material file. The material index is derived from the records, so export and
 * verification share one definition, and the digest covers the records in their order.
 */
export const RUN_EXPORT_FORMAT = "memsphere-run-export";
type BodyEntry = { kind: "artifact" | "external"; id: string; path: string; contentType: string; bytes: number; sha256: string };
type Material = { path: string; bytes: Buffer };

const hexOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const digestOf = (records: RunRecordSet) => "sha256:" + createHash("sha256").update(JSON.stringify(records), "utf8").digest("hex");

function bodyIndex(records: Pick<RunRecordSet, "artifacts" | "externals">): BodyEntry[] {
  return [...records.artifacts.map(r => ["artifact", r] as const), ...records.externals.map(r => ["external", r] as const)].filter(([, r]) => r.content).map(([kind, r]) => {
    const bytes = Buffer.from(r.content!.payload.content, "utf8"), hex = hexOf(bytes);
    return { kind, id: r.id, path: `materials/${hex}`, contentType: r.content!.payload.contentType, bytes: bytes.length, sha256: hex };
  });
}

function materialsOf(records: RunRecordSet): Material[] {
  const out = new Map<string, Material>();
  for (const r of [...records.artifacts, ...records.externals]) if (r.content) {
    const bytes = Buffer.from(r.content.payload.content, "utf8");
    out.set(hexOf(bytes), { path: `materials/${hexOf(bytes)}`, bytes });
  }
  return [...out.values()];
}

/** The current records of a Run, read consistently. A snapshot's internal claim record is not part of the Run's content. */
export async function readRunForExport(stores: Record<Entity, ValueStore>, runId: string): Promise<RunRecordSet> {
  const records = await readStableRun(stores, runId, () => failure("NOT_FOUND", `Run ${runId} is not in this Project's Run Stores (legacy flow Runs cannot be exported)`));
  const claim = records.run.origin?.snapshot?.claimExternalId;
  return claim ? { ...records, externals: records.externals.filter(e => e.id !== claim) } : records;
}

/** The export manifest of every entry (CLI directory and View); an export always holds its records' bodies itself. */
export function exportManifest(records: RunRecordSet) {
  const external = [...records.artifacts, ...records.externals].find(r => r.contentRef);
  if (external) throw failure("RUN_EXPORT_INVALID", `${"stepId" in external ? "Artifact" : "External"} ${external.id} keeps its body outside the Store (contentRef); Runs with such bodies cannot be exported`);
  return { format: RUN_EXPORT_FORMAT, formatVersion: 1, runId: records.run.id, digest: digestOf(records), records, bodies: bodyIndex(records) };
}

const STAGED_MANIFEST = ".manifest.json.staged";

/**
 * Export a Run into a new directory. The directory is created exclusively, so an existing
 * or concurrently created target is never overwritten. The manifest is written under a
 * staging name, verified, and only then renamed to manifest.json. A failed export removes
 * the directory only while it is still the one this call created (same device and inode).
 */
export async function exportRun(stores: Record<Entity, ValueStore>, runId: string, out: string) {
  const records = await readRunForExport(stores, runId);
  const manifest = exportManifest(records), materials = materialsOf(records);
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
    await verifyRunExport(target, STAGED_MANIFEST);
    await rename(join(target, STAGED_MANIFEST), join(target, "manifest.json"));
  } catch (error) {
    const current = await lstat(target).catch(() => undefined);
    if (created && current?.isDirectory() && current.dev === created.dev && current.ino === created.ino) await rm(target, { recursive: true, force: true });
    else if (!created) throw Object.assign(failure("RUN_EXPORT_INVALID", `Export directory ${out} was created but could not be inspected; remove it and export again`), { cause: error });
    throw error;
  }
  // Counted like verification: one per body entry, even when entries share a material file.
  return { runId, out: target, digest: manifest.digest, materialCount: manifest.bodies.length };
}

/**
 * Verify an exported directory using only its own files: the records match the digest,
 * the material index equals the one derived from the records (both directions), and
 * every material matches its size and SHA-256 inside the directory.
 */
export async function verifyRunExport(dir: string, manifestName = "manifest.json") {
  const invalid = (message: string, problems?: string[]) => Object.assign(failure("RUN_EXPORT_INVALID", message), problems ? { details: { problems } } : {});
  let base: string, manifest: Record<string, any>;
  try { base = await realpath(dir); manifest = JSON.parse(await readFile(join(base, manifestName), "utf8")); }
  catch { throw invalid("Export has no readable manifest.json"); }
  if (manifest?.format !== RUN_EXPORT_FORMAT || manifest.formatVersion !== 1) throw invalid("Not a memsphere Run export");
  const records = manifest.records as RunRecordSet | undefined;
  if (!records?.run || !Array.isArray(records.artifacts) || !Array.isArray(records.externals) || !Array.isArray(records.steps) || !Array.isArray(records.reviews) || !Array.isArray(manifest.bodies))
    throw invalid("Export manifest has no records or material index");
  const problems: string[] = [];
  if (manifest.runId !== records.run.id) problems.push("runId does not match the Run record");
  // An export holds every body itself, as exportManifest requires.
  for (const record of [...records.artifacts, ...records.externals]) if (record?.contentRef) problems.push(`${record.id}: body kept outside the export (contentRef)`);
  if (digestOf(records) !== manifest.digest) problems.push("digest mismatch");
  let expected: BodyEntry[];
  try { expected = bodyIndex(records); } catch { throw invalid("Export records hold a malformed Artifact or External body"); }
  const keyOf = (b: BodyEntry) => b && typeof b === "object" ? JSON.stringify([b.kind, b.id, b.path, b.contentType, b.bytes, b.sha256]) : "invalid";
  const listed = new Set((manifest.bodies as BodyEntry[]).map(keyOf)), wanted = new Set(expected.map(keyOf));
  // One entry per record body: a repeated entry is rejected; entries of different records may share one material file.
  if (listed.size !== manifest.bodies.length) problems.push("material index repeats an entry");
  for (const body of expected) if (!listed.has(keyOf(body))) problems.push(`${body.kind} ${body.id}: material entry missing or different from its record`);
  for (const body of manifest.bodies as BodyEntry[]) if (!wanted.has(keyOf(body))) problems.push(`${String(body?.id)}: material entry has no matching record body`);
  for (const body of expected) {
    const file = join(base, body.path);
    try {
      const info = await lstat(file);
      if (!info.isFile()) { problems.push(`${body.id}: not a regular file`); continue; }
      const real = await realpath(file);
      if (relative(base, real).startsWith("..") || isAbsolute(relative(base, real))) { problems.push(`${body.id}: outside the export`); continue; }
      const bytes = await readFile(real);
      if (bytes.length !== body.bytes || hexOf(bytes) !== body.sha256) problems.push(`${body.id}: size or SHA-256 mismatch`);
    } catch { problems.push(`${body.id}: material missing`); }
  }
  const present = await readdir(join(base, "materials")).catch(() => undefined);
  if (!present) problems.push("materials directory missing");
  else { const extra = present.filter(name => !expected.some(b => b.path === `materials/${name}`)); if (extra.length) problems.push(`unlisted materials: ${extra.join(", ")}`); }
  if (problems.length) throw invalid(`Export verification failed: ${problems.join("; ")}`, problems);
  return { runId: manifest.runId as string, digest: manifest.digest as string, materialCount: expected.length };
}
