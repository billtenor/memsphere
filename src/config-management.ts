import { Config } from "./data/api/config.js";
import { parseTosConnectionConfig } from "./data/extensions/tos-datastore/config.js";
import { parseTosConfig } from "./data/extensions/tos-datastore/config.js";
import { withConfigFileLock } from "./config-file-lock.js";
import { withSharedStoreLock } from "./project/shared-store-lock.js";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { mkdir, readFile, rmdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { ZodError, type z } from "zod";
import { globalConfigFileSchema, globalConfigSchema, type MemsphereConfig } from "./config.js";
import {
  acpProviderConfigSchema,
  projectControlPlaneConfigSchema,
  resolveAcpProviders,
  resolveAvailableProjectControlPlane,
  validProjectActorEntries,
  type AcpProviderConfigFile,
  type ProjectControlPlaneConfigFile
} from "./control-plane/index.js";
import { atomicWriteJson } from "./persistence.js";
import { assertModelOperationStamp, readModelOperationStamp } from "./project/model-operation.js";
import { projectConfigSchema, type ProjectConfigFile } from "./project/model.js";
import {
  normalizeInstalledViewPackagePaths,
  type GlobalViewPackagesConfig,
  type GlobalViewThemeConfig,
  type ViewCompositionConfig,
  type ProjectViewConfig
} from "./view/package-config.js";

export type ConfigFieldError = { path: string; message: string };

export type ConfigChange = {
  path: string;
  before?: unknown;
  after?: unknown;
  kind: "added" | "removed" | "changed";
};

type GlobalConfigFile = z.infer<typeof globalConfigFileSchema>;

export type GlobalConfigDocument = {
  configPath: string;
  scopeRoot: string;
  revision: string;
  source: string;
  raw: GlobalConfigFile;
};

export type ProjectConfigDocument = {
  configPath: string;
  scopeRoot: string;
  revision: string;
  source: string;
  raw: ProjectConfigFile;
  resolved: MemsphereConfig;
};

export type EditableGlobalConfigDraft = {
  language?: "zh-CN" | "en";
  view?: { host: string; port: number };
  view_packages?: GlobalViewPackagesConfig;
  view_theme?: GlobalViewThemeConfig;
  view_composition?: ViewCompositionConfig;
  acp_providers?: AcpProviderConfigFile;
  runner_agents?: import("./runner/identity.js").RunnerAgents;
};

export type EditableProjectConfigDraft = {
  dataStores?: ProjectConfigFile["dataStores"];
  modelsDirectory?: string;
  modelRegistration?: ProjectConfigFile["modelRegistration"];
  control_plane?: ProjectControlPlaneConfigFile;
  view?: ProjectViewConfig;
};

export type ProjectConfigReference = {
  name: string;
  config: ProjectConfigFile;
};

export type GlobalConfigDraftValidation = {
  valid: boolean;
  errors: ConfigFieldError[];
  candidate?: GlobalConfigFile;
  normalizedJson?: string;
  changes: ConfigChange[];
};

export type ProjectConfigDraftValidation = {
  valid: boolean;
  errors: ConfigFieldError[];
  candidate?: ProjectConfigFile;
  normalizedJson?: string;
  changes: ConfigChange[];
  resolvedPaths?: {
    modelsDirectory: string;
    memoryRoot: string;
    runsRoot: string;
    archiveRoot: string;
  };
};

export class ConfigRevisionConflictError extends Error {
  constructor(readonly expectedRevision: string, readonly actualRevision: string) {
    super(`config revision conflict: expected ${expectedRevision}; current revision is ${actualRevision}`);
  }
}

export class ConfigDraftValidationError extends Error {
  constructor(readonly errors: ConfigFieldError[]) {
    super("config draft is invalid");
  }
}

export async function readGlobalConfigDocument(configPath: string): Promise<GlobalConfigDocument> {
  const source = await readOptionalConfig(configPath);
  return {
    configPath,
    scopeRoot: dirname(configPath),
    revision: configRevision(source),
    source,
    raw: parseGlobalConfigSource(source)
  };
}

export async function readProjectConfigDocument(
  configPath: string,
  resolved: MemsphereConfig
): Promise<ProjectConfigDocument> {
  const source = await readFile(configPath, "utf8");
  return {
    configPath,
    scopeRoot: dirname(configPath),
    revision: configRevision(source),
    source,
    raw: parseProjectConfigSource(source),
    resolved
  };
}

export function editableGlobalConfigDraft(document: GlobalConfigDocument): EditableGlobalConfigDraft {
  return normalizeGlobalDraft(document.raw);
}

export function editableProjectConfigDraft(document: ProjectConfigDocument): EditableProjectConfigDraft {
  return normalizeProjectDraft(document.raw);
}

export function validateGlobalConfigDraft(
  document: GlobalConfigDocument,
  draft: EditableGlobalConfigDraft,
  projects: ProjectConfigReference[] = []
): GlobalConfigDraftValidation {
  const candidateInput = {
    ...(document.raw.tosCredentials === undefined ? {} : { tosCredentials: structuredClone(document.raw.tosCredentials) }),
    ...(draft.runner_agents === undefined ? {} : { runner_agents: structuredClone(draft.runner_agents) }),
    ...(draft.language === undefined ? {} : { language: draft.language }),
    ...(draft.view === undefined ? {} : { view: {
      ...structuredClone(draft.view),
      ...(document.raw.view?.operator_token ? { operator_token: document.raw.view.operator_token } : {})
    } }),
    ...(document.raw.debug === undefined ? {} : { debug: structuredClone(document.raw.debug) }),
    ...(draft.view_packages === undefined
      ? {}
      : { view_packages: normalizeInstalledViewPackagePaths(structuredClone(draft.view_packages)) }),
    ...(draft.view_theme === undefined ? {} : { view_theme: structuredClone(draft.view_theme) }),
    ...(draft.view_composition === undefined ? {} : { view_composition: structuredClone(draft.view_composition) }),
    ...(draft.acp_providers === undefined ? {} : { acp_providers: structuredClone(draft.acp_providers) })
  };

  try {
    const editable = editableGlobalConfigDraft(document);
    const candidate: GlobalConfigFile = globalConfigSchema.parse(candidateInput);
    candidate.acp_providers = retainUnavailableEntries(document.raw.acp_providers, editable.acp_providers, candidate.acp_providers);
    const referenceErrors = validateProjectReferences(document.raw, candidate, projects);
    if (referenceErrors.length) return { valid: false, errors: referenceErrors, changes: [] };
    const normalized = normalizeGlobalDraft(candidate);
    return {
      valid: true,
      errors: [],
      candidate,
      normalizedJson: `${JSON.stringify(normalized, null, 2)}\n`,
      changes: diffConfig(editable, normalized)
    };
  } catch (error) {
    return { valid: false, errors: configFieldErrors(error), changes: [] };
  }
}

export function validateProjectConfigDraft(
  document: ProjectConfigDocument,
  draft: EditableProjectConfigDraft,
  global: GlobalConfigFile
): ProjectConfigDraftValidation {
  const candidateInput = {
    store: structuredClone(document.raw.store),
    ...((draft.dataStores ?? document.raw.dataStores) === undefined ? {} : { dataStores: structuredClone(draft.dataStores ?? document.raw.dataStores) }),
    ...(draft.modelsDirectory === undefined ? {} : { modelsDirectory: draft.modelsDirectory }),
    ...(draft.modelRegistration === undefined ? {} : { modelRegistration: structuredClone(draft.modelRegistration) }),
    ...(draft.control_plane === undefined ? {} : { control_plane: structuredClone(draft.control_plane) }),
    ...(draft.view === undefined ? {} : { view: structuredClone(draft.view) }),
    // StoreSet state is managed by its own commands and API; settings drafts carry it unchanged.
    ...Object.fromEntries((["storeSets", "activeStoreSets", "storeBindings", "lastBindingOperation", "contextControlLocationHistory", "storeSetsMigration"] as const)
      .filter(key => document.raw[key] !== undefined).map(key => [key, structuredClone(document.raw[key])]))
  };

  try {
    const candidate = projectConfigSchema.parse(candidateInput);
    for (const id of new Set([...Object.keys(document.raw.dataStores ?? {}), ...Object.keys(candidate.dataStores ?? {})])) {
      if (/^context_control\/(runs|steps|artifacts|externals|reviews)$/.test(id) && !isDeepStrictEqual(document.raw.dataStores?.[id], candidate.dataStores?.[id]))
        throw new ConfigDraftValidationError([{ path: `dataStores.${id}`, message: "Context control Store bindings are managed by the Project initialization commands" }]);
    }
    for (const [id, binding] of Object.entries(candidate.dataStores ?? {})) {
      if (!id.trim() || /^(?:models|runs?|archives?)(?:\/|$)/.test(id) || /^(?:memsphere\/model-registrations|memsphere\/run)(?:\/|$)/.test(id))
        throw new ConfigDraftValidationError([{ path: `dataStores.${id}`, message: "Reserved or invalid Store ID" }]);
      if (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json") {
        try { if (binding.factory === "memsphere/tos") parseTosConfig(new Config(binding.config)); else parseTosConnectionConfig(new Config(binding.config)); }
        catch { throw new ConfigDraftValidationError([{ path: `dataStores.${id}.config`, message: "Invalid TOS Store configuration" }]); }
      }
    }
    for (const [id, previous] of Object.entries(document.raw.dataStores ?? {})) {
      const next = candidate.dataStores?.[id];
      if (!next) continue; // Removing a binding retains the data.
      const identity = (binding: typeof previous) => (binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json")
        ? { ...binding, config: { ...binding.config, credentials: undefined, dataTimeoutMs: undefined, controlTimeoutMs: undefined } } : binding;
      if (!isDeepStrictEqual(identity(previous), identity(next)))
        throw new ConfigDraftValidationError([{ path: `dataStores.${id}`, message: "Existing Store identity, model, mode and location cannot be changed; only TOS credential references and request timeouts are editable" }]);
    }
    // Retained roots are internal isolation state; editing a draft cannot expose old envelopes.
    if (document.raw.modelRegistration?.excludedDirectories?.length) {
      candidate.modelRegistration ??= structuredClone(document.raw.modelRegistration);
      candidate.modelRegistration.excludedDirectories = [...new Set([...(candidate.modelRegistration.excludedDirectories ?? []), ...document.raw.modelRegistration.excludedDirectories])];
    }
    const editable = editableProjectConfigDraft(document);
    if (candidate.control_plane) {
      const proposed = projectControlPlaneConfigSchema.parse(candidate.control_plane);
      const changedActors = Object.fromEntries(Object.entries(proposed.actors).filter(([id, actor]) =>
        !isDeepStrictEqual(editable.control_plane?.actors[id], actor)
      ));
      const { actorErrors } = resolveAvailableProjectControlPlane({ ...proposed, actors: changedActors }, global.acp_providers);
      if (actorErrors?.size) {
        throw new ConfigDraftValidationError([...actorErrors].map(([id, message]) => ({
          path: `control_plane.actors.${id}`, message
        })));
      }
      candidate.control_plane.actors = retainUnavailableEntries(document.raw.control_plane?.actors, editable.control_plane?.actors, proposed.actors) ?? {};
    }
    const normalized = normalizeProjectDraft(candidate);
    return {
      valid: true,
      errors: [],
      candidate,
      normalizedJson: `${JSON.stringify(normalized, null, 2)}\n`,
      changes: diffConfig(editable, normalized),
      resolvedPaths: {
        modelsDirectory: resolve(document.scopeRoot, candidate.modelsDirectory ?? "models/json-schema/draft-07"),
        memoryRoot: document.resolved.memoryRoot,
        runsRoot: document.resolved.runsRoot,
        archiveRoot: document.resolved.archiveRoot
      }
    };
  } catch (error) {
    return { valid: false, errors: configFieldErrors(error), changes: [] };
  }
}

export async function writeGlobalConfigDraft(input: {
  document: GlobalConfigDocument;
  expectedRevision: string;
  draft: EditableGlobalConfigDraft;
  projects?: ProjectConfigReference[] | (() => Promise<ProjectConfigReference[]>);
}): Promise<GlobalConfigDocument> {
  return withConfigFileLock(input.document.configPath, async () => {
    const latest = await readGlobalConfigDocument(input.document.configPath);
    assertExpectedRevision(input.expectedRevision, latest.revision);
    const projects = typeof input.projects === "function" ? await input.projects() : input.projects;
    const validation = validateGlobalConfigDraft(latest, input.draft, projects);
    if (!validation.valid || !validation.candidate) throw new ConfigDraftValidationError(validation.errors);
    await atomicWriteJson(latest.configPath, validation.candidate);
    return readGlobalConfigDocument(latest.configPath);
  });
}

export async function writeGlobalOperatorToken(input: {
  document: GlobalConfigDocument;
  expectedRevision: string;
  token?: string;
}): Promise<GlobalConfigDocument> {
  return withConfigFileLock(input.document.configPath, async () => {
    const latest = await readGlobalConfigDocument(input.document.configPath);
    assertExpectedRevision(input.expectedRevision, latest.revision);
    const view = latest.raw.view ?? { host: "127.0.0.1", port: 0 };
    const candidate = globalConfigFileSchema.parse({
      ...structuredClone(latest.raw),
      view: {
        host: view.host,
        port: view.port,
        ...(input.token ? { operator_token: input.token } : {})
      }
    });
    await atomicWriteJson(latest.configPath, candidate);
    return readGlobalConfigDocument(latest.configPath);
  });
}

export async function writeProjectConfigDraft(input: {
  document: ProjectConfigDocument;
  expectedRevision: string;
  draft: EditableProjectConfigDraft;
  globalConfigPath: string;
  migrateModelRegistrations?: boolean;
}): Promise<ProjectConfigDocument> {
  const [baseline, globalBaseline] = await Promise.all([
    readProjectConfigDocument(input.document.configPath, input.document.resolved),
    readGlobalConfigDocument(input.globalConfigPath)
  ]);
  assertExpectedRevision(input.expectedRevision, baseline.revision);
  const validation = validateProjectConfigDraft(baseline, input.draft, globalBaseline.raw);
  if (!validation.valid || !validation.candidate) throw new ConfigDraftValidationError(validation.errors);
  const candidate = validation.candidate;
  const stamp = await readModelOperationStamp(baseline.scopeRoot);
  const { validateBusinessBindings, preflightBusinessBinding } = await import("./project/business-stores.js");
  const { planBindingChange } = await import("./project/store-sets/ledger.js");
  const placements = async (root: string, project: ProjectConfigFile) => { await validateBusinessBindings(root, project); };
  const preview = await planBindingChange(baseline.scopeRoot, projectConfigSchema.parse(baseline.raw), candidate, { writer: "settings", validatePlacements: placements });
  const directories = await validateBusinessBindings(baseline.scopeRoot, preview.config);
  const added = Object.entries(candidate.dataStores ?? {}).filter(([id]) => !Object.hasOwn(baseline.raw.dataStores ?? {}, id));
  if (added.length) {
    const { createProjectModelHost } = await import("./project/models.js");
    const host = await createProjectModelHost({}, { root: baseline.scopeRoot, ...candidate });
    for (const [id, binding] of added) {
      const runtime = await host.runtime(binding.model);
      if (binding.kind === "value") {
        const { assertJsonDescriptor } = await import("./data/extensions/json-serializer/index.js");
        assertJsonDescriptor(runtime.descriptor.root);
      }
      await preflightBusinessBinding({}, baseline.scopeRoot, id, binding, runtime, directories.get(id), async ref => {
        if (ref.source === "env") { const { resolveEnvironmentCredentials } = await import("./data/extensions/tos-datastore/config.js"); return resolveEnvironmentCredentials(ref); }
        const { decryptTosCredential } = await import("./tos-credential-codec.js");
        return decryptTosCredential(ref.id, globalBaseline.raw.tosCredentials);
      });
    }
  }
  // Network reads have finished. Hold only short local config CAS locks while publishing.
  return withSharedStoreLock(input.document.scopeRoot, () => withConfigFileLock(input.globalConfigPath, () => withConfigFileLock(input.document.configPath, async () => {
    const [latest, global] = await Promise.all([
      readProjectConfigDocument(input.document.configPath, input.document.resolved),
      readGlobalConfigDocument(input.globalConfigPath)
    ]);
    assertExpectedRevision(baseline.revision, latest.revision);
    assertExpectedRevision(globalBaseline.revision, global.revision);
    await assertModelOperationStamp(baseline.scopeRoot, stamp);
    // Identities live in the binding ledger: new Stores get a fresh generation, removals drop theirs.
    const planned = await planBindingChange(latest.scopeRoot, projectConfigSchema.parse(latest.raw), candidate, { writer: "settings", validatePlacements: placements });
    Object.assign(candidate, planned.config);
    for (const key of ["storeBindings", "lastBindingOperation", "contextControlLocationHistory"] as const) if (planned.config[key] === undefined) delete candidate[key];
    const { validateModelStoragePaths } = await import("./project/model-storage-paths.js");
    await validateModelStoragePaths({ root: latest.scopeRoot, modelsDirectory: candidate.modelsDirectory, modelRegistration: candidate.modelRegistration });
    const { prepareModelRegistrationMigration, DEFAULT_MODEL_REGISTRATION_CONFIG } = await import("./project/model-registration.js");
    const migration = await prepareModelRegistrationMigration({}, { root: latest.scopeRoot, modelsDirectory: latest.raw.modelsDirectory, modelRegistration: latest.raw.modelRegistration }, candidate.modelRegistration ?? DEFAULT_MODEL_REGISTRATION_CONFIG, { migrate: input.migrateModelRegistrations });
    if (migration.migrated) candidate.modelRegistration = { ...(candidate.modelRegistration ?? structuredClone(DEFAULT_MODEL_REGISTRATION_CONFIG)), excludedDirectories: migration.excludedDirectories };
    const created: string[] = [];
    try {
      for (const [id] of added) {
        const directory = directories.get(id);
        if (!directory) continue;
        let parent = directory;
        while (true) {
          try { await stat(parent); break; }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
          created.push(parent); parent = dirname(parent);
        }
        await mkdir(directory, { recursive: true });
      }
      await atomicWriteJson(latest.configPath, candidate);
    } catch (error) {
      // A rename may have committed even when subsequent durability work failed.
      const saved = await readProjectConfigDocument(latest.configPath, latest.resolved);
      if (JSON.stringify(saved.raw) === JSON.stringify(candidate)) return saved;
      for (const path of created) { try { await rmdir(path); } catch { /* Never remove a nonempty or replaced directory. */ } }
      throw error;
    }
    return readProjectConfigDocument(latest.configPath, latest.resolved);
  })));
}

export function configRevision(source: string | Buffer): string {
  return `sha256:${createHash("sha256").update(source).digest("hex")}`;
}

function assertExpectedRevision(expected: string, actual: string): void {
  if (expected !== actual) throw new ConfigRevisionConflictError(expected, actual);
}

function validateProjectReferences(
  previous: GlobalConfigFile,
  candidate: GlobalConfigFile,
  projects: ProjectConfigReference[]
): ConfigFieldError[] {
  const errors: ConfigFieldError[] = [];
  const removed = Object.keys(previous.acp_providers ?? {})
    .filter((provider) => !Object.hasOwn(candidate.acp_providers ?? {}, provider));
  for (const provider of removed) {
    for (const project of projects) {
      for (const [actorId, actor] of Object.entries(validProjectActorEntries(project.config.control_plane?.actors ?? {}))) {
        if (actor.kind !== "agent" || actor.agent?.provider !== provider) continue;
        errors.push({
          path: `acp_providers.${provider}`,
          message: `ACP Provider "${provider}" is referenced by Project "${project.name}" Actor "${actorId}"`
        });
      }
    }
  }
  return errors;
}

async function readOptionalConfig(path: string): Promise<string> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isCode(error, "ENOENT")) return "{}\n";
    throw error;
  }
}

