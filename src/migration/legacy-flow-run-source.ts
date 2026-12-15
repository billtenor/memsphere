import { createHash } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ensureRunWorkersExited } from "../archive/worker-guard.js";

/**
 * Source adapter of `migrate run-flow-graph`: finds and reads legacy flow Run records as raw JSON.
 *
 * It deliberately declares its own minimal structure instead of using the flow Run store or its zod schemas,
 * which disappear when flow is retired. Only the fields the conversion reads are checked; every v3 default and
 * normalization the conversion relies on lives here and nowhere else.
 */

export type LegacyLocation = "active" | "archived";
export type LegacyLayout = "directory" | "legacy-file";
export type LegacyIssueCode = "legacy_run_contract" | "run_not_finished" | "invalid_run_record";
export type LegacyIssue = { code: LegacyIssueCode; path?: string; detail?: string };

/** One legacy Run found on disk. `issues` are discovery problems (layout conflicts); such an entry is never read or moved. */
export type LegacyRunEntry = {
  id: string; location: LegacyLocation; layout: LegacyLayout;
  /** The runs root holding it: `<runs>` or `<archives>/runs`. */
  root: string;
  /** The main record and the Run directory (which may not exist for a legacy-file Run). */
  mainPath: string; directory: string;
  issues: LegacyIssue[];
};

export type LegacyRoots = { runsRoot: string; archiveRoot: string };

const ARCHIVE_MARKER = ".archive.json";
const exists = async (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });
const isFile = async (path: string) => lstat(path).then(stat => stat.isFile(), (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return false; throw error; });

async function entries(root: string) {
  return readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return []; throw error; });
}

/** Both layouts under one runs root; a directory without its main record is not a Run. */
async function discoverRoot(root: string, location: LegacyLocation): Promise<LegacyRunEntry[]> {
  const found = new Map<string, LegacyRunEntry>();
  for (const entry of await entries(root)) {
    const id = entry.isDirectory() ? entry.name : entry.isFile() && entry.name.endsWith(".json") ? entry.name.slice(0, -".json".length) : undefined;
    if (!id || found.has(id)) continue;
    const directoryMain = join(root, id, `${id}.json`), legacyMain = join(root, `${id}.json`);
    const [hasDirectory, hasLegacy] = [await isFile(directoryMain), await isFile(legacyMain)];
    if (!hasDirectory && !hasLegacy) continue;
    const issues: LegacyIssue[] = [];
    if (hasDirectory && hasLegacy && !await sameFile(directoryMain, legacyMain)) issues.push({ code: "invalid_run_record", path: `${id}.json`,
      detail: `Both ${legacyMain} and ${directoryMain} exist; keep the correct one and move the other out of the runs directory, then run the check again` });
    found.set(id, { id, location, layout: hasDirectory ? "directory" : "legacy-file", root, mainPath: hasDirectory ? directoryMain : legacyMain, directory: join(root, id), issues });
  }
  return [...found.values()];
}

/** The two main records are one file: a move from the legacy layout was interrupted after linking. */
async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = [await lstat(a, { bigint: true }), await lstat(b, { bigint: true })];
  return left.ino === right.ino && left.dev === right.dev;
}

