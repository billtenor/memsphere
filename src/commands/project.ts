import { failure } from "../context_control/errors.js";
import { invalidInputField } from "./cli-errors.js";
import { withNewProjectDirectory, assertProjectPrepared } from "../project/preparation.js";
import { withMemoryWriteAccess } from "../memory/write-access.js";
import { createHash } from "node:crypto";
import { copyFile, cp, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { homePaths, resolveMemsphereHome } from "../home.js";
import { atomicWriteFile, atomicWriteJson } from "../persistence.js";
import { gitOutput, runGit } from "../git.js";
import { projectConfigSchema, projectManifestSchema, assertProjectName, type ProjectConfigFile } from "../project/model.js";
import { ensureMemoryDirectories, validateMemoryRoot } from "../validation.js";
import { projectPaths } from "../project/paths.js";
import { listRegisteredProjects, pathExists, readProjectRegistry, updateProjectRegistry } from "../project/registry.js";
import { resolveProjectContext, resolveRegisteredProject } from "../project/resolver.js";
import { resolveMainWorkspacePath, resolveWorkspaceIdentity } from "../project/workspace.js";
import {
  assertManagedProjectHealthy,
  deleteMemoriesByIdentity,
  editMemories,
  editMemoriesByIdentity,
  failMemoryChange,
  publishMemoryChange,
  validateMemoryChange
} from "../memory/changeset.js";
import {
  bundledReservedMemoryRoot,
  readBundledSystemMemories,
  readReservedMemoryManifest,
  reservedSystemMemoryRemovalTombstones,
  systemMemoryRemovalDigest,
  type BundledSystemMemoryDescriptor
} from "../reserved/store.js";
import { isMemoryKind, memoryKinds, memoryKindTags, type MemoryKind } from "../memory/kinds.js";
import { parseMemoryYaml } from "../memory/yaml.js";
import { listMemoryFiles } from "../memory/store.js";
import { assertWindowsPrerequisites } from "../windows-prerequisites.js";
import { compareStrings, parseListLimit, type PaginationOptions } from "../pagination.js";
import { z } from "zod";
import { standaloneCommand, savedResult, cliCommand, commandFacts, paginateCliItems } from "./output.js";
import { nextAction } from "../prompts/cli-output.js";

type BindOption = { bind?: boolean };
type OutputOption = { output?: "text" | "json" };

const projectStoreType = z.enum(["managed", "embedded"]);
const count = z.number().int().nonnegative();
const projectReceipt = z.object({
  project: z.string(),
  root: z.string(),
  storeType: projectStoreType,
  bound: z.boolean(),
  nextAction
}).strict();

const projectBindingReceipt = z.object({
  project: z.string(),
  relation: z.enum(["primary", "mounted", "unbound"]),
  nextAction
}).strict();

const projectListResult = z.object({
  items: z.array(z.object({
    name: z.string(), root: z.string(), missing: z.boolean(),
    relation: z.enum(["primary", "mounted", "unbound"])
  }).strict()),
  nextCursor: z.string().optional()
}).strict();

const projectHealthSchema = z.object({
  status: z.enum(["ok", "unhealthy"]),
  reason: z.enum(["memory_missing", "wrong_branch", "revision_mismatch", "dirty", "unavailable"]).optional()
}).strict();

const projectDetails = z.object({
  name: z.string(),
  root: z.string(),
  storeType: projectStoreType,
  canonicalMemoryRoot: z.string(),
  effectiveMemoryRoot: z.string().optional(),
  branch: z.string().optional(),
  revision: z.string().optional(),
  health: projectHealthSchema
}).strict();

const projectRepairResult = z.object({
  project: z.string(), storeType: projectStoreType, created: count, updated: count, deleted: count,
  revision: z.string().optional(), worktree: z.string().optional(), nextAction
}).strict();

const projectModelsResult = z.object({
  project: z.string(), created: count, retained: count, diagnosticCount: count,
  system: z.object({ status: z.enum(["installed", "unchanged"]), created: count, retained: count }).strict()
}).strict();

function emitProjectReceipt(operation: "create" | "clone" | "register", project: string, root: string,
  storeType: "managed" | "embedded", bound = false) {
  const inspect = cliCommand(["project", "show", project]);
  return commandFacts(() => projectReceipt.parse({
    project, root, storeType, bound, nextAction: inspect
  }), { saved: { id: project, inspect } });
}

export const projectCreateCommand = standaloneCommand("project create", projectCreateFacts);

export async function projectCreateFacts(
  nameInput: string,
  options: BindOption & { embedded?: string } = {}
) {
  const name = assertProjectName(nameInput);
  const home = resolveMemsphereHome();
  const root = resolve(homePaths(home).projectsRoot, name);
  await preflightNewProject({ home, name, root, bind: options.bind });
  await withNewProjectDirectory(home, name, root, async () => {
    const config = options.embedded
      ? await createEmbeddedProject(root, options.embedded)
      : await createManagedProject(root);
    const { initializeProjectModelRegistrations } = await import("../project/model-registration.js");
    const models = await initializeProjectModelRegistrations({}, { root });
    config.modelRegistration = models.config;
    await writeProjectMetadata(root, name, config);
    // New Projects start migrated with the default local StoreSet providing context_control.
    const { activateDefaultContextControl } = await import("../project/store-sets/bootstrap.js");
    await activateDefaultContextControl(root, { writer: "project-create" });
    if (options.embedded) await bootstrapEmbeddedSystemMemory(name);
    else await bootstrapManagedSystemMemory(name);
    await registerCreatedProject(home, name, root, options.bind);
  });
  return emitProjectReceipt("create", name, root, options.embedded ? "embedded" : "managed", options.bind);
}

async function bootstrapManagedSystemMemory(projectName: string): Promise<void> {
  const result = await runManagedSystemMemoryRepair(projectName, "Bootstrap Memsphere system Memory");
  if (result.created === 0) throw new Error("new Managed Project unexpectedly has no System Memory to bootstrap");
}

async function bootstrapEmbeddedSystemMemory(projectName: string): Promise<void> {
  await withSelectedProject(projectName, async () => {
    const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    await runSelectedEmbeddedSystemMemoryRepair(context);
  });
}

export type SystemMemoryChangePreparation = {
  project: string;
  change: Awaited<ReturnType<typeof editMemories>>["change"];
  candidateRoot: string;
  created: number;
  updated: number;
  deleted: number;
};

type SystemMemoryReconcilePlan = {
  project: string;
  sourceRoot: string;
  currentDescriptors: SystemMemoryStoreDescriptor[];
  creates: BundledSystemMemoryDescriptor[];
  updates: SystemMemoryUpdateDescriptor[];
  deletes: Array<SystemMemoryStoreDescriptor & { approvedContentDigest?: string }>;
};

type SystemMemoryStoreDescriptor = {
  id: string;
  kind: MemoryKind;
  names: string[];
  baseDigest: string;
};

type SystemMemoryUpdateDescriptor = BundledSystemMemoryDescriptor & {
  targetPath: string;
  baseDigest: string;
};

type SystemMemoryRepairResult = {
  project: string;
  storeType: "managed" | "embedded";
  created: number;
  updated: number;
  deleted: number;
  revision?: string;
  worktree?: string;
};

type EmbeddedRepairTarget = {
  operation: "create" | "update" | "delete";
  reference: string;
  path: string;
  sourcePath?: string;
  approvedContentDigest?: string;
  snapshot: EmbeddedFileSnapshot;
};

type EmbeddedFileSnapshot =
  | { exists: false }
  | { exists: true; content: Buffer; digest: string; mode: number };

export type EmbeddedSystemMemoryRepairPreparation = {
  project: string;
  memoryRoot: string;
  workspaceRoot: string;
  memoryPath: string;
  stagingRoot: string;
  targets: EmbeddedRepairTarget[];
  created: number;
  updated: number;
  deleted: number;
};

/** Build a controlled ChangeSet that reconciles a Managed Project with this package's System Memory. */
export async function prepareManagedSystemMemoryChange(projectName?: string): Promise<SystemMemoryChangePreparation | undefined> {
  return withSelectedProject(projectName, prepareSelectedManagedSystemMemoryChange);
}

async function prepareSelectedManagedSystemMemoryChange(): Promise<SystemMemoryChangePreparation | undefined> {
  const plan = await buildSelectedSystemMemoryReconcilePlan();
  if (plan.creates.length === 0 && plan.updates.length === 0 && plan.deletes.length === 0) return undefined;
  let result: Awaited<ReturnType<typeof editMemories>> | undefined;
  try {
    const installs = [...plan.creates, ...plan.updates];
    if (installs.length > 0) {
      result = await editMemoriesByIdentity({
        targets: [
          ...plan.creates.map((memory) => ({
            reference: memory.reference,
            path: memory.path,
            operation: "create" as const
          })),
          ...plan.updates.map((memory) => ({
            reference: memory.reference,
            path: memory.targetPath,
            operation: "update" as const,
            baseDigest: memory.baseDigest
          }))
        ],
        onChangeCreated: (created) => { result = created; }
      });
      for (const memory of installs) {
        const target = result.change.targets.find((candidate) => candidate.reference === memory.reference);
        if (!target) throw new Error(`System Memory ChangeSet target is missing: ${memory.reference}`);
        await cp(memory.sourcePath, join(result.candidateRoot, target.path));
      }
    }
    if (plan.deletes.length > 0) {
      result = await deleteMemoriesByIdentity({
        targets: plan.deletes.map((descriptor) => ({
          reference: memoryReference(descriptor),
          path: descriptor.id,
          baseDigest: descriptor.baseDigest,
          approvedContentDigest: descriptor.approvedContentDigest
        })),
        changeId: result?.change.id,
        onChangeCreated: (created) => { result = created; }
      });
    }
    if (!result) throw new Error("System Memory reconciliation produced no ChangeSet");
    return {
      project: plan.project,
      change: result.change,
      candidateRoot: result.candidateRoot,
      created: plan.creates.length,
      updated: plan.updates.length,
      deleted: plan.deletes.length
    };
  } catch (error) {
    if (result) await failSystemMemoryChange(result, "prepare", error);
    throw error;
  }
}

async function buildSelectedSystemMemoryReconcilePlan(): Promise<SystemMemoryReconcilePlan> {
  const context = await resolveProjectContext({
    project: process.env.MEMSPHERE_PROJECT,
    memoryScope: "canonical"
  });
  if (context.primary.config.store.type !== "managed") {
    throw new Error(`Project "${context.primary.name}" uses Embedded Memory; System Memory repair requires a Managed Project`);
  }
  await assertManagedProjectHealthy(context.primary);
  const sourceRoot = bundledReservedMemoryRoot();
  const currentDescriptors = await listPublishedMemoryIdentities(
    context.primary.memoryRoot,
    context.primary.config.store.published_revision
  );
  return buildSystemMemoryReconcilePlan({
    project: context.primary.name,
    sourceRoot,
    memoryRoot: context.primary.memoryRoot,
    currentDescriptors
  });
}

async function buildSystemMemoryReconcilePlan(input: {
  project: string;
  sourceRoot: string;
  memoryRoot: string;
  currentDescriptors: SystemMemoryStoreDescriptor[];
}): Promise<SystemMemoryReconcilePlan> {
  const [memories, manifest] = await Promise.all([
    readBundledSystemMemories(input.sourceRoot),
    readReservedMemoryManifest(input.sourceRoot)
  ]);
  const currentDescriptors = input.currentDescriptors;
  const currentByReference = new Map(currentDescriptors.map((descriptor) => [memoryReference(descriptor), descriptor]));
  const currentByPath = new Map(currentDescriptors.map((descriptor) => [descriptor.id, descriptor]));
  const installReferences = new Set(memories.map((memory) => memory.reference));
  const creates: BundledSystemMemoryDescriptor[] = [];
  const updates: SystemMemoryUpdateDescriptor[] = [];
  for (const memory of memories) {
    const current = currentByReference.get(memory.reference);
    if (!current) {
      const occupant = currentByPath.get(memory.path);
      if (occupant) {
        throw failure("CONFLICT", 
          `System Memory install path conflict at ${memory.path}: expected ${memory.reference}, found ${memoryReference(occupant)}`
        );
      }
      creates.push(memory);
      continue;
    }
    const [bundledSource, currentSource] = await Promise.all([
      readFile(memory.sourcePath),
      readFile(join(input.memoryRoot, current.id))
    ]);
    if (!bundledSource.equals(currentSource)) {
      updates.push({ ...memory, targetPath: current.id, baseDigest: current.baseDigest });
    }
  }
  const deletes: Array<SystemMemoryStoreDescriptor & { approvedContentDigest?: string }> = [];
  for (const tombstone of reservedSystemMemoryRemovalTombstones(manifest)) {
    const current = currentByPath.get(tombstone.path);
    if (!current) continue;
    const reference = memoryReference(current);
    const digest = systemMemoryRemovalDigest(await readFile(join(input.memoryRoot, current.id)));
    const match = tombstone.matches.find(item => item.reference === reference && (!item.sha256 || item.sha256 === digest));
    if (!match) {
      throw Object.assign(new Error(
        `System Memory removal identity or content conflict at ${tombstone.path}: found ${reference}`
      ), { code: "MEMORY_REPAIR_CONFLICT" });
    }
    if (!installReferences.has(reference)) deletes.push({ ...current, approvedContentDigest: match.sha256 });
  }
  return {
    project: input.project,
    sourceRoot: input.sourceRoot,
    currentDescriptors,
    creates,
    updates,
    deletes
  };
}

export async function prepareEmbeddedSystemMemoryRepair(
  projectName?: string
): Promise<EmbeddedSystemMemoryRepairPreparation | undefined> {
  return withSelectedProject(projectName, async () => {
    const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    return prepareSelectedEmbeddedSystemMemoryRepair(context);
  });
}

async function prepareSelectedEmbeddedSystemMemoryRepair(
  context: Awaited<ReturnType<typeof resolveProjectContext>>
): Promise<EmbeddedSystemMemoryRepairPreparation | undefined> {
  if (context.primary.config.store.type !== "embedded") {
    throw new Error(`Project "${context.primary.name}" uses Managed Memory; Embedded System Memory repair requires an Embedded Project`);
  }
  if (context.workspace.kind !== "git") throw new Error("Embedded System Memory repair must run inside a Git worktree");
  const sourceRoot = bundledReservedMemoryRoot();
  const plan = await buildSystemMemoryReconcilePlan({
    project: context.primary.name,
    sourceRoot,
    memoryRoot: context.primary.memoryRoot,
    currentDescriptors: await listWorkingMemoryIdentities(context.primary.memoryRoot)
  });
  if (plan.creates.length === 0 && plan.updates.length === 0 && plan.deletes.length === 0) return undefined;

  const targetInputs = [
    ...plan.creates.map((memory) => ({
      operation: "create" as const,
      reference: memory.reference,
      path: memory.path,
      sourcePath: memory.sourcePath
    })),
    ...plan.updates.map((memory) => {
      const current = findPlanDescriptor(plan, memory.reference);
      return {
        operation: "update" as const,
        reference: memory.reference,
        path: current.id,
        sourcePath: memory.sourcePath
      };
    }),
    ...plan.deletes.map((memory) => ({
      operation: "delete" as const,
      reference: memoryReference(memory),
      path: memory.id,
      approvedContentDigest: memory.approvedContentDigest
    }))
  ];
  await assertEmbeddedRepairTargetsClean(
    context.workspace.path,
    context.primary.config.store.memory_path,
    targetInputs.map((target) => target.path)
  );
  const targets: EmbeddedRepairTarget[] = [];
  for (const target of targetInputs) {
    assertSystemMemoryPath(target.path);
    const snapshot = await snapshotEmbeddedFile(context.primary.memoryRoot, target.path);
    if (target.operation === "create" && snapshot.exists) {
      throw new Error(`Embedded System Memory create conflict: ${target.reference}`);
    }
    if (target.operation !== "create" && !snapshot.exists) {
      throw new Error(`Embedded System Memory changed or was deleted during repair: ${target.reference}`);
    }
    if (target.operation === "delete" && target.approvedContentDigest && snapshot.exists
      && systemMemoryRemovalDigest(snapshot.content) !== target.approvedContentDigest) {
      throw Object.assign(new Error(`Embedded System Memory removal content conflict: ${target.reference}`),
        { code: "MEMORY_REPAIR_CONFLICT" });
    }
    targets.push({ ...target, snapshot });
  }

  const stagingRoot = await mkdtemp(join(tmpdir(), "memsphere-embedded-system-repair-"));
  try {
    await copyMemoryKinds(context.primary.memoryRoot, stagingRoot);
    await applyEmbeddedRepairTargets(stagingRoot, targets);
    const validation = await validateMemoryRoot(stagingRoot);
    if (validation.issues.length > 0) {
      const issue = validation.issues[0]!;
      const issuePath = relative(stagingRoot, issue.path).replaceAll("\\", "/") || issue.path;
      throw new Error(`Embedded System Memory repair validation failed: ${issuePath}: ${issue.message}`);
    }
    return {
      project: context.primary.name,
      memoryRoot: context.primary.memoryRoot,
      workspaceRoot: context.workspace.path,
      memoryPath: context.primary.config.store.memory_path,
      stagingRoot,
      targets,
      created: plan.creates.length,
      updated: plan.updates.length,
      deleted: plan.deletes.length
    };
  } catch (error) {
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

function findPlanDescriptor(
  plan: SystemMemoryReconcilePlan,
  reference: string
): SystemMemoryStoreDescriptor {
  const current = plan.currentDescriptors.find((descriptor) => memoryReference(descriptor) === reference);
  if (!current) throw new Error(`System Memory update target is missing: ${reference}`);
  return current;
}

export async function applyEmbeddedSystemMemoryRepair(
  prepared: EmbeddedSystemMemoryRepairPreparation,
  options: { afterApply?: () => Promise<void> } = {}
): Promise<SystemMemoryRepairResult> {
  try {
    return await withSelectedProject(prepared.project, async () => {
      const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
      return withEmbeddedRepairClaim(context.primary.memoryRoot, () => applySelectedEmbeddedSystemMemoryRepair(context, prepared, options));
    });
  } catch (error) {
    await rm(prepared.stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

async function applySelectedEmbeddedSystemMemoryRepair(
  context: Awaited<ReturnType<typeof resolveProjectContext>>,
  prepared: EmbeddedSystemMemoryRepairPreparation,
  options: { afterApply?: () => Promise<void> } = {}
): Promise<SystemMemoryRepairResult> {
  try {
    if (context.primary.config.store.type !== "embedded") {
      throw new Error(`Project "${context.primary.name}" no longer uses Embedded Memory`);
    }
    if (
      context.primary.name !== prepared.project
      || context.primary.memoryRoot !== prepared.memoryRoot
      || context.workspace.path !== prepared.workspaceRoot
      || context.primary.config.store.memory_path !== prepared.memoryPath
    ) {
      throw new Error("Embedded System Memory repair context changed after preparation; retry the command");
    }
    await assertEmbeddedRepairSnapshotsCurrent(prepared);
    const applied: Array<{ target: EmbeddedRepairTarget; written: EmbeddedFileSnapshot }> = [];
    try {
      for (const target of prepared.targets) {
        if (!sameEmbeddedSnapshot(await snapshotEmbeddedFile(prepared.memoryRoot, target.path), target.snapshot))
          throw new Error(`Embedded System Memory target changed during repair: ${target.reference}`);
        const written: EmbeddedFileSnapshot = target.operation === "delete" ? { exists: false }
          : await snapshotEmbeddedFile(prepared.stagingRoot, target.path);
        await applyEmbeddedRepairTarget(prepared.memoryRoot, prepared.stagingRoot, target);
        applied.push({ target, written });
      }
      const validation = await validateMemoryRoot(prepared.memoryRoot);
      if (validation.issues.length > 0) {
        const issue = validation.issues[0]!;
        throw new Error(`Embedded System Memory repair post-write validation failed: ${issue.path}: ${issue.message}`);
      }
      // Record persistence belongs to the same rollback boundary as the file writes.
      // A failure must leave either an auditable upgrade record or the original tree.
      await options.afterApply?.();
    } catch (error) {
      const rollbackErrors: unknown[] = [];
      for (const { target, written } of applied.reverse()) {
        await restoreEmbeddedRepairTarget(prepared.memoryRoot, target, written)
          .catch((rollbackError) => rollbackErrors.push(rollbackError));
      }
      if (rollbackErrors.length > 0) {
        throw new AggregateError([error, ...rollbackErrors], "Embedded System Memory repair failed and rollback was incomplete");
      }
      throw error;
    }
    return {
      project: prepared.project,
      storeType: "embedded",
      created: prepared.created,
      updated: prepared.updated,
      deleted: prepared.deleted,
      worktree: prepared.workspaceRoot
    };
  } finally {
    await rm(prepared.stagingRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runEmbeddedSystemMemoryRepair(projectName?: string): Promise<SystemMemoryRepairResult> {
  return withSelectedProject(projectName, async () => {
    const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    return runSelectedEmbeddedSystemMemoryRepair(context);
  });
}

async function runSelectedEmbeddedSystemMemoryRepair(
  context: Awaited<ReturnType<typeof resolveProjectContext>>
): Promise<SystemMemoryRepairResult> {
  const prepared = await prepareSelectedEmbeddedSystemMemoryRepair(context);
  if (prepared) return withEmbeddedRepairClaim(context.primary.memoryRoot, () => applySelectedEmbeddedSystemMemoryRepair(context, prepared));
  if (context.primary.config.store.type !== "embedded") {
    throw new Error(`Project "${context.primary.name}" uses Managed Memory; Embedded System Memory repair requires an Embedded Project`);
  }
  const validation = await validateMemoryRoot(context.primary.memoryRoot);
  if (validation.issues.length > 0) {
    const issue = validation.issues[0]!;
    throw new Error(`Embedded System Memory repair validation failed: ${issue.path}: ${issue.message}`);
  }
  return {
    project: context.primary.name,
    storeType: "embedded",
    created: 0,
    updated: 0,
    deleted: 0,
    worktree: context.workspace.path
  };
}

export const projectRepairCommand = standaloneCommand("project repair", projectRepairFacts);

export async function projectRepairFacts(nameInput?: string) {
  const result = await withSelectedProject(nameInput, async () => {
    const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    return context.primary.config.store.type === "managed"
      ? runManagedSystemMemoryRepair(context.primary.name, "Repair Memsphere system Memory")
      : runEmbeddedSystemMemoryRepair(context.primary.name);
  });
  return commandFacts(() => projectRepairResult.parse({
    project: result.project, storeType: result.storeType,
    created: result.created, updated: result.updated, deleted: result.deleted,
    revision: result.revision, worktree: result.worktree,
    nextAction: result.worktree ? cliCommand(["--project", result.project, "memory", "change", "validate"]) : undefined
  }), { saved: savedResult(result.project, ["project", "show", result.project]) });
}

async function runManagedSystemMemoryRepair(
  projectName: string | undefined,
  message: string
): Promise<SystemMemoryRepairResult> {
  return withSelectedProject(projectName, async () => {
    const context = await resolveProjectContext({
      project: process.env.MEMSPHERE_PROJECT,
      memoryScope: "canonical"
    });
    if (context.primary.config.store.type !== "managed") {
      throw new Error(`Project "${context.primary.name}" uses Embedded Memory; System Memory repair requires a Managed Project`);
    }
    const prepared = await prepareSelectedManagedSystemMemoryChange();
    if (!prepared) {
      return {
        project: context.primary.name,
        storeType: "managed",
        created: 0,
        updated: 0,
        deleted: 0,
        revision: context.primary.config.store.published_revision
      };
    }
    let stage: "validate" | "publish" = "validate";
    try {
      const validation = await validateMemoryChange(prepared.change.id);
      if (validation.issues.length > 0) {
        throw new Error(
          `System Memory repair validation failed: ${validation.issues[0]?.path}: ${validation.issues[0]?.message}`
        );
      }
      stage = "publish";
      const published = await publishMemoryChange(prepared.change.id, message);
      await rm(resolve(prepared.candidateRoot, ".."), { recursive: true, force: true }).catch(() => undefined);
      return {
        project: prepared.project,
        storeType: "managed",
        created: prepared.created,
        updated: prepared.updated,
        deleted: prepared.deleted,
        revision: published.published_revision ?? context.primary.config.store.published_revision
      };
    } catch (error) {
      return await failSystemMemoryChange(prepared, stage, error);
    }
  });
}

async function failSystemMemoryChange(
  prepared: Pick<SystemMemoryChangePreparation, "change" | "candidateRoot">,
  stage: "prepare" | "validate" | "publish",
  error: unknown
): Promise<never> {
  const followupErrors: unknown[] = [];
  await failMemoryChange(prepared.change.id, stage, error).catch((failureError) => followupErrors.push(failureError));
  await rm(resolve(prepared.candidateRoot, ".."), { recursive: true, force: true })
    .catch((cleanupError) => followupErrors.push(cleanupError));
  if (followupErrors.length > 0) {
    throw new AggregateError([error, ...followupErrors], "System Memory repair failed and diagnostics or cleanup were incomplete");
  }
  throw error;
}

async function withSelectedProject<T>(projectName: string | undefined, operation: () => Promise<T>): Promise<T> {
  const selectedProject = projectName?.trim();
  if (selectedProject) assertProjectName(selectedProject);
  const previous = process.env.MEMSPHERE_PROJECT;
  try {
    if (selectedProject) process.env.MEMSPHERE_PROJECT = selectedProject;
    return await operation();
  } finally {
    if (previous === undefined) delete process.env.MEMSPHERE_PROJECT;
    else process.env.MEMSPHERE_PROJECT = previous;
  }
}

async function listPublishedMemoryIdentities(
  memoryRoot: string,
  revision: string
): Promise<SystemMemoryStoreDescriptor[]> {
  const output = await gitOutput(["ls-tree", "-r", "--name-only", revision], memoryRoot);
  const descriptors: SystemMemoryStoreDescriptor[] = [];
  for (const id of output.split("\n").filter(Boolean)) {
    if (!id.endsWith(".yaml") && !id.endsWith(".yml")) continue;
    const kind = id.split("/", 1)[0];
    if (!isMemoryKind(kind)) continue;
    const source = await gitOutput(["show", `${revision}:${id}`], memoryRoot);
    const parsed = parseMemoryYaml(`${source}\n`);
    if (!parsed || typeof parsed !== "object") throw new Error(`invalid historical Memory document: ${id}`);
    const record = parsed as Record<string, unknown>;
    if (record.tag !== memoryKindTags[kind]) {
      throw new Error(`${id} uses ${String(record.tag)} but expected ${memoryKindTags[kind]}`);
    }
    const rawNames = record.names ?? record.name;
    const names = typeof rawNames === "string"
      ? [rawNames]
      : Array.isArray(rawNames) && rawNames.every((name) => typeof name === "string")
        ? rawNames as string[]
        : [];
    if (!names[0]?.trim()) throw new Error(`historical Memory has no canonical name: ${id}`);
    const baseDigest = await gitOutput(["rev-parse", `${revision}:${id}`], memoryRoot);
    descriptors.push({ id, kind, names, baseDigest });
  }
  return descriptors;
}

async function listWorkingMemoryIdentities(memoryRoot: string): Promise<SystemMemoryStoreDescriptor[]> {
  const descriptors: SystemMemoryStoreDescriptor[] = [];
  for (const kind of memoryKinds) {
    for (const filePath of await listMemoryFiles(memoryRoot, kind)) {
      const id = relative(memoryRoot, filePath).replaceAll("\\", "/");
      assertSystemMemoryPath(id);
      const source = await readFile(filePath);
      const parsed = parseMemoryYaml(source.toString("utf8"));
      if (!parsed || typeof parsed !== "object") throw new Error(`invalid Embedded Memory document: ${id}`);
      const record = parsed as Record<string, unknown>;
      if (record.tag !== memoryKindTags[kind]) {
        throw new Error(`${id} uses ${String(record.tag)} but expected ${memoryKindTags[kind]}`);
      }
      const rawNames = record.names ?? record.name;
      const names = typeof rawNames === "string"
        ? [rawNames]
        : Array.isArray(rawNames) && rawNames.every((name) => typeof name === "string")
          ? rawNames as string[]
          : [];
      if (!names[0]?.trim()) throw new Error(`Embedded Memory has no canonical name: ${id}`);
      descriptors.push({ id, kind, names, baseDigest: digestBuffer(source) });
    }
  }
  return descriptors;
}

async function assertEmbeddedRepairTargetsClean(
  workspaceRoot: string,
  memoryPath: string,
  targetPaths: string[]
): Promise<void> {
  const repositoryPaths = [...new Set(targetPaths.map((path) => embeddedRepositoryPath(memoryPath, path)))];
  if (repositoryPaths.length === 0) return;
  const status = await gitOutput(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--", ...repositoryPaths.map(gitLiteralPathspec)],
    workspaceRoot
  );
  if (status) {
    throw failure("CONFLICT", `Embedded System Memory repair target has uncommitted changes: ${repositoryPaths.join(", ")}`);
  }
}

function gitLiteralPathspec(path: string): string {
  return `:(literal)${path}`;
}

function embeddedRepositoryPath(memoryPath: string, memoryRelativePath: string): string {
  const normalizedRoot = memoryPath === "." ? "" : memoryPath.replace(/^\.\//, "").replace(/\/$/, "");
  return normalizedRoot ? posix.join(normalizedRoot, memoryRelativePath) : memoryRelativePath;
}

async function snapshotEmbeddedFile(memoryRoot: string, path: string): Promise<EmbeddedFileSnapshot> {
  assertSystemMemoryPath(path);
  const target = join(memoryRoot, path);
  let info;
  try {
    info = await lstat(target);
  } catch (error) {
    if (isCode(error, "ENOENT")) return { exists: false };
    throw error;
  }
  if (!info.isFile()) throw new Error(`Embedded System Memory target must be a regular file: ${path}`);
  const [resolvedRoot, resolvedTarget] = await Promise.all([realpath(memoryRoot), realpath(target)]);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(`${resolvedRoot}${sep}`)) {
    throw new Error(`Embedded System Memory target escapes Memory Root through a symbolic link: ${path}`);
  }
  const content = await readFile(target);
  return { exists: true, content, digest: digestBuffer(content), mode: info.mode & 0o777 };
}

async function copyMemoryKinds(sourceRoot: string, destinationRoot: string): Promise<void> {
  for (const kind of memoryKinds) {
    const source = join(sourceRoot, kind);
    const destination = join(destinationRoot, kind);
    let info;
    try {
      info = await lstat(source);
    } catch (error) {
      if (isCode(error, "ENOENT")) {
        await mkdir(destination, { recursive: true });
        continue;
      }
      throw error;
    }
    if (!info.isDirectory()) {
      const reason = info.isSymbolicLink() ? "symbolic links are not allowed" : "expected a directory";
      throw new Error(`Cannot stage Embedded Memory kind ${kind}: ${reason}: ${source}`);
    }
    await copyEmbeddedMemoryTree(source, destination);
  }
}

async function copyEmbeddedMemoryTree(source: string, destination: string): Promise<void> {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name);
    const destinationPath = join(destination, entry.name);
    const info = await lstat(sourcePath);
    if (info.isSymbolicLink()) {
      throw new Error(`Cannot stage Embedded Memory: symbolic links are not allowed: ${sourcePath}`);
    }
    if (info.isDirectory()) {
      await copyEmbeddedMemoryTree(sourcePath, destinationPath);
      continue;
    }
    if (!info.isFile()) {
      throw new Error(`Cannot stage Embedded Memory: expected a regular file: ${sourcePath}`);
    }
    await copyFile(sourcePath, destinationPath);
  }
}

async function applyEmbeddedRepairTargets(root: string, targets: EmbeddedRepairTarget[]): Promise<void> {
  for (const target of targets) {
    const destination = join(root, target.path);
    if (target.operation === "delete") {
      await rm(destination, { force: true });
      continue;
    }
    if (!target.sourcePath) throw new Error(`Embedded System Memory source is missing: ${target.reference}`);
    await mkdir(dirname(destination), { recursive: true });
    await cp(target.sourcePath, destination);
  }
}

async function assertEmbeddedRepairSnapshotsCurrent(
  prepared: EmbeddedSystemMemoryRepairPreparation
): Promise<void> {
  for (const target of prepared.targets) {
    const current = await snapshotEmbeddedFile(prepared.memoryRoot, target.path);
    if (!sameEmbeddedSnapshot(current, target.snapshot)) {
      throw new Error(`Embedded System Memory target changed during repair: ${target.reference}`);
    }
  }
}

async function applyEmbeddedRepairTarget(
  memoryRoot: string,
  stagingRoot: string,
  target: EmbeddedRepairTarget
): Promise<void> {
  const destination = join(memoryRoot, target.path);
  if (target.operation === "delete") {
    await rm(destination, { force: true });
    return;
  }
  const source = join(stagingRoot, target.path);
  const [content, info] = await Promise.all([readFile(source, "utf8"), lstat(source)]);
  if (!info.isFile()) throw new Error(`Embedded System Memory candidate must be a regular file: ${target.path}`);
  await atomicWriteFile(destination, content, info.mode & 0o777);
}

async function restoreEmbeddedRepairTarget(memoryRoot: string, target: EmbeddedRepairTarget, written: EmbeddedFileSnapshot): Promise<void> {
  const current = await snapshotEmbeddedFile(memoryRoot, target.path);
  if (sameEmbeddedSnapshot(current, target.snapshot)) return;
  if (!sameEmbeddedSnapshot(current, written))
    throw Object.assign(new Error(`Rollback conflict; newer Memory preserved: ${target.path}`), { code: "MEMORY_REPAIR_CONFLICT" });
  const destination = join(memoryRoot, target.path);
  if (!target.snapshot.exists) {
    await rm(destination, { force: true });
    return;
  }
  await atomicWriteFile(destination, target.snapshot.content.toString("utf8"), target.snapshot.mode);
}

function sameEmbeddedSnapshot(left: EmbeddedFileSnapshot, right: EmbeddedFileSnapshot): boolean {
  if (left.exists !== right.exists) return false;
  if (!left.exists) return true;
  const existingRight = right as Extract<EmbeddedFileSnapshot, { exists: true }>;
  return left.digest === existingRight.digest && left.mode === existingRight.mode;
}

function digestBuffer(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function assertSystemMemoryPath(path: string): void {
  if (
    path.includes("\\")
    || path !== posix.normalize(path)
    || path.startsWith("../")
    || path.startsWith("/")
    || !memoryKinds.includes(path.split("/", 1)[0] as MemoryKind)
    || path.split("/").length !== 2
    || !/\.ya?ml$/i.test(path)
  ) {
    throw new Error(`invalid or escaping System Memory path: ${path}`);
  }
}

function memoryReference(descriptor: SystemMemoryStoreDescriptor): string {
  return `${descriptor.kind}/${descriptor.names[0]}`;
}

function isCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}

export const projectCloneCommand = standaloneCommand("project clone", projectCloneFacts);

export async function projectCloneFacts(
  source: string,
  options: BindOption & { name?: string; branch?: string; upstream?: string } = {}
) {
  const name = assertProjectName(options.name?.trim() ?? "");
  const home = resolveMemsphereHome();
  const root = resolve(homePaths(home).projectsRoot, name);
  await preflightNewProject({ home, name, root, bind: options.bind });
  await withNewProjectDirectory(home, name, root, async () => {
    await mkdir(root, { recursive: true });
    const memoryRoot = projectPaths(root).memoryRoot;
    const cloneArgs = ["clone", ...(options.branch ? ["--branch", options.branch] : []), "--", source, memoryRoot];
    await runGit(cloneArgs);
    const revision = await gitOutput(["rev-parse", "HEAD"], memoryRoot).catch(() => "");
    if (!revision) throw invalidInputField("cannot clone a completely empty Memory repository; create its root commit first", "empty_repository", ["repository"]);
    const branch = options.branch ?? await gitOutput(["branch", "--show-current"], memoryRoot);
    if (!branch) throw invalidInputField("cloned Memory repository is not on a branch", "detached_head", ["repository"]);
    const validation = await import("../validation.js").then(({ validateMemoryRoot }) => validateMemoryRoot(memoryRoot));
    if (validation.issues.length > 0) throw invalidInputField(`cloned repository is not a valid Memory Store: ${validation.issues[0].message}`, "invalid_memory_store", ["repository"]);
    await writeProjectMetadata(root, name, {
      store: { type: "managed", branch, ...(options.upstream ? { upstream: options.upstream } : {}), published_revision: revision }
    });
    await registerCreatedProject(home, name, root, options.bind);
  });
  return emitProjectReceipt("clone", name, root, "managed", options.bind);
}

export const projectRegisterCommand = standaloneCommand("project register", projectRegisterFacts);

export async function projectRegisterFacts(rootInput: string, options: BindOption = {}) {
  const root = await realpath(resolve(rootInput));
  const paths = projectPaths(root);
  const manifest = projectManifestSchema.parse(JSON.parse(await readFile(paths.manifestPath, "utf8")));
  const config = projectConfigSchema.parse(JSON.parse(await readFile(paths.configPath, "utf8")));
  const home = resolveMemsphereHome();
  const workspace = options.bind ? await resolveWorkspaceIdentity() : undefined;
  await updateProjectRegistry(home, async registry => {
    await assertProjectPrepared(root);
    const existing = registry.projects[manifest.name];
    if (existing && await pathExists(existing.root)) {
      const current = await realpath(existing.root);
      if (current !== root) throw failure("ALREADY_EXISTS", `Project "${manifest.name}" is already registered at ${current}`);
      throw failure("ALREADY_EXISTS", `Project "${manifest.name}" is already registered`);
    }
    if (workspace && registry.workspaces[workspace.key]) throw failure("CONFLICT", "Workspace is already bound to a Primary Project");
    registry.projects[manifest.name] = { root };
    if (workspace) registry.workspaces[workspace.key] = { primary: manifest.name, mounted: [] };
  });
  return emitProjectReceipt("register", manifest.name, root, config.store.type, options.bind);
}

/** Repair and publication share admission for the actual worktree/Memory directory. */
function withEmbeddedRepairClaim<T>(memoryRoot: string, action: () => Promise<T>): Promise<T> {
  return withMemoryWriteAccess(memoryRoot, action, "MEMORY_REPAIR_BUSY");
}

export async function projectListCommand(options: OutputOption & PaginationOptions = {}) {
  parseListLimit(options.limit);
  const home = resolveMemsphereHome();
  const registry = await readProjectRegistry(home);
  const projects = await listRegisteredProjects(home);
  const workspace = await resolveWorkspaceIdentity();
  const binding = registry.workspaces[workspace.key];
  const result = paginateCliItems(projects.map(({ name, root, missing }) => ({
    name, root, missing,
    relation: binding?.primary === name ? "primary" as const : binding?.mounted.includes(name) ? "mounted" as const : "unbound" as const
  })).sort((a, b) => compareStrings(a.name, b.name)), options, {
    command: "project list", scope: { home: resolve(home), workspace: workspace.key }
  }, "established");
  return commandFacts(() => projectListResult.parse(result));
}

export async function projectShowCommand(nameInput: string | undefined, options: OutputOption = {}) {
  const home = resolveMemsphereHome();
  const registry = await readProjectRegistry(home);
  const workspace = await resolveWorkspaceIdentity();
  const name = nameInput?.trim() || registry.workspaces[workspace.key]?.primary;
  if (!name) throw invalidInputField("provide a Project name or bind the current Workspace", "required", ["name"]);
  const project = await resolveRegisteredProject(name, registry.projects);
  const health = await projectHealth(project.memoryRoot, project.config);
  const effective = await resolveRegisteredProject(name, registry.projects, { workspace }).catch(() => undefined);
  const store = project.config.store;
  return commandFacts(() => projectDetails.parse({
    name, root: project.paths.root, storeType: store.type,
    canonicalMemoryRoot: project.memoryRoot, effectiveMemoryRoot: effective?.memoryRoot,
    branch: store.type === "managed" ? store.branch : undefined,
    revision: store.type === "managed" ? store.published_revision : undefined, health
  }));
}

export const projectBindCommand = standaloneCommand("project bind", projectBindFacts);

export async function projectBindFacts(nameInput: string) {
  const name = assertProjectName(nameInput);
  const home = resolveMemsphereHome();
  const workspace = await resolveWorkspaceIdentity();
  await updateProjectRegistry(home, async (registry) => {
    if (!registry.projects[name]) throw failure("NOT_FOUND", `Project "${name}" is not registered`);
    await assertProjectWorkspaceCompatible(await resolveRegisteredProject(name, registry.projects), workspace);
    const current = registry.workspaces[workspace.key];
    if (current) {
      throw failure("CONFLICT", 
        `Workspace is already bound to Primary Project "${current.primary}"; run memsphere project unbind before binding another Project`
      );
    }
    registry.workspaces[workspace.key] = { primary: name, mounted: [] };
  });
  return commandFacts(() => projectBindingReceipt.parse({ project: name, relation: "primary" }), { saved: savedResult(name, ["project", "list"]) });
}

export const projectUnbindCommand = standaloneCommand("project unbind", projectUnbindFacts);

export async function projectUnbindFacts() {
  const home = resolveMemsphereHome();
  const workspace = await resolveWorkspaceIdentity();
  let project = "";
  await updateProjectRegistry(home, (registry) => {
    const binding = registry.workspaces[workspace.key];
    if (!binding) throw failure("INVALID_STATE", "current Workspace is not bound");
    delete registry.workspaces[workspace.key];
    project = binding.primary;
  });
  return commandFacts(() => projectBindingReceipt.parse({ project, relation: "unbound" }), { saved: savedResult(project, ["project", "list"]) });
}

export const projectMountCommand = standaloneCommand("project mount", projectMountFacts);

export async function projectMountFacts(nameInput: string) {
  const name = assertProjectName(nameInput);
  const home = resolveMemsphereHome();
  const workspace = await resolveWorkspaceIdentity();
  await updateProjectRegistry(home, async (registry) => {
    if (!registry.projects[name]) throw failure("NOT_FOUND", `Project "${name}" is not registered`);
    await assertProjectWorkspaceCompatible(await resolveRegisteredProject(name, registry.projects), workspace);
    const binding = registry.workspaces[workspace.key];
    if (!binding) throw failure("INVALID_STATE", "current Workspace is not bound to a Primary Project");
    if (binding.primary === name) throw failure("ALREADY_EXISTS", `Project "${name}" is already the Primary Project`);
    if (binding.mounted.includes(name)) throw failure("ALREADY_EXISTS", `Project "${name}" is already mounted`);
    binding.mounted.push(name);
  });
  return commandFacts(() => projectBindingReceipt.parse({ project: name, relation: "mounted" }), { saved: savedResult(name, ["project", "list"]) });
}

async function assertProjectWorkspaceCompatible(
  project: Awaited<ReturnType<typeof resolveRegisteredProject>>,
  workspace: Awaited<ReturnType<typeof resolveWorkspaceIdentity>>
): Promise<void> {
  if (project.config.store.type !== "embedded") return;
  const storeWorkspace = await resolveWorkspaceIdentity(project.config.store.repository_path);
  if (workspace.kind !== "git" || storeWorkspace.kind !== "git" || workspace.key !== storeWorkspace.key) {
    throw failure("INVALID_STATE", 
      `Embedded Project "${project.name}" can only be used by worktrees of its own Git repository; use a Managed Project for cross-repository sharing`
    );
  }
}

export async function projectUnmountCommand(nameInput: string) {
  const name = assertProjectName(nameInput);
  const home = resolveMemsphereHome();
  const workspace = await resolveWorkspaceIdentity();
  await updateProjectRegistry(home, (registry) => {
    const binding = registry.workspaces[workspace.key];
    if (!binding) throw failure("INVALID_STATE", "current Workspace is not bound to a Primary Project");
    const index = binding.mounted.indexOf(name);
    if (index < 0) throw failure("NOT_FOUND", `Project "${name}" is not mounted`);
    binding.mounted.splice(index, 1);
  });
  return commandFacts(() => projectBindingReceipt.parse({ project: name, relation: "unbound" }), { saved: savedResult(name, ["project", "list"]) });
}

export async function projectPruneCommand() {
  const home = resolveMemsphereHome();
  const missing = new Set((await listRegisteredProjects(home)).filter((project) => project.missing).map((project) => project.name));
  await updateProjectRegistry(home, (registry) => {
    for (const name of missing) delete registry.projects[name];
    for (const [key, binding] of Object.entries(registry.workspaces)) {
      if (missing.has(binding.primary)) {
        delete registry.workspaces[key];
        continue;
      }
      binding.mounted = binding.mounted.filter((name) => !missing.has(name));
    }
  });
  return commandFacts(() => z.object({ removedCount: count }).strict().parse({ removedCount: missing.size }), { saved: missing.size ? savedResult([...missing][0], ["project", "list"]) : undefined });
}

async function preflightNewProject(input: { home: string; name: string; root: string; bind?: boolean }): Promise<void> {
  await assertWindowsPrerequisites();
  const registry = await readProjectRegistry(input.home);
  if (registry.projects[input.name]) throw failure("ALREADY_EXISTS", `Project "${input.name}" is already registered`);
  if (await pathExists(input.root)) throw failure("ALREADY_EXISTS", `Project Root already exists: ${input.root}`);
  if (input.bind) await assertWorkspaceUnbound(registry);
  await mkdir(dirname(input.root), { recursive: true });
}

async function assertWorkspaceUnbound(registry: Awaited<ReturnType<typeof readProjectRegistry>>): Promise<void> {
  const workspace = await resolveWorkspaceIdentity();
  const binding = registry.workspaces[workspace.key];
  if (binding) throw failure("CONFLICT", `Workspace is already bound to Primary Project "${binding.primary}"`);
}

async function createManagedProject(root: string): Promise<ProjectConfigFile> {
  await assertGitIdentity();
  const paths = projectPaths(root);
  await mkdir(paths.memoryRoot, { recursive: true });
  await runGit(["init", "-b", "master"], { cwd: paths.memoryRoot });
  await runGit(["commit", "--allow-empty", "-m", "Initialize Memsphere Memory Store"], { cwd: paths.memoryRoot });
  const revision = await gitOutput(["rev-parse", "HEAD"], paths.memoryRoot);
  await ensureMemoryDirectories(paths.memoryRoot);
  return { store: { type: "managed", branch: "master", published_revision: revision } };
}

async function createEmbeddedProject(root: string, memoryPathInput: string): Promise<ProjectConfigFile> {
  const memoryPath = await realpath(resolve(memoryPathInput));
  const workspace = await resolveWorkspaceIdentity(memoryPath);
  const current = await resolveWorkspaceIdentity();
  if (workspace.kind !== "git" || current.kind !== "git") throw invalidInputField("Embedded Memory must be inside the current Git repository", "outside_repository", ["--embedded"]);
  if (workspace.key !== current.key) throw invalidInputField("Embedded Memory must use the current Git repository; use a Managed Project for cross-repository sharing", "outside_repository", ["--embedded"]);
  const rel = relative(current.path, memoryPath);
  if (rel.startsWith("..") || isAbsolute(rel)) throw invalidInputField("Embedded Memory path escapes its Git Workspace", "path_escape", ["--embedded"]);
  const memoryRelativePath = (rel || ".").replaceAll("\\", "/");
  const repositoryPath = await resolveMainWorkspacePath(current.path);
  const canonicalMemoryPath = await realpath(resolve(repositoryPath, memoryRelativePath));
  if (canonicalMemoryPath !== repositoryPath && !canonicalMemoryPath.startsWith(`${repositoryPath}${sep}`)) {
    throw invalidInputField("Embedded Memory path escapes the main Git worktree through a symbolic link", "path_escape", ["--embedded"]);
  }
  await mkdir(root, { recursive: true });
  return { store: { type: "embedded", repository_path: repositoryPath, memory_path: memoryRelativePath } };
}

async function writeProjectMetadata(root: string, name: string, config: ProjectConfigFile): Promise<void> {
  const paths = projectPaths(root);
  await Promise.all([
    mkdir(paths.changesRoot, { recursive: true }),
    mkdir(paths.runsRoot, { recursive: true }),
    mkdir(paths.archiveRoot, { recursive: true }),
    mkdir(paths.evalsRoot, { recursive: true }),
    mkdir(paths.runtimeRoot, { recursive: true })
  ]);
  await atomicWriteJson(paths.manifestPath, { format_version: 1, name, created_at: new Date().toISOString() });
  await atomicWriteJson(paths.configPath, projectConfigSchema.parse(config));
}

async function registerCreatedProject(home: string, name: string, root: string, bind?: boolean): Promise<void> {
  const workspace = bind ? await resolveWorkspaceIdentity() : undefined;
  await updateProjectRegistry(home, (registry) => {
    if (registry.projects[name]) throw new Error(`Project "${name}" became registered concurrently`);
    if (workspace && registry.workspaces[workspace.key]) throw new Error("Workspace became bound concurrently");
    registry.projects[name] = { root };
    if (workspace) registry.workspaces[workspace.key] = { primary: name, mounted: [] };
  });
}

async function assertGitIdentity(): Promise<void> {
  const [name, email] = await Promise.all([
    runGit(["config", "--get", "user.name"], { allowFailure: true }),
    runGit(["config", "--get", "user.email"], { allowFailure: true })
  ]);
  if (!name.stdout || !email.stdout) {
    throw failure("INVALID_STATE", "Git identity is required. Configure git config --global user.name and git config --global user.email.");
  }
}

async function projectHealth(memoryRoot: string, config: ProjectConfigFile): Promise<z.infer<typeof projectHealthSchema>> {
  if (config.store.type === "embedded") {
    return await pathExists(memoryRoot) ? { status: "ok" } : { status: "unhealthy", reason: "memory_missing" };
  }
  try {
    const [branch, revision, porcelain] = await Promise.all([
      gitOutput(["branch", "--show-current"], memoryRoot),
      gitOutput(["rev-parse", "HEAD"], memoryRoot),
      gitOutput(["status", "--porcelain"], memoryRoot)
    ]);
    if (branch !== config.store.branch) return { status: "unhealthy", reason: "wrong_branch" };
    if (revision !== config.store.published_revision) return { status: "unhealthy", reason: "revision_mismatch" };
    if (porcelain) return { status: "unhealthy", reason: "dirty" };
    return { status: "ok" };
  } catch {
    return { status: "unhealthy", reason: "unavailable" };
  }
}

/** Explicit initialization never runs during model discovery or GET requests. */
export async function projectModelsInitializeCommand(nameInput?: string, options: OutputOption = {}) {
  const result = await withSelectedProject(nameInput, async () => {
    const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    const { initializeProjectModelRegistrations, withModelRegistrationMaintenance } = await import("../project/model-registration.js");
    return withModelRegistrationMaintenance(context.primary.paths.root, async () => {
      const current = projectConfigSchema.parse(JSON.parse(await readFile(context.primary.paths.configPath, "utf8")));
      const initialized = await initializeProjectModelRegistrations({}, { root: context.primary.paths.root, modelsDirectory: current.modelsDirectory, modelRegistration: current.modelRegistration }, { config: { path: context.primary.paths.configPath, value: current } });
      return {
        project: context.primary.name, created: initialized.created, retained: initialized.retained,
        diagnosticCount: initialized.diagnostics.length, system: initialized.system
      };
    });
  });
  return commandFacts(() => projectModelsResult.parse(result), { saved: savedResult(result.project, ["model", "list"], result.project) });
}

/** Return only bundled System Memory differences, without writing a candidate. */
export async function readSystemMemoryUpgradeTargets(projectName?: string) {
  return withSelectedProject(projectName, async () => {
    const context = await resolveProjectContext({ project: process.env.MEMSPHERE_PROJECT });
    if (context.primary.config.store.type === "managed") await assertManagedProjectHealthy(context.primary);
    const plan = await buildSystemMemoryReconcilePlan({
      project: context.primary.name, sourceRoot: bundledReservedMemoryRoot(), memoryRoot: context.primary.memoryRoot,
      currentDescriptors: context.primary.config.store.type === "managed"
        ? await listPublishedMemoryIdentities(context.primary.memoryRoot, context.primary.config.store.published_revision)
        : await listWorkingMemoryIdentities(context.primary.memoryRoot)
    });
    const targets: Array<{ reference: string; path: string; operation: "create" | "update" | "delete"; content?: string; approvedContentDigest?: string }> = [];
    for (const descriptor of plan.creates) targets.push({ reference: descriptor.reference, path: descriptor.path, operation: "create", content: await readFile(descriptor.sourcePath, "utf8") });
    for (const descriptor of plan.updates) targets.push({ reference: descriptor.reference, path: descriptor.targetPath, operation: "update", content: await readFile(descriptor.sourcePath, "utf8") });
    for (const descriptor of plan.deletes) targets.push({ reference: memoryReference(descriptor), path: descriptor.id, operation: "delete", approvedContentDigest: descriptor.approvedContentDigest });
    return { targets, created: plan.creates.length, updated: plan.updates.length, deleted: plan.deletes.length };
  });
}
