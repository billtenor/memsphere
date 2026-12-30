import { Command } from "commander";
import { z } from "zod";
import { readConfig } from "../config.js";
import { readBusinessProject } from "../project/business-stores.js";
import { executeStoreSet, previewStoreSet, type StoreSetRequest } from "../project/store-sets/activation.js";
import { migrateStoreSet } from "../project/store-sets/migrate.js";
import { placementHook } from "../project/store-sets/bootstrap.js";
import { listStoreSets, renderStoreSet, serviceError, storeSetDefinition } from "../project/store-sets/definitions.js";
import { locationIdOf } from "../project/store-sets/locations.js";
import { createActivationDeps } from "../project/store-sets/runtime-deps.js";
import type { Vars } from "../config-template/index.js";
import { addCliOutput, cliCommand, cliHelpNote, commandFacts, registerResultAction } from "./output.js";
import { parseJsonInput, readInputText } from "./input.js";
import { nextAction } from "../prompts/cli-output.js";

const text = z.string();
const location = z.object({ source: text, location: text }).strict();
const change = z.object({ storeId: text, before: location.extend({ generation: text }).strict().optional(), after: location.optional(), generationChanges: z.boolean() }).strict();
const impactEntry = z.object({ status: text, ids: z.array(text), reason: text.optional() }).strict();
const lastOperation = z.object({ opId: text, kind: text, digest: text.optional(), at: text }).strict();

export const storeSetListResult = z.object({
  project: text.optional(),
  items: z.array(z.object({ storeSetId: text, builtin: z.boolean(), active: z.boolean(), storeIds: z.array(text) }).strict()),
  lastOperation: lastOperation.optional()
}).strict();
export const storeSetReadResult = z.object({
  project: text.optional(), storeSetId: text, builtin: z.boolean(), active: z.boolean(),
  definition: z.unknown(), parameters: z.record(z.unknown()).optional(),
  missingParameters: z.record(z.array(text)).optional(),
  members: z.array(z.object({ storeId: text, factory: text.optional(), model: text.optional(), kind: text.optional(), location: text.optional(), error: text.optional() }).strict())
}).strict();
export const storeSetWriteResult = z.object({
  project: text.optional(), operation: text, storeSetId: text,
  dryRun: z.boolean().optional(), noChange: z.boolean().optional(), replayed: z.boolean().optional(),
  needsConfirmation: z.boolean().optional(), digest: text.optional(),
  changes: z.array(change).optional(), deactivated: z.array(text).optional(),
  warnings: z.object({ runs: impactEntry, apps: impactEntry, procedures: impactEntry }).strict().optional(),
  opId: text.optional(), durability: z.enum(["confirmed", "unconfirmed"]).optional(),
  nextAction
}).strict();

export const storeSetMigrateResult = z.object({
  from: text, to: text,
  stores: z.array(z.object({ storeId: text, copied: z.number().int(), existing: z.number().int(), conflicts: z.number().int(), conflictIds: z.array(text).optional() }).strict())
}).strict();

function parseVars(options: { var?: string[]; varJson?: string[] }, file?: unknown): Vars {
  const vars: Vars = {};
  if (file !== undefined) {
    if (!file || typeof file !== "object" || Array.isArray(file)) throw serviceError("INVALID_ARGUMENT", "--vars-file must contain a JSON object");
    Object.assign(vars, file);
  }
  for (const entry of options.var ?? []) {
    const at = entry.indexOf("=");
    if (at <= 0) throw serviceError("INVALID_ARGUMENT", `--var expects name=value: ${entry}`);
    vars[entry.slice(0, at)] = entry.slice(at + 1);
  }
  for (const entry of options.varJson ?? []) {
    const at = entry.indexOf("=");
    if (at <= 0) throw serviceError("INVALID_ARGUMENT", `--var-json expects name=<json>: ${entry}`);
    try { vars[entry.slice(0, at)] = JSON.parse(entry.slice(at + 1)); }
    catch { throw serviceError("INVALID_ARGUMENT", `--var-json value is not JSON: ${entry}`); }
  }
  return vars;
}

const collect = (value: string, previous: string[] = []) => [...previous, value];

