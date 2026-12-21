import { assertSettingsReadOnly } from "../view/app-settings-schema.js";
import { isViewSdkCompatible } from "../module/manifest.js";
import { VIEW_SDK_VERSION } from "../view/view-sdk.js";
import { listAppMemoryEntries } from "./ownership.js";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import semver from "semver";
import { assertEmbeddedTargetsClean, createAppMemoryChange, EmbeddedTargetsDirtyError, isAppMemoryChangeCurrent, publishMemoryChange, validateMemoryChange } from "../memory/changeset.js";
import { validateMemoryRoot } from "../validation.js";
import { retiredFlowTargetIssues } from "../memory/retired-flow.js";
import { atomicWriteFile } from "../persistence.js";
import { gitHashObject, gitOutput } from "../git.js";
import { projectConfigSchema } from "../project/model.js";
import type { ProjectContext, ResolvedProject } from "../project/resolver.js";
import { AppError, cliBindingSchema } from "./contracts.js";
import { digest, isMissing, packageDigest, packagePath, readJson } from "./files.js";
import { readAppPackage, resolveConfigValues, validateAppConfig } from "./package.js";
import { appConfigurationRevision, assertNoPendingOperation, canonicalAppConfig, assertWritableAppTarget, pendingAppOperationError, readAppState, requireApp, withAppLock, withAppStateSnapshot, writeAppState,
  type AppInstallation, type AppOperation, type AppOperationKind, type AppOperationTarget, type AppProject, type AppState } from "./state.js";
import { appMemoryChanges, appTargetComplete, diffAppMemories } from "./operation.js";
import type { AppOwnership } from "./ownership.js";
import { checkCli, cliCatalog } from "../tools/registry.js";
import { DefaultMemoryCatalog } from "../memory/catalog.js";
import { AppMemoryProvider } from "./memory-provider.js";
import { resolveViewPackageComposition } from "../module/package-registry.js";
import { withSharedStoreLock } from "../project/shared-store-lock.js";
import { appStoreConfig } from "./composition.js";
import { projectStoreBinding, updateProjectStoreGenerations, validateProjectStores } from "./project-stores.js";

function bindings(app: AppInstallation, project: AppProject): AppInstallation["bindings"] {
  const result: AppInstallation["bindings"] = {};
  for (const id of [...app.descriptors.map(d => d.id), ...app.manifest.dependencies.filter(d => d.kind === "cli").map(d => d.id)])
    result[id] = { schemaVersion: 1, cwd: project.paths.root };
  for (const binding of app.manifest.cliBindings) {
    const { cli, ...value } = binding;
    if (!Object.hasOwn(result, cli)) throw new AppError("CLI_NOT_IN_APP", `Undeclared CLI binding: ${cli}`);
    result[cli] = cliBindingSchema.parse({ schemaVersion: 1, cwd: project.paths.root, ...resolveConfigValues(value, app.config) as object });
    if (result[cli].cwd) result[cli].cwd = resolve(project.paths.root, result[cli].cwd!);
  }
  return result;
}
/** Manifest-derived bindings with the local overrides (`cli bind --app`) that still name a binding of this App. */
function boundWithOverrides(app: AppInstallation, project: AppProject): AppInstallation["bindings"] {
  const result = bindings(app, project);
  for (const [key, binding] of Object.entries(app.bindingOverrides ?? {})) if (result[key]) result[key] = { ...result[key], ...binding };
  return result;
}
const restartRequired = (...apps: AppInstallation[]) => apps.some(app => Boolean(app.manifest.backend || app.manifest.entrypoints.view.length));
type AppPackage = Awaited<ReturnType<typeof readAppPackage>>;

/**
 * The single unfinished-operation slot of a Project: another App's operation blocks, and this App's operation is
 * resumed only by the same command with the same input.
 */
function resumableOperation(state: AppState, id: string, kind: AppOperationKind, sameInput: (operation: AppOperation) => boolean): AppOperation | undefined {
  for (const [other, operation] of Object.entries(state.operations)) if (other !== id) throw pendingAppOperationError(other, operation);
  const operation = state.operations[id];
  if (operation && (operation.kind !== kind || !sameInput(operation)))
    throw new AppError("APP_PENDING_CONFLICT", `Retry the unfinished App ${operation.kind} with the same command and input: ${id}`, { app: id, operation: operation.kind });
  return operation;
}

