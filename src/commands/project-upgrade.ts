import type { StoreBindingsBlocked } from "../compat/context-control-store-set/index.js";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { assertProjectName, projectConfigSchema } from "../project/model.js";
import { resolveProjectContext } from "../project/resolver.js";
import { validateMemoryRoot } from "../validation.js";
import { readBundledSystemMemories, readReservedMemoryManifest, bundledReservedMemoryRoot, reservedSystemMemoryRemovalTombstones } from "../reserved/store.js";
import { assertSystemUpgradeWorkspace, createSystemUpgradeMemoryChange, validateSystemUpgradeRetry, publishSystemUpgradeMemoryChange, readMemoryChange, type SystemUpgradeMemoryTarget } from "../memory/changeset.js";
import { upgradeProjectModelRegistrations, withModelRegistrationMaintenance } from "../project/model-registration.js";
import { readSystemMemoryUpgradeTargets, prepareEmbeddedSystemMemoryRepair, applyEmbeddedSystemMemoryRepair } from "./project.js";
import { errorCode } from "./cli-errors.js";
import { z } from "zod";
import { savedResult, cliCommand, commandFacts } from "./output.js";
import { cliCommandSchema, nextAction } from "../prompts/cli-output.js";

const require = createRequire(import.meta.url);
const version: string = (require("../../package.json") as { version: string }).version;
const phase = z.enum(["upgraded", "unchanged", "failed", "not_run"]);
const count = z.number().int().nonnegative();
const upgradeResult = z.object({
  project: z.string().optional(),
  storeType: z.enum(["managed", "embedded"]).optional(),
  cliVersion: z.string(),
  overall: phase,
  models: z.object({
    status: phase, created: count.optional(), updated: count.optional(), retained: count.optional(),
    system: z.object({ status: z.enum(["installed", "upgraded", "unchanged"]), created: count, updated: count, retained: count }).strict().optional(),
    contextControl: z.object({ status: z.enum(["upgraded", "unchanged"]), records: count }).strict().optional(),
    conflicts: z.array(z.object({ model: z.string(), file: z.string(), storeIds: z.array(z.string()).optional() }).strict()).optional(),
    steps: z.array(cliCommandSchema).optional()
  }).strict(),
  storeBindings: z.object({ status: phase, case: z.enum(["legacy-default", "zero-binding"]).optional(),
    blocked: z.object({ missing: z.array(z.string()).optional(), modelMismatch: z.array(z.string()).optional(), locationNotDefault: z.array(z.string()).optional(), otherFactory: z.array(z.string()).optional() }).strict().optional(),
    recovery: z.enum(["fix_configuration_then_retry", "move_records_then_retry", "unsupported_backend"]).optional() }).strict(),
  archiveStores: z.object({ status: z.literal("inactive"), steps: z.array(cliCommandSchema) }).strict().optional(),
  memory: z.object({
    status: phase, created: count.optional(), updated: count.optional(), deleted: count.optional(),
    changeSet: z.object({
      id: z.string(), status: z.string(), intent: z.literal("system_upgrade"), view: z.string(),
      validation: z.enum(["not_run", "passed"]), checkpointDigest: z.string().optional()
    }).strict().optional(),
    integrationStatus: z.literal("pending").optional(),
    branch: z.string().optional(), worktree: z.string().optional(), revision: z.string().optional()
  }).strict(),
  validation: z.enum(["not_run", "passed", "failed"]),
  failure: z.object({ stage: z.string(), code: z.string() }).strict().optional(),
  nextAction
}).strict();

