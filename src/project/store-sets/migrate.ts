import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Vars } from "../../config-template/index.js";
import type { Context } from "../../data/api/context.js";
import type { ValueStore } from "../../data/api/value-store.js";
import { readBusinessProject } from "../business-stores.js";
import type { BusinessStoreBinding, ProjectConfigFile } from "../model.js";
import { createProjectModelHost } from "../models.js";
import { listStorageRecords } from "../run-store-queries.js";
import { previewStoreSet, type ActivationDeps } from "./activation.js";
import { placementHook } from "./bootstrap.js";
import { isReservedContextControlId, renderStoreSet, serviceError, storeSetDefinition } from "./definitions.js";
import { resolveEffectiveBindings } from "./effective.js";
import { locationIdOf, locationsOverlap } from "./locations.js";
import { openRenderedStore } from "./open-rendered.js";

export type StoreSetMigrationRequest = { from: string; to: string; /** For the StoreSet that is not active; an active one uses its saved parameters. */ parameters?: Vars };
export type StoreMigration = { storeId: string; copied: number; existing: number; conflicts: number; conflictIds?: string[] };
export type StoreSetMigration = { from: string; to: string; stores: StoreMigration[] };

const BATCH = 8, LISTED_CONFLICTS = 20;
type Side = { id: string; active: boolean; definition: Parameters<typeof renderStoreSet>[0]; vars: Vars };

const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const missingParameters = (side: Side) => Object.fromEntries(Object.entries(renderStoreSet(side.definition, side.vars).members)
  .flatMap(([id, member]) => !member.ok && member.missing.length ? [[id, member.missing]] : []));

function sideOf(project: ProjectConfigFile, id: string): Side {
  const entry = storeSetDefinition(project, id);
  if (!entry) throw serviceError("STORE_SET_NOT_FOUND", `StoreSet not found: ${id}`);
  const active = project.activeStoreSets?.[id];
  return { id, active: Boolean(active), definition: entry.definition, vars: (active?.vars ?? {}) as Vars };
}

/** Give the parameters to the one StoreSet that is not active and needs them. */
function applyParameters(sides: Side[], parameters: Vars) {
  const needing = sides.filter(side => !side.active && Object.keys(missingParameters(side)).length);
  if (needing.length > 1) throw serviceError("INVALID_ARGUMENT", "Neither StoreSet is active and both need parameters; activate one of them first");
  const target = needing[0] ?? sides.find(side => !side.active);
  if (target) target.vars = parameters;
  if (!target && Object.keys(parameters).length) throw serviceError("UNUSED_PARAMETER", "Both StoreSets are active and use their saved parameters", { parameters: Object.keys(parameters) });
}

function bindingsOf(side: Side): Record<string, BusinessStoreBinding> {
  const missing = missingParameters(side);
  if (Object.keys(missing).length) throw serviceError("STORE_SET_PARAMETERS_MISSING", `StoreSet ${side.id} needs parameters`, { byMember: missing });
  const rendered = renderStoreSet(side.definition, side.vars), bindings: Record<string, BusinessStoreBinding> = {};
  for (const [id, member] of Object.entries(rendered.members)) {
    if (!member.ok) throw serviceError("STORE_SET_RENDER_FAILED", `StoreSet ${side.id} cannot render ${id}: ${member.error?.message ?? "invalid configuration"}`);
    bindings[id] = member.binding;
  }
  if (!side.active && rendered.unusedParameters.length) throw serviceError("UNUSED_PARAMETER", `Parameters are not used by any member: ${rendered.unusedParameters.join(", ")}`, { parameters: rendered.unusedParameters });
  return bindings;
}

const unsupported = (reason: string) => serviceError("STORE_SET_MIGRATE_UNSUPPORTED", `${reason}; nothing was copied`, { reason });
function assertMigratable(from: Record<string, BusinessStoreBinding>, to: Record<string, BusinessStoreBinding>) {
  for (const [id, binding] of Object.entries(from)) {
    if (binding.kind !== "value" || to[id].kind !== "value") throw unsupported(`${id} is a DataStore, and only ValueStores can be migrated`);
    if (binding.model !== to[id].model) throw unsupported(`${id} uses different models`);
  }
}

/** The checks activating the target would run; nothing is activated or written. */
async function assertPlaceable(context: Context, root: string, project: ProjectConfigFile, side: Side, bindings: Record<string, BusinessStoreBinding>, deps: ActivationDeps) {
  const { bindings: effective } = resolveEffectiveBindings(project);
  const replace = [...new Set(Object.keys(bindings).flatMap(id => effective.get(id)?.source.match(/^storeSet:(.*)$/)?.[1] ?? []))];
  const none = { status: "known" as const, ids: [] };
  await previewStoreSet(context, root, { kind: "activate", storeSetId: side.id, parameters: side.vars, replace },
    { ...deps, runtimeImpact: async () => ({ runs: none, apps: none, procedures: none }) }, placementHook);
}

/**
 * Copy every record of one StoreSet to another with the same members. Which StoreSet is active does not change, the
 * source is kept and nothing in the target is overwritten, so running it again continues. It copies what is stored
 * now: writing to either StoreSet before the switch is complete can leave stale records, which the caller must avoid.
 */
