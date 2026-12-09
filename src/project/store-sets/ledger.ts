import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { withConfigFileLock } from "../../config-file-lock.js";
import { atomicWriteJson } from "../../persistence.js";
import { projectConfigSchema, type BindingOperation, type ProjectConfigFile } from "../model.js";
import { assertModelOperationStamp, readModelOperationStamp } from "../model-operation.js";
import { withSharedStoreLock } from "../shared-store-lock.js";
import { CONTEXT_CONTROL_STORE_IDS, isReservedContextControlId, serviceError } from "./definitions.js";
import { bindingEditViolation } from "./edit-rule.js";
import { bindingSnapshotDigest, contextControlCoverage, deriveBindings, resolveEffectiveBindings, type BindingSource, type EffectiveBinding } from "./effective.js";
import { locationIdOf, locationsOverlap } from "./locations.js";

export const configRevision = (source: string | Buffer) => `sha256:${createHash("sha256").update(source).digest("hex")}`;

export type BindingWriter = "data-store" | "settings" | "store-set" | "compat" | "model-registration" | "project-create";

export type PlanOptions = {
  writer: BindingWriter;
  /** Sources allowed to gain or lose Store IDs in this change (target and --replace StoreSets). */
  authorizedSources?: ReadonlySet<BindingSource>;
  /** Record this change as the last binding operation (confirmable operations pass digest/request). */
  operation?: { kind: string; digest?: string; request?: unknown; receipt: unknown };
  /** Compat-only: keep generations when legacy dataStores bindings move to a StoreSet unchanged. */
  adoptLegacy?: boolean;
  setMigrationMarker?: boolean;
  /** Placement validation hook (business-stores owns location admission). */
  validatePlacements?: (root: string, project: ProjectConfigFile, bindings: Map<string, EffectiveBinding>) => Promise<void>;
};

export type PlannedChange = { config: ProjectConfigFile; changedStoreIds: string[]; opId?: string; resultBindingDigest: string };

/**
 * Pure planning: derive the candidate's bindings, carry or mint generations (L2/L5),
 * enforce source authorization and uniqueness (L6), context_control coverage and history
 * (L7), and write the ledger and last-operation record into the candidate.
 */
