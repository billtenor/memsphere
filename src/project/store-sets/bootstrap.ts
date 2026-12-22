import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { validateBusinessBindings } from "../business-stores.js";
import type { ProjectConfigFile } from "../model.js";
import { BUILTIN_STORE_SETS, DEFAULT_CONTEXT_CONTROL_STORE_SET, renderStoreSet, serviceError } from "./definitions.js";
import { commitBindingChange, type BindingWriter } from "./ledger.js";

export const placementHook = async (root: string, project: ProjectConfigFile) => { await validateBusinessBindings(root, project); };

/**
 * Make the default local StoreSet provide context_control and mark the Project migrated.
 * Used by `project create`, by `project upgrade` for zero-binding Projects, and by fixtures.
 * Records already present in the default directories are simply used.
 * `also` names further builtin local StoreSets to activate in the same change; an upgrade passes none, so it never
 * turns on something an existing Project did not choose.
 */
export const alreadyMigrated = () => serviceError("STORE_SETS_ALREADY_MIGRATED", "Another upgrade already converted this Project");

export async function activateDefaultContextControl(root: string, options: { writer: BindingWriter; also?: string[]; signal?: AbortSignal }) {
  const { verifyContextControlModels } = await import("../context-control.js");
  await verifyContextControlModels(root);
  const storeSets = [DEFAULT_CONTEXT_CONTROL_STORE_SET, ...(options.also ?? [])];
  const members = Object.fromEntries(storeSets.flatMap(id => Object.entries(renderStoreSet(BUILTIN_STORE_SETS[id]).members)));
  for (const [id, member] of Object.entries(members))
    if (!member.ok) throw serviceError("STORE_SET_RENDER_FAILED", `Builtin StoreSet cannot render ${id}`);
  for (const member of Object.values(members)) {
    if (member.ok && member.binding.factory === "memsphere/filesystem-json") await mkdir(resolve(root, member.binding.config.directory), { recursive: true });
  }
  return commitBindingChange(root, draft => {
    // A concurrent upgrade already converted this Project; never re-apply the default over later choices.
    if (draft.storeSetsMigration === 1) throw alreadyMigrated();
    draft.activeStoreSets = { ...draft.activeStoreSets, ...Object.fromEntries(storeSets.map(id => [id, { vars: {} }])) };
  }, {
    writer: options.writer, setMigrationMarker: true, validatePlacements: placementHook, ...(options.signal ? { signal: options.signal } : {}),
    authorizedSources: new Set(storeSets.map(id => `storeSet:${id}` as const))
  });
}
