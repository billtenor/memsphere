import { fingerprintConfig } from "./fingerprint.js";
import { readFile, stat, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Vars } from "../../config-template/index.js";
import type { Context } from "../../data/api/context.js";
import { projectConfigSchema, type BusinessStoreBinding, type ProjectConfigFile, type StoreSetDefinition } from "../model.js";
import { canonicalPath } from "../model-storage-paths.js";
import {
  CONTEXT_CONTROL_STORE_IDS, canonicalJson, isBuiltinStoreSet, isReservedContextControlId, renderStoreSet, serviceError, sha256, storeSetDefinition, validateStoreSetDefinition
} from "./definitions.js";
import { contextControlCoverage, resolveEffectiveBindings, type BindingSource, type EffectiveBinding } from "./effective.js";
import { commitBindingChange, configRevision, planBindingChange } from "./ledger.js";
import { locationIdOf } from "./locations.js";

export type StoreSetRequest =
  | { kind: "create"; storeSetId: string; definition: unknown }
  | { kind: "update"; storeSetId: string; definition: unknown }
  | { kind: "remove"; storeSetId: string }
  | { kind: "activate"; storeSetId: string; parameters?: Vars; replace?: string[] }
  | { kind: "deactivate"; storeSetId: string };

export type StoreChange = {
  storeId: string;
  before?: { source: BindingSource; location: string; generation: string };
  after?: { source: BindingSource; location: string };
  generationChanges: boolean;
};
export type RuntimeImpact = {
  runs: { status: "known" | "unknown" | "incomplete"; ids: string[]; reason?: string };
  apps: { status: "known" | "unknown"; ids: string[]; reason?: string };
  procedures: { status: "known" | "unknown" | "incomplete"; ids: string[]; reason?: string };
};
export type StoreSetPreview = {
  request: unknown;
  baselineRevision: string;
  needsConfirmation: boolean;
  noChange: boolean;
  changes: StoreChange[];
  deactivated: string[];
  runtime: RuntimeImpact;
  digest: string;
};

/** Dependencies with real defaults; tests replace the remote/runtime parts. */
export type ActivationDeps = {
  preflight: (context: Context, root: string, id: string, binding: BusinessStoreBinding, directory?: string) => Promise<void>;
  /** `affected`: re-bound Stores (Runs, Apps); `frozen`: Stores whose frozen-target fingerprint changes (Procedures). */
  runtimeImpact: (context: Context, root: string, project: ProjectConfigFile, affected: string[], frozen?: string[]) => Promise<RuntimeImpact>;
  credentialRevision: (id: string) => Promise<string>;
};

const migrationRequired = () => serviceError("STORE_SET_MIGRATION_REQUIRED", "This Project must be upgraded before StoreSets can be changed; run memsphere project upgrade");

function normalizedRequest(request: StoreSetRequest) {
  switch (request.kind) {
    case "activate": return { kind: "activate", storeSetId: request.storeSetId, parameters: JSON.parse(canonicalJson(request.parameters ?? {})), replace: [...new Set(request.replace ?? [])].sort() };
    case "create": case "update": return { kind: request.kind, storeSetId: request.storeSetId, definitionDigest: sha256(request.definition ?? null) };
    default: return { kind: request.kind, storeSetId: request.storeSetId };
  }
}

type Built = { candidate: ProjectConfigFile; authorized: Set<BindingSource>; deactivated: string[]; noChange: boolean; confirmable: boolean };