/** One selected Project, two separately recoverable resource upgrades. */
export async function projectUpgradeCommand(name?: string, options: { output?: "text" | "json"; change?: string } = {}) {
  const previous = process.env.MEMSPHERE_PROJECT;
  const result: z.input<typeof upgradeResult> = {
    cliVersion: version, overall: "failed", models: { status: "not_run" }, storeBindings: { status: "not_run" }, memory: { status: "not_run" }, validation: "not_run"
  };
  let stage = "target";
  let projectRoot: string | undefined;
  try {
    if (name !== undefined) process.env.MEMSPHERE_PROJECT = assertProjectName(name.trim());
    let context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    result.project = context.primary.name;
    projectRoot = context.primary.paths.root;
    result.storeType = context.primary.config.store.type;
    stage = "preflight";
    await assertSystemUpgradeWorkspace(context, options.change);
    const bundled = await readBundledSystemMemories(bundledReservedMemoryRoot());
    const catalog = await Promise.all(bundled.map(async item => ({ reference: item.reference, path: item.path, content: await readFile(item.sourcePath, "utf8") })));
    const removals = reservedSystemMemoryRemovalTombstones(await readReservedMemoryManifest(bundledReservedMemoryRoot()));
    const sourceDigest = createHash("sha256").update(JSON.stringify({ catalog, removals })).digest("hex");
    let plan: { targets: SystemUpgradeMemoryTarget[]; created: number; updated: number; deleted: number };
    if (options.change) {
      const change = await readMemoryChange({ project: context.primary.name, home: context.home, changeId: options.change });
      if (!change.system_upgrade) throw new Error("Expected a dedicated system upgrade ChangeSet");
      const targets: SystemUpgradeMemoryTarget[] = change.system_upgrade.targets.map(target => {
        if (target.operation === "delete") {
          if (!removals.some(item => item.path === target.path && item.matches.some(match =>
            match.reference === target.reference && match.sha256 === target.approvedContentDigest))) {
            throw new Error(`Upgrade removal target is no longer bundled: ${target.reference}`);
          }
          return { reference: target.reference, path: target.path, operation: "delete", approvedContentDigest: target.approvedContentDigest };
        }
        const source = catalog.find(item => item.reference === target.reference);
        if (!source) throw new Error(`Upgrade target is no longer bundled: ${target.reference}`);
        return { reference: target.reference, path: target.path, operation: target.operation, content: source.content };
      });
      await validateSystemUpgradeRetry({ context, changeId: options.change, targets, sourceDigest });
      plan = { targets, created: targets.filter(t => t.operation === "create").length, updated: targets.filter(t => t.operation === "update").length, deleted: targets.filter(t => t.operation === "delete").length };
    } else plan = await readSystemMemoryUpgradeTargets(context.primary.name);
    stage = "models";
    // Known earlier context_control releases are converted while their models are still Project models.
    const { upgradeContextControlOutputs } = await import("../project/context-control-upgrade.js");
    const outputs = await upgradeContextControlOutputs(context.primary.paths.root);
    if (outputs) result.models.contextControl = { status: outputs.changed ? "upgraded" : "unchanged", records: outputs.records };
    // Pre-StoreSet context_control entries become the default StoreSet before system models are installed, so a model
    // conflict is always released through StoreSets (config only, no records). Zero-binding Projects convert after the install.
    const { hasLegacyContextControlEntries, upgradeStoreBindings } = await import("../compat/context-control-store-set/index.js");
    let converted: Awaited<ReturnType<typeof upgradeStoreBindings>> | undefined;
    if (hasLegacyContextControlEntries(projectConfigSchema.parse(JSON.parse(await readFile(context.primary.paths.configPath, "utf8"))))) {
      stage = "storeBindings";
      // A context_control model changed in this Project is not current: the system model install below names it as a conflict.
      try {
        converted = await upgradeStoreBindings(context.primary.paths.root);
        result.storeBindings = { status: converted.status, ...(converted.case ? { case: converted.case } : {}) };
      }
      catch (error) { if ((error as { code?: string }).code !== "CONTEXT_RECORDS_UPGRADE_REQUIRED") throw error; }
      stage = "models";
    }
    const models = await withModelRegistrationMaintenance(context.primary.paths.root, async () => {
      const config = projectConfigSchema.parse(JSON.parse(await readFile(context.primary.paths.configPath, "utf8")));
      return upgradeProjectModelRegistrations({}, { root: context.primary.paths.root, memoryRoot: context.primary.memoryRoot, modelsDirectory: config.modelsDirectory, modelRegistration: config.modelRegistration }, { config: { path: context.primary.paths.configPath, value: config } });
    });
    result.models = { status: models.changed || result.models.contextControl?.status === "upgraded" ? "upgraded" : "unchanged",
      created: models.created, updated: models.updated, retained: models.retained, system: models.system, contextControl: result.models.contextControl };
    // Models are ready; convert a zero-binding Project to the default StoreSet (config only, no records).
    stage = "storeBindings";
    converted ??= await upgradeStoreBindings(context.primary.paths.root);
    result.storeBindings = { status: converted.status, ...(converted.case ? { case: converted.case } : {}) };
    // Settings writes invalidate the prior config; resolve again before publication.
    context = await resolveProjectContext({ project: context.primary.name });
    stage = "memory";
    result.memory = { status: "not_run", created: plan.created, updated: plan.updated, deleted: plan.deleted };
    if (plan.targets.length) {
      let changeId = options.change;
      if (!changeId) {
        if (context.primary.config.store.type === "embedded") {
          const prepared = await prepareEmbeddedSystemMemoryRepair(context.primary.name);
          if (!prepared) throw new Error("System Memory plan changed before applying; retry from a clean worktree");
          await applyEmbeddedSystemMemoryRepair(prepared, { afterApply: async () => {
            const recorded = await createSystemUpgradeMemoryChange({ context, targets: plan.targets, sourceDigest });
            changeId = recorded.change.id;
          } });
        } else {
          const prepared = await createSystemUpgradeMemoryChange({ context, targets: plan.targets, sourceDigest });
          changeId = prepared.change.id;
        }
      }
      if (!changeId) throw new Error("System upgrade did not persist its dedicated ChangeSet");
      result.memory.changeSet = { id: changeId, status: "active", intent: "system_upgrade", view: `/projects/${encodeURIComponent(context.primary.name)}/changes/${encodeURIComponent(changeId)}`, validation: "not_run" };
      let validated = await validateSystemUpgradeRetry({ context, changeId, targets: plan.targets, sourceDigest });
      if (!validated.checkpoint?.valid) throw new Error("System Memory upgrade validation failed");
      if (context.primary.config.store.type === "managed") validated = await publishSystemUpgradeMemoryChange(changeId, { context, message: "Upgrade Memsphere system Memory" });
      result.memory.changeSet = { ...result.memory.changeSet, status: validated.status, validation: "passed", checkpointDigest: validated.checkpoint?.digest };
      result.memory.status = "upgraded";
      if (context.primary.config.store.type === "embedded") {
        result.memory.integrationStatus = "pending";
        result.memory.branch = validated.system_upgrade?.branch;
        result.memory.worktree = context.workspace.path;
        result.nextAction = { kind: "human_confirmation", resume: cliCommand([
          "--project", context.primary.name, "memory", "change", "show", changeId,
          "--checkpoint", validated.checkpoint!.digest
        ]) };
      } else result.memory.revision = validated.published_revision ?? undefined;
    } else result.memory.status = "unchanged";
    stage = "validation";
    context = await resolveProjectContext({ project: context.primary.name });
    const validation = await validateMemoryRoot(context.primary.memoryRoot);
    if (validation.issues.length) throw new Error(`System Memory validation failed: ${validation.issues[0]!.message}`);
    if ((await readSystemMemoryUpgradeTargets(context.primary.name)).targets.length) throw new Error("System Memory does not match current bundled targets");
    result.validation = "passed";
    result.overall = [result.models.status, result.storeBindings.status, result.memory.status].includes("upgraded") ? "upgraded" : "unchanged";
    const archiveStores = await archiveStoreSteps(context.primary.paths.root, context.primary.name);
    if (archiveStores) result.archiveStores = archiveStores;
  } catch (error) {
    result.failure = { stage, code: errorCode(error) };
    if (result.memory.changeSet && result.project) result.nextAction = cliCommand([
      "--project", result.project, "project", "upgrade", result.project, "--change", result.memory.changeSet.id
    ]);
    if (stage === "models") {
      result.models.status = "failed";
      // Models in this Project that use system model IDs: list them with the Stores bound to them and the commands that resolve it.
      const conflicts = (error as { details?: { systemModelConflicts?: Array<{ model: string; file: string }> } }).details?.systemModelConflicts;
      if (conflicts && result.project && projectRoot) Object.assign(result.models, await conflictRecovery(projectRoot, result.project, conflicts));
    }
    if (stage === "storeBindings") {
      result.storeBindings.status = "failed";
      const blocked = (error as { details?: { blocked?: StoreBindingsBlocked } }).details?.blocked;
      if (blocked) result.storeBindings.blocked = blocked;
      // State what must happen before the retry: a configuration fix, or moving records into the default directories.
      if (blocked) result.storeBindings.recovery = blocked.otherFactory ? "unsupported_backend" : blocked.locationNotDefault ? "move_records_then_retry" : "fix_configuration_then_retry";
      if (result.project && !blocked?.otherFactory) result.nextAction = cliCommand(["--project", result.project, "project", "upgrade", result.project]);
    }
    if (stage === "memory" || stage === "validation") result.memory.status = "failed";
    if (stage === "validation") result.validation = "failed";
    process.exitCode = 1;
  } finally {
    if (previous === undefined) delete process.env.MEMSPHERE_PROJECT;
    else process.env.MEMSPHERE_PROJECT = previous;
  }
  return commandFacts(() => upgradeResult.parse(result), { saved: result.project && result.overall === "upgraded" ? savedResult(result.project, ["project", "show", result.project]) : undefined });
}

