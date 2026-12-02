import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { countCandidateRecords, validateBusinessBindings } from "../business-stores.js";
import type { ProjectConfigFile } from "../model.js";
import { BUILTIN_STORE_SETS, DEFAULT_CONTEXT_CONTROL_STORE_SET, renderStoreSet, serviceError } from "./definitions.js";
import { commitBindingChange, type BindingWriter } from "./ledger.js";

export const placementHook = async (root: string, project: ProjectConfigFile) => { await validateBusinessBindings(root, project); };

/**
 * Make the default local StoreSet provide context_control and mark the Project migrated.
 * Used by `project create`, by `project upgrade` for zero-binding Projects, and by fixtures.
 * Default directories must be empty or absent unless the operator adopts existing data.
 */
export async function activateDefaultContextControl(root: string, options: { writer: BindingWriter; adoptExisting?: boolean; signal?: AbortSignal }) {
  const { initializeContextControl } = await import("../context-control.js");
  await initializeContextControl(root);
  const rendered = renderStoreSet(BUILTIN_STORE_SETS[DEFAULT_CONTEXT_CONTROL_STORE_SET]);
  const nonEmpty: Record<string, number> = {};
  for (const [id, member] of Object.entries(rendered.members)) {
    if (!member.ok) throw serviceError("STORE_SET_RENDER_FAILED", `Builtin StoreSet cannot render ${id}`);
    const records = await countCandidateRecords({ signal: options.signal }, root, id, member.binding);
    if (records.count > 0) nonEmpty[id] = records.count;
  }
  if (Object.keys(nonEmpty).length && !options.adoptExisting)
    throw serviceError("CONTEXT_CONTROL_DEFAULT_NOT_EMPTY", "Default context_control directories already contain records; check them and retry with --adopt-existing to take them over", { records: nonEmpty });
  for (const member of Object.values(rendered.members)) {
    if (member.ok && member.binding.factory === "memsphere/filesystem-json") await mkdir(resolve(root, member.binding.config.directory), { recursive: true });
  }
  return commitBindingChange(root, draft => {
    draft.activeStoreSets = { ...draft.activeStoreSets, [DEFAULT_CONTEXT_CONTROL_STORE_SET]: { vars: {} } };
  }, {
    writer: options.writer, setMigrationMarker: true, validatePlacements: placementHook, ...(options.signal ? { signal: options.signal } : {}),
    authorizedSources: new Set([`storeSet:${DEFAULT_CONTEXT_CONTROL_STORE_SET}` as const])
  });
}
