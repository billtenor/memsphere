import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Config } from "../data/api/config.js";
import type { ValueStore } from "../data/api/value-store.js";
import type { ModelRuntime } from "../data/api/model-runtime.js";
import { FilesystemJsonValueStoreFactory } from "../data/extensions/filesystem-json-valuestore/index.js";
import { TosJsonValueStoreFactory } from "../data/extensions/tos-json-valuestore/index.js";
import { resolveTosCredentials } from "../tos-credentials.js";
import { failure } from "../context_control/errors.js";
import { ENTITIES, modelId, storeId, type Entity } from "../context_control/model-assets.js";
import { readProjectConfig } from "../config.js";
import { openBusinessStores, readBusinessProject } from "../project/business-stores.js";
import { createProjectModelHost } from "../project/models.js";
import type { BusinessStoreBinding, ProjectConfigFile } from "../project/model.js";
import { renderStoreSet, storeSetDefinition } from "../project/store-sets/definitions.js";
import { contextControlCoverage, resolveEffectiveBindings } from "../project/store-sets/effective.js";

/** Where a group of Run Stores lives: a Project and one of its StoreSets (default: its active context_control StoreSet). */
export type StoreSetRef = { project?: string; storeSet?: string };
export type OpenedGroup = {
  project: string; storeSet: string; active: boolean;
  stores: Record<Entity, ValueStore>;
  /** Absolute storage location per entity (no credentials); equal locations mean the same storage. */
  identities: Record<Entity, string>;
};

const digest = (value: unknown) => "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** A location comparable across Projects: the real directory, or the TOS endpoint, region, bucket and prefix. */
async function absoluteLocation(root: string, binding: BusinessStoreBinding): Promise<string> {
  const config = binding.config as Record<string, unknown>;
  if (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json")
    return `tos:${String(config.endpoint ?? "")}|${String(config.region ?? "")}/${String(config.bucket ?? "")}/${String(config.prefix ?? "").replace(/\/+$/, "")}/`;
  const directory = resolve(root, String(config.directory));
  return `fs:${await realpath(directory).catch(() => directory)}`;
}

async function projectRoot(name: string, home?: string): Promise<string> {
  try { return (await readProjectConfig(name, home)).scopeRoot; }
  catch (error) { throw Object.assign(failure("SNAPSHOT_PROJECT_NOT_FOUND", `Project ${name} is not registered on this machine`), { cause: error }); }
}

/** The StoreSet that currently provides the five context_control Stores of a Project, if any. */
function activeContextControlSet(project: ProjectConfigFile): string | undefined {
  const coverage = contextControlCoverage(resolveEffectiveBindings(project));
  if (coverage.state === "legacy") throw failure("STORE_SET_MIGRATION_REQUIRED", "This Project still uses the old context_control configuration; run memsphere project upgrade there");
  return coverage.state === "complete" && coverage.source.startsWith("storeSet:") ? coverage.source.slice("storeSet:".length) : undefined;
}

/**
 * Open the five Run Stores of one Project's StoreSet. The active context_control StoreSet is
 * opened through the Project's normal binding checks; another StoreSet is rendered from its
 * definition and opened at its rendered locations. A target location that does not exist
 * yet is created; a missing source location is an error.
 */
export async function openStoreSetGroup(ref: StoreSetRef, options: { home?: string; currentProject?: string; write: boolean; label: string }): Promise<OpenedGroup> {
  const name = ref.project ?? options.currentProject;
  if (!name) throw failure("INVALID_ARGUMENT", `${options.label} Project is required`);
  const root = await projectRoot(name, options.home);
  const project = await readBusinessProject(root);
  const active = activeContextControlSet(project);
  const storeSet = ref.storeSet ?? active;
  if (!storeSet) throw failure("SNAPSHOT_STORE_SET_INVALID", `Project ${name} has no active StoreSet that provides context_control; name the ${options.label.toLowerCase()} StoreSet explicitly`);
  const entry = storeSetDefinition(project, storeSet);
  if (!entry) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} is not defined in Project ${name}`);
  const rendered = renderStoreSet(entry.definition, (project.activeStoreSets?.[storeSet]?.vars ?? {}) as Record<string, never>);
  const bindings = {} as Record<Entity, BusinessStoreBinding>;
  for (const entity of ENTITIES) {
    const member = rendered.members[storeId(entity)];
    if (!member) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} of Project ${name} does not provide ${storeId(entity)}`);
    if (!member.ok) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} of Project ${name} cannot render ${storeId(entity)}${member.missing.length ? `; missing parameters: ${member.missing.join(", ")}` : `: ${member.error?.message ?? "invalid configuration"}`}`);
    if (member.binding.kind !== "value" || member.binding.model !== modelId(entity)) throw failure("SNAPSHOT_STORE_SET_INVALID", `StoreSet ${storeSet} member ${storeId(entity)} must be a ValueStore of ${modelId(entity)}`);
    bindings[entity] = member.binding;
  }
  const host = await createProjectModelHost({}, { root, ...project });
  const runtimes = new Map<string, ModelRuntime>();
  for (const entity of ENTITIES) {
    const runtime = await host.runtime(modelId(entity)).catch(() => undefined);
    if (!runtime) throw failure("MODEL_INCOMPATIBLE", `Project ${name} has no installed ${modelId(entity)}; run memsphere project models initialize there`);
    runtimes.set(storeId(entity), runtime);
  }
  const stores = {} as Record<Entity, ValueStore>;
  if (storeSet === active) {
    const opened = await openBusinessStores({}, root, runtimes);
    for (const entity of ENTITIES) {
      const item = opened.get(storeId(entity))!;
      if (item.store.kind !== "ValueStore") throw failure("SNAPSHOT_STORE_SET_INVALID", `${storeId(entity)} of Project ${name} is not a ValueStore`);
      stores[entity] = item.store as ValueStore;
    }
  } else {
    for (const entity of ENTITIES) stores[entity] = await openRendered(root, storeId(entity), bindings[entity], runtimes.get(storeId(entity))!, options.write);
  }
  const identities = {} as Record<Entity, string>;
  for (const entity of ENTITIES) identities[entity] = await absoluteLocation(root, bindings[entity]);
  return { project: name, storeSet, active: storeSet === active, stores, identities };
}

async function openRendered(root: string, id: string, binding: BusinessStoreBinding, runtime: ModelRuntime, write: boolean): Promise<ValueStore> {
  if (binding.factory === "memsphere/tos-json")
    return new TosJsonValueStoreFactory(resolveTosCredentials).createStore({}, id, runtime, new Config(binding.config));
  const directory = resolve(root, String((binding.config as Record<string, unknown>).directory));
  const config = new Config({ ...binding.config, directory });
  const factory = new FilesystemJsonValueStoreFactory();
  if (await stat(directory).then(s => s.isDirectory(), () => false)) return factory.openExisting({}, id, runtime, config);
  if (!write) throw failure("SNAPSHOT_SOURCE_NOT_FOUND", `The location of ${id} does not exist`);
  return factory.createStore({}, id, runtime, config);
}

/** Fingerprint of a Project's configuration; a change between opening and publishing aborts the publish. */
export async function projectFingerprint(name: string, home?: string): Promise<string> {
  return digest(await readBusinessProject(await projectRoot(name, home)));
}

export function groupIdentity(group: Pick<OpenedGroup, "identities">): string {
  return digest(ENTITIES.map(entity => group.identities[entity]));
}