/** The confirmation action replays the exact request; --vars-file is inlined as --var-json. */
function confirmAction(project: string | undefined, request: StoreSetRequest, digest: string, file?: string) {
  const args = [...(project ? ["--project", project] : []), "data", "store-set", request.kind, request.storeSetId];
  if (request.kind === "activate") {
    for (const [name, value] of Object.entries(request.parameters ?? {})) args.push("--var-json", `${name}=${JSON.stringify(value)}`);
    for (const replaced of request.replace ?? []) args.push("--replace", replaced);
  }
  if (request.kind === "update" && file) args.push("--file", file);
  args.push("--confirm", digest);
  return cliCommand(args);
}

async function runWrite(request: StoreSetRequest, options: { dryRun?: boolean; confirm?: string }, file?: string) {
  const config = await readConfig(); const root = config.scopeRoot;
  const deps = createActivationDeps({ paths: { root } as never, memoryRoot: config.memoryRoot });
  const project = config.project?.name;
  if (options.dryRun) {
    const { preview } = await previewStoreSet({}, root, request, deps, placementHook);
    return commandFacts(() => storeSetWriteResult.parse({
      project, operation: `store-set.${request.kind}`, storeSetId: request.storeSetId, dryRun: true,
      noChange: preview.noChange || undefined, needsConfirmation: preview.needsConfirmation, digest: preview.digest,
      changes: preview.changes, deactivated: preview.deactivated,
      warnings: preview.runtime,
      ...(preview.needsConfirmation ? { nextAction: confirmAction(project, request, preview.digest, file) } : {})
    }));
  }
  const result = await executeStoreSet({}, root, request, options.confirm, deps, placementHook);
  if (!result) throw serviceError("INTERNAL_ERROR", "StoreSet operation returned no result");
  if ("noChange" in result && result.noChange) return commandFacts(() => storeSetWriteResult.parse({ project, operation: `store-set.${request.kind}`, storeSetId: request.storeSetId, noChange: true }));
  const receipt = (result as { receipt?: Record<string, unknown> }).receipt ?? {};
  return commandFacts(() => storeSetWriteResult.parse({
    project, operation: `store-set.${request.kind}`, storeSetId: request.storeSetId,
    replayed: result.replayed || undefined,
    ...(Array.isArray(receipt.changes) ? { changes: receipt.changes } : {}),
    ...(Array.isArray(receipt.deactivated) ? { deactivated: receipt.deactivated } : {}),
    ...(receipt.warnings ? { warnings: receipt.warnings } : {}),
    ...((result as { opId?: string }).opId ? { opId: (result as { opId?: string }).opId } : {}),
    ...((result as { durability?: "confirmed" | "unconfirmed" }).durability ? { durability: (result as { durability?: "confirmed" | "unconfirmed" }).durability } : {}),
    ...((result as { durability?: string }).durability === "unconfirmed" ? { nextAction: cliCommand([...(project ? ["--project", project] : []), "data", "store-set", "list"]) } : {})
  }));
}