export async function migrateStoreSet(context: Context, root: string, request: StoreSetMigrationRequest, deps: ActivationDeps): Promise<StoreSetMigration> {
  if (request.from === request.to) throw serviceError("INVALID_ARGUMENT", "The source and target StoreSets must differ");
  const project = await readBusinessProject(root);
  if (project.storeSetsMigration !== 1) throw serviceError("STORE_SET_MIGRATION_REQUIRED", "This Project must be upgraded before its StoreSets can be used; run memsphere project upgrade");
  const from = sideOf(project, request.from), to = sideOf(project, request.to);
  const members = (side: Side) => Object.keys(side.definition.members).sort();
  if (!isDeepStrictEqual(members(from), members(to))) throw unsupported("The two StoreSets provide different Store IDs");
  applyParameters([from, to], request.parameters ?? {});
  const source = bindingsOf(from), target = bindingsOf(to);
  assertMigratable(source, target);
  const locate = (bindings: Record<string, BusinessStoreBinding>) => Promise.all(Object.entries(bindings).map(async ([id, binding]) => ({ id, location: await locationIdOf(root, binding) })));
  const [sourceLocations, targetLocations] = [await locate(source), await locate(target)];
  for (const a of sourceLocations) for (const b of targetLocations)
    if (await locationsOverlap(root, a.location, b.location)) throw serviceError("STORE_PATH_CONFLICT", `The source location of ${a.id} overlaps the target location of ${b.id}`, { storeId: a.id, location: a.location });
  if (!to.active) await assertPlaceable(context, root, project, to, target, deps);

  // Open every source and check every target before the first record is written.
  const host = await createProjectModelHost(context, { root, ...project }), ids = Object.keys(source).sort();
  const open = async (id: string, bindings: Record<string, BusinessStoreBinding>, create: boolean) =>
    openRenderedStore(context, root, id, bindings[id], await host.runtime(bindings[id].model), create);
  const sources = new Map<string, NonNullable<Awaited<ReturnType<typeof open>>>>(), targets = new Map<string, ValueStore>();
  for (const id of ids) {
    const opened = await open(id, source, false);
    if (!opened) throw serviceError("STORE_NOT_FOUND", `The source location of ${id} does not exist`, { storeId: id });
    sources.set(id, opened);
    if (!to.active && !isReservedContextControlId(id)) await deps.preflight(context, root, id, target[id], localDirectory(root, target[id]));
  }
  for (const id of ids) targets.set(id, (await open(id, target, true))!.store);

  const stores: StoreMigration[] = [];
  let reason: string | undefined;
  for (const id of ids) {
    const result: StoreMigration = { storeId: id, copied: 0, existing: 0, conflicts: 0 };
    stores.push(result);
    // Once one Store failed the others are only reported, so every Store has a result.
    if (reason === undefined) try { await copyRecords(context, sources.get(id)!, targets.get(id)!, result); }
    catch (error) { context.signal?.throwIfAborted(); reason = `${id}: ${messageOf(error)}`; }
  }
  const migration = { from: from.id, to: to.id, stores };
  if (reason === undefined && stores.some(store => store.conflicts)) reason = "the target holds records with the same ID and different content; they were kept";
  if (reason !== undefined) throw serviceError("STORE_SET_MIGRATE_INCOMPLETE", `Not every record was copied: ${reason}. The source is unchanged`, { ...migration, reason });
  return migration;
}

const localDirectory = (root: string, binding: BusinessStoreBinding) => "directory" in binding.config ? resolve(root, String(binding.config.directory)) : undefined;

/** Oldest change first, so lists ordered by change time roughly keep their order at the new location; records of one batch may swap. */
async function copyRecords(context: Context, source: { store: ValueStore; directory?: string }, target: ValueStore, result: StoreMigration) {
  const records = (await listStorageRecords(source.store, source.directory)).sort((a, b) => a.modifiedAt - b.modifiedAt || compareId(b.id, a.id));
  for (let start = 0; start < records.length; start += BATCH) {
    context.signal?.throwIfAborted();
    const outcomes = await Promise.allSettled(records.slice(start, start + BATCH).map(async ({ id }) => ({ id, outcome: await copyRecord(context, source.store, target, id) })));
    for (const settled of outcomes) if (settled.status === "fulfilled" && settled.value.outcome) {
      result[settled.value.outcome]++;
      if (settled.value.outcome === "conflicts" && (result.conflictIds ??= []).length < LISTED_CONFLICTS) result.conflictIds.push(settled.value.id);
    }
    const failed = outcomes.find(settled => settled.status === "rejected");
    if (failed) throw failed.reason;
  }
}

async function copyRecord(context: Context, source: ValueStore, target: ValueStore, id: string): Promise<"copied" | "existing" | "conflicts" | undefined> {
  const row = await source.get(context, id);
  if (!row) return undefined; // Listed, but already deleted.
  try { await target.create(context, id, row.value); return "copied"; }
  catch (error) {
    if ((error as { code?: string }).code !== "ALREADY_EXISTS") throw error;
    return isDeepStrictEqual((await target.get(context, id))?.value, row.value) ? "existing" : "conflicts";
  }
}
