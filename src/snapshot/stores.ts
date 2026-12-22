import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Config } from "../data/api/config.js";
import type { ValueStore } from "../data/api/value-store.js";
import type { ModelRuntime } from "../data/api/model-runtime.js";
import { FilesystemJsonValueStoreFactory } from "../data/extensions/filesystem-json-valuestore/index.js";
import { TosJsonValueStoreFactory } from "../data/extensions/tos-json-valuestore/index.js";
import { resolveTosCredentials } from "../tos-credentials.js";
import { failure } from "../context_control/errors.js";
import { archiveStoreId, ENTITIES, modelId, storeId, type Entity } from "../context_control/model-assets.js";
import { readProjectConfig } from "../config.js";
import { openBusinessStores, readBusinessProject } from "../project/business-stores.js";
import { openContextControlArchive } from "../project/context-control.js";
import { createProjectModelHost } from "../project/models.js";
import type { BusinessStoreBinding, ProjectConfigFile } from "../project/model.js";
import { provideStorageRunQuery } from "../project/run-store-queries.js";
import { canonicalPath, within } from "../project/model-storage-paths.js";
import { previewStoreSet } from "../project/store-sets/activation.js";
import { placementHook } from "../project/store-sets/bootstrap.js";
import { renderStoreSet, storeSetDefinition } from "../project/store-sets/definitions.js";
import { contextControlCoverage, resolveEffectiveBindings } from "../project/store-sets/effective.js";
import { createActivationDeps } from "../project/store-sets/runtime-deps.js";

/** Where a group of Run Stores lives: a Project and one of its StoreSets (default: its active context_control StoreSet). */
export type StoreSetRef = { project?: string; storeSet?: string };

/** A storage location comparable across Projects: a canonical absolute directory, or a TOS region/bucket with a prefix. */
type Coordinate = { kind: "fs"; path: string } | { kind: "tos"; scope: string; prefix: string };

/** A StoreSet resolved to its five bindings and locations, not opened yet. */
export type ResolvedGroup = {
  project: string; root: string; memoryRoot: string; config: ProjectConfigFile;
  storeSet: string; active: boolean; activeSet?: string;
  bindings: Record<Entity, BusinessStoreBinding>;
  coordinates: Record<Entity, Coordinate>;
  /** One-way digest of each location: lets records name the storage without revealing paths or buckets. */
  identities: Record<Entity, string>;
};
export type OpenedGroup = ResolvedGroup & { stores: Record<Entity, ValueStore> };

