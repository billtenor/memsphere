import { access, mkdir, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { openContextControl } from "../../src/project/context-control.js";
import { activateDefaultContextControl } from "../../src/project/store-sets/bootstrap.js";

/** Install the bundled system models (including the context_control models) as project create does, once. */
export async function installSystemModels(root: string) {
  try { await access(join(root, "models/registrations/system")); return; } catch { /* not installed yet */ }
  const { initializeProjectModelRegistrations } = await import("../../src/project/model-registration.js");
  await initializeProjectModelRegistrations({}, { root });
}

/** Releases before the context models became system models kept all five as Project models.
 * Recreate that layout (installing system models first if needed), then publish `source` for `ref`. */
export async function publishLegacyContextModel(root: string, ref: string, source: string) {
  const { publishFixtureDefinition } = await import("./business-data.js");
  await installSystemModels(root);
  await mkdir(join(root, "models/json-schema/draft-07/memsphere/context_control"), { recursive: true });
  const registrations = join(root, "models/registrations/system/registrations");
  for (const name of await readdir(registrations)) {
    const modelRef: string = JSON.parse(await readFile(join(registrations, name), "utf8")).value.modelRef;
    if (!modelRef.startsWith("memsphere/context_control/")) continue;
    const definition = join(root, "models/registrations/system/definitions/json-schema/draft-07", modelRef);
    const current = await readFile(definition, "utf8");
    await rm(join(registrations, name)); await rm(definition);
    await publishFixtureDefinition(root, modelRef, current);
  }
  await publishFixtureDefinition(root, ref, source);
}

/** The model stage of `project upgrade`: convert known earlier context records while the models are still Project models. */
export async function convertContextRecords(root: string, afterFile?: (index: number) => Promise<void>) {
  const { upgradeContextControlOutputs } = await import("../../src/project/context-control-upgrade.js");
  return upgradeContextControlOutputs(root, afterFile ? { afterFile } : {});
}

/** The model stage of `project upgrade`: install the system models; Project models with system model IDs conflict. */
export async function upgradeSystemModels(root: string) {
  const { upgradeProjectModelRegistrations } = await import("../../src/project/model-registration.js");
  return upgradeProjectModelRegistrations({}, { root, memoryRoot: join(root, "memory") });
}

/**
 * The steps project upgrade lists for Project models that use system model IDs: deactivate the StoreSets whose
 * Stores are bound to them, delete each model, upgrade, then activate those StoreSets again.
 */
export async function resolveSystemModelConflicts(root: string, models: string[]) {
  const { mutateModel } = await import("../../src/project/model-service.js");
  const { readBusinessProject } = await import("../../src/project/business-stores.js");
  const { resolveEffectiveBindings } = await import("../../src/project/store-sets/effective.js");
  const { previewStoreSet, executeStoreSet } = await import("../../src/project/store-sets/activation.js");
  const { createActivationDeps } = await import("../../src/project/store-sets/runtime-deps.js");
  const deps = createActivationDeps();
  const apply = async (request: Parameters<typeof previewStoreSet>[2]) =>
    executeStoreSet({}, root, request, (await previewStoreSet({}, root, request, deps)).preview.digest, deps);
  const storeSets = [...new Set([...resolveEffectiveBindings(await readBusinessProject(root)).bindings.values()]
    .filter(item => models.includes(item.binding.model) && item.source.startsWith("storeSet:")).map(item => item.source.slice("storeSet:".length)))];
  for (const id of storeSets) await apply({ kind: "deactivate", storeSetId: id });
  for (const model of models) await mutateModel({}, root, "delete", model);
  await upgradeSystemModels(root);
  for (const id of storeSets) await apply({ kind: "activate", storeSetId: id });
}

/**
 * What a user does to move an earlier layout to the system context models: project upgrade (converting known
 * earlier records first), then the steps it lists for the Project models that use system model IDs.
 */
export async function upgradeContextModels(root: string, afterFile?: (index: number) => Promise<void>) {
  const outputs = await convertContextRecords(root, afterFile);
  try { await upgradeSystemModels(root); }
  catch (error) {
    const conflict = error as { code?: string; details?: { systemModelConflicts?: Array<{ model: string }> } };
    if (conflict.code !== "SYSTEM_MODEL_CONFLICT") throw error;
    await resolveSystemModelConflicts(root, conflict.details!.systemModelConflicts!.map(item => item.model));
  }
  return { changed: outputs?.changed ?? false, records: outputs?.records ?? 0 };
}

/** Open context_control the way a created Project does: the default local StoreSet is active. */
export async function openNewContextControl(root: string) {
  const config = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
  await installSystemModels(root);
  if (config.storeSetsMigration === undefined) await activateDefaultContextControl(root, { writer: "project-create" });
  return (await openContextControl(root, true))!;
}

type StoreSetDefinition = NonNullable<import("../../src/project/model.js").ProjectConfigFile["storeSets"]>[string];

/** Make exactly one StoreSet (or none) provide context_control, as an authorized switch would. */
export async function switchContextControl(root: string, storeSetId: string | undefined, definition?: StoreSetDefinition) {
  const { commitBindingChange } = await import("../../src/project/store-sets/ledger.js");
  const { placementHook } = await import("../../src/project/store-sets/bootstrap.js");
  const config = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
  const ids = new Set<string>([...Object.keys(config.activeStoreSets ?? {}), ...(storeSetId ? [storeSetId] : [])]);
  await commitBindingChange(root, draft => {
    if (storeSetId && definition) draft.storeSets = { ...draft.storeSets, [storeSetId]: definition };
    draft.activeStoreSets = storeSetId ? { [storeSetId]: { vars: {} } } : {};
  }, { writer: "store-set", validatePlacements: placementHook, authorizedSources: new Set([...ids].map(id => `storeSet:${id}` as const)) });
}
