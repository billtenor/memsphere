/**
 * One-time conversion of pre-StoreSet Projects (removable once no such Projects remain).
 *
 * Handles exactly two cases, both ending with `context_control-local` active:
 * - exactly five legacy `dataStores.context_control/*` entries equivalent to the default layout;
 * - no legacy entries at all.
 * Everything else is blocked with a diagnostic. Records are never written here: the records
 * format is checked read-only; the models stage of `project upgrade` is the record upgrader.
 */
import { isDeepStrictEqual } from "node:util";
import { findStaleContextModel } from "../../context_control/model-assets.js";
import { readBusinessProject } from "../../project/business-stores.js";
import { createProjectModelHost } from "../../project/models.js";
import { readModelOperationStamp } from "../../project/model-operation.js";
import { activateDefaultContextControl, alreadyMigrated, placementHook } from "../../project/store-sets/bootstrap.js";
import { BUILTIN_STORE_SETS, CONTEXT_CONTROL_STORE_IDS, DEFAULT_CONTEXT_CONTROL_STORE_SET, renderStoreSet, serviceError } from "../../project/store-sets/definitions.js";
import { bindingEditViolation } from "../../project/store-sets/edit-rule.js";
import { commitBindingChange } from "../../project/store-sets/ledger.js";

export type StoreBindingsUpgrade = { status: "upgraded" | "unchanged"; case?: "legacy-default" | "zero-binding" };
/** Why a pre-StoreSet layout cannot be converted, by Store: configuration-only fixes vs. data that lives elsewhere. */
export type StoreBindingsBlocked = { missing?: string[]; modelMismatch?: string[]; locationNotDefault?: string[]; otherFactory?: string[] };

/** A Project not yet on StoreSets whose context_control Stores are configured directly in dataStores. */
export function hasLegacyContextControlEntries(project: { storeSetsMigration?: 1; dataStores?: Record<string, unknown> }) {
  return project.storeSetsMigration !== 1 && CONTEXT_CONTROL_STORE_IDS.some(id => project.dataStores && Object.hasOwn(project.dataStores, id));
}

export async function upgradeStoreBindings(root: string, options: { signal?: AbortSignal } = {}): Promise<StoreBindingsUpgrade> {
  const project = await readBusinessProject(root);
  if (project.storeSetsMigration === 1) return { status: "unchanged" };
  const legacy = CONTEXT_CONTROL_STORE_IDS.filter(id => project.dataStores && Object.hasOwn(project.dataStores, id));
  if (!legacy.length) {
    try { await activateDefaultContextControl(root, { writer: "compat", ...options }); }
    catch (error) { if ((error as { code?: string }).code === "STORE_SETS_ALREADY_MIGRATED") return { status: "unchanged" }; throw error; }
    return { status: "upgraded", case: "zero-binding" };
  }
  const expected = renderStoreSet(BUILTIN_STORE_SETS[DEFAULT_CONTEXT_CONTROL_STORE_SET]).members;
  // Classify each Store so the operator knows whether a configuration fix suffices or data must move.
  const blocked: StoreBindingsBlocked = {};
  const add = (key: keyof StoreBindingsBlocked, id: string) => { (blocked[key] ??= []).push(id); };
  for (const id of CONTEXT_CONTROL_STORE_IDS) {
    const actual = project.dataStores?.[id];
    const target = expected[id];
    if (!target.ok) throw serviceError("STORE_SET_RENDER_FAILED", `Builtin StoreSet cannot render ${id}`);
    if (!actual) add("missing", id);
    else if (!bindingEditViolation({ ...actual, model: target.binding.model, kind: target.binding.kind } as typeof target.binding, target.binding)) {
      if (bindingEditViolation(actual, target.binding)) add("modelMismatch", id);
    } else add(actual.factory === target.binding.factory ? "locationNotDefault" : "otherFactory", id);
  }
  if (Object.keys(blocked).length) {
    throw serviceError("STORE_BINDINGS_UPGRADE_BLOCKED", [
      "context_control Stores do not match the default layout; configuration and records are unchanged.",
      blocked.missing ? `Missing entries (${blocked.missing.join(", ")}): restore them in config.json dataStores pointing to data/context_control/<name>; the data does not move.` : "",
      blocked.modelMismatch ? `Wrong model or kind (${blocked.modelMismatch.join(", ")}): set model memsphere/context_control/<entity>.json and kind value in config.json; the data does not move.` : "",
      blocked.locationNotDefault ? `Non-default local location (${blocked.locationNotDefault.join(", ")}): Runs are stored there; move those records into the empty default directories and update config.json.` : "",
      blocked.otherFactory ? `Other factory (${blocked.otherFactory.join(", ")}): the records live in that backend (for example TOS); converting it is not supported, so keep using a CLI version from before StoreSets until it is handled separately.` : "",
      "Then rerun memsphere project upgrade."
    ].filter(Boolean).join(" "), { blocked });
  }
  // Read-only checks: no pending maintenance and records already in the current format.
  // Throws MODEL_OPERATION_PENDING only for an unfinished operation; a committed stamp from earlier model work is normal.
  await readModelOperationStamp(root);
  const stale = await findStaleContextModel(await createProjectModelHost({}, { root, ...project }));
  if (stale) throw serviceError("CONTEXT_RECORDS_UPGRADE_REQUIRED", "context_control models are not current; resolve the models stage failure, then rerun memsphere project upgrade", { model: stale });
  try { await commitBindingChange(root, draft => {
    // Admission above ran outside the lock: re-check under it against the same five entries.
    if (draft.storeSetsMigration === 1) throw alreadyMigrated();
    for (const id of CONTEXT_CONTROL_STORE_IDS) if (!isDeepStrictEqual(draft.dataStores?.[id], project.dataStores?.[id]))
      throw serviceError("STORE_CHANGED", `${id} changed during the upgrade; rerun memsphere project upgrade`, { storeId: id });
    for (const id of CONTEXT_CONTROL_STORE_IDS) delete draft.dataStores![id];
    if (!Object.keys(draft.dataStores!).length) delete draft.dataStores;
    draft.activeStoreSets = { ...draft.activeStoreSets, [DEFAULT_CONTEXT_CONTROL_STORE_SET]: { vars: {} } };
  }, {
    writer: "compat", adoptLegacy: true, setMigrationMarker: true, validatePlacements: placementHook, ...(options.signal ? { signal: options.signal } : {}),
    authorizedSources: new Set(["dataStores" as const, `storeSet:${DEFAULT_CONTEXT_CONTROL_STORE_SET}` as const])
  }); } catch (error) { if ((error as { code?: string }).code === "STORE_SETS_ALREADY_MIGRATED") return { status: "unchanged" }; throw error; }
  return { status: "upgraded", case: "legacy-default" };
}