/** CLI, model, package and View identities of `pkg` against the Project and every installation except `replacing`. */
async function assertNoAssetConflicts(project: AppProject, state: AppState, pkg: AppPackage, replacing?: AppInstallation) {
  const { registry } = await cliCatalog(project, { excludeApp: replacing?.manifest.id });
  for (const descriptor of pkg.descriptors) if (registry.descriptors[descriptor.id] && JSON.stringify(registry.descriptors[descriptor.id]) !== JSON.stringify(descriptor))
    throw new AppError("CLI_CONFLICT", `Conflicting CLI descriptor: ${descriptor.id}`);
  const allModelRefs = new Map<string, string>();
  const packageIdentities = new Map<string, string>();
  const viewInstances = new Set<string>();
  for (const previous of Object.values(state.installations)) {
    if (previous.manifest.id === replacing?.manifest.id) continue;
    const other = await readAppPackage(previous.packageRoot);
    for (const pack of other.models) for (const model of pack.definition.models)
      allModelRefs.set(model.modelRef, `${pack.definition.id}@${pack.definition.version}:${pack.digest}`);
    for (const [kind, packs] of [["model", other.models], ["view", other.views]] as const)
      for (const pack of packs) packageIdentities.set(`${kind}:${pack.definition.id}@${pack.definition.version}`, pack.digest);
    for (const v of previous.manifest.entrypoints.view) viewInstances.add(v.instanceId);
  }
  for (const [kind, packs] of [["model", pkg.models], ["view", pkg.views]] as const) for (const pack of packs) {
    const key = `${kind}:${pack.definition.id}@${pack.definition.version}`;
    if (packageIdentities.has(key) && packageIdentities.get(key) !== pack.digest) throw new AppError("APP_PACKAGE_CONFLICT", `Different content for ${key}`);
    packageIdentities.set(key, pack.digest);
  }
  const { createProjectModelHost } = await import("../project/models.js");
  const existingHost = await createProjectModelHost({}, { root: project.paths.root, memoryRoot: project.memoryRoot,
    modelsDirectory: project.config.modelsDirectory, modelRegistration: project.config.modelRegistration });
  const existingModels = new Set((await existingHost.list()).map(model => model.id));
  // The replaced version's own models are not Project models.
  if (replacing) for (const pack of (await readAppPackage(replacing.packageRoot)).models) for (const model of pack.definition.models) existingModels.delete(model.modelRef);
  for (const pack of pkg.models) for (const model of pack.definition.models) {
    const identity = `${pack.definition.id}@${pack.definition.version}:${pack.digest}`;
    if (allModelRefs.has(model.modelRef) ? allModelRefs.get(model.modelRef) !== identity : existingModels.has(model.modelRef))
      throw new AppError("APP_MODEL_CONFLICT", `Duplicate modelRef: ${model.modelRef}`);
    allModelRefs.set(model.modelRef, identity);
  }
  for (const view of pkg.manifest.entrypoints.view) if (viewInstances.has(view.instanceId)) throw new AppError("APP_VIEW_CONFLICT", `Duplicate View instance: ${view.instanceId}`);
}

/** Memory a new App asset would write must not exist: the App never takes over Memory it does not own. */
async function assertNoMemoryConflicts(project: AppProject, targets: readonly AppOperationTarget[], owned: readonly string[] = []) {
  for (const target of targets) {
    if (target.operation !== "write" || owned.includes(target.path)) continue;
    if (await readFile(resolve(project.memoryRoot, target.path)).catch(error => { if (isMissing(error)) return undefined; throw error; }))
      throw new AppError("APP_MEMORY_CONFLICT", `Memory target exists: ${target.path}`, { path: target.path });
  }
}

