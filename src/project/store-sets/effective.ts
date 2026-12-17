import { ENTITIES, modelId, storeId } from "../../context_control/model-assets.js";
import type { BusinessStoreBinding, ProjectConfigFile } from "../model.js";
import { CONTEXT_CONTROL_STORE_IDS, isReservedContextControlId, renderStoreSet, serviceError, sha256, storeSetDefinition } from "./definitions.js";

export type BindingSource = "dataStores" | `storeSet:${string}`;
export type EffectiveBinding = {
  id: string;
  /** Schema-validated Store configuration only; identity metadata never lives here. */
  binding: BusinessStoreBinding;
  source: BindingSource;
  generation: string;
};
export type EffectiveBindings = {
  bindings: Map<string, EffectiveBinding>;
  snapshotDigest: string;
  migrated: boolean;
};

export const LEGACY_GENERATION = "legacy";

function stripIdentity(binding: BusinessStoreBinding): BusinessStoreBinding {
  const { registrationId: _ignored, ...rest } = binding;
  return rest as BusinessStoreBinding;
}

/** Sources are derived from definitions and activations; generations are not assigned here. */
export function deriveBindings(project: ProjectConfigFile): Map<string, { binding: BusinessStoreBinding; source: BindingSource; legacyRegistrationId?: string }> {
  const derived = new Map<string, { binding: BusinessStoreBinding; source: BindingSource; legacyRegistrationId?: string }>();
  for (const [id, binding] of Object.entries(project.dataStores ?? {}))
    derived.set(id, { binding: stripIdentity(binding), source: "dataStores", ...(binding.registrationId ? { legacyRegistrationId: binding.registrationId } : {}) });
  for (const [setId, activation] of Object.entries(project.activeStoreSets ?? {})) {
    const entry = storeSetDefinition(project, setId);
    if (!entry) throw serviceError("STORE_SET_NOT_FOUND", `Active StoreSet is not defined: ${setId}`, { storeSetId: setId });
    const rendered = renderStoreSet(entry.definition, activation.vars as Record<string, never>);
    for (const [member, result] of Object.entries(rendered.members)) {
      if (!result.ok) throw serviceError("STORE_SET_RENDER_FAILED", `Active StoreSet ${setId} cannot render ${member}`, { storeSetId: setId, member, missing: result.missing, error: result.error });
      const existing = derived.get(member);
      if (existing) throw serviceError("STORE_BINDING_CONFLICT", `Store ${member} is provided by both ${existing.source} and storeSet:${setId}`, { storeId: member, sources: [existing.source, `storeSet:${setId}`] });
      derived.set(member, { binding: result.binding, source: `storeSet:${setId}` });
    }
  }
  return derived;
}

export function bindingSnapshotDigest(bindings: Iterable<EffectiveBinding>): string {
  return sha256([...bindings].sort((a, b) => a.id.localeCompare(b.id)).map(b => [b.id, b.source, b.generation, b.binding]));
}

/**
 * The single resolver for effective Store bindings.
 * With the migration marker the ledger is authoritative (L1/L4/L7); without it, the
 * read-time mapping ledger ?? registrationId ?? "legacy" applies (L3).
 */
export function resolveEffectiveBindings(project: ProjectConfigFile): EffectiveBindings {
  const migrated = project.storeSetsMigration === 1;
  const derived = deriveBindings(project);
  const ledger = project.storeBindings ?? {};
  const bindings = new Map<string, EffectiveBinding>();
  for (const [id, item] of derived) {
    const entry = Object.hasOwn(ledger, id) ? ledger[id] : undefined;
    if (entry && entry.source !== item.source)
      throw serviceError("STORE_BINDING_LEDGER_INVALID", `Store binding ledger disagrees with configuration for ${id}`, { storeId: id, ledger: entry.source, derived: item.source });
    if (migrated && !entry) throw serviceError("STORE_BINDING_LEDGER_INVALID", `Store binding ledger has no entry for ${id}`, { storeId: id });
    if (!migrated && item.source !== "dataStores" && !entry)
      throw serviceError("STORE_BINDING_LEDGER_INVALID", `StoreSet binding has no ledger entry: ${id}`, { storeId: id });
    const generation = entry?.generation ?? item.legacyRegistrationId ?? LEGACY_GENERATION;
    bindings.set(id, { id, binding: item.binding, source: item.source, generation });
  }
  if (migrated) {
    for (const id of Object.keys(ledger)) if (!derived.has(id))
      throw serviceError("STORE_BINDING_LEDGER_INVALID", `Store binding ledger has a dangling entry: ${id}`, { storeId: id });
    for (const id of CONTEXT_CONTROL_STORE_IDS) {
      const item = bindings.get(id);
      if (item?.source === "dataStores") throw serviceError("STORE_BINDING_LEDGER_INVALID", `Reserved Store ${id} cannot come from dataStores`, { storeId: id });
    }
  }
  return { bindings, snapshotDigest: bindingSnapshotDigest(bindings.values()), migrated };
}

/** The effective Store bindings that use a model: such a model cannot be deleted or changed incompatibly. */
export function bindingsUsingModel(project: ProjectConfigFile, model: string): EffectiveBinding[] {
  return [...resolveEffectiveBindings(project).bindings.values()].filter(item => item.binding.model === model);
}

export type ContextControlCoverage =
  | { state: "none" }
  | { state: "legacy" }
  | { state: "complete"; source: BindingSource }
  | { state: "invalid"; problems: Array<{ storeId: string; problem: "missing" | "split_source" | "wrong_shape"; source?: BindingSource }> };

/** Each reserved Store must be the value Store of its own context_control model (same mapping the runtime opens with). */
const contextControlShapeOk = (id: string, binding: BusinessStoreBinding) =>
  binding.kind === "value" && ENTITIES.some(entity => storeId(entity) === id && binding.model === modelId(entity));

/** context_control must be either uncovered or completely provided by one StoreSet. */
export function contextControlCoverage(effective: EffectiveBindings): ContextControlCoverage {
  const present = CONTEXT_CONTROL_STORE_IDS.map(id => effective.bindings.get(id));
  if (present.every(item => !item)) return { state: "none" };
  if (present.some(item => item?.source === "dataStores")) return { state: "legacy" };
  const sources = new Set(present.filter(Boolean).map(item => item!.source));
  const misshaped = CONTEXT_CONTROL_STORE_IDS.filter(id => { const item = effective.bindings.get(id); return item && !contextControlShapeOk(id, item.binding); });
  if (present.every(Boolean) && sources.size === 1 && !misshaped.length) return { state: "complete", source: [...sources][0] };
  const majority = [...sources][0];
  return {
    state: "invalid",
    problems: CONTEXT_CONTROL_STORE_IDS.flatMap((id): Array<{ storeId: string; problem: "missing" | "split_source" | "wrong_shape"; source?: BindingSource }> => {
      const item = effective.bindings.get(id);
      if (!item) return [{ storeId: id, problem: "missing" }];
      if (misshaped.includes(id)) return [{ storeId: id, problem: "wrong_shape", source: item.source }];
      return sources.size > 1 && item.source !== majority ? [{ storeId: id, problem: "split_source", source: item.source }] : [];
    })
  };
}

export { isReservedContextControlId };