function parseGlobalConfigSource(source: string): GlobalConfigFile {
  try {
    return globalConfigFileSchema.parse(JSON.parse(source));
  } catch (error) {
    // JSON parser excerpts can contain an encryption key or ciphertext.
    if (error instanceof SyntaxError) throw new ConfigDraftValidationError([{ path: "", message: "Home configuration is not valid JSON" }]);
    throw parseConfigError(error);
  }
}

export function parseProjectConfigSource(source: string): ProjectConfigFile {
  try {
    return projectConfigSchema.parse(JSON.parse(source));
  } catch (error) {
    throw parseConfigError(error);
  }
}

function normalizeGlobalDraft(global: GlobalConfigFile): EditableGlobalConfigDraft {
  const { errors } = resolveAcpProviders(global.acp_providers);
  const acpProviders = global.acp_providers === undefined ? undefined : acpProviderConfigSchema.parse(
    Object.fromEntries(Object.entries(global.acp_providers).filter(([id]) => !errors.has(id)))
  );
  return {
    ...(global.runner_agents === undefined ? {} : { runner_agents: structuredClone(global.runner_agents) }),
    ...(global.language === undefined ? {} : { language: global.language }),
    ...(global.view === undefined ? {} : { view: { host: global.view.host, port: global.view.port } }),
    ...(global.view_packages === undefined
      ? {}
      : { view_packages: structuredClone(global.view_packages) }),
    ...(global.view_theme === undefined ? {} : { view_theme: structuredClone(global.view_theme) }),
    ...(global.view_composition === undefined ? {} : { view_composition: structuredClone(global.view_composition) }),
    ...(acpProviders === undefined ? {} : { acp_providers: acpProviders })
  };
}