const digest = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function coordinateOf(root: string, binding: BusinessStoreBinding): Promise<Coordinate> {
  const config = binding.config as Record<string, unknown>;
  if (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json")
    return { kind: "tos", scope: `${String(config.region ?? "")}/${String(config.bucket ?? "")}`, prefix: String(config.prefix ?? "").replace(/\/+$/, "") + "/" };
  return { kind: "fs", path: await canonicalPath(resolve(root, String(config.directory))) };
}

/** Two locations overlap when one directory contains the other, or one TOS prefix starts the other in the same bucket. */
export function locationsOverlap(a: Coordinate, b: Coordinate): boolean {
  if (a.kind === "fs" && b.kind === "fs") return within(a.path, b.path) || within(b.path, a.path);
  if (a.kind === "tos" && b.kind === "tos") return a.scope === b.scope && (a.prefix.startsWith(b.prefix) || b.prefix.startsWith(a.prefix));
  return false;
}

export function groupsOverlap(a: Pick<ResolvedGroup, "coordinates">, b: Pick<ResolvedGroup, "coordinates">): boolean {
  return ENTITIES.some(x => ENTITIES.some(y => locationsOverlap(a.coordinates[x], b.coordinates[y])));
}

async function projectConfig(name: string, home?: string) {
  try { return await readProjectConfig(name, home); }
  catch (error) { throw Object.assign(failure("SNAPSHOT_PROJECT_NOT_FOUND", `Project ${name} is not registered on this machine`), { cause: error }); }
}

/** The StoreSet that currently provides the five context_control Stores of a Project, if any. */
function activeContextControlSet(project: ProjectConfigFile): string | undefined {
  const coverage = contextControlCoverage(resolveEffectiveBindings(project));
  if (coverage.state === "legacy") throw failure("STORE_SET_MIGRATION_REQUIRED", "This Project still uses the old context_control configuration; run memsphere project upgrade there");
  return coverage.state === "complete" && coverage.source.startsWith("storeSet:") ? coverage.source.slice("storeSet:".length) : undefined;
}

/** Render one Project's StoreSet into the five Run Store bindings and their locations, without opening anything. */
export async function resolveStoreSetGroup(ref: StoreSetRef, options: { home?: string; currentProject?: string; label: string }): Promise<ResolvedGroup> {
  const name = ref.project ?? options.currentProject;
  if (!name) throw failure("INVALID_ARGUMENT", `${options.label} Project is required`);
  const projectConf = await projectConfig(name, options.home);
  const root = projectConf.scopeRoot;
  const config = await readBusinessProject(root);
  const activeSet = activeContextControlSet(config);
  const storeSet = ref.storeSet ?? activeSet;
  if (!storeSet) throw failure("SNAPSHOT_STORE_SET_INVALID", `Project ${name} has no active StoreSet that provides context_control; name the ${options.label.toLowerCase()} StoreSet explicitly`);
  const entry = storeSetDefinition(config, storeSet);
  if (!entry) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} is not defined in Project ${name}`);
  const active = storeSet === activeSet;
  const rendered = renderStoreSet(entry.definition, (config.activeStoreSets?.[storeSet]?.vars ?? {}) as Record<string, never>);
  const bindings = {} as Record<Entity, BusinessStoreBinding>, coordinates = {} as Record<Entity, Coordinate>, identities = {} as Record<Entity, string>;
  for (const entity of ENTITIES) {
    const member = rendered.members[storeId(entity)];
    if (!member) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} of Project ${name} does not provide ${storeId(entity)}`);
    if (!member.ok) throw failure("SNAPSHOT_STORE_SET_INVALID", member.missing.length
      ? `StoreSet ${storeSet} of Project ${name} needs parameters (${member.missing.join(", ")}) that only activation provides; activate it in Project ${name} first`
      : `StoreSet ${storeSet} of Project ${name} cannot render ${storeId(entity)}: ${member.error?.message ?? "invalid configuration"}`);
    if (member.binding.kind !== "value" || member.binding.model !== modelId(entity)) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} member ${storeId(entity)} must be a ValueStore of ${modelId(entity)}`);
    bindings[entity] = member.binding;
    coordinates[entity] = await coordinateOf(root, member.binding);
    identities[entity] = digest(coordinates[entity]);
  }
  return { project: name, root, memoryRoot: projectConf.memoryRoot, config, storeSet, active, activeSet, bindings, coordinates, identities };
}

/**
 * Open a resolved group. The active context_control StoreSet is opened through the Project's
 * normal binding checks. Another StoreSet is checked first exactly as activating it would be
 * (placement against protected paths, other Stores and history; a dry run that writes
 * nothing), then opened at its rendered locations; a missing target location is created.
 */
export async function openResolvedGroup(group: ResolvedGroup, write: boolean): Promise<OpenedGroup> {
  const host = await createProjectModelHost({}, { root: group.root, ...group.config });
  const runtimes = new Map<string, ModelRuntime>();
  for (const entity of ENTITIES) {
    const runtime = await host.runtime(modelId(entity)).catch(() => undefined);
    if (!runtime) throw failure("MODEL_INCOMPATIBLE", `Project ${group.project} has no installed ${modelId(entity)}; run memsphere project upgrade there`);
    runtimes.set(storeId(entity), runtime);
  }
  const stores = {} as Record<Entity, ValueStore>;
  if (group.active) {
    const opened = await openBusinessStores({}, group.root, runtimes);
    for (const entity of ENTITIES) {
      const item = opened.get(storeId(entity))!;
      if (item.store.kind !== "ValueStore") throw failure("SNAPSHOT_STORE_SET_INVALID", `${storeId(entity)} of Project ${group.project} is not a ValueStore`);
      stores[entity] = item.store as ValueStore;
    }
    return { ...group, stores };
  }
  if (write) {
    try {
      await previewStoreSet({}, group.root, { kind: "activate", storeSetId: group.storeSet, ...(group.activeSet ? { replace: [group.activeSet] } : {}) },
        createActivationDeps({ paths: { root: group.root } as never, memoryRoot: group.memoryRoot }), placementHook);
    } catch (error) {
      throw Object.assign(failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${group.storeSet} of Project ${group.project} cannot hold Run records: ${(error as Error).message}`), { cause: error });
    }
  }
  for (const entity of ENTITIES) stores[entity] = await openRendered(group.root, storeId(entity), group.bindings[entity], runtimes.get(storeId(entity))!, write);
  return { ...group, stores };
}

async function openRendered(root: string, id: string, binding: BusinessStoreBinding, runtime: ModelRuntime, write: boolean): Promise<ValueStore> {
  if (binding.factory === "memsphere/tos-json") {
    const store = await new TosJsonValueStoreFactory(resolveTosCredentials).createStore({}, id, runtime, new Config(binding.config));
    provideStorageRunQuery(store, undefined);
    return store;
  }
  const directory = resolve(root, String((binding.config as Record<string, unknown>).directory));
  const config = new Config({ ...binding.config, directory });
  const factory = new FilesystemJsonValueStoreFactory();
  const exists = await stat(directory).then(s => s.isDirectory(), () => false);
  if (!exists && !write) throw failure("SNAPSHOT_SOURCE_NOT_FOUND", `The location of ${id} does not exist`);
  const store = exists ? await factory.openExisting({}, id, runtime, config) : await factory.createStore({}, id, runtime, config);
  provideStorageRunQuery(store, directory);
  return store;
}

/** The archive Stores of a group's Project with their locations; undefined when it configures none. */
export async function openArchiveGroup(group: ResolvedGroup): Promise<Pick<OpenedGroup, "project" | "storeSet" | "stores" | "coordinates" | "identities"> | undefined> {
  const archive = await openContextControlArchive(group.root);
  if (!archive) return undefined;
  const { bindings } = resolveEffectiveBindings(group.config);
  const coordinates = {} as Record<Entity, Coordinate>, identities = {} as Record<Entity, string>;
  for (const entity of ENTITIES) {
    coordinates[entity] = await coordinateOf(group.root, bindings.get(archiveStoreId(entity))!.binding);
    identities[entity] = digest(coordinates[entity]);
  }
  return { project: group.project, storeSet: bindings.get(archiveStoreId("run"))!.source.replace(/^storeSet:/, ""), stores: archive.stores, coordinates, identities };
}

/** Fingerprint of a Project's Store configuration; a change between opening and publishing aborts the publish. */
export async function storeConfigFingerprint(name: string, home?: string): Promise<string> {
  const config = await readBusinessProject((await projectConfig(name, home)).scopeRoot);
  return digest([config.storeSets ?? {}, config.activeStoreSets ?? {}, config.dataStores ?? {}, config.storeBindings ?? {}]);
}

export function groupIdentity(group: Pick<ResolvedGroup, "identities">): string {
  return digest(ENTITIES.map(entity => group.identities[entity]));
}
