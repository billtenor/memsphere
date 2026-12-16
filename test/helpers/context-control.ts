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
 * What a user does to move an earlier layout to the system context models: project upgrade (converting
 * known earlier records first), delete each Project model it reports as a conflict, then upgrade again.
 */
export async function upgradeContextModels(root: string, afterFile?: (index: number) => Promise<void>) {
  const { mutateModel } = await import("../../src/project/model-service.js");
  const outputs = await convertContextRecords(root, afterFile);
  try { await upgradeSystemModels(root); }
  catch (error) {
    const conflicts = (error as { code?: string; details?: { systemModelConflicts?: Array<{ model: string }> } });
    if (conflicts.code !== "SYSTEM_MODEL_CONFLICT") throw error;
    for (const { model } of conflicts.details!.systemModelConflicts!) await mutateModel({}, root, "delete", model);
    await upgradeSystemModels(root);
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