function buildCandidate(project: ProjectConfigFile, request: StoreSetRequest): Built {
  const candidate = structuredClone(project);
  const target: BindingSource = `storeSet:${request.storeSetId}`;
  const authorized = new Set<BindingSource>([target]);
  const active = candidate.activeStoreSets ?? {};
  switch (request.kind) {
    case "create": {
      if (storeSetDefinition(project, request.storeSetId)) throw serviceError("ALREADY_EXISTS", `StoreSet already exists: ${request.storeSetId}`);
      candidate.storeSets = { ...candidate.storeSets, [request.storeSetId]: validateStoreSetDefinition(request.storeSetId, request.definition) };
      return { candidate, authorized, deactivated: [], noChange: false, confirmable: false };
    }
    case "update": {
      const existing = storeSetDefinition(project, request.storeSetId);
      if (!existing) throw serviceError("STORE_SET_NOT_FOUND", `StoreSet not found: ${request.storeSetId}`);
      if (existing.builtin) throw serviceError("STORE_SET_READ_ONLY", `Builtin StoreSet is read-only: ${request.storeSetId}`);
      const definition: StoreSetDefinition = validateStoreSetDefinition(request.storeSetId, request.definition);
      candidate.storeSets = { ...candidate.storeSets, [request.storeSetId]: definition };
      const isActive = Object.hasOwn(active, request.storeSetId);
      const membershipChanges = isActive && !isDeepStrictEqual(Object.keys(existing.definition.members).sort(), Object.keys(definition.members).sort());
      return { candidate, authorized, deactivated: [], noChange: isDeepStrictEqual(existing.definition, definition), confirmable: membershipChanges };
    }
    case "remove": {
      const existing = storeSetDefinition(project, request.storeSetId);
      if (!existing) throw serviceError("STORE_SET_NOT_FOUND", `StoreSet not found: ${request.storeSetId}`);
      if (existing.builtin) throw serviceError("STORE_SET_READ_ONLY", `Builtin StoreSet cannot be removed: ${request.storeSetId}`);
      if (Object.hasOwn(active, request.storeSetId)) throw serviceError("STORE_SET_ACTIVE", `Deactivate StoreSet ${request.storeSetId} before removing it`);
      delete candidate.storeSets![request.storeSetId];
      if (!Object.keys(candidate.storeSets!).length) delete candidate.storeSets;
      return { candidate, authorized, deactivated: [], noChange: false, confirmable: false };
    }
    case "activate": {
      const entry = storeSetDefinition(project, request.storeSetId);
      if (!entry) throw serviceError("STORE_SET_NOT_FOUND", `StoreSet not found: ${request.storeSetId}`);
      const parameters = request.parameters ?? {};
      const rendered = renderStoreSet(entry.definition, parameters);
      const failed = Object.entries(rendered.members).filter(([, r]) => !r.ok);
      if (failed.some(([, r]) => !r.ok && r.missing.length))
        throw serviceError("STORE_SET_PARAMETERS_MISSING", "Activation parameters are missing", { byMember: Object.fromEntries(failed.filter(([, r]) => !r.ok && r.missing.length).map(([id, r]) => [id, (r as { missing: string[] }).missing])) });
      if (failed.length) throw serviceError("STORE_SET_RENDER_FAILED", "StoreSet members do not render valid Store bindings", { members: Object.fromEntries(failed.map(([id, r]) => [id, (r as { error?: unknown }).error])) });
      if (rendered.unusedParameters.length) throw serviceError("UNUSED_PARAMETER", `Parameters are not used by any member: ${rendered.unusedParameters.join(", ")}`, { parameters: rendered.unusedParameters });
      const deactivated: string[] = [];
      for (const other of request.replace ?? []) {
        if (other === request.storeSetId) continue;
        if (!Object.hasOwn(active, other)) throw serviceError("STORE_SET_NOT_ACTIVE", `--replace names an inactive StoreSet: ${other}`);
        delete active[other]; deactivated.push(other); authorized.add(`storeSet:${other}`);
      }
      const already = Object.hasOwn(project.activeStoreSets ?? {}, request.storeSetId);
      const noChange = already && isDeepStrictEqual(project.activeStoreSets![request.storeSetId].vars, parameters) && !deactivated.length;
      active[request.storeSetId] = { vars: parameters };
      candidate.activeStoreSets = active;
      return { candidate, authorized, deactivated, noChange, confirmable: !noChange };
    }
    case "deactivate": {
      if (!Object.hasOwn(active, request.storeSetId)) throw serviceError("STORE_SET_NOT_ACTIVE", `StoreSet is not active: ${request.storeSetId}`);
      delete active[request.storeSetId];
      candidate.activeStoreSets = active;
      return { candidate, authorized, deactivated: [request.storeSetId], noChange: false, confirmable: true };
    }
  }
}

async function describe(root: string, item?: EffectiveBinding) {
  return item ? { source: item.source, location: await locationIdOf(root, item.binding), generation: item.generation } : undefined;
}