function normalizeProjectDraft(project: ProjectConfigFile): EditableProjectConfigDraft {
  return {
    ...(project.dataStores === undefined ? {} : { dataStores: structuredClone(project.dataStores) }),
    ...(project.modelsDirectory === undefined ? {} : { modelsDirectory: project.modelsDirectory }),
    ...(project.modelRegistration === undefined ? {} : { modelRegistration: structuredClone(project.modelRegistration) }),
    ...(project.control_plane === undefined
      ? {}
      : { control_plane: {
        runner: structuredClone(project.control_plane.runner),
        actors: validProjectActorEntries(project.control_plane.actors)
      } }),
    ...(project.view === undefined ? {} : { view: structuredClone(project.view) })
  };
}

// Entries withheld from the settings UI may contain invalid or sensitive fields.
// Keep them on disk unless the user supplies a valid replacement.
function retainUnavailableEntries(
  previous: Record<string, unknown> | undefined,
  editable: Record<string, unknown> | undefined,
  proposed: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const unavailable = Object.entries(previous ?? {}).filter(([id]) => !Object.hasOwn(editable ?? {}, id));
  return unavailable.length ? { ...Object.fromEntries(unavailable), ...proposed } : proposed;
}

function parseConfigError(error: unknown): Error {
  if (error instanceof ConfigDraftValidationError) return error;
  if (error instanceof SyntaxError) {
    return new ConfigDraftValidationError([{ path: "", message: error.message }]);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function configFieldErrors(error: unknown): ConfigFieldError[] {
  if (error instanceof ConfigDraftValidationError) return error.errors;
  if (error instanceof ZodError) {
    return error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
  }
  return [{ path: "", message: error instanceof Error ? error.message : String(error) }];
}

function diffConfig(before: unknown, after: unknown, path = ""): ConfigChange[] {
  if (Object.is(before, after)) return [];
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].sort().flatMap((key) => {
      const childPath = path ? `${path}.${key}` : key;
      if (!Object.hasOwn(before, key)) {
        return [{ path: childPath, after: structuredClone(after[key]), kind: "added" as const }];
      }
      if (!Object.hasOwn(after, key)) {
        return [{ path: childPath, before: structuredClone(before[key]), kind: "removed" as const }];
      }
      return diffConfig(before[key], after[key], childPath);
    });
  }
  if (Array.isArray(before) && Array.isArray(after) && JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{
    path,
    ...(before === undefined ? {} : { before: structuredClone(before) }),
    ...(after === undefined ? {} : { after: structuredClone(after) }),
    kind: before === undefined ? "added" : after === undefined ? "removed" : "changed"
  }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === code);
}
