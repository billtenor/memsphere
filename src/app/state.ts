import { AsyncLocalStorage } from "node:async_hooks";
import { resolve } from "node:path";
import { z } from "zod";
import { atomicWriteJson, withFileLock } from "../persistence.js";
import type { ProjectContext, ResolvedProject } from "../project/resolver.js";
import { AppError, appManifestSchema, cliBindingSchema, cliDescriptorSchema } from "./contracts.js";
import { digest, isMissing, readJson } from "./files.js";

const memoryAsset = z.object({ key: z.string(), path: z.string(), reference: z.string(), digest: z.string() }).strict();
export const installationSchema = z.object({
  manifest: appManifestSchema, packageDigest: z.string(), packageRoot: z.string(),
  installedAt: z.string(), enabled: z.boolean(), config: z.record(z.unknown()),
  memories: z.array(memoryAsset), descriptors: z.array(cliDescriptorSchema),
  bindings: z.record(cliBindingSchema), operationId: z.string(), memoryRevision: z.string().optional(), changeId: z.string().optional(),
  bindingOverrides: z.record(cliBindingSchema).optional(),
  configurationRevision: z.string().uuid().optional(),
  projectStoreGenerations: z.record(z.string().uuid()).optional()
}).strict();
const operationTarget = z.object({
  operation: z.enum(["write", "delete"]), key: z.string(), path: z.string(), reference: z.string(), digest: z.string().optional()
}).strict();
/**
 * An unfinished App operation is the authoritative input of its retry: the release it applies, its Memory targets
 * and, for an upgrade, the complete installation it commits (configuration included). Records written before
 * upgrade and uninstall existed have no kind and list `memories` instead of targets: they are installations that
 * create every Memory asset.
 */
const operationSchema = z.object({
  id: z.string(), kind: z.enum(["install", "upgrade", "uninstall"]).default("install"), packageDigest: z.string(),
  memories: z.array(memoryAsset).optional(), targets: z.array(operationTarget).optional(),
  installation: installationSchema.optional(),
  changeId: z.string().optional(), error: z.string().optional()
}).strict().refine(operation => operation.targets || operation.memories, "An App operation lists its Memory targets")
  .transform(({ memories, ...operation }) => ({ ...operation,
    targets: operation.targets ?? memories!.map(memory => ({ operation: "write" as const, ...memory })) }));
export const appStateSchema = z.object({
  schemaVersion: z.literal(1), revision: z.number().int().nonnegative(), memoryRoot: z.string(),
  installations: z.record(installationSchema),
  operations: z.record(operationSchema)
}).strict();
export type AppState = z.infer<typeof appStateSchema>;
export type AppInstallation = z.infer<typeof installationSchema>;
export type AppOperation = AppState["operations"][string];
export type AppOperationTarget = AppOperation["targets"][number];
export type AppOperationKind = AppOperation["kind"];
export type AppProject = Pick<ResolvedProject, "name" | "paths" | "memoryRoot" | "config">;
export function appStatePath(project: Pick<AppProject, "paths" | "memoryRoot">): string {
  return resolve(project.paths.root, "apps", digest(resolve(project.memoryRoot)), "state.json");
}
export function appLockPath(project: Pick<AppProject, "paths" | "memoryRoot">): string { return `${appStatePath(project)}.lock`; }
const stateSnapshots = new AsyncLocalStorage<{ path: string; state: AppState }>();
/** Reads inside `action` see `state` instead of the file: checks a candidate installation before anything is written. */
export function withAppStateSnapshot<T>(project: Pick<AppProject, "paths" | "memoryRoot">, state: AppState, action: () => Promise<T>): Promise<T> {
  return stateSnapshots.run({ path: appStatePath(project), state }, action);
}
export async function readAppState(project: Pick<AppProject, "paths" | "memoryRoot">): Promise<AppState> {
  const snapshot = stateSnapshots.getStore();
  if (snapshot?.path === appStatePath(project)) return structuredClone(snapshot.state);
  try {
    const state = appStateSchema.parse(await readJson(appStatePath(project)));
    if (state.memoryRoot !== resolve(project.memoryRoot)) throw new Error("Memory scope mismatch");
    return state;
  } catch (error) {
    if (isMissing(error)) return { schemaVersion: 1, revision: 0, memoryRoot: resolve(project.memoryRoot), installations: {}, operations: {} };
    throw new AppError("APP_STATE_INVALID", "Cannot read App installation state; refusing to infer unowned Memory", { cause: String(error) });
  }
}
export async function writeAppState(project: Pick<AppProject, "paths" | "memoryRoot">, state: AppState): Promise<void> {
  state.revision++;
  await atomicWriteJson(appStatePath(project), appStateSchema.parse(state));
}
export function withAppLock<T>(project: Pick<AppProject, "paths" | "memoryRoot">, action: () => Promise<T>): Promise<T> {
  return withFileLock(appLockPath(project), action);
}
export function assertWritableAppTarget(context: ProjectContext, project: ResolvedProject): void {
  if (project.name !== context.primary.name || project.paths.root !== context.primary.paths.root || project.memoryRoot !== context.primary.memoryRoot)
    throw new AppError("APP_READ_ONLY_SOURCE", `Cannot write Mounted source: ${project.name}`, { project: project.name, role: "mounted" });
}
export function requireApp(state: AppState, id: string): AppInstallation {
  if (!Object.hasOwn(state.installations, id)) throw new AppError("APP_NOT_FOUND", `App is not installed: ${id}`);
  return state.installations[id];
}
export function pendingAppOperationError(id: string, operation: AppOperation, message = "Finish the unfinished App operation first"): AppError {
  return new AppError("APP_INSTALL_PENDING", message, { app: id, operation: operation.kind });
}
/** Changes to an installation wait until its unfinished upgrade or uninstall completes. */
export function assertNoPendingOperation(state: AppState, id: string): void {
  const operation = state.operations[id];
  if (operation) throw pendingAppOperationError(id, operation, `Finish the unfinished App ${operation.kind} first: ${id}`);
}
/** Memory paths an unfinished operation reserves: its targets and every Memory of the installation it replaces. */
export function reservedAppMemory(state: AppState): Map<string, { app: string; operation: AppOperation }> {
  const reserved = new Map<string, { app: string; operation: AppOperation }>();
  for (const [app, operation] of Object.entries(state.operations)) {
    for (const path of [...operation.targets.map(target => target.path), ...(state.installations[app]?.memories ?? []).map(memory => memory.path)])
      reserved.set(path, { app, operation });
  }
  return reserved;
}

/** Stable for legacy installations; reads never migrate installation state. */
export function canonicalAppConfig(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalAppConfig).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalAppConfig((value as Record<string,unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
export function appConfigurationRevision(app: AppInstallation): string {
  return app.configurationRevision ?? digest(canonicalAppConfig([app.operationId, app.packageDigest, app.config]));
}