export async function previewStoreSet(context: Context, root: string, request: StoreSetRequest, deps: ActivationDeps, validatePlacements?: (root: string, project: ProjectConfigFile) => Promise<void>) {
  const source = await readFile(join(root, "config.json"), "utf8");
  const project = projectConfigSchema.parse(JSON.parse(source));
  if (project.storeSetsMigration !== 1) throw migrationRequired();
  const built = buildCandidate(project, request);
  let planned;
  try {
    planned = await planBindingChange(root, project, built.candidate, { writer: "store-set", authorizedSources: built.authorized, ...(validatePlacements ? { validatePlacements } : {}) });
  } catch (error) {
    if ((error as { code?: string }).code === "STORE_BINDING_CONFLICT")
      throw serviceError("STORE_SET_CONFLICT", `${(error as Error).message}; use --replace to deactivate the StoreSet that currently provides it`, (error as { details?: unknown }).details);
    throw error;
  }
  const before = resolveEffectiveBindings(project).bindings, after = resolveEffectiveBindings(planned.config).bindings;
  const changes: StoreChange[] = [];
  for (const id of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const b = before.get(id), a = after.get(id);
    if (b && a && b.source === a.source && b.generation === a.generation && isDeepStrictEqual(b.binding, a.binding)) continue;
    const describedAfter = await describe(root, a);
    changes.push({ storeId: id, ...(b ? { before: (await describe(root, b))! } : {}), ...(describedAfter ? { after: { source: describedAfter.source, location: describedAfter.location } } : {}), generationChanges: !b || !a || b.generation !== a.generation });
  }
  // Runs and Apps follow re-bound Stores (new location or generation); frozen Procedure targets also follow any
  // in-place change covered by their fingerprint (e.g. a TOS credential reference), but not TOS JSON timeouts.
  const rebound = changes.filter(change => change.generationChanges).map(change => change.storeId);
  const fingerprinted = changes.filter(change => {
    if (change.generationChanges) return true;
    const b = before.get(change.storeId)!.binding, a = after.get(change.storeId)!.binding;
    return !isDeepStrictEqual({ ...b, config: fingerprintConfig(b) }, { ...a, config: fingerprintConfig(a) });
  }).map(change => change.storeId);
  const runtime = await deps.runtimeImpact(context, root, project, rebound, fingerprinted);
  const request_ = normalizedRequest(request);
  const baselineRevision = configRevision(source);
  // Runtime impacts stay warnings, but a change in them (e.g. another running Run) makes the confirmation stale.
  const runtimeFacts = Object.fromEntries((["runs", "apps", "procedures"] as const).map(key => [key, { status: runtime[key].status, ids: [...runtime[key].ids].sort() }]));
  const digest = sha256({ request: request_, baselineRevision, changes, deactivated: built.deactivated, runtime: runtimeFacts });
  // Active-state changes count even when no binding moves (e.g. a StoreSet whose members are all gone):
  // activation and deactivation are previewed and confirmed whenever they change activeStoreSets.
  const activeChanges = !isDeepStrictEqual(project.activeStoreSets ?? {}, built.candidate.activeStoreSets ?? {});
  const activationKind = request.kind === "activate" || request.kind === "deactivate";
  // No change only when neither the bindings nor the persisted activation parameters change (contract §3.3.5).
  const noChange = built.noChange || (activationKind && !changes.length && !activeChanges);
  const preview: StoreSetPreview = {
    request: request_, baselineRevision, needsConfirmation: built.confirmable && !noChange && (changes.length > 0 || (activationKind && activeChanges)),
    noChange,
    changes, deactivated: built.deactivated, runtime, digest
  };
  return { preview, project, built, planned };
}

function replayOf(project: ProjectConfigFile, digest: string | undefined, request: unknown) {
  const last = project.lastBindingOperation;
  if (!digest || !last?.digest || last.digest !== digest || !isDeepStrictEqual(last.request, request)) return undefined;
  if (resolveEffectiveBindings(project).snapshotDigest !== last.resultBindingDigest) return undefined;
  return { replayed: true, opId: last.opId, receipt: last.receipt };
}

type DirectoryIdentity = { path: string; canonical: string; dev: number; ino: number };

