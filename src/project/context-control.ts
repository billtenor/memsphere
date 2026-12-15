import { systemContextRuntime } from "../context_control/runtime.js";
import { reviewSessionRuntime } from "../acp/review-session-registry.js";
import { graphBusinessStores } from "./graph-business-artifact.js";
import { readConfigAt } from "../config.js";
import { projectPaths } from "./paths.js";
import { withContextControlAccess } from "./context-control-access.js";
import { assertModelOperationStamp, readModelOperationStamp, withConsistentModelRead } from "./model-operation.js";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "../data/api/context.js";
import { JsonPayloadSerializer } from "../data/extensions/json-serializer/index.js";
import { readAll } from "../data/extensions/shared/payload.js";
import { ContextControl, failure, type Stores, type ContentReader } from "../context_control/service.js";
import { ENTITIES, modelId, storeId, definitionHash, readContextControlModels } from "../context_control/model-assets.js";
import { openBusinessStore, openBusinessStores, readBusinessProject } from "./business-stores.js";
import { contextControlCoverage, resolveEffectiveBindings } from "./store-sets/effective.js";
import { checkModelDefinition } from "./model-validation.js";
import { mutateModel } from "./model-service.js";
import { createProjectModelHost } from "./models.js";

export async function openContextControl(root: string, initialize = false, legacyUpgrade = false): Promise<ContextControl | undefined> {
  if (initialize) {
    await initializeContextControl(root);
    const service = await openContextControl(root, false, legacyUpgrade);
    if (!service) throw failure("CONTEXT_STORE_SET_INACTIVE", "No active StoreSet provides context_control; activate one, for example: memsphere data store-set activate context_control-local --dry-run");
    return service;
  }
  return withContextControlAccess(root, async () => {
    const service = await openContextControlUnlocked(root, legacyUpgrade);
    if (!service) return undefined;
    let stamp = await readModelOperationStamp(root);
    const group = openedGroups.get(service);
    return new Proxy(service, { get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => withContextControlAccess(root, async () => {
        const latest = await readModelOperationStamp(root);
        if (latest !== stamp) {
          const fresh = await openContextControlUnlocked(root, legacyUpgrade);
          if (!fresh) throw failure("STORE_INCOMPATIBLE", "Context control bindings were removed");
          // Model maintenance may refresh the same Stores; the group actually reopened must be the one this request started on.
          if (openedGroups.get(fresh) !== group)
            throw failure("STORE_CHANGED", "context_control was switched while this operation was running; rerun the command");
          Object.assign(target.stores, fresh.stores); stamp = latest;
        }
        return value.apply(target, args);
      });
    } });
  });
}

/** Generations of the five Stores an instance actually opened, taken from the same binding snapshot (new on every switch or re-bind). */
const openedGroups = new WeakMap<ContextControl, string>();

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
  // One operation-local host reads the same model catalog for all five Stores.
  // It is discarded after opening, and the operation stamp fences the snapshot.
  const host = await createProjectModelHost({}, { root, ...config });
  if (!legacyUpgrade) {
    for (const asset of readContextControlModels()) {
      if (!isDeepStrictEqual((await host.definition(asset.id)).definition, asset.definition)) throw failure("MODEL_INCOMPATIBLE", `Context control models need an explicit upgrade: memsphere project models initialize (${asset.id})`);
    }
  }
  const runtimes = new Map<string, Awaited<ReturnType<typeof host.runtime>>>();
  for (const entity of ENTITIES) {
    const oldSource = legacyUpgrade ? (await host.source(modelId(entity))).source : undefined;
    const runtime = oldSource === undefined ? await host.runtime(modelId(entity)) : (await checkModelDefinition({}, { modelRef: modelId(entity), source: oldSource, definition: JSON.parse(oldSource.replace(/^\uFEFF/, "")) })).runtime;
    runtimes.set(storeId(entity), runtime!);
  }
  const openedStores = await openBusinessStores({}, root, runtimes);
  const stores = {} as Stores;
  for (const entity of ENTITIES) {
    const opened = openedStores.get(storeId(entity))!;
    if (opened.store.kind !== "ValueStore" || opened.binding.model !== modelId(entity)) throw failure("STORE_INCOMPATIBLE", `Wrong context control Store: ${storeId(entity)}`);
    stores[entity] = opened.store;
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
  openedGroups.set(service, JSON.stringify(ENTITIES.map(entity => openedStores.get(storeId(entity))!.generation)));
  return service;
}

/** Install or verify the context_control models. Store bindings come from StoreSets, never from here. */
export async function initializeContextControl(root: string) {
  const assets = readContextControlModels();
  for (const asset of assets) {
    const config = await readBusinessProject(root);
    const host = await createProjectModelHost({}, { root, ...config });
    const existing = await host.has(asset.id);
    if (!existing) {
      try { await mutateModel({}, root, "create", asset.id, { source: asset.source, fields: { name: asset.name, package: asset.package, package_name: asset.packageName } }); }
      catch (error) { if ((error as { code?: string }).code !== "ALREADY_EXISTS") throw error; }
    } else {
      const saved = await host.definition(asset.id);
      if (!isDeepStrictEqual(saved.definition, asset.definition)) {
        const bound = resolveEffectiveBindings(config).bindings.has(storeId(asset.entity));
        if (bound || definitionHash(saved.definition) !== asset.baselineSha256) throw failure("MODEL_INCOMPATIBLE", `Context control model differs; update explicitly before starting: ${asset.id}`);
        await mutateModel({}, root, "update", asset.id, { source: asset.source });
      }
    }
    const installed = await (await createProjectModelHost({}, { root, ...await readBusinessProject(root) })).definition(asset.id);
    if (!isDeepStrictEqual(installed.definition, asset.definition)) throw failure("MODEL_INCOMPATIBLE", `Wrong model definition: ${asset.id}`);
  }
}
