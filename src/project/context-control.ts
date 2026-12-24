import { systemContextRuntime } from "../context_control/runtime.js";
import { reviewSessionRuntime } from "../acp/review-session-registry.js";
import { graphBusinessStores } from "./graph-business-artifact.js";
import { readConfigAt } from "../config.js";
import { projectPaths } from "./paths.js";
import { withContextControlAccess } from "./context-control-access.js";
import { assertModelOperationStamp, readModelOperationStamp, withConsistentModelRead } from "./model-operation.js";
import type { Context } from "../data/api/context.js";
import { JsonPayloadSerializer } from "../data/extensions/json-serializer/index.js";
import { readAll } from "../data/extensions/shared/payload.js";
import { ContextControl, failure, type Stores, type ContentReader } from "../context_control/service.js";
import { archiveStoreId, ENTITIES, findStaleContextModel, modelId, storeId, type ContextModelCatalog, type Entity } from "../context_control/model-assets.js";
import { archiveUnavailable, isStorageUnavailable, reportUnavailableStore } from "./archive-availability.js";
import { openBusinessStore, openBusinessStores, readBusinessProject } from "./business-stores.js";
import { contextControlCoverage, resolveEffectiveBindings, type EffectiveBindings } from "./store-sets/effective.js";
import { checkModelDefinition } from "./model-validation.js";
import { createProjectModelHost } from "./models.js";

/** Open the context_control service. With requireActive, a missing active StoreSet is an error instead of undefined. */
export async function openContextControl(root: string, requireActive = false, legacyUpgrade = false): Promise<ContextControl | undefined> {
  if (requireActive) {
    // Starting work checks the models first: an old model needs project upgrade before any StoreSet change helps.
    if (!legacyUpgrade) await verifyContextControlModels(root);
    const service = await openContextControl(root, false, legacyUpgrade);
    if (!service) throw failure("CONTEXT_STORE_SET_INACTIVE", "No active StoreSet provides context_control; activate one, for example: memsphere data store-set activate context_control-local --dry-run");
    return service;
  }
  return openGroup(root, () => openContextControlUnlocked(root, legacyUpgrade));
}

/**
 * Open the Stores of archived Runs. Undefined when none of the five is configured: archived Runs then stay in the
 * current Stores. Storage that cannot be reached is always ARCHIVE_STORE_UNAVAILABLE, never an empty archive.
 */
export async function openContextControlArchive(root: string): Promise<ContextControl | undefined> {
  return openGroup(root, () => withConsistentModelRead(() => openArchiveSnapshot(root)));
}

/** The archive Stores a Project configures: none, all five, or only some (listed as problems). */
export function archiveCoverage(effective: EffectiveBindings): { state: "none" | "complete" } | { state: "incomplete"; problems: string[] } {
  const problems = ENTITIES.flatMap(entity => {
    const item = effective.bindings.get(archiveStoreId(entity));
    return !item ? [`${archiveStoreId(entity)} missing`] : item.binding.kind !== "value" || item.binding.model !== modelId(entity) ? [`${archiveStoreId(entity)} wrong_shape`] : [];
  });
  if (!problems.length) return { state: "complete" };
  return ENTITIES.some(entity => effective.bindings.has(archiveStoreId(entity))) ? { state: "incomplete", problems } : { state: "none" };
}

/** Whether the Stores a service was opened on are still the ones the Project configures. */
export async function contextControlBindingsUnchanged(root: string, service: ContextControl): Promise<boolean> {
  const opened = openedGroups.get(service)!;
  const { bindings } = resolveEffectiveBindings(await readBusinessProject(root));
  return JSON.stringify(opened.storeIds.map(id => bindings.get(id)?.generation)) === opened.generations;
}

function openGroup(root: string, open: () => Promise<ContextControl | undefined>): Promise<ContextControl | undefined> {
  return withContextControlAccess(root, async () => {
    const service = await open();
    if (!service) return undefined;
    let stamp = await readModelOperationStamp(root);
    const group = openedGroups.get(service)!;
    const opened = new Proxy(service, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => withContextControlAccess(root, async () => {
        const latest = await readModelOperationStamp(root);
        if (latest !== stamp) {
          const fresh = await open();
          if (!fresh) throw failure("STORE_INCOMPATIBLE", "Context control bindings were removed");
          // Model maintenance may refresh the same Stores; the group actually reopened must be the one this request started on.
          if (openedGroups.get(fresh)!.generations !== group.generations)
            throw failure("STORE_CHANGED", "context_control was switched while this operation was running; rerun the command");
          Object.assign(target.stores, fresh.stores); stamp = latest;
        }
        return value.apply(target, args);
      });
    } });
    openedGroups.set(opened, group);
    return opened;
  });
}

/** Generations of the five Stores an instance actually opened, taken from the same binding snapshot (new on every switch or re-bind). */
const openedGroups = new WeakMap<ContextControl, { storeIds: string[]; generations: string }>();

async function openContextControlUnlocked(root: string, legacyUpgrade: boolean): Promise<ContextControl | undefined> {
  return withConsistentModelRead(() => openContextControlSnapshot(root, legacyUpgrade));
}