export function registerDataStoreSetCommands(data: Command) {
  const sets = data.command("store-set").description("Manage StoreSets: templated, switchable Store configurations");
  registerResultAction(addCliOutput(sets.command("list").description("List builtin and custom StoreSets and the last binding operation")), async () => {
    const config = await readConfig(); const project = await readBusinessProject(config.scopeRoot);
    const items = listStoreSets(project).map(entry => ({ storeSetId: entry.id, builtin: entry.builtin, active: Object.hasOwn(project.activeStoreSets ?? {}, entry.id), storeIds: Object.keys(entry.definition.members).sort() }));
    const last = project.lastBindingOperation;
    return commandFacts(() => storeSetListResult.parse({
      project: config.project?.name, items,
      ...(last ? { lastOperation: { opId: last.opId, kind: last.kind, ...(last.digest ? { digest: last.digest } : {}), at: last.at } } : {})
    }));
  });
  registerResultAction(addCliOutput(sets.command("read <store-set-id>").description("Show a StoreSet, missing activation parameters and rendered members")
    .option("--var <name=value>", "activation parameter (string)", collect).option("--var-json <name=json>", "activation parameter (JSON)", collect)), async (id, options) => {
    const config = await readConfig(); const root = config.scopeRoot; const project = await readBusinessProject(root);
    const entry = storeSetDefinition(project, id);
    if (!entry) throw serviceError("STORE_SET_NOT_FOUND", `StoreSet not found: ${id}`);
    const active = project.activeStoreSets?.[id];
    const parameters = { ...(active?.vars ?? {}), ...parseVars(options) } as Vars;
    const rendered = renderStoreSet(entry.definition, parameters);
    const members = await Promise.all(Object.entries(rendered.members).map(async ([storeId, member]) => member.ok
      ? { storeId, factory: member.binding.factory, model: member.binding.model, kind: member.binding.kind, location: await locationIdOf(root, member.binding) }
      : { storeId, ...(member.error ? { error: member.error.message } : {}) }));
    const missing = Object.fromEntries(Object.entries(rendered.members).filter(([, m]) => !m.ok && m.missing.length).map(([storeId, m]) => [storeId, (m as { missing: string[] }).missing]));
    return commandFacts(() => storeSetReadResult.parse({
      project: config.project?.name, storeSetId: id, builtin: entry.builtin, active: Boolean(active),
      definition: entry.definition, ...(active ? { parameters: active.vars } : {}),
      ...(Object.keys(missing).length ? { missingParameters: missing } : {}), members
    }));
  });
  registerResultAction(addCliOutput(sets.command("create <store-set-id>").description("Create a custom StoreSet from a JSON definition")
    .requiredOption("--file <path|->", "definition JSON; - reads stdin")), async (id, options) =>
    runWrite({ kind: "create", storeSetId: id, definition: parseJsonInput(await readInputText(options.file)) }, {}));
  registerResultAction(addCliOutput(sets.command("update <store-set-id>").description("Replace a custom StoreSet definition; membership changes of an active set need --dry-run then --confirm")
    .requiredOption("--file <path|->", "definition JSON; - reads stdin").option("--dry-run").option("--confirm <digest>")), async (id, options) =>
    runWrite({ kind: "update", storeSetId: id, definition: parseJsonInput(await readInputText(options.file)) }, options, options.file));
  registerResultAction(addCliOutput(sets.command("remove <store-set-id>").description("Remove an inactive custom StoreSet; data is retained")), async id =>
    runWrite({ kind: "remove", storeSetId: id }, {}));
  registerResultAction(addCliOutput(sets.command("activate <store-set-id>").description("Activate a StoreSet: preview with --dry-run, then confirm with --confirm <digest>")
    .addHelpText("after", () => cliHelpNote("store-set-change"))
    .option("--var <name=value>", "activation parameter (string)", collect).option("--var-json <name=json>", "activation parameter (JSON)", collect)
    .option("--vars-file <path>", "JSON object of activation parameters").option("--replace <store-set-id>", "deactivate a conflicting StoreSet in the same switch", collect)

    .option("--dry-run").option("--confirm <digest>")), async (id, options) => {
    const file = options.varsFile ? parseJsonInput(await readInputText(options.varsFile)) : undefined;
    return runWrite({ kind: "activate", storeSetId: id, parameters: parseVars(options, file), replace: options.replace ?? [] }, options);
  });
  registerResultAction(addCliOutput(sets.command("deactivate <store-set-id>").description("Deactivate a StoreSet: preview with --dry-run, then confirm with --confirm <digest>")
    .addHelpText("after", () => cliHelpNote("store-set-change"))
    .option("--dry-run").option("--confirm <digest>")), async (id, options) => runWrite({ kind: "deactivate", storeSetId: id }, options));
  registerResultAction(addCliOutput(sets.command("migrate").description("Copy all records of one StoreSet to another with the same Stores; the source is kept and the active StoreSet does not change")
    .addHelpText("after", () => cliHelpNote("store-set-migrate"))
    .requiredOption("--from-store-set <store-set-id>", "StoreSet to copy from").requiredOption("--to-store-set <store-set-id>", "StoreSet to copy to")
    .option("--var <name=value>", "parameter (string) of the StoreSet that is not active", collect).option("--var-json <name=json>", "parameter (JSON) of the StoreSet that is not active", collect)
    .option("--vars-file <path>", "JSON object of those parameters")), async options => {
    const file = options.varsFile ? parseJsonInput(await readInputText(options.varsFile)) : undefined, config = await readConfig(), root = config.scopeRoot;
    const result = await migrateStoreSet({}, root, { from: options.fromStoreSet, to: options.toStoreSet, parameters: parseVars(options, file) },
      createActivationDeps({ paths: { root } as never, memoryRoot: config.memoryRoot }));
    return commandFacts(() => storeSetMigrateResult.parse(result));
  });
}