export async function planBindingChange(root: string, current: ProjectConfigFile, candidateInput: ProjectConfigFile, options: PlanOptions): Promise<PlannedChange> {
  const before = resolveEffectiveBindings(current); // baseline check (L4)
  const candidate = projectConfigSchema.parse(structuredClone(candidateInput));
  if (options.setMigrationMarker) candidate.storeSetsMigration = 1;
  const migrated = candidate.storeSetsMigration === 1;
  const derived = deriveBindings(candidate); // uniqueness (L6③) and render validity
  const ledger: NonNullable<ProjectConfigFile["storeBindings"]> = {};
  const changed: string[] = [];
  const forbiddenEdits: string[] = [];
  for (const [id, item] of derived) {
    const previous = before.bindings.get(id);
    if (item.source === "dataStores" && isReservedContextControlId(id) && (!previous || previous.source !== "dataStores" || bindingEditViolation(previous.binding, item.binding)))
      throw serviceError("SYSTEM_STORE_FORBIDDEN", `Reserved Store ${id} can only be provided by a StoreSet`, { storeId: id });
    let generation: string;
    if (!previous) {
      generation = randomUUID(); // created or re-created: new identity
    } else if (previous.source === item.source) {
      const violation = bindingEditViolation(previous.binding, item.binding);
      // Model ID conversion is the only writer allowed to change an identity field in place.
      // Collect every offending member so one rejection lists them all.
      if (violation && options.writer !== "model-registration") forbiddenEdits.push(id);
      generation = previous.generation;
    } else if (options.adoptLegacy && options.writer === "compat" && previous.source === "dataStores" && !bindingEditViolation(previous.binding, item.binding)) {
      generation = previous.generation; // L5 exception, verified here against the locked source
    } else {
      const allowed = options.authorizedSources;
      if (!allowed || !allowed.has(item.source) || !allowed.has(previous.source))
        throw serviceError("STORE_BINDING_CONFLICT", `Store ${id} would move from ${previous.source} to ${item.source} without authorization`, { storeId: id, from: previous.source, to: item.source });
      generation = randomUUID();
    }
    if (!previous || previous.generation !== generation || JSON.stringify(previous.binding) !== JSON.stringify(item.binding)) changed.push(id);
    ledger[id] = { source: item.source, generation };
  }
  if (forbiddenEdits.length) {
    const first = derived.get(forbiddenEdits[0])!;
    throw serviceError("STORE_BINDING_EDIT_FORBIDDEN", `${bindingEditViolation(before.bindings.get(forbiddenEdits[0])!.binding, first.binding)}: ${forbiddenEdits.join(", ")}`, { storeId: forbiddenEdits[0], storeIds: forbiddenEdits, source: first.source });
  }
  for (const id of before.bindings.keys()) if (!derived.has(id)) {
    const previous = before.bindings.get(id)!;
    if (previous.source !== "dataStores" && options.writer !== "store-set" && options.writer !== "compat")
      throw serviceError("STORE_BINDING_WRITE_FORBIDDEN", `Store ${id} is provided by ${previous.source}`, { storeId: id, source: previous.source });
    changed.push(id);
  }
  candidate.storeBindings = ledger;
  if (Object.keys(ledger).length === 0) delete candidate.storeBindings;

  const after = resolveEffectiveBindings(candidate);
  await checkContextControl(root, before, after, candidate, migrated);
  if (options.validatePlacements) await options.validatePlacements(root, candidate, after.bindings);

  const resultBindingDigest = bindingSnapshotDigest(after.bindings.values());
  let opId: string | undefined;
  if (options.operation || changed.length) {
    opId = randomUUID();
    const operation: BindingOperation = {
      opId,
      kind: options.operation?.kind ?? options.writer,
      ...(options.operation?.digest ? { digest: options.operation.digest } : {}),
      ...(options.operation?.request !== undefined ? { request: options.operation.request as never } : {}),
      resultBindingDigest,
      receipt: (options.operation?.receipt ?? { changedStoreIds: changed }) as never,
      at: new Date().toISOString()
    };
    candidate.lastBindingOperation = operation;
  }
  return { config: projectConfigSchema.parse(candidate), changedStoreIds: changed, ...(opId ? { opId } : {}), resultBindingDigest };
}

async function checkContextControl(root: string, before: ReturnType<typeof resolveEffectiveBindings>, after: ReturnType<typeof resolveEffectiveBindings>, candidate: ProjectConfigFile, migrated: boolean) {
  const coverage = contextControlCoverage(after);
  if (coverage.state === "invalid") throw serviceError("CONTEXT_CONTROL_INCOMPLETE", "context_control must be uncovered or provided completely by one StoreSet, each member being the value Store of its own memsphere/context_control model", { problems: coverage.problems });
  if (coverage.state === "legacy") {
    if (migrated) throw serviceError("SYSTEM_STORE_FORBIDDEN", "Reserved context_control Stores cannot come from dataStores");
    return;
  }
  if (coverage.state === "none") return;
  const unchanged = CONTEXT_CONTROL_STORE_IDS.every(id => {
    const a = before.bindings.get(id), b = after.bindings.get(id);
    return a && b && a.source === b.source && a.generation === b.generation;
  });
  const locations: Record<string, string> = {};
  for (const id of CONTEXT_CONTROL_STORE_IDS) locations[id] = await locationIdOf(root, after.bindings.get(id)!.binding);
  const history = candidate.contextControlLocationHistory ?? [];
  const same = history.find(group => CONTEXT_CONTROL_STORE_IDS.every(id => group.locations[id] === locations[id]));
  if (same) return;
  if (unchanged && history.length === 0) { candidate.contextControlLocationHistory = [{ locations }]; return; }
  for (const group of history) for (const old of Object.values(group.locations)) for (const next of Object.values(locations)) {
    if (await locationsOverlap(root, old, next))
      throw serviceError("CONTEXT_CONTROL_PARTIAL_RELOCATION", "context_control locations must match one earlier group exactly or overlap none of them", { location: next, history: old });
  }
  candidate.contextControlLocationHistory = [...history, { locations }];
}