/** Execute a StoreSet request: admission before side effects, then a single locked commit. */
export async function executeStoreSet(context: Context, root: string, request: StoreSetRequest, confirm: string | undefined, deps: ActivationDeps, validatePlacements?: (root: string, project: ProjectConfigFile) => Promise<void>) {
  const request_ = normalizedRequest(request);
  const readProject = async () => projectConfigSchema.parse(JSON.parse(await readFile(join(root, "config.json"), "utf8")));
  const replay = replayOf(await readProject(), confirm, request_);
  if (replay) return replay;
  // Candidate, side effects and CAS all derive from the single baseline the preview read.
  let previewed: Awaited<ReturnType<typeof previewStoreSet>>;
  try { previewed = await previewStoreSet(context, root, request, deps, validatePlacements); }
  catch (error) {
    // An identical request may have committed after the replay check (e.g. its --replace target is now inactive).
    const replayed = replayOf(await readProject(), confirm, request_);
    if (replayed) return replayed;
    throw error;
  }
  const { preview, built, planned } = previewed;
  if (preview.noChange) return { replayed: false, noChange: true, preview };
  if (preview.needsConfirmation) {
    if (!confirm) throw serviceError("CONFIRMATION_REQUIRED", "Preview with --dry-run and confirm with --confirm <digest>", { preview });
    if (confirm !== preview.digest) {
      const replayed = replayOf(await readProject(), confirm, request_);
      if (replayed) return replayed;
      throw serviceError("CONFIRMATION_STALE", "The preview is stale; review the new preview and confirm again", { preview });
    }
  }
  // Side effects: preflight and create local directories for bindings that are new or re-bound.
  // context_control members are only configuration: their existing data is used as-is, never scanned.
  const after = resolveEffectiveBindings(planned.config).bindings;
  const identities: DirectoryIdentity[] = [];
  const credentials = new Map<string, string>();
  for (const change of preview.changes) {
    if (!change.after || !change.generationChanges) continue;
    const item = after.get(change.storeId)!;
    const binding = item.binding;
    if (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json") {
      if (binding.config.credentials.source === "settings") credentials.set(binding.config.credentials.id, await deps.credentialRevision(binding.config.credentials.id));
      if (!isReservedContextControlId(change.storeId)) await deps.preflight(context, root, change.storeId, binding);
      continue;
    }
    const directory = resolve(root, binding.config.directory);
    if (!isReservedContextControlId(change.storeId)) await deps.preflight(context, root, change.storeId, binding, directory);
    await mkdir(directory, { recursive: true });
    const info = await stat(directory);
    identities.push({ path: directory, canonical: await canonicalPath(directory), dev: info.dev, ino: info.ino });
  }
  const receipt = { operation: `store-set.${request.kind}`, storeSetId: request.storeSetId, changes: preview.changes, deactivated: preview.deactivated, warnings: preview.runtime };
  const result = await commitBindingChange(root, () => built.candidate, {
    writer: "store-set", authorizedSources: built.authorized, signal: context.signal,
    expectedRevision: preview.baselineRevision,
    operation: { kind: `store-set.${request.kind}`, ...(preview.needsConfirmation ? { digest: preview.digest } : {}), request: request_, receipt },
    ...(validatePlacements ? { validatePlacements } : {}),
    onStale: latest => replayOf(latest, confirm, request_),
    verifyUnderLock: async () => {
      for (const identity of identities) {
        const info = await stat(identity.path).catch(() => undefined);
        if (!info || info.dev !== identity.dev || info.ino !== identity.ino || await canonicalPath(identity.path) !== identity.canonical)
          throw serviceError("STORE_LOCATION_CHANGED", `Store location changed after preflight: ${identity.path}; preview again`, { directory: identity.path });
      }
      for (const [id, revision] of credentials) if (await deps.credentialRevision(id) !== revision)
        throw serviceError("STORE_CREDENTIAL_CHANGED", `TOS credential ${id} changed after preflight; preview again`, { credential: id });
    }
  });
  if ("replay" in result) return result.replay as ReturnType<typeof replayOf>;
  return { replayed: false, opId: result.opId, durability: result.durability, receipt };
}

export function isBuiltin(id: string) { return isBuiltinStoreSet(id); }