/** Validate the complete effective Memory after the targets, before reserving or publishing anything. */
async function assertValidCandidateMemory(project: AppProject, targets: readonly AppOperationTarget[], sources: ReadonlyMap<string, Buffer>) {
  const staging = await mkdtemp(resolve(tmpdir(), "memsphere-app-candidate-"));
  try {
    await cp(project.memoryRoot, staging, { recursive: true, filter: path => !path.endsWith("/.git") });
    for (const target of targets) {
      if (target.operation === "delete") await rm(resolve(staging, target.path), { force: true });
      else await atomicWriteFile(resolve(staging, target.path), sources.get(target.path)!.toString("utf8"));
    }
    const validation = await validateMemoryRoot(staging);
    // Retired flow Memory already in the Project does not block; only the App's own Memory would.
    const own = new Set(targets.filter(target => target.operation === "write").map(target => resolve(staging, target.path)));
    const issues = [...validation.issues, ...retiredFlowTargetIssues(validation.retiredFlowMemories, memory => own.has(resolve(memory.path ?? "")))];
    if (issues.length) throw new AppError("APP_MEMORY_INVALID", "App operation leaves the effective Project Memory invalid",
      issues.map(issue => ({ ...issue, path: relative(staging, issue.path).split(sep).join("/") })));
  } finally { await rm(staging, { recursive: true, force: true }); }
}

