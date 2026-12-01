/**
 * One-time conversion of pre-StoreSet Projects (removable once no such Projects remain).
 *
 * Handles exactly two cases, both ending with `context_control-local` active:
 * - exactly five legacy `dataStores.context_control/*` entries equivalent to the default layout;
 * - no legacy entries at all.
 * Everything else is blocked with a diagnostic. Records are never written here: the records
 * format is checked read-only; `project models initialize` remains the record upgrader.
 */
import { isDeepStrictEqual } from "node:util";
import { readContextControlModels } from "../../context_control/model-assets.js";
import { readBusinessProject } from "../../project/business-stores.js";
import { createProjectModelHost } from "../../project/models.js";
import { readModelOperationStamp } from "../../project/model-operation.js";
import { activateDefaultContextControl, placementHook } from "../../project/store-sets/bootstrap.js";
import { BUILTIN_STORE_SETS, CONTEXT_CONTROL_STORE_IDS, DEFAULT_CONTEXT_CONTROL_STORE_SET, renderStoreSet, serviceError } from "../../project/store-sets/definitions.js";
import { bindingEditViolation } from "../../project/store-sets/edit-rule.js";
import { commitBindingChange } from "../../project/store-sets/ledger.js";

export type StoreBindingsUpgrade = { status: "upgraded" | "unchanged"; case?: "legacy-default" | "zero-binding" };

export async function upgradeStoreBindings(root: string, options: { adoptExisting?: boolean; signal?: AbortSignal } = {}): Promise<StoreBindingsUpgrade> {
  const project = await readBusinessProject(root);
  if (project.storeSetsMigration === 1) return { status: "unchanged" };
  const legacy = CONTEXT_CONTROL_STORE_IDS.filter(id => project.dataStores && Object.hasOwn(project.dataStores, id));
  if (!legacy.length) {
    await activateDefaultContextControl(root, { writer: "compat", ...options });
    return { status: "upgraded", case: "zero-binding" };
  }
  const expected = renderStoreSet(BUILTIN_STORE_SETS[DEFAULT_CONTEXT_CONTROL_STORE_SET]).members;
  const mismatches = CONTEXT_CONTROL_STORE_IDS.flatMap(id => {
    const actual = project.dataStores?.[id];
    const target = expected[id];
    if (!target.ok) return [{ storeId: id, problem: "builtin_invalid" }];
    if (!actual) return [{ storeId: id, problem: "missing", expected: target.binding.config }];
    return bindingEditViolation(actual, target.binding) ? [{ storeId: id, problem: "not_default", actual: { factory: actual.factory, model: actual.model, config: actual.config }, expected: target.binding }] : [];
  });
  if (mismatches.length) {
    throw serviceError("STORE_BINDINGS_UPGRADE_BLOCKED",
      "context_control Stores do not match the default layout; old Runs stay at their current locations. Move the data to the default layout and fix the configuration (or restore the missing entries), then rerun project upgrade",
      { mismatches });
  }
  // Read-only checks: no pending maintenance and records already in the current format.
  if (await readModelOperationStamp(root) !== "absent")
    throw serviceError("MODEL_OPERATION_PENDING", "A model maintenance operation must be recovered first; rerun memsphere project models initialize");
  const host = await createProjectModelHost({}, { root, ...project });
  for (const asset of readContextControlModels()) {
    if (!(await host.has(asset.id)) || !isDeepStrictEqual((await host.definition(asset.id)).definition, asset.definition))
      throw serviceError("CONTEXT_RECORDS_UPGRADE_REQUIRED", "context_control records need the existing record upgrade first; run memsphere project models initialize, then rerun project upgrade", { model: asset.id });
  }
  await commitBindingChange(root, draft => {
    for (const id of CONTEXT_CONTROL_STORE_IDS) delete draft.dataStores![id];
    if (!Object.keys(draft.dataStores!).length) delete draft.dataStores;
    draft.activeStoreSets = { ...draft.activeStoreSets, [DEFAULT_CONTEXT_CONTROL_STORE_SET]: { vars: {} } };
  }, {
    writer: "compat", adoptLegacy: true, setMigrationMarker: true, validatePlacements: placementHook, ...(options.signal ? { signal: options.signal } : {}),
    authorizedSources: new Set(["dataStores" as const, `storeSet:${DEFAULT_CONTEXT_CONTROL_STORE_SET}` as const])
  });
  return { status: "upgraded", case: "legacy-default" };
}
