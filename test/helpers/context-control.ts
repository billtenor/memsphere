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

/** The context model part of `project upgrade`: the model stage with its takeover and record conversion. */
export async function upgradeContextModels(root: string, afterFile?: (index: number) => Promise<void>) {
  const { upgradeProjectModelRegistrations } = await import("../../src/project/model-registration.js");
  const result = await upgradeProjectModelRegistrations({}, { root, memoryRoot: join(root, "memory") }, afterFile ? { afterFile } : {});
  return { changed: result.contextControl.status === "upgraded", records: result.contextControl.records,
    ...(result.contextControl.recordConversion ? { recordConversion: result.contextControl.recordConversion } : {}) };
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