export type CommitOptions = PlanOptions & {
  /** Baseline revision the caller planned against; a mismatch triggers `onStale`. */
  expectedRevision?: string;
  signal?: AbortSignal;
  /** Called under the lock with the current config when the baseline moved; return a value to short-circuit (replay). */
  onStale?: (current: ProjectConfigFile) => unknown;
  /** Local-only checks under the lock (directory identity, credential revisions). */
  verifyUnderLock?: () => Promise<void>;
};

export type CommitResult = { config: ProjectConfigFile; revision: string; opId?: string; resultBindingDigest: string; changedStoreIds: string[]; durability: "confirmed" | "unconfirmed" };

/** The only writer of binding state: lock, plan, CAS, persist. */
export async function commitBindingChange(root: string, mutate: (draft: ProjectConfigFile) => ProjectConfigFile | void, options: CommitOptions): Promise<CommitResult | { replay: unknown }> {
  const path = join(root, "config.json");
  return withSharedStoreLock(root, () => withConfigFileLock(path, async () => {
    const source = await readFile(path, "utf8");
    const revision = configRevision(source);
    const current = projectConfigSchema.parse(JSON.parse(source));
    if (options.expectedRevision && options.expectedRevision !== revision) {
      const replay = options.onStale?.(current);
      if (replay !== undefined) return { replay };
      throw serviceError("CONFIRMATION_STALE", "Configuration changed since the preview; preview again", { expectedRevision: options.expectedRevision, revision });
    }
    const stamp = await readModelOperationStamp(root);
    await options.verifyUnderLock?.();
    const draft = structuredClone(current);
    const next = mutate(draft) ?? draft;
    const planned = await planBindingChange(root, current, next, options);
    await assertModelOperationStamp(root, stamp);
    options.signal?.throwIfAborted();
    try {
      await atomicWriteJson(path, planned.config);
    } catch (error) {
      let readBack: ProjectConfigFile | undefined;
      try { readBack = projectConfigSchema.parse(JSON.parse(await readFile(path, "utf8"))); } catch { /* unconfirmed */ }
      if (!readBack) throw serviceError("BINDING_COMMIT_UNCONFIRMED", "Binding change result is unconfirmed; verify with data store-set list", { opId: planned.opId, cause: String(error) });
      if (planned.opId && readBack.lastBindingOperation?.opId === planned.opId)
        return { config: readBack, revision: configRevision(JSON.stringify(readBack)), opId: planned.opId, resultBindingDigest: planned.resultBindingDigest, changedStoreIds: planned.changedStoreIds, durability: "unconfirmed" as const };
      throw error;
    }
    // The write succeeded: a failed read-back must not turn a committed change into a plain error.
    const written = await readFile(path, "utf8").catch(() => undefined);
    if (written === undefined)
      return { config: planned.config, revision: configRevision(JSON.stringify(planned.config)), ...(planned.opId ? { opId: planned.opId } : {}), resultBindingDigest: planned.resultBindingDigest, changedStoreIds: planned.changedStoreIds, durability: "unconfirmed" as const };
    return { config: planned.config, revision: configRevision(written), ...(planned.opId ? { opId: planned.opId } : {}), resultBindingDigest: planned.resultBindingDigest, changedStoreIds: planned.changedStoreIds, durability: "confirmed" as const };
  }, options.signal), options.signal);
}