/** Archive Stores are the user's choice: a Project without any is told how to enable them, and nothing is changed. */
async function archiveStoreSteps(root: string, project: string) {
  const { archiveCoverage } = await import("../project/context-control.js");
  const { readBusinessProject } = await import("../project/business-stores.js");
  const { resolveEffectiveBindings } = await import("../project/store-sets/effective.js");
  if (archiveCoverage(resolveEffectiveBindings(await readBusinessProject(root))).state !== "none") return undefined;
  return { status: "inactive" as const, steps: [
    cliCommand(["--project", project, "data", "store-set", "activate", "context_control_archive-local", "--dry-run"]),
    cliCommand(["--project", project, "archive", "migrate"])
  ] };
}

/**
 * A Store bound to a model keeps it from being deleted, so the steps first release the StoreSets that provide such
 * Stores, delete each conflicting model, rerun the upgrade, then activate those StoreSets again with their parameters.
 * When a bound Store is not provided by a StoreSet, or the bindings cannot be read, only the conflicts are listed.
 */
async function conflictRecovery(root: string, project: string, conflicts: Array<{ model: string; file: string }>) {
  try {
    const { readBusinessProject } = await import("../project/business-stores.js");
    const { bindingsUsingModel } = await import("../project/store-sets/effective.js");
    const config = await readBusinessProject(root);
    const bound = conflicts.map(item => ({ ...item, bindings: bindingsUsingModel(config, item.model) }));
    const listed = bound.map(({ bindings, ...item }) => bindings.length ? { ...item, storeIds: bindings.map(binding => binding.id) } : item);
    const sources = bound.flatMap(item => item.bindings.map(binding => binding.source));
    if (sources.some(source => !source.startsWith("storeSet:"))) return { conflicts: listed };
    const storeSets = [...new Set(sources.map(source => source.slice("storeSet:".length)))];
    const run = (...args: string[]) => cliCommand(["--project", project, ...args]);
    const vars = (id: string) => Object.entries(config.activeStoreSets?.[id]?.vars ?? {}).flatMap(([name, value]) => ["--var-json", `${name}=${JSON.stringify(value)}`]);
    return {
      conflicts: listed,
      steps: [
        ...storeSets.map(id => run("data", "store-set", "deactivate", id, "--dry-run")),
        ...conflicts.map(item => run("model", "delete", item.model)),
        run("project", "upgrade", project),
        ...storeSets.map(id => run("data", "store-set", "activate", id, ...vars(id), "--dry-run"))
      ]
    };
  } catch { return { conflicts }; }
}
