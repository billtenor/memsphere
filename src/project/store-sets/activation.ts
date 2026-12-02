import { readFile, stat, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Vars } from "../../config-template/index.js";
import type { Context } from "../../data/api/context.js";
import { projectConfigSchema, type BusinessStoreBinding, type ProjectConfigFile, type StoreSetDefinition } from "../model.js";
import { canonicalPath } from "../model-storage-paths.js";
import {
  CONTEXT_CONTROL_STORE_IDS, canonicalJson, isBuiltinStoreSet, renderStoreSet, serviceError, sha256, storeSetDefinition, validateStoreSetDefinition
} from "./definitions.js";
import { contextControlCoverage, resolveEffectiveBindings, type BindingSource, type EffectiveBinding } from "./effective.js";
import { commitBindingChange, configRevision, planBindingChange } from "./ledger.js";
import { locationIdOf } from "./locations.js";

export type StoreSetRequest =
  | { kind: "create"; storeSetId: string; definition: unknown }
  | { kind: "update"; storeSetId: string; definition: unknown }
  | { kind: "remove"; storeSetId: string }
  | { kind: "activate"; storeSetId: string; parameters?: Vars; replace?: string[]; adoptExisting?: boolean }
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
  newContextControlGroup?: { records: Record<string, { count: number; exact: boolean }> };
  runtime: RuntimeImpact;
  digest: string;
};

/** Dependencies with real defaults; tests replace the remote/runtime parts. */
export type ActivationDeps = {
  countRecords: (context: Context, root: string, id: string, binding: BusinessStoreBinding) => Promise<{ count: number; exact: boolean }>;
  preflight: (context: Context, root: string, id: string, binding: BusinessStoreBinding, directory?: string) => Promise<void>;
  runtimeImpact: (context: Context, root: string, project: ProjectConfigFile, affected: string[]) => Promise<RuntimeImpact>;
  credentialRevision: (id: string) => Promise<string>;
};

const migrationRequired = () => serviceError("STORE_SET_MIGRATION_REQUIRED", "This Project must be upgraded before StoreSets can be changed; run memsphere project upgrade");

function normalizedRequest(request: StoreSetRequest) {
  switch (request.kind) {
    case "activate": return { kind: "activate", storeSetId: request.storeSetId, parameters: JSON.parse(canonicalJson(request.parameters ?? {})), replace: [...new Set(request.replace ?? [])].sort(), adoptExisting: Boolean(request.adoptExisting) };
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
  // A brand-new context_control group must be empty unless the operator adopts existing data.
  let newContextControlGroup: StoreSetPreview["newContextControlGroup"];
  const coverage = contextControlCoverage(resolveEffectiveBindings(planned.config));
  const historyBefore = project.contextControlLocationHistory ?? [];
  if (coverage.state === "complete" && (planned.config.contextControlLocationHistory?.length ?? 0) > historyBefore.length && historyBefore.length > 0) {
    const records: Record<string, { count: number; exact: boolean }> = {};
    for (const id of CONTEXT_CONTROL_STORE_IDS) records[id] = await deps.countRecords(context, root, id, after.get(id)!.binding);
    newContextControlGroup = { records };
    const nonEmpty = Object.entries(records).filter(([, r]) => r.count > 0).map(([id]) => id);
    if (nonEmpty.length && !(request.kind === "activate" && request.adoptExisting))
      throw serviceError("CONTEXT_CONTROL_NEW_GROUP_NOT_EMPTY", "The new context_control location group already contains records; confirm with --adopt-existing if the five locations belong together", { nonEmpty, records });
  }
  const runtime = await deps.runtimeImpact(context, root, project, changes.map(change => change.storeId));
  const request_ = normalizedRequest(request);
  const baselineRevision = configRevision(source);
  // Runtime impacts stay warnings, but a change in them (e.g. another running Run) makes the confirmation stale.
  const runtimeFacts = Object.fromEntries((["runs", "apps", "procedures"] as const).map(key => [key, { status: runtime[key].status, ids: [...runtime[key].ids].sort() }]));
  const digest = sha256({ request: request_, baselineRevision, changes, deactivated: built.deactivated, newContextControlGroup: newContextControlGroup ?? null, runtime: runtimeFacts });
  const preview: StoreSetPreview = {
    request: request_, baselineRevision, needsConfirmation: built.confirmable && changes.length > 0,
    noChange: built.noChange || (!changes.length && request.kind !== "create" && request.kind !== "update" && request.kind !== "remove"),
    changes, deactivated: built.deactivated, ...(newContextControlGroup ? { newContextControlGroup } : {}), runtime, digest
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
  const current = projectConfigSchema.parse(JSON.parse(await readFile(join(root, "config.json"), "utf8")));
  const request_ = normalizedRequest(request);
  const replay = replayOf(current, confirm, request_);
  if (replay) return replay;
  const { preview, planned } = await previewStoreSet(context, root, request, deps, validatePlacements);
  if (preview.noChange) return { replayed: false, noChange: true, preview };
  if (preview.needsConfirmation) {
    if (!confirm) throw serviceError("CONFIRMATION_REQUIRED", "Preview with --dry-run and confirm with --confirm <digest>", { preview });
    if (confirm !== preview.digest) throw serviceError("CONFIRMATION_STALE", "The preview is stale; review the new preview and confirm again", { preview });
  }
  // Side effects: preflight and create local directories for bindings that are new or re-bound.
  const project = current;
  const after = resolveEffectiveBindings(planned.config).bindings;
  const identities: DirectoryIdentity[] = [];
  const credentials = new Map<string, string>();
  for (const change of preview.changes) {
    if (!change.after || !change.generationChanges) continue;
    const item = after.get(change.storeId)!;
    const binding = item.binding;
    if (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json") {
      if (binding.config.credentials.source === "settings") credentials.set(binding.config.credentials.id, await deps.credentialRevision(binding.config.credentials.id));
      await deps.preflight(context, root, change.storeId, binding);
      continue;
    }
    const directory = resolve(root, binding.config.directory);
    await deps.preflight(context, root, change.storeId, binding, directory);
    await mkdir(directory, { recursive: true });
    const info = await stat(directory);
    identities.push({ path: directory, canonical: await canonicalPath(directory), dev: info.dev, ino: info.ino });
  }
  const receipt = { operation: `store-set.${request.kind}`, storeSetId: request.storeSetId, changes: preview.changes, deactivated: preview.deactivated, warnings: preview.runtime };
  const built = buildCandidate(project, request);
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