async function openContextControlSnapshot(root: string, legacyUpgrade: boolean): Promise<ContextControl | undefined> {
  const stamp = await readModelOperationStamp(root);
  const config = await readBusinessProject(root);
  const coverage = contextControlCoverage(resolveEffectiveBindings(config));
  if (coverage.state === "none") return undefined;
  if (coverage.state === "legacy") {
    if (config.storeSetsMigration !== 1 && !legacyUpgrade)
      throw failure("STORE_SET_MIGRATION_REQUIRED", "This Project's context_control Stores use the old configuration; run memsphere project upgrade");
    if (ENTITIES.some(e => !config.dataStores?.[storeId(e)])) throw failure("INITIALIZATION_INCOMPLETE", "Old context control Store bindings are incomplete; run memsphere project upgrade for guidance");
  }
  if (coverage.state === "invalid")
    throw failure("CONTEXT_CONTROL_INCOMPLETE", `context_control must be provided completely by one active StoreSet: ${coverage.problems.map(p => `${p.storeId} ${p.problem}${p.source ? ` (${p.source})` : ""}`).join("; ")}; activate a complete StoreSet with memsphere data store-set activate`);
  return openEntityStores(root, config, stamp, storeId, legacyUpgrade);
}

async function openArchiveSnapshot(root: string): Promise<ContextControl | undefined> {
  const stamp = await readModelOperationStamp(root);
  const config = await readBusinessProject(root);
  const coverage = archiveCoverage(resolveEffectiveBindings(config));
  if (coverage.state === "none") return undefined;
  if (coverage.state === "incomplete")
    throw failure("CONTEXT_CONTROL_INCOMPLETE", `Archived Runs need all five context_control_archive Stores: ${coverage.problems.join("; ")}; activate a complete StoreSet with memsphere data store-set activate`);
  try { return await openEntityStores(root, config, stamp, archiveStoreId, false, reportUnavailableStore); }
  catch (error) { throw isStorageUnavailable(error) ? archiveUnavailable(error) : error; }
}

async function openEntityStores(root: string, config: Awaited<ReturnType<typeof readBusinessProject>>, stamp: Awaited<ReturnType<typeof readModelOperationStamp>>,
  idOf: (entity: Entity) => string, legacyUpgrade: boolean, adapt: (store: Stores[Entity]) => Stores[Entity] = store => store): Promise<ContextControl> {
  // One operation-local host reads the same model catalog for all five Stores.
  // It is discarded after opening, and the operation stamp fences the snapshot.
  const host = await createProjectModelHost({}, { root, ...config });
  if (!legacyUpgrade) await assertCurrentContextModels(host);
  const runtimes = new Map<string, Awaited<ReturnType<typeof host.runtime>>>();
  for (const entity of ENTITIES) {
    const oldSource = legacyUpgrade ? (await host.source(modelId(entity))).source : undefined;
    const runtime = oldSource === undefined ? await host.runtime(modelId(entity)) : (await checkModelDefinition({}, { modelRef: modelId(entity), source: oldSource, definition: JSON.parse(oldSource.replace(/^\uFEFF/, "")) })).runtime;
    runtimes.set(idOf(entity), runtime!);
  }
  const openedStores = await openBusinessStores({}, root, runtimes);
  const stores = {} as Stores;
  for (const entity of ENTITIES) {
    const opened = openedStores.get(idOf(entity))!;
    if (opened.store.kind !== "ValueStore" || opened.binding.model !== modelId(entity)) throw failure("STORE_INCOMPATIBLE", `Wrong context control Store: ${idOf(entity)}`);
    stores[entity] = adapt(opened.store);
  }
  const contentReader: ContentReader = async (ref, context) => {
    const opened = await openBusinessStore(context, root, ref.storeId);
    const row = await opened.store.get(context, ref.dataId);
    if (!row || ("deleted" in row && row.deleted)) throw failure("NOT_FOUND", `Referenced content not found: ${ref.storeId}/${ref.dataId}`);
    if ("data" in row) return { bytes: await readAll(context, row.data.payload.content), contentType: row.data.payload.contentType };
    const content = await new JsonPayloadSerializer().serialize(context, opened.runtime.descriptor, row.value);
    return { bytes: await readAll(context, content), contentType: "application/json" };
  };
  await assertModelOperationStamp(root, stamp);
  const service = new ContextControl(stores, contentReader, { ...systemContextRuntime, reviewSessions: reviewSessionRuntime(root, projectPaths(root).runsRoot) }, graphBusinessStores(root), async () => (await readConfigAt(projectPaths(root).configPath)).controlPlane);
  openedGroups.set(service, { storeIds: ENTITIES.map(idOf), generations: JSON.stringify(ENTITIES.map(entity => openedStores.get(idOf(entity))!.generation)) });
  return service;
}

/** Verify the context_control system models. Installation and upgrades belong to project create/upgrade; bindings come from StoreSets. */
export async function verifyContextControlModels(root: string) {
  await assertCurrentContextModels(await createProjectModelHost({}, { root, ...await readBusinessProject(root) }));
}

async function assertCurrentContextModels(catalog: ContextModelCatalog) {
  const stale = await findStaleContextModel(catalog);
  if (stale) throw failure("MODEL_INCOMPATIBLE", `Context control models are missing or not current; run memsphere project upgrade (${stale})`);
}
