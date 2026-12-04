import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import type { ValueStore } from "../data/api/value-store.js";
import { failure } from "../context_control/errors.js";
import { ENTITIES, modelId, type Entity } from "../context_control/model-assets.js";
import { getBusinessBinding, openBusinessStores, readBusinessProject } from "../project/business-stores.js";
import { createProjectModelHost } from "../project/models.js";
import type { ModelRuntime } from "../data/api/model-runtime.js";

/** Five Store IDs, one per context control entity. */
export type StoreGroup = Record<Entity, string>;
export type OpenedGroup = { ids: StoreGroup; stores: Record<Entity, ValueStore>; identities: Record<Entity, string> };

/** Public, transferable delivery reference: Store IDs plus a verifiable storage identity, no host paths or credentials. */
export type SnapshotRef = {
  format: "memsphere-run-snapshot-ref"; formatVersion: 1; runId: string;
  stores: Record<Entity, { storeId: string; identity: string }>;
};

export function parseStoreGroup(value: Record<string, unknown> | undefined, label: string): StoreGroup {
  if (!value || typeof value !== "object") throw failure("SNAPSHOT_STORE_INVALID", `${label} must name the run, step, artifact, external and review Stores`);
  const extra = Object.keys(value).filter(key => !(ENTITIES as readonly string[]).includes(key));
  if (extra.length) throw failure("SNAPSHOT_STORE_INVALID", `${label} has unknown entries: ${extra.join(", ")}`);
  const missing = ENTITIES.filter(entity => typeof value[entity] !== "string" || !(value[entity] as string).trim());
  if (missing.length) throw failure("SNAPSHOT_STORE_INVALID", `${label} is missing Store IDs: ${missing.join(", ")}`);
  return Object.fromEntries(ENTITIES.map(entity => [entity, value[entity] as string])) as StoreGroup;
}

/** Parse repeated `entity=storeId` CLI values. */
export function parseStoreAssignments(values: string[] | undefined, label: string): StoreGroup {
  const entries: Record<string, string> = {};
  for (const value of values ?? []) {
    const index = value.indexOf("=");
    const key = index > 0 ? value.slice(0, index) : "";
    if (!key || Object.hasOwn(entries, key)) throw failure("SNAPSHOT_STORE_INVALID", `${label} expects distinct entity=storeId values: ${value}`);
    entries[key] = value.slice(index + 1);
  }
  return parseStoreGroup(entries, label);
}