/** Every legacy Run under the active and archived runs roots, sorted by id. Missing roots mean no legacy Runs. */
export async function discoverLegacyRuns(roots: LegacyRoots): Promise<LegacyRunEntry[]> {
  const active = await discoverRoot(roots.runsRoot, "active");
  const archived = await discoverRoot(join(roots.archiveRoot, "runs"), "archived");
  const archivedIds = new Map(archived.map(entry => [entry.id, entry]));
  const result: LegacyRunEntry[] = [];
  for (const entry of active) {
    const other = archivedIds.get(entry.id);
    if (other) {
      archivedIds.delete(entry.id);
      entry.issues.push({ code: "invalid_run_record", path: `${entry.id}.json`,
        detail: `Run ${entry.id} is under both ${entry.root} and ${other.root}: an archive or restore did not finish; finish it with memsphere archive before converting` });
    }
    result.push(entry);
  }
  result.push(...archivedIds.values());
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------------------
// Minimal structure of a v3 flow Run record (only what the conversion reads).
// ---------------------------------------------------------------------------

const ruleTree = z.object({ channel: z.enum(["asserts", "suggests"]), entries: z.array(z.unknown()), sections: z.array(z.unknown()) }).passthrough();
const format = z.object({ name: z.string(), options: z.record(z.unknown()).optional() }).passthrough();
const modelTarget = z.object({ storeId: z.string(), modelRef: z.string(), fingerprint: z.string() }).passthrough();
const modelData = modelTarget.extend({ dataId: z.string(), digest: z.string(), committedAt: z.string(), // v3 kept older numeric revisions; graph receipts carry strings.
  revision: z.union([z.string().min(1), z.number()]).transform(String).optional() }).passthrough();
const eventArtifact = z.object({
  name: z.string(), type: z.string(), format, final: z.boolean().optional(),
  storage: z.enum(["inline", "file"]).optional(), value: z.unknown().optional(), path: z.string().optional(), fileName: z.string().optional(), contentType: z.string().optional(),
  modelData: modelData.optional(), modelTarget: modelTarget.extend({ dataId: z.string() }).passthrough().optional()
}).passthrough();
type StepShape = {
  id: string; kind?: "action" | "branch" | "loop" | "call" | "repeat"; instruction: string; actor?: string; artifact?: string; type?: string;
  format?: z.infer<typeof format>; schema?: { kind: "inline" | "external"; id?: string; name?: string; node?: unknown }; final?: boolean;
  reviewSlots?: string[]; store?: string; model?: string; assertTree?: z.infer<typeof ruleTree>; suggestTree?: z.infer<typeof ruleTree>; target?: string;
  branches?: { truthy: StepShape[]; falsy: StepShape[] }; loop?: { body: StepShape[] };
};
const step: z.ZodType<StepShape> = z.lazy(() => z.object({
  id: z.string(), kind: z.enum(["action", "branch", "loop", "call", "repeat"]).optional(), instruction: z.string(), actor: z.string().optional(),
  artifact: z.string().optional(), type: z.string().optional(), format: format.optional(),
  schema: z.object({ kind: z.enum(["inline", "external"]), id: z.string().optional(), name: z.string().optional(), node: z.unknown().optional() }).passthrough().optional(),
  final: z.boolean().optional(), reviewSlots: z.array(z.string()).optional(), store: z.string().optional(), model: z.string().optional(),
  assertTree: ruleTree.optional(), suggestTree: ruleTree.optional(), target: z.string().optional(),
  branches: z.object({ truthy: z.array(step), falsy: z.array(step) }).passthrough().optional(),
  loop: z.object({ body: z.array(step) }).passthrough().optional()
}).passthrough()) as z.ZodType<StepShape>;
const authorization = z.object({ actorId: z.string() }).passthrough();
const comment = z.object({
  id: z.string().optional(), commentId: z.string().optional(), body: z.string(), severity: z.enum(["blocking", "risk", "suggestion"]).optional(), createdAt: z.string(),
  anchor: z.object({ submissionId: z.string(), target: z.string(), location: z.string().optional(), sourceHash: z.string(), context: z.string().optional() }).passthrough().optional()
}).passthrough();
const controlPlaneShape = z.object({
  revision: z.string(), artifactScope: z.string(), policyId: z.string(),
  bindings: z.record(z.object({ actorIds: z.array(z.string()), skipped: z.boolean().optional() }).passthrough()),
  permissions: z.record(z.object({ effective: z.array(z.string()) }).passthrough())
}).passthrough();
const assignment = z.object({
  actorId: z.string(), actorName: z.string(), actorKind: z.enum(["human", "agent"]).default("human"), permissions: z.array(z.string()),
  status: z.string(), nodeTree: z.unknown().optional(), nodeStates: z.unknown().optional(),
  submitted: z.object({
    comments: z.array(comment), vote: z.enum(["approve", "request_changes", "abstain"]), summary: z.string().optional(), submittedAt: z.string(), authorization,
    delegation: z.object({ kind: z.literal("runner"), humanActorId: z.string(), authorizationNote: z.string() }).passthrough().optional()
  }).passthrough().optional(),
  attempts: z.array(z.object({ workerPid: z.number().optional() }).passthrough()).default([])
}).passthrough();
const round = z.object({
  id: z.string(), sequence: z.number(), submissionId: z.string(), createdAt: z.string(),
  status: z.enum(["pending", "awaiting_runner_vote", "passed", "changes_requested", "cancelled"]), controlPlane: controlPlaneShape.optional(),
  assignments: z.array(assignment),
  votes: z.array(z.object({ subject: z.object({ kind: z.enum(["runner", "actor"]) }).passthrough(), value: z.enum(["approve", "request_changes", "abstain"]),
    automatic: z.boolean(), comment: z.string().optional(), submittedAt: z.string() }).passthrough()),
  commentDispositions: z.array(z.object({ commentId: z.string(), disposition: z.string(), note: z.string().optional(), validationSummary: z.string().optional(), updatedAt: z.string() }).passthrough()).optional()
}).passthrough();
const review = z.object({
  id: z.string(), stepId: z.string(), artifactName: z.string(), policyId: z.string(), controlPlane: controlPlaneShape,
  status: z.enum(["pending", "awaiting_runner_vote", "awaiting_revision", "passed", "cancelled"]), createdAt: z.string(), updatedAt: z.string(),
  submissions: z.array(z.object({ id: z.string(), digest: z.string(), createdAt: z.string(), artifact: eventArtifact,
    revisionSummary: z.object({ body: z.string(), createdAt: z.string(), previousSubmissionId: z.string() }).passthrough().optional() }).passthrough()),
  rounds: z.array(round),
  outcome: z.object({ status: z.literal("passed"), submissionId: z.string(), roundId: z.string(), completedAt: z.string() }).passthrough().optional()
}).passthrough();
const controlPlaneSnapshot = z.object({ revision: z.string(), runner: z.object({ permissions: z.array(z.string()) }).passthrough(), actors: z.record(z.unknown()) }).passthrough();
type ParsedRun = {
  contractVersion: 3; id: string; name?: string; language?: "zh-CN" | "en"; status: "running" | "done" | "abandoned"; procedureName: string; createdAt: string; updatedAt: string;
  abandonment?: { abandonedAt: string; reason?: string; initiator: { source: "cli" | "view" }; current?: { frame: "procedure" | "schema"; memoryName: string; stepId: string } };
  events: Array<{ at: string; frame: "procedure" | "schema"; stepId: string; artifact: z.infer<typeof eventArtifact> }>;
  controlPlane?: { revision: string; runner: { permissions: string[] }; actors: Record<string, unknown> };
  reviewConfiguration?: { reviews: Record<string, { policy: string }>; slots: Record<string, { actorIds: string[] } | { skip: true }> };
  procedureSnapshots: Record<string, { memoryName: string; assertTree?: StepShape["assertTree"]; steps: StepShape[] }>;
  artifactReviews?: Array<z.infer<typeof review>>;
  modelTargets?: Record<string, { storeId: string; modelRef: string; fingerprint: string }>;
  memorySnapshot?: { path: "memory"; files?: string[] };
  bindingChanges?: unknown[]; schemaDrafts?: Record<string, unknown>;
};
const v3Run: z.ZodType<ParsedRun, z.ZodTypeDef, unknown> = z.object({
  contractVersion: z.literal(3), id: z.string().min(1), name: z.string().optional(), language: z.enum(["zh-CN", "en"]).optional(),
  status: z.enum(["running", "done", "abandoned"]), procedureName: z.string().min(1), createdAt: z.string(), updatedAt: z.string(),
  abandonment: z.object({ abandonedAt: z.string(), reason: z.string().optional(), initiator: z.object({ source: z.enum(["cli", "view"]) }).passthrough(),
    current: z.object({ frame: z.enum(["procedure", "schema"]), memoryName: z.string(), stepId: z.string() }).passthrough().optional() }).passthrough().optional(),
  events: z.array(z.object({ at: z.string(), frame: z.enum(["procedure", "schema"]), stepId: z.string(), artifact: eventArtifact }).passthrough()),
  controlPlane: controlPlaneSnapshot.optional(),
  reviewConfiguration: z.object({ reviews: z.record(z.object({ policy: z.string() }).passthrough()),
    slots: z.record(z.union([z.object({ actorIds: z.array(z.string()) }).passthrough(), z.object({ skip: z.literal(true) }).passthrough()])) }).passthrough().optional(),
  procedureSnapshots: z.record(z.object({ memoryName: z.string(), assertTree: ruleTree.optional(), steps: z.array(step) }).passthrough()),
  artifactReviews: z.array(review).optional(),
  modelTargets: z.record(modelTarget).optional(),
  memorySnapshot: z.object({ path: z.literal("memory"), files: z.array(z.string()).optional() }).passthrough().optional(),
  bindingChanges: z.array(z.unknown()).optional(),
  schemaDrafts: z.record(z.unknown()).optional()
}).passthrough() as never;

type Parsed = ParsedRun;
export type LegacyEventArtifact = z.infer<typeof eventArtifact>;
export type LegacyEvent = Parsed["events"][number];
export type LegacyStep = StepShape;
export type LegacyReview = z.infer<typeof review>;
export type LegacyRound = z.infer<typeof round>;
export type LegacyAssignment = z.infer<typeof assignment>;
export type LegacyComment = z.infer<typeof comment>;
export type LegacyControlPlane = z.infer<typeof controlPlaneShape>;
export type LegacyControlPlaneSnapshot = z.infer<typeof controlPlaneSnapshot>;

/** A finished v3 flow Run with every default and normalization of this migration already applied. */
export type LegacyRun = Parsed & {
  name: string; language: "zh-CN" | "en"; status: "done" | "abandoned";
  /** done: updatedAt; abandoned: abandonment.abandonedAt (v3 has no endedAt). */
  endedAt: string;
  events: LegacyEvent[]; artifactReviews: LegacyReview[];
  /** The original record before normalization, for checks that need exactly what flow stored. */
  raw: Record<string, unknown>;
};

/** One readable legacy Run with the exact bytes that were fingerprinted. Paths are relative to the Run directory. */
export type LegacyRunSource = { entry: LegacyRunEntry; fingerprint: string; files: ReadonlyMap<string, Uint8Array>; run: LegacyRun };
export type LegacyReadResult = { ok: true; source: LegacyRunSource } | { ok: false; issues: LegacyIssue[]; fingerprint?: string };

/** flow's own boolean reading of a stored value: these texts are true, everything else is false. */
const FLOW_TRUE = ["true", "yes", "y", "1", "继续", "是"];
export function flowBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  return typeof value === "string" && FLOW_TRUE.includes(value.trim().toLowerCase());
}