async function cachePackage(context: ProjectContext, pkg: AppPackage): Promise<string> {
  const cache = resolve(context.home, "apps", "cache", pkg.packageDigest);
  try {
    await mkdir(dirname(cache), { recursive: true });
    await cp(pkg.root, cache, { recursive: true, force: false, errorOnExist: true });
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ERR_FS_CP_EEXIST" && (error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (await packageDigest(cache) !== pkg.packageDigest) throw new AppError("APP_CACHE_INVALID", "Cached App content does not match its digest");
  return cache;
}

async function observedDigests(project: AppProject, managedRevision: string | undefined, path: string): Promise<Array<string | undefined>> {
  const current = await readFile(resolve(project.memoryRoot, path)).catch(error => { if (isMissing(error)) return undefined; throw error; });
  const observed = [current && digest(current)];
  if (managedRevision !== undefined) {
    // The published revision stores what Git made of the file under its own rules (for example core.autocrlf), so it
    // holds the working file when Git stores those bytes as the same blob, not only when the raw bytes are equal.
    const published = await gitOutput(["rev-parse", "--verify", "--quiet", `${managedRevision}:${path}`], project.memoryRoot).catch(() => "");
    observed.push(!published ? undefined
      : current !== undefined && await gitHashObject(current, project.memoryRoot, path) === published ? digest(current) : `blob:${published}`);
  }
  return observed;
}
async function incompleteTargets(project: AppProject, targets: readonly AppOperationTarget[]): Promise<AppOperationTarget[]> {
  const config = projectConfigSchema.parse(await readJson(project.paths.configPath));
  const revision = config.store.type === "managed" ? config.store.published_revision : undefined;
  const pending: AppOperationTarget[] = [];
  for (const target of targets) if (!appTargetComplete(target, await observedDigests(project, revision, target.path))) pending.push(target);
  return pending;
}

function uncommittedChanges(error: unknown): unknown {
  return error instanceof EmbeddedTargetsDirtyError
    ? new AppError("APP_UNCOMMITTED_CHANGES", "Commit or discard the uncommitted changes of these Memory files, then retry", error.paths) : error;
}

/**
 * Every App operation: check the Embedded targets → reserve the operation → write its Memory through one ChangeSet →
 * commit the installation state atomically. An interruption leaves the operation reserved; the same command with
 * the same input completes it, writing only the targets that are not yet complete.
 */
async function runAppOperation(input: {
  context: ProjectContext; project: ResolvedProject; state: AppState; id: string; operation: AppOperation;
  intent: "app_install" | "app_upgrade" | "app_uninstall"; sources: ReadonlyMap<string, Buffer>;
  ownership?: AppOwnership; afterMemoryPublish?: () => Promise<void>;
  commit: (state: AppState, memory: { revision?: string; changeId?: string }) => void;
}): Promise<{ diagnostic?: string }> {
  const { context, project, state, id, operation } = input;
  const pending = await incompleteTargets(project, operation.targets);
  // Committed targets only: checked before anything is reserved. Targets this operation already wrote are complete.
  if (pending.length) await assertEmbeddedTargetsClean(project, context.workspace.path, pending.map(target => target.path)).catch(error => { throw uncommittedChanges(error); });
  if (state.operations[id] !== operation) {
    state.operations[id] = operation;
    await writeAppState(project, state);
  }
  try {
    if (pending.length) {
      if (!operation.changeId || !await isAppMemoryChangeCurrent(context, operation.changeId)) {
        const change = await createAppMemoryChange({ intent: input.intent, appId: id, operationId: operation.id, packageDigest: operation.packageDigest,
          context, ownership: input.ownership, targets: pending.map(target => target.operation === "delete" ? { operation: "delete" as const, reference: target.reference, path: target.path }
            : { operation: "write" as const, reference: target.reference, path: target.path, source: input.sources.get(target.path)! }) });
        operation.changeId = change.id;
        await writeAppState(project, state);
      }
      const validated = await validateMemoryChange(operation.changeId, { context });
      if (validated.issues.length) throw new AppError("APP_MEMORY_INVALID", "App ChangeSet failed validation", validated.issues);
      await publishMemoryChange(operation.changeId, undefined, { context });
    }
    await input.afterMemoryPublish?.();
    for (const target of await incompleteTargets(project, operation.targets))
      throw new AppError("APP_MEMORY_CONFLICT", `Memory changed before the App operation committed: ${target.path}`, { path: target.path });
    const config = projectConfigSchema.parse(await readJson(project.paths.configPath));
    input.commit(state, { revision: config.store.type === "managed" ? config.store.published_revision : undefined, changeId: operation.changeId });
    delete state.operations[id];
    await writeAppState(project, state);
    return {};
  } catch (failure) {
    const error = uncommittedChanges(failure);
    const actual = await readAppState(project);
    // The state commit itself may have landed before the failure surfaced.
    if (actual.operations[id]?.id !== operation.id) return { diagnostic: String(error) };
    actual.operations[id].error = String(error);
    await writeAppState(project, actual);
    throw error;
  }
}

export async function installApp(context: ProjectContext, directory: string, config: unknown = {}, options: {
  target?: ResolvedProject; afterMemoryPublish?: () => Promise<void>;
} = {}) {
  const project = options.target ?? context.primary;
  assertWritableAppTarget(context, project);
  const pkg = await readAppPackage(directory);
  const configuration = await validateAppConfig(pkg.root, pkg.manifest, config);
  const install = () => withAppLock(project, async () => {
    const state = await readAppState(project);
    const installed = state.installations[pkg.manifest.id];
    if (installed) {
      if (installed.packageDigest !== pkg.packageDigest)
        throw new AppError("APP_ALREADY_INSTALLED", `App is installed with different content: ${pkg.manifest.id}; use app upgrade`, { app: pkg.manifest.id });
      for (const memory of installed.memories) if (digest(await readFile(resolve(project.memoryRoot, memory.path))) !== memory.digest)
        throw new AppError("APP_LOCAL_CHANGES", `Installed Memory was modified: ${memory.reference}`);
      if (JSON.stringify(installed.config) !== JSON.stringify(configuration)) throw new AppError("APP_CONFIG_CHANGED", "Use app configure to change installation configuration");
      return { id: pkg.manifest.id, status: "unchanged", enabled: installed.enabled };
    }
    const pending = resumableOperation(state, pkg.manifest.id, "install", operation => operation.packageDigest === pkg.packageDigest);
    const targets = pkg.memories.map(({ source, ...memory }) => ({ operation: "write" as const, ...memory }));
    await assertNoAssetConflicts(project, state, pkg);
    // A retry finds its own interrupted writes in place; only a file it did not write conflicts.
    await assertNoMemoryConflicts(project, pending ? await incompleteTargets(project, targets) : targets);
    await assertValidCandidateMemory(project, targets, new Map(pkg.memories.map(memory => [memory.path, memory.source])));
    const cache = await cachePackage(context, pkg);
    const operation: AppOperation = pending ?? { id: randomUUID(), kind: "install", packageDigest: pkg.packageDigest, targets };
    const app: AppInstallation = { manifest: pkg.manifest, packageDigest: pkg.packageDigest, packageRoot: cache,
      installedAt: new Date().toISOString(), configurationRevision: randomUUID(), enabled: false, config: configuration, memories: pkg.memories.map(({ source, ...memory }) => memory),
      descriptors: pkg.descriptors, bindings: {}, operationId: operation.id };
    updateProjectStoreGenerations(app);
    await validateProjectStores(project, app, true);
    app.bindings = bindings(app, project);
    const result = await runAppOperation({ context, project, state, id: pkg.manifest.id, operation, intent: "app_install",
      sources: new Map(pkg.memories.map(memory => [memory.path, memory.source])), afterMemoryPublish: options.afterMemoryPublish,
      ownership: Object.fromEntries(app.memories.map(memory => [memory.path, {
        id: app.manifest.id, version: app.manifest.version, assetKey: memory.key, enabled: false, packageDigest: app.packageDigest
      }])),
      commit: (next, memory) => {
        if (memory.revision) app.memoryRevision = memory.revision;
        if (memory.changeId) app.changeId = memory.changeId;
        next.installations[pkg.manifest.id] = app;
      } });
    if (result.diagnostic) return { id: pkg.manifest.id, status: "installed", enabled: false, diagnostic: result.diagnostic };
    return { id: pkg.manifest.id, version: pkg.manifest.version, status: "installed", enabled: false, next: `memsphere --project ${project.name} app enable ${pkg.manifest.id}` };
  });
  return withSharedStoreLock(project.paths.root, install);
}

/** Removes an installation and its Memory; App Store data and the Home package cache stay. */
export async function uninstallApp(context: ProjectContext, id: string, options: { target?: ResolvedProject; afterMemoryPublish?: () => Promise<void> } = {}) {
  const project = options.target ?? context.primary;
  assertWritableAppTarget(context, project);
  return withSharedStoreLock(project.paths.root, () => withAppLock(project, async () => {
    const state = await readAppState(project);
    const app = requireApp(state, id);
    const pending = resumableOperation(state, id, "uninstall", () => true);
    const dependents = Object.values(state.installations).filter(other => other.manifest.id !== id
      && other.manifest.dependencies.some(dependency => dependency.kind === "app" && dependency.id === id)).map(other => other.manifest.id);
    if (dependents.length) throw new AppError("APP_DEPENDED_ON", `Installed Apps depend on ${id}: ${dependents.join(", ")}`, { apps: dependents });
    const targets = app.memories.map(memory => ({ operation: "delete" as const, key: memory.key, path: memory.path, reference: memory.reference }));
    await assertValidCandidateMemory(project, targets, new Map());
    const operation: AppOperation = pending ?? { id: randomUUID(), kind: "uninstall", packageDigest: app.packageDigest, targets };
    const result = await runAppOperation({ context, project, state, id, operation, intent: "app_uninstall", sources: new Map(),
      afterMemoryPublish: options.afterMemoryPublish, commit: next => { delete next.installations[id]; } });
    const retainedStores = app.manifest.stores.map(store => {
      const config = appStoreConfig(project, app, store);
      return { key: store.key, ...(typeof config.directory === "string" ? { directory: config.directory } : {}) };
    });
    return { id, version: app.manifest.version, status: "uninstalled" as const, memory: { removed: targets.map(target => target.reference) },
      retainedStores, restartRequired: restartRequired(app), ...result };
  }));
}

/**
 * Replaces an installation with the same App's released content: its Memory follows the release, its configuration
 * (or `config`), enabled state and local CLI binding overrides are kept.
 */
export async function upgradeApp(context: ProjectContext, id: string, directory: string, config?: unknown, options: {
  target?: ResolvedProject; afterMemoryPublish?: () => Promise<void>;
} = {}) {
  const project = options.target ?? context.primary;
  assertWritableAppTarget(context, project);
  const pkg = await readAppPackage(directory);
  return withSharedStoreLock(project.paths.root, () => withAppLock(project, async () => {
    const state = await readAppState(project);
    const installed = requireApp(state, id);
    if (pkg.manifest.id !== id) throw new AppError("APP_ID_MISMATCH", `Directory contains App ${pkg.manifest.id}, not ${id}`, { app: pkg.manifest.id });
    const configuration = await validateAppConfig(pkg.root, pkg.manifest, config ?? installed.config);
    const pending = resumableOperation(state, id, "upgrade", operation => operation.packageDigest === pkg.packageDigest
      && canonicalAppConfig(operation.installation?.config) === canonicalAppConfig(configuration));
    const unchanged = { id, fromVersion: installed.manifest.version, toVersion: pkg.manifest.version, enabled: installed.enabled,
      memory: { created: [], updated: [], removed: [] }, restartRequired: false };
    if (!pending && pkg.packageDigest === installed.packageDigest) {
      if (canonicalAppConfig(installed.config) !== canonicalAppConfig(configuration))
        throw new AppError("APP_CONFIG_CHANGED", "The App content is unchanged; use app configure to change installation configuration");
      return { ...unchanged, status: "unchanged" as const };
    }
    const sources = new Map(pkg.memories.map(memory => [memory.path, memory.source]));
    let operation = pending;
    if (!operation) {
      const targets = diffAppMemories(installed.memories, pkg.memories.map(({ source, ...memory }) => memory));
      const dependents = Object.values(state.installations).filter(other => other.manifest.id !== id && other.manifest.dependencies.some(dependency =>
        dependency.kind === "app" && dependency.id === id && dependency.version && !semver.satisfies(pkg.manifest.version, dependency.version))).map(other => other.manifest.id);
      if (dependents.length) throw new AppError("APP_DEPENDED_ON", `Installed Apps require another version of ${id}: ${dependents.join(", ")}`, { apps: dependents });
      await assertNoAssetConflicts(project, state, pkg, installed);
      await assertNoMemoryConflicts(project, targets, installed.memories.map(memory => memory.path));
      await assertValidCandidateMemory(project, targets, sources);
      const next: AppInstallation = { ...installed, manifest: pkg.manifest, packageDigest: pkg.packageDigest, packageRoot: await cachePackage(context, pkg),
        configurationRevision: randomUUID(), config: configuration, memories: pkg.memories.map(({ source, ...memory }) => memory),
        descriptors: pkg.descriptors, operationId: randomUUID() };
      next.projectStoreGenerations = installed.projectStoreGenerations;
      updateProjectStoreGenerations(next, installed.config);
      await validateProjectStores(project, next, true);
      next.bindings = boundWithOverrides(next, project);
      if (installed.enabled) {
        const candidate = structuredClone(state);
        candidate.installations[id] = next;
        const check = await checkApp(project, id, { state: candidate });
        if (check.status !== "available") throw new AppError("APP_NOT_READY", "The new App content is not ready; the App stays at its current version", check);
      }
      operation = { id: next.operationId, kind: "upgrade", packageDigest: next.packageDigest, installation: next, targets };
    }
    const next = operation.installation!;
    const changes = appMemoryChanges(operation.targets, installed.memories);
    const result = await runAppOperation({ context, project, state, id, operation, intent: "app_upgrade", sources,
      afterMemoryPublish: options.afterMemoryPublish,
      ownership: Object.fromEntries(next.memories.map(memory => [memory.path, {
        id, version: next.manifest.version, assetKey: memory.key, enabled: next.enabled, packageDigest: next.packageDigest
      }])),
      commit: (current, memory) => {
        const committed = { ...next };
        if (memory.revision) committed.memoryRevision = memory.revision;
        if (memory.changeId && operation!.targets.length) committed.changeId = memory.changeId;
        current.installations[id] = committed;
      } });
    return { ...unchanged, status: "upgraded" as const, memory: changes, restartRequired: restartRequired(installed, next), ...result };
  }));
}
/**
 * `state` checks a candidate installation before it is written: its own Memory is not written yet, so those items
 * rely on the candidate Memory validation that precedes every App operation.
 */
export async function checkApp(project: AppProject, id: string, options: { state?: AppState } = {}): Promise<{ id: string; status: string; items: Array<{ name: string; available: boolean; message?: string }> }> {
  if (options.state) { const state = options.state; return withAppStateSnapshot(project, state, () => checkInstalledApp(project, id, true)); }
  return checkInstalledApp(project, id, false);
}
async function checkInstalledApp(project: AppProject, id: string, candidate: boolean) {
  const state = await readAppState(project), app = requireApp(state, id);
  const items: Array<{ name: string; available: boolean; message?: string }> = [];
  const add = (name: string, available: boolean, message?: string) => items.push({ name, available, message });
  add("package", await packageDigest(app.packageRoot) === app.packageDigest);
  const packages = [] as Awaited<ReturnType<typeof readAppPackage>>[];
  for (const installed of Object.values(state.installations)) {
    try { packages.push(await readAppPackage(installed.packageRoot)); }
    catch (error) { if (installed.manifest.id === id) { add("package", false, String(error)); return { id, status: "unavailable", items }; } }
  }
  if(app.manifest.entrypoints.settings) {
    const settings=packages.find(pkg=>pkg.manifest.id===id)!.views.find(view=>view.key===app.manifest.entrypoints.settings!.packageKey)!;
    add("settings-view",isViewSdkCompatible(settings.definition,VIEW_SDK_VERSION),`Host SDK ${VIEW_SDK_VERSION}; required ${settings.definition.view.sdk}`);
  }
  const catalog = new DefaultMemoryCatalog(new AppMemoryProvider(project.paths.root, project.memoryRoot));
  const entries = await listAppMemoryEntries(catalog);
  for (const entry of app.manifest.entrypoints.agent) {
    try {
      const asset = app.memories.find(memory => memory.reference === entry);
      if (asset && candidate) { add(`entrypoint:${entry}`, true); continue; }
      const current = asset ? entries.find(item => item.app?.id === id && item.app.assetKey === asset.key)?.reference : entry;
      if (!current) throw new AppError("APP_MEMORY_MISSING", `Missing entrypoint: ${entry}`);
      await catalog.resolve(current); add(`entrypoint:${entry}`, true);
    }
    catch (error) { add(`entrypoint:${entry}`, false, String(error)); }
  }
  for (const memory of app.memories) {
    if (candidate) { add(memory.reference, true); continue; }
    try { await readFile(resolve(project.memoryRoot, memory.path)); add(memory.reference, true); }
    catch (error) { if (!isMissing(error)) throw error; add(memory.reference, false); }
  }
  for (const dependency of app.manifest.dependencies.filter(d => d.kind === "app")) {
    const target = state.installations[dependency.id];
    add(`app:${dependency.id}`, Boolean(target?.enabled && (!dependency.version || semver.satisfies(target.manifest.version, dependency.version))));
  }
  for (const dependency of app.manifest.dependencies.filter(d => !["app", "cli"].includes(d.kind))) {
    try {
      if (dependency.kind === "memory") { await catalog.resolve(dependency.id); add(`memory:${dependency.id}`, true); continue; }
      const candidates = packages.flatMap<{ id: string; version: string }>(pkg => dependency.kind === "modelPackage" ? pkg.models.map(m => m.definition)
        : dependency.kind === "viewPackage" ? pkg.views.map(v => v.definition) : pkg.manifest.assets.dataExtensions);
      if (dependency.kind === "dataExtension") {
        const builtins = await import("../data/extensions/index.js");
        candidates.push(builtins.filesystemDataStoreExtension, builtins.filesystemJsonValueStoreExtension, builtins.tosJsonValueStoreExtension,
          builtins.jsonSchemaExtension, builtins.jsonSchemaMetaModelExtension, builtins.jsonSerializerExtension, builtins.rawExtension);
      }
      const found = candidates.find(candidate => candidate.id === dependency.id && (!dependency.version || semver.satisfies(candidate.version, dependency.version)));
      add(`${dependency.kind}:${dependency.id}`, Boolean(found));
    } catch (error) { add(`${dependency.kind}:${dependency.id}`, false, String(error)); }
  }
  try {
    await (await import("./backend.js")).loadAppBackend(app);
    const { createProjectModelHost } = await import("../project/models.js");
    const host = await createProjectModelHost({}, { root: project.paths.root, memoryRoot: project.memoryRoot,
      modelsDirectory: project.config.modelsDirectory, modelRegistration: project.config.modelRegistration, enableApp: id });
    const own = packages.find(pkg => pkg.manifest.id === id)!;
    for (const pack of own.models) for (const dependency of pack.definition.dependencies ?? [])
      add(`modelPackage:${dependency.id}`, packages.some(pkg => pkg.models.some(m => m.definition.id === dependency.id
        && (!dependency.version || semver.satisfies(m.definition.version, dependency.version)))));
    for (const model of own.models.flatMap(pkg => pkg.definition.models)) await host.manager.getRuntime({}, model.modelRef);
    for (const store of app.manifest.stores) await host.manager.getStore({}, `apps/${id}/${store.key}`);
    add("models-and-stores", true);
    if (own.views.length) {
      const view = await resolveViewPackageComposition({ global: { installed: own.views.map(v => ({ path: v.path })) },
        composition: { packages: app.manifest.entrypoints.view.map(entry => {
          const v = own.views.find(v => v.key === entry.packageKey)!;
          return { id: v.definition.id, version: v.definition.version, enabled: true, instance_id: entry.instanceId };
        }) }, sdkVersion: VIEW_SDK_VERSION });
      add("view", view.instances.length === app.manifest.entrypoints.view.length && view.diagnostics.every(d => d.state === "resolved"), JSON.stringify(view.diagnostics));
    }
  } catch (error) { add("composition", false, String(error)); }
  for (const cli of Object.keys(app.bindings)) {
    try { const check = await checkCli(project, cli, id, { allowDisabled: true }); add(`cli:${cli}`, check.status === "available", JSON.stringify(check.items)); }
    catch (error) { add(`cli:${cli}`, false, String(error)); }
  }
  for (const declaration of app.manifest.projectStores) {
    try { const binding = await projectStoreBinding(project, app, declaration.key); add(`project-store:${declaration.key}`, true, binding.storeId); }
    catch (error) { add(`project-store:${declaration.key}`, false, String(error)); }
  }
  return { id, status: items.every(i => i.available) ? "available" : "unavailable", items };
}
export async function configureApp(context: ProjectContext, id: string, config: unknown, target = context.primary, options: { expectedRevision?: string; enforceReadOnly?: boolean } = {}) {
  assertWritableAppTarget(context, target);
  return withSharedStoreLock(target.paths.root, () => withAppLock(target, async () => {
    const state = await readAppState(target), app = requireApp(state, id);
    assertNoPendingOperation(state, id);
    const revision = appConfigurationRevision(app);
    if (options.expectedRevision !== undefined && options.expectedRevision !== revision)
      throw new AppError("APP_CONFIG_CONFLICT", "App configuration changed; reload before saving");
    if (await packageDigest(app.packageRoot) !== app.packageDigest) throw new AppError("APP_CACHE_INVALID", "Modified App package");
    const previous = app.config;
    app.config = await validateAppConfig(app.packageRoot, app.manifest, config);
    if (options.enforceReadOnly && app.manifest.configuration)
      assertSettingsReadOnly(await readJson(await packagePath(app.packageRoot,app.manifest.configuration)), previous, app.config);
    updateProjectStoreGenerations(app, previous);
    await validateProjectStores(target, app);
    if (canonicalAppConfig(previous) === canonicalAppConfig(app.config)) return { id, status: "configured", revision, restartRequired: restartRequired(app), config: app.config };
    app.configurationRevision = randomUUID();
    app.bindings = boundWithOverrides(app, target);
    await writeAppState(target, state);
    return { id, status: "configured", revision: appConfigurationRevision(app), config: app.config, restartRequired: restartRequired(app) };
  }));
}
export async function setAppEnabled(context: ProjectContext, id: string, enabled: boolean, target = context.primary) {
  assertWritableAppTarget(context, target);
  return withSharedStoreLock(target.paths.root, () => withAppLock(target, async () => {
    const state = await readAppState(target), app = requireApp(state, id);
    assertNoPendingOperation(state, id);
    if (enabled) { const check = await checkApp(target, id); if (check.status !== "available") throw new AppError("APP_NOT_READY", "App dependencies are not ready", check); }
    app.enabled = enabled;
    await writeAppState(target, state);
    return { id, enabled, restartRequired: restartRequired(app) };
  }));
}