function digest(value: unknown): string {
  return "sha256:" + createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/**
 * Storage identity of a bound Store: factory, model and the normalized backend
 * location. It only lets a reference be checked against another Project's
 * registration; it is not an access-control mechanism.
 */
async function storageIdentity(opened: { binding: { factory: string; model: string; config: Record<string, unknown> }; directory?: string }): Promise<string> {
  const { factory, model, config } = opened.binding;
  const location = factory === "memsphere/tos-json" || factory === "memsphere/tos"
    ? { endpoint: config.endpoint ?? null, region: config.region ?? null, bucket: config.bucket ?? null, prefix: config.prefix ?? null }
    : { directory: opened.directory ? await realpath(opened.directory) : null };
  return digest({ factory, model, location });
}

/**
 * Open one or more Store groups from the caller Project against a single
 * registration snapshot, check each Store's kind and model, and compute identities.
 */
export async function openStoreGroups(root: string, groups: StoreGroup[]): Promise<{ groups: OpenedGroup[]; configFingerprint: string }> {
  const project = await readBusinessProject(root);
  for (const group of groups) for (const entity of ENTITIES) {
    const binding = project.dataStores?.[group[entity]];
    if (!binding) throw failure("SNAPSHOT_STORE_INVALID", `${entity} Store is not registered in this Project: ${group[entity]}`);
    if (binding.kind !== "value" || binding.model !== modelId(entity)) throw failure("SNAPSHOT_STORE_INVALID", `${entity} Store ${group[entity]} must be a ValueStore of ${modelId(entity)}`);
  }
  const host = await createProjectModelHost({}, { root, ...project });
  const runtimes = new Map<string, ModelRuntime>();
  for (const group of groups) for (const entity of ENTITIES) if (!runtimes.has(group[entity])) runtimes.set(group[entity], (await host.runtime(modelId(entity)))!);
  const opened = await openBusinessStores({}, root, runtimes);
  const result: OpenedGroup[] = [];
  for (const group of groups) {
    const stores = {} as Record<Entity, ValueStore>, identities = {} as Record<Entity, string>;
    for (const entity of ENTITIES) {
      const item = opened.get(group[entity])!;
      if (item.store.kind !== "ValueStore") throw failure("SNAPSHOT_STORE_INVALID", `${entity} Store ${group[entity]} is not a ValueStore`);
      stores[entity] = item.store;
      identities[entity] = await storageIdentity({ binding: item.binding as never, directory: item.directory });
    }
    result.push({ ids: group, stores, identities });
  }
  return { groups: result, configFingerprint: digest(project.dataStores ?? {}) };
}

export async function currentConfigFingerprint(root: string): Promise<string> {
  return digest((await readBusinessProject(root)).dataStores ?? {});
}

export function groupIdentity(group: OpenedGroup): string {
  return digest(ENTITIES.map(entity => group.identities[entity]));
}

export function snapshotRef(runId: string, group: OpenedGroup): SnapshotRef {
  return { format: "memsphere-run-snapshot-ref", formatVersion: 1, runId,
    stores: Object.fromEntries(ENTITIES.map(entity => [entity, { storeId: group.ids[entity], identity: group.identities[entity] }])) as SnapshotRef["stores"] };
}

export function parseSnapshotRef(value: unknown): SnapshotRef {
  const ref = value as SnapshotRef;
  if (!ref || ref.format !== "memsphere-run-snapshot-ref" || ref.formatVersion !== 1 || typeof ref.runId !== "string" || !ref.runId)
    throw failure("INVALID_ARGUMENT", "Not a memsphere Run snapshot reference");
  for (const entity of ENTITIES) {
    const item = ref.stores?.[entity];
    if (!item || typeof item.storeId !== "string" || typeof item.identity !== "string") throw failure("INVALID_ARGUMENT", `Snapshot reference is missing the ${entity} Store`);
  }
  return ref;
}

/**
 * Resolve a reference in the caller Project: each Store is found by identity
 * (its ID may differ). Missing ⇒ not attached; same ID with another identity ⇒ mismatch.
 */
export async function resolveSnapshotRef(root: string, ref: SnapshotRef): Promise<OpenedGroup> {
  const project = await readBusinessProject(root);
  const resolved = {} as StoreGroup;
  for (const entity of ENTITIES) {
    const wanted = ref.stores[entity];
    let found: string | undefined;
    for (const [id, binding] of Object.entries(project.dataStores ?? {})) {
      if (binding.kind !== "value" || binding.model !== modelId(entity)) continue;
      const state = await getBusinessBinding(root, id);
      if (await storageIdentity({ binding: state.binding as never, directory: state.directory }) === wanted.identity) { found = id; break; }
    }
    if (!found) {
      if (project.dataStores?.[wanted.storeId]) throw failure("SNAPSHOT_STORE_IDENTITY_MISMATCH", `${entity} Store ${wanted.storeId} in this Project is a different storage than the snapshot reference`);
      throw failure("SNAPSHOT_STORE_NOT_ATTACHED", `${entity} Store of the snapshot is not registered in this Project; register the same storage first`);
    }
    resolved[entity] = found;
  }
  const group = (await openStoreGroups(root, [resolved])).groups[0];
  // Registrations may change between lookup and open; use the group only if it is still the referenced storage.
  for (const entity of ENTITIES) if (group.identities[entity] !== ref.stores[entity].identity)
    throw failure("SNAPSHOT_STORE_CHANGED", `${entity} Store registration changed while the snapshot reference was resolved; retry`);
  return group;
}