/** Content fingerprint: the main record as `<id>.json` plus every file under the Run directory except the archive marker. */
export function fingerprintFiles(files: ReadonlyMap<string, Uint8Array>): string {
  const entries = [...files.entries()].map(([path, bytes]) => [path, createHash("sha256").update(bytes).digest("hex")]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return "sha256:" + createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/** Read every physical file of the legacy Run (the fingerprint covers them all), keyed by its path relative to the Run directory. */
export async function readLegacyFiles(entry: Pick<LegacyRunEntry, "id" | "mainPath" | "directory" | "layout">): Promise<Map<string, Uint8Array>> {
  const files = new Map<string, Uint8Array>();
  const main = `${entry.id}.json`;
  files.set(main, await readFile(entry.mainPath));
  const walk = async (directory: string, prefix: string): Promise<void> => {
    for (const item of await entries(directory)) {
      const relative = prefix ? `${prefix}/${item.name}` : item.name;
      if (!prefix && (item.name === ARCHIVE_MARKER || item.name === main)) continue;
      if (item.isSymbolicLink()) throw Object.assign(new Error(`Symbolic link in a legacy Run directory: ${relative}`), { relative });
      if (item.isDirectory()) await walk(join(directory, item.name), relative);
      else if (item.isFile()) files.set(relative, await readFile(join(directory, item.name)));
      else throw Object.assign(new Error(`Unsupported file in a legacy Run directory: ${relative}`), { relative });
    }
  };
  await walk(entry.directory, "");
  return files;
}

const issuePath = (id: string, path: (string | number)[]) => `${id}.json${path.length ? ":" + path.map(p => typeof p === "number" ? `[${p}]` : `.${p}`).join("").replace(/^\./, "") : ""}`;

/**
 * Read and classify one legacy Run. Never writes. Worker exit is checked with the same rule as legacy
 * archiving: when it cannot be confirmed the Run counts as not finished.
 */
/**
 * Older v3 records identify a rule entry by `ruleId` ("local:<path>" or "<source>#<path>"); later ones by `rulePath` and
 * an optional `source`, which graph uses. Rewritten wherever a rule tree is stored (Steps, every Schema node in plan,
 * snapshots, events and Review submissions), the same way flow reads them; inline Artifact values are left untouched.
 */
export function normalizeRuleEntries(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeRuleEntries);
  if (!value || typeof value !== "object") return value;
  const object = value as Record<string, unknown>, keys = Object.keys(object);
  if (object.kind === "rule" && typeof object.text === "string" && typeof object.ruleId === "string" && keys.length === 3) {
    const ruleId = object.ruleId, split = ruleId.indexOf("#");
    return { kind: "rule", text: object.text, rulePath: split >= 0 ? ruleId.slice(split + 1) : ruleId.replace(/^local:/, ""), ...(split >= 0 ? { source: ruleId.slice(0, split) } : {}) };
  }
  return Object.fromEntries(keys.map(key => [key, key === "value" ? object[key] : normalizeRuleEntries(object[key])]));
}

export async function readLegacyRun(entry: LegacyRunEntry, options: { probe?: (pid: number) => void } = {}): Promise<LegacyReadResult> {
  if (entry.issues.length) return { ok: false, issues: entry.issues };
  let files: Map<string, Uint8Array>;
  try { files = await readLegacyFiles(entry); }
  catch (error) {
    const relative = (error as { relative?: string }).relative;
    return { ok: false, issues: [{ code: "invalid_run_record", path: relative ?? `${entry.id}.json`, detail: (error as Error).message }] };
  }
  const fingerprint = fingerprintFiles(files);
  const blocked = (issues: LegacyIssue[]): LegacyReadResult => ({ ok: false, issues, fingerprint });
  let raw: unknown;
  try { raw = JSON.parse(Buffer.from(files.get(`${entry.id}.json`)!).toString("utf8")); }
  catch (error) { return blocked([{ code: "invalid_run_record", path: `${entry.id}.json`, detail: `Not readable JSON: ${(error as Error).message}` }]); }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return blocked([{ code: "invalid_run_record", path: `${entry.id}.json`, detail: "The Run record is not a JSON object" }]);
  const record = raw as Record<string, unknown>;
  const version = record.contractVersion;
  if (version === 1 || version === 2 || version === undefined) return blocked([{ code: "legacy_run_contract", path: issuePath(entry.id, ["contractVersion"]),
    detail: `contractVersion ${version ?? "(none, version 1)"} predates the frozen Review and control plane data this conversion needs; the Run stays readable through flow` }]);
  if (record.status === "running") return blocked([{ code: "run_not_finished", path: issuePath(entry.id, ["status"]), detail: "Finish or abandon the Run with flow first" }]);
  const parsed = v3Run.safeParse(normalizeRuleEntries(raw));
  if (!parsed.success) return blocked(parsed.error.issues.slice(0, 5).map(issue => ({ code: "invalid_run_record" as const, path: issuePath(entry.id, issue.path), detail: issue.message })));
  const run = parsed.data;
  if (run.id !== entry.id) return blocked([{ code: "invalid_run_record", path: issuePath(entry.id, ["id"]), detail: `The record id ${run.id} differs from its location ${entry.id}` }]);
  try { ensureRunWorkersExited(run as never, options.probe); }
  catch (error) { return blocked([{ code: "run_not_finished", path: issuePath(entry.id, ["artifactReviews"]), detail: `${(error as Error).message}: a Review Worker may still be running` }]); }
  if (run.status === "abandoned" && !run.abandonment) return blocked([{ code: "invalid_run_record", path: issuePath(entry.id, ["abandonment"]), detail: "An abandoned Run has no abandonment record" }]);

  // Every referenced file must be among the fingerprinted bytes.
  const missing: LegacyIssue[] = [];
  const requireFile = (path: string | undefined, at: (string | number)[]) => {
    if (path === undefined) return;
    const relative = path.startsWith(`${entry.id}/`) ? path.slice(entry.id.length + 1) : undefined;
    if (!relative || !files.has(relative)) missing.push({ code: "invalid_run_record", path: issuePath(entry.id, at), detail: `Artifact file is missing: ${path}` });
  };
  run.events.forEach((event, index) => { if (event.artifact.storage === "file") requireFile(event.artifact.path ?? "", ["events", index, "artifact", "path"]); });
  (run.artifactReviews ?? []).forEach((item, r) => item.submissions.forEach((submission, s) => {
    if (submission.artifact.storage === "file") requireFile(submission.artifact.path ?? "", ["artifactReviews", r, "submissions", s, "artifact", "path"]);
  }));
  (run.memorySnapshot?.files ?? []).forEach((path, index) => requireFile(path, ["memorySnapshot", "files", index]));
  if (missing.length) return blocked(missing);

  const normalized: LegacyRun = {
    ...run,
    // graph requires a name; flow displays an unnamed Run by its id.
    name: run.name?.trim() ? run.name : run.id,
    language: run.language ?? "zh-CN",
    status: run.status as "done" | "abandoned",
    endedAt: run.status === "abandoned" ? run.abandonment!.abandonedAt : run.updatedAt,
    events: run.events,
    artifactReviews: run.artifactReviews ?? [],
    raw: record
  };
  return { ok: true, source: { entry, fingerprint, files, run: normalized } };
}

/** Bytes of a file artifact, keyed by its stored path (`<runId>/...`). */
export function artifactFile(source: LegacyRunSource, path: string): Uint8Array {
  const relative = path.startsWith(`${source.entry.id}/`) ? path.slice(source.entry.id.length + 1) : undefined;
  const bytes = relative === undefined ? undefined : source.files.get(relative);
  if (!bytes) throw new Error(`Artifact file is missing: ${path}`);
  return bytes;
}
