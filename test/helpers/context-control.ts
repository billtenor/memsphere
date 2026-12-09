import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { openContextControl } from "../../src/project/context-control.js";
import { activateDefaultContextControl } from "../../src/project/store-sets/bootstrap.js";

/** Open context_control the way a created Project does: the default local StoreSet is active. */
export async function openNewContextControl(root: string) {
  const config = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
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
