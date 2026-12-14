import { canonicalAppConfig } from "../app/state.js";
import { decodeRunListCursor, encodeRunListCursor, filterRuns, parseRunListFilter, type RunListFilter } from "../context_control/run-query.js";
import { appSettingsCompositions } from "../app/settings-composition.js";
import { VIEW_SDK_VERSION } from "../view/view-sdk.js";
import { listAppSettings, readAppSettings, previewAppSettings } from "../app/settings.js";
import { configureApp } from "../app/install.js";
import { resolveProjectContext } from "../project/resolver.js";
import { reviewCommentId, reviewNodeProgress } from "../review-nodes.js";
import { daemonControl, daemonStatus, ensureDaemon, writeViewIntent } from "../daemon/service.js";
import { agentTypes, detectRunnerAgents } from "../runner/identity.js";
import { commandFacts, savedResult } from "./output.js";
import { daemonStatusSchema, publicDaemonStatus } from "../daemon/public-status.js";
import { withContextControlViewRead } from "../project/context-control-access.js";
import { readRun } from "../run/store.js";
import { isGraphRun } from "../context_control/graph-runtime.js";
import { isModelReviewHandle } from "../context_control/exploration-review.js";
import { openContextControl } from "../project/context-control.js";
import { contextRunDetailPayload, contextRunPayload, contextRunSummaries, contextRunSummary, assertUniqueRunSources } from "../context_control/view.js";
import { createContextRunReader } from "../project/context-run-summaries.js";
import { closeRunCommandStates } from "../home/command-state-store.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { gzipSync } from "node:zlib";
import { access, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import MarkdownIt from "markdown-it";
import { ZodError, type ZodIssue } from "zod";
import { builtinModuleCatalog } from "../module/builtin-catalog.js";
import { appProjectFromRoot, appViewComposition } from "../app/composition.js";
import { invokeAppOperation } from "../app/backend.js";
import { AppError } from "../app/contracts.js";
import { isViewSdkCompatible, readModuleManifest, resolveModuleViewEntry } from "../module/manifest.js";
import {
  resolveViewPackageComposition,
  ViewPackageAssetRegistry,
  type ResolvedViewPackageComposition
} from "../module/package-registry.js";
import { archiveRun, restoreRun } from "../archive/store.js";
import { dispatchArtifactReviewAgents } from "../acp/dispatcher.js";
import { agentActivityDelta, readAgentActivitySnapshot } from "../acp/activity.js";
import { requireRunContent } from "../project/run-data.js";
import { detectAcpProviderInstances } from "../acp/detection.js";
import {
  defaultAcpProviderInstance,
  listAcpProviderDefinitions
} from "../acp/catalog.js";
import {
  artifactReviewAssignmentId,
  artifactReviewFailureCategory,
  artifactReviewRoundControlPlane,
  repeatedArtifactReviewAdvisories,
  type ArtifactReviewAgentAttempt,
  type ArtifactReviewSubmittedOpinion,
  type ArtifactReviewVote
} from "../artifact-review.js";
import { type MemsphereConfig, readProjectConfig, readViewConfig } from "../config.js";
import { configurableViewSlotIdForCell, configurableViewSlots } from "../view/package-config.js";
import { homePaths, resolveMemsphereHome } from "../home.js";
import { listRegisteredProjects } from "../project/registry.js";
import {
  ConfigDraftValidationError,
  ConfigRevisionConflictError,
  editableGlobalConfigDraft,
  editableProjectConfigDraft,
  parseProjectConfigSource,
  readGlobalConfigDocument,
  readProjectConfigDocument,
  validateGlobalConfigDraft,
  validateProjectConfigDraft,
  writeGlobalConfigDraft,
  writeGlobalOperatorToken,
  writeProjectConfigDraft,
  type EditableGlobalConfigDraft,
  type EditableProjectConfigDraft,
  type GlobalConfigDocument,
  type ProjectConfigDocument,
  type ProjectConfigReference
} from "../config-management.js";
import { authorizeArtifactOperation, listPermissionDefinitions, resolveAcpProviders, validProjectActorEntries } from "../control-plane/index.js";
import { listMemoryFiles, readMemoryFile, readMemoryFileSummary } from "../memory/store.js";
import { memoryKinds, type MemoryKind } from "../memory/kinds.js";
import { parseMemoryYaml } from "../memory/yaml.js";
import { resolveRuleParts, RuleResolutionError, type RuleLookup } from "../memory/rules.js";
import { toEffectiveRuleDisplayTree, toEffectiveRuleDisplayValue } from "../memory/serializer.js";
import {
  abandonMemoryChange,
  addMemoryChangeScope,
  archiveMemoryChange,
  createMemoryChangeComment,
  createMarketMemoryChange,
  createViewMemoryChange,
  deleteMemoryChangeComment,
  MemoryChangeIntegrityError,
  MemoryChangePreviewCache,
  listMemoryChangesBestEffort,
  readMemoryChange,
  updateMemoryChangeComment,
  withMemoryChangeDetailSnapshot,
  type MemoryChangeActor,
  type MemoryChangeSet
} from "../memory/changeset.js";
import { readBundledSystemMemories } from "../reserved/store.js";
import { EmbeddedChangeAmbiguityError } from "../memory/embedded-bindings.js";
import {
  countMemoryMarket,
  listMemoryMarket,
  MarketMemoryNameConflictError,
  planMemoryMarketImport
} from "../market/store.js";
import {
  abandonRun,
  ArtifactAuthorizationFailure,
  ArtifactReviewConflictError,
  ArtifactReviewSubmissionConflictError,
  artifactReviewForActor,
  buildRunBindingSnapshot,
  buildSchemaWritingSnapshot,
  currentArtifactReview,
  ensureCurrentSchemaDraft,
  findArtifactReview,
  listRuns,
  listRunSummaries,
  parseRunState,
  readArtifactReviewForActor,
  retryArtifactReviewAgentAssignment,
  resolveArtifactReviewComment,
  submitArtifactReviewAssignment,
  updateRunSlotBinding,
  updateArtifactReviewDraft,
  type ArtifactReviewDraftInput,
  type ArtifactReviewContext,
  type RunState,
  type RunStep
} from "../context_control/review-repository.js";
import {
  renderViewHostHtml,
  viewRuntimeBundlePath,
  viewSdkBundlePath,
  type ViewHostBootInstance
} from "../view/host.js";
import { rewriteGlobalStyleUrls, scopePackageStyle, validateGlobalStyle } from "../view/global-style-contract.js";
import { viewCompositionDigest } from "../view/package-config.js";
import { validateViewThemePalette, VIEW_THEME_HOME_LAYER } from "../view/theme.js";
import { coreViewRoutes } from "../view/core-routes.js";
import {
  localizeAcpProviderDefinition,
  localizeAcpProviderDetection,
  formatViewMessage,
  resolveViewLocale
} from "../view/locales/index.js";
import {
  clearViewServiceState,
  getViewServiceStatus,
  restartViewService,
  createSettingsToken,
  isLoopbackHost,
  startViewService,
  stopViewService,
  viewServiceStatePath,
  viewServiceUrl,
  writeViewServiceState
} from "../view/service.js";

/** A missing Run may belong to a context_control location that is not active now. */
const RUN_NOT_FOUND_HINT = "Run not found. Run records come from the active StoreSet; if it was just switched, check Settings > Business Stores and switch back to the original location.";
const markdown = createMarkdownRenderer();

type ViewServeOptions = {
  config?: string;
  state?: string;
};

type MemoryPayload = {
  memoryRoot: string;
  actorNames: Record<string, string>;
  actorKinds: Record<string, "human" | "agent">;
  source: {
    mode: "formal" | "changeset";
    changeId?: string;
    storeType?: "managed" | "embedded";
    baseRevision?: string;
    updatedAt?: string;
    valid?: boolean;
    issues?: Array<{ path: string; message: string; line?: number; column?: number }>;
  };
  memories: Array<{
    id: string;
    kind: string;
    path: string;
    system: boolean;
    names?: string[];
    entity?: unknown;
    error?: MemoryLoadError;
  }>;
};

type MemoryLoadError = {
  message: string;
  issues: string[];
};

export async function viewStartCommand() {
  const config = await readViewStartupConfig();
  await writeViewIntent("running", config.configPath);
  await ensureDaemon();
  const result = await daemonControl("view-start");
  if (result.view.error) throw Object.assign(new Error("View could not start."), { code: "VIEW_UNAVAILABLE" });
  return commandFacts(() => daemonStatusSchema.parse(publicDaemonStatus(result)), { saved: savedResult("view", ["view", "status"]) });
}
export async function viewStopCommand() {
  await writeViewIntent("stopped");
  await daemonControl("view-stop");
  const status = await daemonStatus();
  return commandFacts(() => daemonStatusSchema.parse(publicDaemonStatus(status)), { saved: savedResult("view", ["view", "status"]) });
}
export async function viewRestartCommand() {
  const config = await readViewStartupConfig();
  await writeViewIntent("running", config.configPath);
  await ensureDaemon();
  const result = await daemonControl("view-restart");
  if (result.view.error) throw Object.assign(new Error("View could not restart."), { code: "VIEW_UNAVAILABLE" });
  return commandFacts(() => daemonStatusSchema.parse(publicDaemonStatus(result)), { saved: savedResult("view", ["view", "status"]) });
}
export async function viewStatusCommand() {
  const status = await daemonStatus();
  return commandFacts(() => daemonStatusSchema.parse(publicDaemonStatus(status)));
}

export async function viewServeCommand(options: ViewServeOptions): Promise<void> {
  const config = await readViewConfig(options.config);
  const host = config.view.host;
  const port = config.view.port;
  const statePath = options.state ?? viewServiceStatePath(config);
  const runningDocument = await readGlobalSettingsDocument(config);
  const settingsToken = isLoopbackHost(host)
    ? undefined
    : config.view.operatorToken ?? createSettingsToken();
  const server = createViewServer(config, {
    runningRevision: runningDocument.revision,
    settingsToken
  });

  server.on("error", async (error) => {
    await clearViewServiceState(statePath, process.pid);
    console.error(`error: failed to start view server: ${error.message}`);
    process.exitCode = 1;
  });

  server.listen(port, host, async () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address ? address.port : port;
    await clearViewServiceState(statePath);
    await writeViewServiceState(statePath, {
      pid: process.pid,
      host,
      port: actualPort,
      startedAt: new Date().toISOString(),
      configPath: config.configPath,
      settingsToken
    });
    console.log(`memsphere view running at http://${host}:${actualPort}`);
    console.log(`memoryRoot: ${config.memoryRoot}`);
  });

  const close = async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    await clearViewServiceState(statePath, process.pid);
  };
  process.once("SIGTERM", () => void close());
  process.once("SIGINT", () => void close());
}

export type ViewDevelopmentModule = Readonly<{
  assetPath: `/assets/dev-modules/${string}.js`;
  source: string;
  instance: ViewHostBootInstance;
  pagePaths: readonly string[];
}>;

type ViewServerOptions = {
  runningRevision?: string;
  settingsToken?: string;
  developmentModules?: readonly ViewDevelopmentModule[];
};

type ViewCompositionBootEntry = Readonly<{
  projectId: string;
  globalRevision: string;
  appConfigurations: ReadonlyMap<string,string>;
  viewPackages: MemsphereConfig["viewPackages"];
  viewTheme: MemsphereConfig["viewTheme"];
  viewComposition: MemsphereConfig["viewComposition"];
  digest: string;
  composition: Promise<ResolvedViewPackageComposition>;
  externalInstances: Promise<readonly ViewHostBootInstance[]>;
}>;

type ViewCompositionBootSnapshot = Readonly<{
  globalRevision: string;
  globalDigest: string;
  registeredProjectIds: ReadonlySet<string>;
  entries: ReadonlyMap<string, ViewCompositionBootEntry>;
}>;

class ViewMemoryCache {
  readonly previews = new MemoryChangePreviewCache();
  readonly #contextRunReaders = new Map<string, ReturnType<typeof createContextRunReader>>();
  readonly #filesByRoot = new Map<string, Map<string, { kind: MemoryKind; path: string }>>();

  async contextRunSummaries(config: MemsphereConfig) {
    if (!config.project) return [];
    const root = resolve(config.scopeRoot);
    let read = this.#contextRunReaders.get(root);
    if (!read) { read = createContextRunReader(root, { isolateCorruptRecords: true }); this.#contextRunReaders.set(root, read); }
    return (await read()).map(contextRunSummary);
  }

  replaceIndex(memoryRoot: string, files: Map<string, { kind: MemoryKind; path: string }>): void {
    this.#filesByRoot.set(memoryRoot, files);
  }

  async find(memoryRoot: string, memoryId: string): Promise<{ kind: MemoryKind; path: string } | undefined> {
    const cached = this.#filesByRoot.get(memoryRoot)?.get(memoryId);
    if (cached) {
      try {
        const summary = await readMemoryFileSummary(cached.kind, cached.path);
        if (`${summary.kind}/${summary.names[0]}` === memoryId) return cached;
      } catch {
        // Rebuild below if a formal Memory changed after its summary was loaded.
      }
    }
    const rebuilt = await buildMemoryFileIndex(memoryRoot);
    this.#filesByRoot.set(memoryRoot, rebuilt);
    return rebuilt.get(memoryId);
  }

  async clear(): Promise<void> {
    this.#filesByRoot.clear();
    await this.previews.clear();
  }

  async dispose(): Promise<void> {
    this.#contextRunReaders.clear();
    this.#filesByRoot.clear();
    await this.previews.dispose();
  }
}

export function createViewServer(config: MemsphereConfig, options: ViewServerOptions = {}) {
  for (const module of options.developmentModules ?? []) {
    if (!/^\/assets\/dev-modules\/[a-z0-9._-]+\.js$/.test(module.assetPath)) {
      throw new Error(`Invalid development Module asset path: ${module.assetPath}`);
    }
    if (module.instance.pluginPath !== module.assetPath) {
      throw new Error(`Development Module instance asset mismatch: ${module.instance.module.moduleId}`);
    }
    if (module.pagePaths.some(path => !path.startsWith("/") || path.includes(".."))) {
      throw new Error(`Invalid development Module page path: ${module.instance.module.moduleId}`);
    }
  }
  const viewCache = new ViewMemoryCache();
  const packageAssets = new ViewPackageAssetRegistry();
  const compositionBootSnapshot = captureViewCompositionBootSnapshot(config, packageAssets);
  void systemMemoryReferences().catch(() => {
    systemMemoryReferencesPromise = undefined;
  });
  const server = createServer(async (request, response) => {
    try {
      await handleRequest(request, response, config, options, viewCache, packageAssets, compositionBootSnapshot);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 500, {
        ...(error instanceof MemoryChangeIntegrityError ? { code: error.code } : {}),
        error: message
      });
    }
  });
  server.once("close", () => void viewCache.dispose());
  return server;
}

async function handleRequest(
  request: IncomingMessage,
  response: ServerResponse,
  config: MemsphereConfig,
  options: ViewServerOptions,
  viewCache: ViewMemoryCache,
  packageAssets: ViewPackageAssetRegistry,
  compositionBootSnapshotPromise: Promise<ViewCompositionBootSnapshot>
): Promise<void> {
  const compositionBootSnapshot = await compositionBootSnapshotPromise;
  const url = new URL(request.url ?? "/", "http://localhost");
  const requestedPathname = url.pathname;
  const scopedApi = url.pathname === "/api/projects/select"
    ? undefined
    : matchProjectScopedPath(url.pathname, "/api/projects/");
  const scopedPage = scopedApi ? undefined : matchProjectScopedPath(url.pathname, "/projects/");
  const projectScope = scopedApi ?? scopedPage;
  if (projectScope) {
    const startupProjectId = config.project?.name ?? "memsphere";
    if (projectScope.projectId !== startupProjectId || compositionBootSnapshot.registeredProjectIds.has(projectScope.projectId)) {
      const projects = await listRegisteredProjects(config.homeRoot ?? resolveMemsphereHome());
      if (!projects.some(project => project.name === projectScope.projectId && !project.missing)) {
        sendJson(response, 404, { code: "project_not_found", error: `Project not found: ${projectScope.projectId}` });
        return;
      }
    }
    if (projectScope.projectId !== startupProjectId) {
      config = await readProjectConfig(projectScope.projectId, config.homeRoot);
    }
    if (scopedApi) url.pathname = `/api${scopedApi.remainder === "/" ? "" : scopedApi.remainder}`;
  }
  const { memoryRoot, runsRoot } = config;
  const archiveRoot = config.archiveRoot;

  const appSettings = url.pathname.match(/^\/api\/settings\/apps(?:\/([^/]+)(?:\/(validate))?)?$/);
  if (scopedApi && appSettings && ["GET", "POST", "PUT"].includes(request.method ?? "")) {
    if (!authorizeSettingsRequest(request, response, config, options, request.method !== "GET")) return;
    response.setHeader("Cache-Control", "no-store");
    try {
      const context = await resolveProjectContext({home:config.homeRoot, project:projectScope!.projectId, memoryScope:"canonical"});
      if (resolve(context.primary.memoryRoot) !== resolve(config.memoryRoot)) throw new AppError("APP_READ_ONLY_SOURCE", "Project Memory scope differs from the View scope");
      const id = appSettings[1] ? decodeURIComponent(appSettings[1]) : undefined;
      if (!id && request.method === "GET") { sendJson(response,200,{apps:await listAppSettings(context.primary)}); return; }
      if (!id) throw new AppError("APP_NOT_FOUND", "App ID is required");
      if (request.method === "GET" && !appSettings[2]) {
        const detail=await readAppSettings(context.primary,id);
        const boot=compositionBootSnapshot.entries.get(projectScope!.projectId)?.appConfigurations.get(id);
        detail.runtime=boot!==undefined&&boot!==canonicalAppConfig(detail.config)
          ? {state:"pending-restart",message:"配置已保存；当前View启动快照仍使用旧配置，请重启View。"}
          : {state:"unknown",message:boot!==undefined?"配置与View启动快照一致；实际扩展运行状态尚未确认。":"运行状态未确认。"};
        sendJson(response,200,detail); return;
      }
      if (request.method === "PUT" && !appSettings[2] || request.method === "POST" && appSettings[2]) {
        const body = await readJsonBody<{config?:unknown; expectedRevision?:unknown}>(request,128 * 1024);
        if (typeof body.expectedRevision !== "string" || !body.expectedRevision) throw new AppError("APP_CONFIG_REVISION_REQUIRED", "expectedRevision is required");
        const result = request.method === "PUT"
          ? await configureApp(context,id,body.config,context.primary,{expectedRevision:body.expectedRevision,enforceReadOnly:true})
          : await previewAppSettings(context.primary,id,body.config,body.expectedRevision);
        sendJson(response,200,result); return;
      }
      sendJson(response,405,{code:"method_not_allowed",error:"Method not allowed"});
    } catch(error) {
      const code = (error as {code?:string}).code ?? "APP_SETTINGS_ERROR";
      sendJson(response,code === "APP_CONFIG_CONFLICT" ? 409 : code === "APP_NOT_FOUND" ? 404 : code === "APP_READ_ONLY_SOURCE" ? 403 : 400,
        {code,error:error instanceof Error ? error.message : String(error), ...((error as {details?:unknown}).details ? {details:(error as {details?:unknown}).details} : {})});
    }
    return;
  }

  const appOperation = url.pathname.match(/^\/api\/apps\/([^/]+)\/operations\/([^/]+)$/);
  if (request.method === "POST" && scopedApi && appOperation) {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ input?: unknown }>(request);
    try {
      const project = await appProjectFromRoot(dirname(config.configPath), config.memoryRoot);
      if (!project) throw new AppError("APP_PROJECT_NOT_FOUND", "Project is unavailable");
      project.name = projectScope!.projectId;
      const controller = new AbortController();
      const abort = () => { if (!response.writableFinished) controller.abort(); };
      request.once("aborted", abort);
      response.once("close", abort);
      if (response.destroyed) controller.abort();
      try {
        const result = await invokeAppOperation(project, decodeURIComponent(appOperation[1]!), decodeURIComponent(appOperation[2]!), body.input, controller.signal);
        if (!response.destroyed) sendJson(response, 200, { result });
      } finally {
        request.removeListener("aborted", abort);
        response.removeListener("close", abort);
      }
    } catch (error) {
      if (!response.destroyed) sendJson(response, error instanceof AppError ? 409 : 400, { code: error instanceof AppError ? error.code : "APP_OPERATION_FAILED", error: error instanceof Error ? error.message : String(error) });
      else {
        const systemCode = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
        const code = error instanceof AppError && /^APP_[A-Z0-9_]{1,80}$/.test(error.code) ? error.code
          : error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name) ? error.name
          : typeof systemCode === "string" && ["EACCES", "ENOSPC", "EIO", "EROFS", "EEXIST", "ENOENT"].includes(systemCode) ? systemCode : "APP_OPERATION_FAILED";
        console.error(JSON.stringify({ event: "app_operation_disconnected", project: projectScope?.projectId,
          app: appOperation[1], operation: appOperation[2], code }));
      }
    }
    return;
  }

  const packageAssetMatch = url.pathname.match(/^\/assets\/view-packages\/([^/]+)\/([A-Za-z0-9_-]+)$/);
  if (request.method === "GET" && packageAssetMatch) {
    const projectId = decodeURIComponent(packageAssetMatch[1]!);
    const result = await packageAssets.read(packageAssetMatch[2]!, projectId);
    if (!result) {
      sendText(response, 404, "View Package asset not found");
      return;
    }
    response.writeHead(200, {
      "content-type": result.asset.mime,
      "cache-control": "private, immutable, max-age=31536000",
      "x-content-type-options": "nosniff"
    });
    response.end(result.body);
    return;
  }

  if (request.method === "GET" && url.pathname === viewSdkBundlePath) {
    sendJavaScript(request, response, await readCompiledBrowserModule(compiledViewSdkUrl, sourceViewSdkUrl));
    return;
  }

  if (request.method === "GET" && url.pathname === viewRuntimeBundlePath) {
    sendJavaScript(request, response, await readCompiledBrowserModule(compiledViewRuntimeUrl, sourceViewRuntimeUrl));
    return;
  }

  const runtimeDependency = viewRuntimeDependencies.get(url.pathname);
  if (request.method === "GET" && runtimeDependency) {
    sendJavaScript(request, response, await readCompiledBrowserModule(runtimeDependency.compiled, runtimeDependency.source));
    return;
  }

  const systemIcon = url.pathname.match(/^\/assets\/system-icons\/([a-z0-9-]+)\.svg$/)?.[1];
  if (request.method === "GET" && systemIcon) {
    await sendSystemIcon(response, systemIcon);
    return;
  }

  const builtinAsset = builtinModuleAsset(url.pathname);
  if (request.method === "GET" && builtinAsset) {
    sendJavaScript(request, response, await readBuiltinViewBundle(builtinAsset.packageDirectory, builtinAsset.moduleId));
    return;
  }

  const developmentAsset = options.developmentModules?.find(module => module.assetPath === url.pathname);
  if (request.method === "GET" && developmentAsset) {
    sendJavaScript(request, response, developmentAsset.source);
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/projects") {
    const projects = await listRegisteredProjects(config.homeRoot ?? resolveMemsphereHome());
    sendJson(response, 200, {
      current: config.project?.name,
      projects,
      currentProject: config.project ? {
        name: config.project.name,
        root: config.scopeRoot,
        storeType: config.project.store?.type,
        revision: config.project.revision,
        memoryRoot: config.memoryRoot
      } : undefined
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/projects/select") {
    sendJson(response, 400, {
      code: "project_scope_required",
      error: "Project selection is URL-scoped; navigate to /projects/:projectId instead"
    });
    return;
  }

  if (!projectScope && isProjectResourceApi(url.pathname)) {
    if (request.method === "GET" || request.method === "HEAD") {
      redirect(response, 307, projectApiPath(config.project?.name, `${url.pathname}${url.search}`));
    } else {
      sendJson(response, 400, { code: "project_scope_required", error: "Project-scoped API URL is required" });
    }
    return;
  }

  const pagePath = scopedPage?.remainder ?? url.pathname;
  const developmentPage = options.developmentModules?.some(module => module.pagePaths.includes(pagePath)) === true;
  const externalPage = scopedPage && (await compositionBootSnapshot.entries.get(scopedPage.projectId)?.externalInstances ?? [])
    .some(instance => instance.allowedServices?.includes("router") && (pagePath === `/modules/${encodeURIComponent(instance.module.instanceId)}`
      || pagePath.startsWith(`/modules/${encodeURIComponent(instance.module.instanceId)}/`)));
  if (request.method === "GET" && (isViewPagePath(requestedPathname) || isViewPagePath(pagePath) || developmentPage || externalPage)) {
    if (!projectScope) {
      redirect(response, 302, projectPagePath(config.project?.name, `${url.pathname}${url.search}`));
      return;
    }
    const projectId = config.project?.name ?? "memsphere";
    const bootEntry = compositionBootSnapshot.entries.get(projectId);
    const presentationConfig = bootEntry ? configWithViewCompositionSnapshot(config, bootEntry) : config;
    const [instances, packageInstances] = await Promise.all([
      builtinViewInstances(config),
      bootEntry ? bootEntry.externalInstances : Promise.resolve([])
    ]);
    sendHtml(response, renderViewHostHtml(
      config.language,
      [...instances, ...packageInstances, ...(options.developmentModules?.map(module => module.instance) ?? [])],
      requestedPathname,
      presentationConfig.viewTheme?.mode ?? "system",
      configuredThemeOverrides(presentationConfig),
    ));
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/settings/meta") {
    const document = await readGlobalSettingsDocument(config);
    sendJson(response, 200, {
      requiresToken: !isLoopbackHost(config.view.host),
      operatorTokenConfigured: Boolean(document.raw.view?.operator_token),
      host: config.view.host,
      port: config.view.port
    });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/settings/view-packages") {
    if (!authorizeSettingsRequest(request, response, config, options)) return;
    const globalDocument = await readGlobalSettingsDocument(config);
    const composition = await resolveViewPackageComposition({
      global: globalDocument.raw.view_packages,
      globalThemeSource: globalDocument.raw.view_theme?.selected_source,
      composition: globalDocument.raw.view_composition,
      sdkVersion: viewSdkVersion
    });
    const running = compositionBootSnapshot.entries.get(config.project?.name ?? "memsphere");
    const diskDigest = compositionConfigDigest(
      globalDocument.raw.view_packages,
      globalDocument.raw.view_theme,
      globalDocument.raw.view_composition
    );
    sendJson(response, 200, {
      installed: composition.installed.map(entry => ({
        id: entry.manifest.id,
        version: entry.manifest.version,
        path: entry.configuredPath,
        source: entry.manifest.source,
        capabilities: entry.manifest.view.capabilities ?? [],
        dependencies: entry.manifest.view.dependencies ?? [],
        contributions: (entry.manifest.view.contributions ?? []).map(contribution => ({
          ...contribution,
          slotId: configurableViewSlotIdForCell(contribution.cell)
        })),
        styles: entry.manifest.view.styles ?? [],
        themes: entry.manifest.view.themes ?? []
      })),
      configurableSlots: configurableViewSlots,
      instances: composition.instances.map(entry => ({
        id: entry.package.manifest.id,
        version: entry.package.manifest.version,
        instanceId: entry.instanceId,
        capabilities: [...entry.capabilities],
        contributionPolicy: entry.contributionPolicy
      })),
      diagnostics: composition.diagnostics,
      composition: {
        runningDigest: running?.digest,
        diskDigest,
        runningGlobalRevision: running?.globalRevision,
        diskGlobalRevision: globalDocument.revision,
        restartPending: !running || running.digest !== diskDigest
      }
    });
    return;
  }

  if (url.pathname === "/api/settings/global/operator-token" && request.method === "PUT") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ expectedRevision?: unknown; token?: unknown }>(request, 16 * 1024);
    if (typeof body.expectedRevision !== "string" || (body.token !== null && typeof body.token !== "string")) {
      sendJson(response, 400, { code: "invalid_request", error: "expectedRevision and token are required" });
      return;
    }
    const token = typeof body.token === "string" ? body.token.trim() : undefined;
    if (token !== undefined && !token) {
      sendJson(response, 422, {
        code: "config_invalid",
        error: "Operation token must not be empty"
      });
      return;
    }
    const document = await readGlobalSettingsDocument(config);
    try {
      const saved = await writeGlobalOperatorToken({
        document,
        expectedRevision: body.expectedRevision,
        ...(token ? { token } : {})
      });
      sendJson(response, 200, {
        diskRevision: saved.revision,
        operatorTokenConfigured: Boolean(saved.raw.view?.operator_token),
        restartRequired: true
      });
    } catch (error) {
      if (error instanceof ConfigRevisionConflictError) {
        sendJson(response, 409, {
          code: "revision_conflict",
          error: error.message,
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision
        });
        return;
      }
      if (error instanceof ZodError) {
        sendJson(response, 422, { code: "config_invalid", error: error.issues[0]?.message ?? "Invalid token" });
        return;
      }
      throw error;
    }
    return;
  }

  if (url.pathname === "/api/settings/global" && request.method === "GET") {
    if (!authorizeSettingsRequest(request, response, config, options)) return;
    const document = await readGlobalSettingsDocument(config);
    const projects = await readRegisteredProjectConfigs(config.homeRoot);
    sendJson(response, 200, globalSettingsPayload(
      document,
      options.runningRevision ?? document.revision,
      config.view,
      projects,
      compositionBootSnapshot
    ));
    return;
  }

  if (url.pathname === "/api/settings/global/validate" && request.method === "POST") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ expectedRevision?: unknown; config?: unknown }>(request, 128 * 1024);
    if (typeof body.expectedRevision !== "string" || !body.config || typeof body.config !== "object") {
      sendJson(response, 400, { code: "invalid_request", error: "expectedRevision and config are required" });
      return;
    }
    const document = await readGlobalSettingsDocument(config);
    if (document.revision !== body.expectedRevision) {
      sendJson(response, 409, {
        code: "revision_conflict",
        error: "config file changed on disk",
        expectedRevision: body.expectedRevision,
        actualRevision: document.revision
      });
      return;
    }
    const validation = validateGlobalConfigDraft(
      document,
      body.config as EditableGlobalConfigDraft,
      await readRegisteredProjectConfigs(config.homeRoot)
    );
    const { candidate: _candidate, ...publicValidation } = validation;
    const candidateView = validation.candidate?.view ?? { host: "127.0.0.1", port: 0 };
    sendJson(response, validation.valid ? 200 : 422, {
      ...publicValidation,
      expectedRevision: document.revision,
      runningRevision: options.runningRevision ?? document.revision,
      restartRequired: !sameViewConfig(candidateView, config.view),
      ...globalCompositionState({
        view_packages: validation.candidate?.view_packages,
        view_theme: validation.candidate?.view_theme,
        view_composition: validation.candidate?.view_composition
      }, document.revision, compositionBootSnapshot)
    });
    return;
  }

  if (url.pathname === "/api/settings/global/runner-agents/detect" && request.method === "POST") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    sendJson(response, 200, { results: await detectRunnerAgents() });
    return;
  }

  if (url.pathname === "/api/settings/global/acp-providers/detect" && request.method === "POST") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ expectedRevision?: unknown; config?: unknown }>(request, 128 * 1024);
    if (typeof body.expectedRevision !== "string" || !body.config || typeof body.config !== "object") {
      sendJson(response, 400, { code: "invalid_request", error: "expectedRevision and config are required" });
      return;
    }
    const document = await readGlobalSettingsDocument(config);
    if (document.revision !== body.expectedRevision) {
      sendJson(response, 409, {
        code: "revision_conflict",
        error: "config file changed on disk",
        expectedRevision: body.expectedRevision,
        actualRevision: document.revision
      });
      return;
    }
    const validation = validateGlobalConfigDraft(
      document,
      body.config as EditableGlobalConfigDraft,
      await readRegisteredProjectConfigs(config.homeRoot)
    );
    if (!validation.valid || !validation.candidate) {
      sendJson(response, 422, {
        code: "config_invalid",
        error: "Provider configuration is invalid",
        errors: validation.errors
      });
      return;
    }
    const { providers, errors } = resolveAcpProviders(validation.candidate.acp_providers);
    const detectionResults = await detectAcpProviderInstances(providers);
    sendJson(response, 200, {
      detectedAt: new Date().toISOString(),
      results: detectionResults.map((result) => localizeAcpProviderDetection(result, config.language)),
      errors: [...errors].map(([id, message]) => ({ path: `acp_providers.${id}`, message }))
    });
    return;
  }

  if (url.pathname === "/api/settings/global" && request.method === "PUT") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ expectedRevision?: unknown; config?: unknown }>(request, 128 * 1024);
    if (typeof body.expectedRevision !== "string" || !body.config || typeof body.config !== "object") {
      sendJson(response, 400, { code: "invalid_request", error: "expectedRevision and config are required" });
      return;
    }
    const document = await readGlobalSettingsDocument(config);
    try {
      const saved = await writeGlobalConfigDraft({
        document,
        expectedRevision: body.expectedRevision,
        draft: body.config as EditableGlobalConfigDraft,
        projects: () => readRegisteredProjectConfigs(config.homeRoot)
      });
      config.language = resolveViewLocale(saved.raw.language);
      sendJson(response, 200, {
        ...globalSettingsPayload(
          saved,
          options.runningRevision ?? document.revision,
          config.view,
          await readRegisteredProjectConfigs(config.homeRoot),
          compositionBootSnapshot
        ),
        saved: true
      });
    } catch (error) {
      if (error instanceof ConfigDraftValidationError) {
        sendJson(response, 422, {
          code: "config_invalid",
          error: error.message,
          errors: error.errors
        });
        return;
      }
      if (error instanceof ConfigRevisionConflictError) {
        sendJson(response, 409, {
          code: "revision_conflict",
          error: error.message,
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision
        });
        return;
      }
      throw error;
    }
    return;
  }

  if (url.pathname === "/api/settings/global/tos-credentials" && ["GET", "PUT", "DELETE"].includes(request.method ?? "")) {
    if (!authorizeSettingsRequest(request, response, config, options, request.method !== "GET")) return;
    const { listTosCredentials, saveTosCredential, deleteTosCredential } = await import("../tos-credentials.js");
    const document = await readGlobalSettingsDocument(config);
    if (request.method === "GET") { sendJson(response, 200, await listTosCredentials(document.configPath)); return; }
    let body: { id?: unknown; expectedRevision?: unknown; credentials?: unknown };
    try { body = await readJsonBody(request, 32 * 1024); }
    catch { sendJson(response, 400, { code: "invalid_request", error: "Invalid TOS credential request" }); return; }
    if (!body || typeof body !== "object" || Array.isArray(body) || typeof body.id !== "string" || typeof body.expectedRevision !== "string" || request.method === "PUT" && (!body.credentials || typeof body.credentials !== "object" || Array.isArray(body.credentials))) {
      sendJson(response, 400, { code: "invalid_request", error: "id, expectedRevision and (for PUT) credentials are required" }); return;
    }
    try {
      if (request.method === "DELETE") {
        const deleted = await deleteTosCredential(document.configPath, body.id, body.expectedRevision);
        sendJson(response, 200, { ...deleted, deleted: true }); return;
      }
      const keys = Object.keys(body.credentials as object);
      if (keys.some(key => !["accessKeyId", "accessKeySecret", "stsToken"].includes(key))) throw new TypeError("Invalid TOS credential fields");
      const saved = await saveTosCredential(document.configPath, body.id, body.credentials as import("../data/extensions/tos-datastore/config.js").TosCredentials, body.expectedRevision);
      sendJson(response, 200, { ...saved, saved: true });
    } catch (error) {
      if (error instanceof ConfigRevisionConflictError) sendJson(response, 409, { code: "revision_conflict", error: "Settings changed; reload before saving credentials" });
      else sendJson(response, 422, { code: "config_invalid", error: "Unable to save TOS credentials" });
    }
    return;
  }

  if (url.pathname.startsWith("/api/settings/project/store-sets")) {
    await handleStoreSetSettings(url, request, response, config, options);
    return;
  }

  if (url.pathname === "/api/settings/project" && request.method === "GET") {
    if (!authorizeSettingsRequest(request, response, config, options)) return;
    const document = await readCurrentProjectSettingsDocument(config);
    if (!document) {
      sendJson(response, 404, { code: "project_unavailable", error: "No Project is currently selected" });
      return;
    }
    sendJson(response, 200, projectSettingsPayload(
      document,
      await readGlobalSettingsDocument(config),
      compositionBootSnapshot.entries.get(document.resolved.project?.name ?? "memsphere")
    ));
    return;
  }

  if (url.pathname === "/api/settings/project/validate" && request.method === "POST") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ expectedRevision?: unknown; config?: unknown }>(request, 128 * 1024);
    if (typeof body.expectedRevision !== "string" || !body.config || typeof body.config !== "object") {
      sendJson(response, 400, { code: "invalid_request", error: "expectedRevision and config are required" });
      return;
    }
    const document = await readCurrentProjectSettingsDocument(config);
    if (!document) {
      sendJson(response, 404, { code: "project_unavailable", error: "No Project is currently selected" });
      return;
    }
    if (document.revision !== body.expectedRevision) {
      sendJson(response, 409, {
        code: "revision_conflict",
        error: "Project config file changed on disk",
        expectedRevision: body.expectedRevision,
        actualRevision: document.revision
      });
      return;
    }
    const global = await readGlobalSettingsDocument(config);
    const validation = validateProjectConfigDraft(
      document,
      body.config as EditableProjectConfigDraft,
      global.raw
    );
    let migrationRequired = false;
    if (validation.valid && validation.candidate) {
      try {
        const { validateModelStoragePaths } = await import("../project/model-storage-paths.js");
        await validateModelStoragePaths({ root: document.scopeRoot, modelsDirectory: validation.candidate.modelsDirectory, modelRegistration: validation.candidate.modelRegistration });
        const { validateBusinessBindings } = await import("../project/business-stores.js");
        // Validate what saving would write: the binding ledger is rebuilt for the draft, as on PUT.
        const { planBindingChange } = await import("../project/store-sets/ledger.js");
        const { projectConfigSchema } = await import("../project/model.js");
        const planned = await planBindingChange(document.scopeRoot, projectConfigSchema.parse(document.raw), validation.candidate,
          { writer: "settings", validatePlacements: async (root, project) => { await validateBusinessBindings(root, project); } });
        await validateBusinessBindings(document.scopeRoot, planned.config);
        const { prepareModelRegistrationMigration, DEFAULT_MODEL_REGISTRATION_CONFIG } = await import("../project/model-registration.js");
        await prepareModelRegistrationMigration({}, { root: document.scopeRoot, modelsDirectory: document.raw.modelsDirectory, modelRegistration: document.raw.modelRegistration }, validation.candidate.modelRegistration ?? DEFAULT_MODEL_REGISTRATION_CONFIG);
      } catch (error) {
        if (error && typeof error === "object" && "code" in error && error.code === "MODEL_REGISTRATION_MIGRATION_REQUIRED") migrationRequired = true;
        else { validation.valid = false; validation.errors.push({ path: "modelRegistration", message: error instanceof Error ? error.message : String(error) }); }
      }
    }
    const { candidate: _candidate, ...publicValidation } = validation;
    sendJson(response, validation.valid ? 200 : 422, {
      ...publicValidation,
      migrationRequired,
      expectedRevision: document.revision,
      restartRequired: false,
      ...projectCompositionState(
        validation.candidate?.view,
        document.revision,
        global,
        compositionBootSnapshot.entries.get(document.resolved.project?.name ?? "memsphere")
      )
    });
    return;
  }

  if (url.pathname === "/api/settings/project" && request.method === "PUT") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ expectedRevision?: unknown; config?: unknown; migrateModelRegistrations?: unknown }>(request, 128 * 1024);
    if (typeof body.expectedRevision !== "string" || !body.config || typeof body.config !== "object") {
      sendJson(response, 400, { code: "invalid_request", error: "expectedRevision and config are required" });
      return;
    }
    const document = await readCurrentProjectSettingsDocument(config);
    if (!document) {
      sendJson(response, 404, { code: "project_unavailable", error: "No Project is currently selected" });
      return;
    }
    try {
      const global = await readGlobalSettingsDocument(config);
      const saved = await writeProjectConfigDraft({
        document,
        expectedRevision: body.expectedRevision,
        draft: body.config as EditableProjectConfigDraft,
        globalConfigPath: global.configPath,
        migrateModelRegistrations: body.migrateModelRegistrations === true
      });
      sendJson(response, 200, {
        ...projectSettingsPayload(
          saved,
          global,
          compositionBootSnapshot.entries.get(saved.resolved.project?.name ?? "memsphere")
        ),
        saved: true
      });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "MODEL_REGISTRATION_MIGRATION_REQUIRED") {
        sendJson(response, 409, { code: error.code, error: error instanceof Error ? error.message : String(error), migrationRequired: true }); return;
      }
      if (error instanceof TypeError) { sendJson(response, 422, { code: "config_invalid", errors: [{ path: "modelRegistration", message: error.message }] }); return; }
      if (error instanceof ConfigDraftValidationError) {
        sendJson(response, 422, {
          code: "config_invalid",
          error: error.message,
          errors: error.errors
        });
        return;
      }
      if (error instanceof ConfigRevisionConflictError) {
        sendJson(response, 409, {
          code: "revision_conflict",
          error: error.message,
          expectedRevision: error.expectedRevision,
          actualRevision: error.actualRevision
        });
        return;
      }
      throw error;
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/models/market") {
    const { listModelMarket } = await import("../project/model-market.js");
    sendJson(response, 200, { packages: listModelMarket() }); return;
  }
  if (request.method === "POST" && (url.pathname === "/api/models/initialize" || url.pathname === "/api/models/market/import" || url.pathname === "/api/models/market/cleanup")) {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    const body = await readJsonBody<{ packageId?: unknown; expectedRevision?: unknown }>(request, 128 * 1024);
    const initial = await readCurrentProjectSettingsDocument(config);
    if (!initial) { sendJson(response, 404, { code: "project_unavailable", error: "Project is not available" }); return; }
    const controller = new AbortController();
    request.once("aborted", () => controller.abort());
    try {
      const { withModelRegistrationMaintenance, initializeProjectModelRegistrations } = await import("../project/model-registration.js");
      const result = await withModelRegistrationMaintenance(initial.scopeRoot, async () => {
        const document = await readCurrentProjectSettingsDocument(config);
        if (!document) throw new Error("Project is not available");
        if (typeof body.expectedRevision !== "string" || body.expectedRevision !== document.revision) throw new ConfigRevisionConflictError(String(body.expectedRevision), document.revision);
        const input = { root: document.scopeRoot, modelsDirectory: document.raw.modelsDirectory, modelRegistration: document.raw.modelRegistration };
        if (url.pathname === "/api/models/initialize") {
          const initialized = await initializeProjectModelRegistrations({ signal: controller.signal }, input, { config: { path: document.configPath, value: document.raw } });
          return initialized;
        }
        if (url.pathname === "/api/models/market/cleanup") {
          const { cleanupModelMarketCandidates } = await import("../project/model-market.js");
          return cleanupModelMarketCandidates({ signal: controller.signal }, input);
        }
        if (typeof body.packageId !== "string" || !body.packageId.trim()) throw new TypeError("packageId is required");
        const { importModelMarketPackage } = await import("../project/model-market.js");
        return importModelMarketPackage({ signal: controller.signal }, input, body.packageId);
      });
      sendJson(response, 200, result);
    } catch (error) {
      const details = error && typeof error === "object" ? error as { code?: string; conflicts?: unknown; pendingModelRefs?: unknown } : {};
      sendJson(response, error instanceof ConfigRevisionConflictError ? 409 : details.code?.includes("CONFLICT") ? 409 : error instanceof TypeError ? 422 : 500,
        { code: error instanceof ConfigRevisionConflictError ? "revision_conflict" : details.code, error: error instanceof Error ? error.message : String(error), conflicts: details.conflicts, pendingModelRefs: details.pendingModelRefs });
    }
    return;
  }

  if (request.method === "GET" && (url.pathname === "/api/models" || url.pathname === "/api/models/definition")) {
    const document = await readCurrentProjectSettingsDocument(config);
    if (!document) { sendJson(response, 404, { error: "Project is not available" }); return; }
    const { createProjectModelHost } = await import("../project/models.js");
    const controller = new AbortController();
    response.once("close", () => controller.abort());
    try {
      const host = await createProjectModelHost({ signal: controller.signal }, {
        root: document.scopeRoot, modelsDirectory: document.raw.modelsDirectory, modelRegistration: document.raw.modelRegistration
      });
      if (url.pathname === "/api/models") {
        const { readModelRegistrations } = await import("../project/model-registration.js");
        const registrationState = await readModelRegistrations({ signal: controller.signal }, { root: document.scopeRoot, modelsDirectory: document.raw.modelsDirectory, modelRegistration: document.raw.modelRegistration });
        sendJson(response, 200, { models: await host.list(), configRevision: document.revision, registrationInitialized: registrationState.initialized, diagnostics: registrationState.diagnostics });
      }
      else {
        const id = url.searchParams.get("model");
        if (!id) { sendJson(response, 400, { error: "model ID is required" }); return; }
        sendJson(response, 200, await host.definition(id));
      }
    } catch (error) {
      const missing = error && typeof error === "object" && "code" in error && error.code === "MODEL_NOT_FOUND";
      sendJson(response, missing ? 404 : error instanceof TypeError || error instanceof SyntaxError ? 422 : 500,
        { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/memories") {
    const changeId = url.searchParams.get("change")?.trim();
    try {
      const payload = url.searchParams.get("representation") === "summary"
        ? await loadMemorySummaryPayload(config, viewCache, changeId || undefined)
        : await loadMemoryPayload(config, viewCache, changeId || undefined);
      sendJson(response, 200, payload);
    } catch (error) {
      const missing = Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
      sendJson(response, missing ? 404 : 400, {
        code: missing ? "changeset_not_found" : "changeset_unavailable",
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/market/memories") {
    try {
      if (url.searchParams.get("representation") === "count") {
        sendJson(response, 200, { count: await countMemoryMarket() });
        return;
      }
      const [memories, changeResult] = await Promise.all([
        listMemoryMarket(config.memoryRoot),
        config.project?.name
          ? listMemoryChangesBestEffort({
            home: config.homeRoot,
            project: config.project.name,
            memoryScope: "canonical"
          })
          : Promise.resolve({ changes: [], failures: [] })
      ]);
      const importing = activeMarketImports(changeResult.changes);
      sendJson(response, 200, {
        memories: memories.map((memory) => {
          const changeId = importing.get(memory.reference);
          return changeId ? { ...memory, status: "importing", changeId } : memory;
        })
      });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const marketImportMatch = url.pathname.match(/^\/api\/market\/memories\/([^/]+)\/([^/]+)\/import$/);
  if (request.method === "POST" && marketImportMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const kind = decodeURIComponent(marketImportMatch[1]) as MemoryKind;
      const name = decodeURIComponent(marketImportMatch[2]);
      if (!memoryKinds.includes(kind)) throw new Error(`invalid Memory kind: ${kind}`);
      const reference = `${kind}/${name}`;
      const body = await readJsonBody<{ operator?: unknown }>(request);
      const active = activeMarketImports((await listMemoryChangesBestEffort({
        home: config.homeRoot,
        project: config.project.name,
        memoryScope: "canonical"
      })).changes).get(reference);
      if (active) {
        const change = await readMemoryChange({
          home: config.homeRoot,
          project: config.project.name,
          memoryScope: "canonical",
          changeId: active
        });
        sendJson(response, 200, { change: await memoryChangeSummary(change) });
        return;
      }
      const plan = await planMemoryMarketImport(config.memoryRoot, reference);
      const change = await createMarketMemoryChange({
        home: config.homeRoot,
        project: config.project.name,
        actor: resolveMemoryChangeActor(config, body.operator),
        targets: plan.targets
      });
      sendJson(response, 201, { change: await memoryChangeSummary(change) });
    } catch (error) {
      if (error instanceof MarketMemoryNameConflictError) {
        sendJson(response, 409, { code: "market_name_conflict", error: error.message });
      } else {
        sendMemoryChangeError(response, error);
      }
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/changes") {
    if (!config.project?.name) {
      sendJson(response, 200, { changes: [] });
      return;
    }
    const { changes, failures } = await listMemoryChangesBestEffort({
      home: config.homeRoot,
      project: config.project.name,
      memoryScope: "canonical"
    });
    sendJson(response, 200, {
      changes: [
        ...await Promise.all(changes.map(memoryChangeSummary)),
        ...failures.map((failure) => ({
          id: failure.id,
          status: "unavailable",
          active: false,
          memoryPaths: [],
          error: failure.error
        }))
      ]
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/changes") {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const body = await readJsonBody<{ memoryReference?: unknown; operator?: unknown }>(request);
      if (typeof body.memoryReference !== "string" || !body.memoryReference.trim()) {
        throw new Error("memoryReference is required");
      }
      const change = await createViewMemoryChange({
        home: config.homeRoot,
        project: config.project.name,
        reference: body.memoryReference.trim(),
        actor: resolveMemoryChangeActor(config, body.operator)
      });
      sendJson(response, 201, { change: await memoryChangeSummary(change) });
    } catch (error) {
      sendMemoryChangeError(response, error);
    }
    return;
  }

  const changeMatch = url.pathname.match(/^\/api\/changes\/([^/]+)$/);
  if (request.method === "GET" && changeMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    const changeId = decodeURIComponent(changeMatch[1]);
    let change: MemoryChangeSet;
    try {
      change = await readMemoryChange({
        home: config.homeRoot,
        project: config.project.name,
        memoryScope: "canonical",
        changeId
      });
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") {
        sendJson(response, 404, { code: "changeset_not_found", error: `ChangeSet not found: ${changeId}` });
        return;
      }
      throw error;
    }
    const source: MemoryPayload["source"] = {
        mode: "changeset",
        changeId: change.id,
        storeType: change.store_type,
        baseRevision: change.checkpoint?.base_revision,
        updatedAt: change.updated_at,
        valid: change.checkpoint?.valid,
        issues: change.checkpoint?.issues
    };
    const { targetMemories, referenceMemories } = await withMemoryChangeDetailSnapshot({
      home: config.homeRoot,
      project: config.project.name,
      memoryScope: "canonical",
      changeId,
      use: async ({ files, memoryRoot, baseMemoryRoot }) => {
        // Detail roots are disposable; never retain their indexes in the server cache.
        const references = await loadMemorySummaryPayloadFromRoot(config, undefined, memoryRoot, source);
        const candidateLookup = createStatementRuleLookup(memoryRoot);
        const baseLookup = createStatementRuleLookup(baseMemoryRoot);
        const targetMemories = await Promise.all(files.map(async (file) => {
          const memory = file.candidatePath
            ? memoryPayloadFromSource(file.label, await readFile(file.candidatePath, "utf8"))
            : undefined;
          const baseMemory = file.basePath
            ? memoryPayloadFromSource(file.label, await readFile(file.basePath, "utf8"))
            : undefined;
          if (memory?.entity) await attachEffectiveRuleTrees(memoryRoot, memory.entity, true, candidateLookup);
          if (baseMemory?.entity) await attachEffectiveRuleTrees(baseMemoryRoot, baseMemory.entity, true, baseLookup);
          return {
            reference: file.reference,
            operation: file.operation,
            ...(memory ? { memory } : {}),
            ...(baseMemory ? { baseMemory } : {})
          };
        }));
        return { targetMemories, referenceMemories: references.memories };
      }
    });
    sendJson(response, 200, {
      change: await memoryChangeSummary(change),
      targets: change.targets,
      targetMemories,
      referenceMemories,
      comments: change.comments,
      actorNames: Object.fromEntries(
        Object.entries(config.controlPlane?.actors ?? {}).map(([actorId, actor]) => [actorId, actor.name])
      ),
      actorKinds: Object.fromEntries(
        Object.entries(config.controlPlane?.actors ?? {}).map(([actorId, actor]) => [actorId, actor.kind])
      ),
      source
    });
    return;
  }

  const changeMemoriesMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/memories$/);
  if (request.method === "POST" && changeMemoriesMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const body = await readJsonBody<{ memoryReference?: unknown; expectedUpdatedAt?: unknown }>(request);
      if (typeof body.memoryReference !== "string" || !body.memoryReference.trim()) {
        throw new Error("memoryReference is required");
      }
      const change = await addMemoryChangeScope({
        home: config.homeRoot,
        project: config.project.name,
        changeId: decodeURIComponent(changeMemoriesMatch[1]),
        reference: body.memoryReference.trim(),
        expectedUpdatedAt: typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined
      });
      sendJson(response, 200, { change: await memoryChangeSummary(change) });
    } catch (error) {
      sendMemoryChangeError(response, error);
    }
    return;
  }

  const changeAbandonMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/abandon$/);
  if (request.method === "POST" && changeAbandonMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const body = await readJsonBody<{ expectedUpdatedAt?: unknown }>(request);
      const change = await abandonMemoryChange({
        home: config.homeRoot,
        project: config.project.name,
        changeId: decodeURIComponent(changeAbandonMatch[1]),
        expectedUpdatedAt: typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined
      });
      sendJson(response, 200, { change: await memoryChangeSummary(change) });
    } catch (error) {
      sendMemoryChangeError(response, error);
    }
    return;
  }

  const changeCommentsMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/comments$/);
  if (request.method === "POST" && changeCommentsMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const body = await readJsonBody<{
        operator?: unknown;
        memoryReference?: unknown;
        path?: unknown;
        target?: unknown;
        location?: unknown;
        snapshot?: unknown;
        body?: unknown;
        expectedUpdatedAt?: unknown;
      }>(request);
      if (typeof body.memoryReference !== "string" || typeof body.path !== "string" || typeof body.body !== "string") {
        throw new Error("memoryReference, path, and body are required");
      }
      const result = await createMemoryChangeComment({
        home: config.homeRoot,
        project: config.project.name,
        changeId: decodeURIComponent(changeCommentsMatch[1]),
        actor: resolveMemoryChangeActor(config, body.operator),
        memoryReference: body.memoryReference,
        path: body.path,
        target: typeof body.target === "string" ? body.target : undefined,
        location: normalizeMemoryChangeLocation(body.location),
        snapshot: typeof body.snapshot === "string" ? body.snapshot : undefined,
        body: body.body,
        expectedUpdatedAt: typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined
      });
      sendJson(response, 201, { change: await memoryChangeSummary(result.change), comment: result.comment });
    } catch (error) {
      sendMemoryChangeError(response, error);
    }
    return;
  }

  const changeCommentMatch = url.pathname.match(/^\/api\/changes\/([^/]+)\/comments\/([^/]+)$/);
  if (["PATCH", "DELETE"].includes(request.method ?? "") && changeCommentMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const body = await readJsonBody<{
        operator?: unknown;
        body?: unknown;
        withdraw?: unknown;
        expectedUpdatedAt?: unknown;
      }>(request);
      const common = {
        home: config.homeRoot,
        project: config.project.name,
        changeId: decodeURIComponent(changeCommentMatch[1]),
        commentId: decodeURIComponent(changeCommentMatch[2]),
        actor: resolveMemoryChangeActor(config, body.operator),
        expectedUpdatedAt: typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined
      };
      if (request.method === "DELETE") {
        const change = await deleteMemoryChangeComment(common);
        sendJson(response, 200, { change: await memoryChangeSummary(change) });
      } else {
        const result = await updateMemoryChangeComment({
          ...common,
          body: typeof body.body === "string" ? body.body : undefined,
          withdraw: body.withdraw === true
        });
        sendJson(response, 200, { change: await memoryChangeSummary(result.change), comment: result.comment });
      }
    } catch (error) {
      sendMemoryChangeError(response, error);
    }
    return;
  }

  const memoryMatch = url.pathname.match(/^\/api\/memories\/([^/]+)\/([^/]+)$/);
  if (request.method === "GET" && memoryMatch) {
    const kind = decodeURIComponent(memoryMatch[1]) as MemoryKind;
    const name = decodeURIComponent(memoryMatch[2]);
    if (!memoryKinds.includes(kind)) {
      sendJson(response, 404, { error: "memory not found" });
      return;
    }
    const changeId = url.searchParams.get("change")?.trim();
    try {
      const memory = await loadMemoryDetailPayload(
        config,
        viewCache,
        kind,
        name,
        changeId || undefined,
        url.searchParams.get("effective") === "true"
      );
      if (!memory) {
        sendJson(response, 404, { error: "memory not found" });
        return;
      }
      sendJson(response, 200, { memory });
    } catch (error) {
      const missing = Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
      sendJson(response, missing ? 404 : 400, {
        code: missing ? "changeset_not_found" : "changeset_unavailable",
        error: error instanceof Error ? error.message : String(error)
      });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/runs") {
    if (url.searchParams.get("representation") === "summary") {
      let filter: RunListFilter;
      try {
        filter = parseRunListFilter({
          status: url.searchParams.get("status")?.trim() || undefined,
          archived: url.searchParams.get("archived") === "true",
          tags: url.searchParams.getAll("tag").filter(Boolean),
          search: url.searchParams.get("q") ?? undefined
        });
      } catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) }); return; }
      const activeLegacy = await listRunSummaries(config.runsRoot);
      const archivedLegacy = (await listRunSummaries(join(config.archiveRoot, "runs"))).map(run => ({ ...run, archived: true, readOnly: true }));
      // Legacy flow Runs have no tags; a tag filter never matches them.
      const legacyRuns = [...activeLegacy, ...archivedLegacy];
      const contextRuns = await viewCache.contextRunSummaries(config);
      assertUniqueRunSources(legacyRuns, contextRuns);
      const runs = [...legacyRuns, ...contextRuns].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      const filtered = filterRuns(runs.map(run => ({ ...run, name: run.name ?? run.id, archived: Boolean("archived" in run && run.archived) })), filter);
      const total = filtered.length;
      const rawLimit=url.searchParams.get("limit");
      if(rawLimit!==null){
        const limit=Number(rawLimit);if(!Number.isInteger(limit)||limit<1||limit>100){sendJson(response,400,{error:"limit must be 1–100"});return;}
        // The cursor is bound to the filter it was issued for; another filter rejects it instead of skipping rows.
        const cursor=url.searchParams.get("cursor");let after:string|undefined;
        if(cursor){try{after=decodeRunListCursor(cursor,filter);}catch(error){sendJson(response,400,{error:error instanceof Error?error.message:String(error),code:"INVALID_ARGUMENT"});return;}}
        const offset=after?filtered.findIndex(run=>run.id===after)+1:0;
        if(after&&!offset){sendJson(response,400,{error:"Run list changed; refresh the list"});return;}
        const page=filtered.slice(offset,offset+limit);sendJson(response,200,{runs:page,total,...(offset+limit<filtered.length?{nextCursor:encodeRunListCursor(page.at(-1)!.id,filter)}:{})});
      }else sendJson(response,200,{runs:filtered,total});
      return;
    }
    sendJson(response, 200, { runs: await loadRunPayload(config) });
    return;
  }

  // Resolve shared Run identity before any detail, content, download or legacy
  // operation chooses a source. A failed/conflicting source never falls back.
  const contextRunPath = url.pathname.match(/^\/api\/runs\/([^/]+)(?:\/|$)/);
  const contextLocation = contextRunPath ? await contextRunForView(config, decodeURIComponent(contextRunPath[1])) : undefined;
  const contextArtifactMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/(artifacts|externals)\/([^/]+)\/content$/);
  if (request.method === "GET" && contextArtifactMatch) {
    if (!contextLocation) { sendJson(response, 404, { code: "NOT_FOUND", error: RUN_NOT_FOUND_HINT }); return; }
    try {
      const value = await withContextControlViewRead(config.scopeRoot, () => contextArtifactMatch[2] === "externals" ? contextLocation.service.readExternal(contextLocation.run.id, decodeURIComponent(contextArtifactMatch[3])) : contextLocation.service.readViewArtifact(contextLocation.run.id, decodeURIComponent(contextArtifactMatch[3])));
      if (url.searchParams.get("download") === "1") {
        response.writeHead(200, { "content-type": value.contentType, "content-disposition": "attachment", "x-content-type-options": "nosniff" });
        response.end(value.bytes); return;
      }
      const previewable = /^text\//.test(value.contentType) || /(?:json|yaml|xml)/.test(value.contentType);
      const content = previewable ? Buffer.from(value.bytes).toString("utf8") : "";
      sendJson(response, 200, { contentType: value.contentType, content, previewable, ...(value.contentType === "text/markdown" ? { renderedContent: renderMarkdownContent(content) } : {}) });
    } catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) }); }
    return;
  }

  const runTagsMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/tags$/);
  if (request.method === "POST" && runTagsMatch) {
    // Same write gate as Settings: loopback, or a valid operator token off loopback.
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    if (!contextLocation) { sendJson(response, 404, { error: "Only Store-backed Runs have tags", code: "NOT_FOUND" }); return; }
    try {
      const body = await readJsonBody<{ add?: unknown; remove?: unknown }>(request);
      const list = (value: unknown, name: string) => { if (value === undefined) return undefined; if (!Array.isArray(value) || value.some(v => typeof v !== "string")) throw Object.assign(new Error(`${name} must be a list of tags`), { code: "INVALID_ARGUMENT" }); return value as string[]; };
      const extra = Object.keys(body).filter(key => key !== "add" && key !== "remove");
      if (extra.length) throw Object.assign(new Error(`Unknown request fields: ${extra.join(", ")}`), { code: "INVALID_ARGUMENT" });
      const result = await contextLocation.service.setTags(contextLocation.run.id, { add: list(body.add, "add"), remove: list(body.remove, "remove") });
      sendJson(response, 200, { runId: result.run.id, tags: result.run.tags ?? [], changed: result.changed });
    } catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : String(error), code: (error as { code?: string }).code }); }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/run-snapshots") {
    if (!authorizeSettingsRequest(request, response, config, options, true)) return;
    try {
      const body = await readJsonBody<Record<string, unknown>>(request);
      const snapshots = await import("../snapshot/service.js");
      // Same request schema and service function as the CLI. This Project's View only writes into this Project.
      const snapshotRequest = snapshots.parseSnapshotCreateRequest(body);
      if (snapshotRequest.to?.project !== undefined && snapshotRequest.to.project !== config.project?.name) throw Object.assign(new Error("A View writes snapshots only into its own Project"), { code: "PERMISSION_DENIED" });
      const created = await snapshots.createSnapshot({ home: config.homeRoot, currentProject: config.project?.name, now: new Date().toISOString(), ...snapshotRequest });
      const summary = snapshots.summarizeClaim(created.claim);
      sendJson(response, 200, { runId: created.runId, project: created.project, storeSet: created.storeSet, reused: created.reused, mode: summary.mode });
    } catch (error) {
      const code = (error as { code?: string }).code;
      sendJson(response, code === "PERMISSION_DENIED" ? 403 : code === "NOT_FOUND" || code === "SNAPSHOT_SOURCE_NOT_FOUND" || code === "SNAPSHOT_PROJECT_NOT_FOUND" ? 404 : 400, { error: error instanceof Error ? error.message : String(error), code });
    }
    return;
  }

  const runExportMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
  if (request.method === "GET" && runExportMatch) {
    if (!contextLocation) { sendJson(response, 404, { error: "Only Store-backed Runs can be exported", code: "NOT_FOUND" }); return; }
    try {
      const { exportManifest, readRunForExport } = await import("../context_control/run-export.js");
      const manifest = exportManifest(await withContextControlViewRead(config.scopeRoot, () => readRunForExport(contextLocation.service.stores, contextLocation.run.id)));
      // Each material is read through the Run's ordinary content endpoints.
      const base = requestedPathname.slice(0, -"/export".length);
      sendJson(response, 200, { ...manifest, bodies: manifest.bodies.map(body => ({ ...body, url: `${base}/${body.kind}s/${encodeURIComponent(body.id)}/content?download=1` })) });
    } catch (error) { const code = (error as { code?: string }).code; sendJson(response, code === "NOT_FOUND" ? 404 : 400, { error: error instanceof Error ? error.message : String(error), code }); }
    return;
  }

  const runFinishMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/finish$/);
  if (request.method === "POST" && runFinishMatch) {
    if (!contextLocation) { sendJson(response, 400, { error: "Only free exploration Runs can be finished here" }); return; }
    try {
      const body = await readJsonBody<{ artifactIds?: unknown }>(request);
      if (body.artifactIds !== undefined && (!Array.isArray(body.artifactIds) || body.artifactIds.some(id => typeof id !== "string"))) throw new Error("artifactIds must be an array of strings");
      await contextLocation.service.finish(contextLocation.run.id, body.artifactIds as string[] | undefined);
      const warnings = await closeRunCommandStates(config.project!.name, contextLocation.run.id, config.homeRoot);
      sendJson(response, 200, { run: await contextRunDetailPayload(await contextLocation.service.snapshot(contextLocation.run.id)), warnings });
    } catch (error) { sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) }); }
    return;
  }
  const runAbandonMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/abandon$/);
  if (request.method === "POST" && runAbandonMatch) {
    try {
      const body = await readJsonBody<{ reason?: unknown; actorId?: unknown }>(request);
      if (body.reason !== undefined && typeof body.reason !== "string") {
        throw new Error("reason must be a string");
      }
      if (body.actorId !== undefined && typeof body.actorId !== "string") {
        throw new Error("actorId must be a string");
      }
      if (contextLocation) {
        await contextLocation.service.abandon(contextLocation.run.id, body.reason, "view");
        const warnings = await closeRunCommandStates(config.project!.name, contextLocation.run.id, config.homeRoot);
        sendJson(response, 200, { run: await contextRunDetailPayload(await contextLocation.service.snapshot(contextLocation.run.id)), warnings });
        return;
      }
      const result = await abandonRun({
        runsRoot,
        runId: decodeURIComponent(runAbandonMatch[1]),
        source: "view",
        reason: body.reason,
        actorId: body.actorId
      });
      sendJson(response, 200, {
        run: await toViewRunPayload(runsRoot, result.run),
        warnings: result.terminationWarnings
      });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
    }
    return;
  }

  const runBindingsMatch = url.pathname.match(/^\/api\/runs\/([^/]+)\/bindings$/);
  if (runBindingsMatch) {
    const runId = decodeURIComponent(runBindingsMatch[1]);
    try {
      if (request.method === "GET") {
        sendJson(response, 200, contextLocation && isGraphRun(contextLocation.run) ? await contextLocation.service.withGraph(g => g.bindingSnapshot(runId)) : buildRunBindingSnapshot(await readRun(runsRoot, runId)));
        return;
      }
      if (request.method === "POST") {
        const rejection = jsonMutationOriginRejection(request, config, "Run binding");
        if (rejection) {
          sendJson(response, 403, { code: "request_origin_rejected", error: rejection });
          return;
        }
        const body = await readJsonBody<{ slot?: unknown; actorIds?: unknown; skip?: unknown; participant?: unknown; contextContinuity?: unknown }>(request);
        if (body.participant !== undefined || body.contextContinuity !== undefined) {
          // A participant's context continuity for later rounds; graph Runs only.
          if (!contextLocation || !isGraphRun(contextLocation.run)) throw new Error("Context continuity applies to graph Runs only");
          if (typeof body.participant !== "string" || typeof body.contextContinuity !== "string") throw new Error("participant and contextContinuity are required");
          const participant = body.participant, mode = body.contextContinuity;
          const snapshot = await contextLocation.service.withGraph(g => g.updateContinuity(runId, participant, mode as never));
          sendJson(response, 200, { bindings: snapshot }); return;
        }
        const slot = typeof body.slot === "string" ? body.slot : "";
        const actorIds = Array.isArray(body.actorIds) && body.actorIds.every((actor) => typeof actor === "string")
          ? body.actorIds as string[]
          : undefined;
        const skip = body.skip === true;
        if (contextLocation && isGraphRun(contextLocation.run)) {
          if (skip && actorIds?.length) throw new Error("Choose Actors or skip");
          const snapshot = await contextLocation.service.withGraph(g => g.updateBinding(runId, slot, skip ? { skip: true } : { actorIds: actorIds ?? [] }));
          sendJson(response, 200, { bindings: snapshot }); return;
        }
        const result = await updateRunSlotBinding({ runsRoot, runId, slot, actorIds, skip });
        sendJson(response, 200, { change: result.change, bindings: result.snapshot });
        return;
      }
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
      return;
    }
  }

  const artifactReviewRoundMatch = url.pathname.match(/^\/api\/artifact-reviews\/([^/]+)\/rounds\/([^/]+)$/);
  if (request.method === "GET" && artifactReviewRoundMatch) {
    const actorId = url.searchParams.get("actor_id")?.trim();
    try {
      const reviewId = decodeURIComponent(artifactReviewRoundMatch[1]);
      const roundId = decodeURIComponent(artifactReviewRoundMatch[2]);
      if (actorId) {
        const context = await readArtifactReviewForActor({
          runsRoot,
          reviewId,
          roundId,
          actorId
        });
        if ((context.assignment.actorKind ?? "human") !== "human") {
          throw new Error(`Agent Artifact Review assignment is not assigned to the Human View API: ${actorId}`);
        }
        sendJson(response, 200, await artifactReviewContextPayload(runsRoot, context));
      } else {
        const located = await findViewArtifactReview(config, reviewId);
        const round = located.review.rounds.find((candidate) => candidate.id === roundId);
        if (!round) throw new Error(`Artifact Review Round not found: ${roundId}`);
        sendJson(response, 200, await artifactReviewContextPayload(located.runsRoot, {
          run: located.run,
          review: located.review,
          round
        }));
      }
    } catch (error) {
      sendArtifactReviewError(response, error);
    }
    return;
  }

  const directArtifactReviewRoundMatch = url.pathname.match(
    /^\/api\/runs\/([^/]+)\/artifact-reviews\/([^/]+)\/rounds\/([^/]+)$/
  );
  if (request.method === "GET" && directArtifactReviewRoundMatch) {
    let actorId = url.searchParams.get("actor_id")?.trim();
    const compact=url.searchParams.get("view")==="compact",material=url.searchParams.get("material")??"candidate";
    try {
      const runId = decodeURIComponent(directArtifactReviewRoundMatch[1]);
      const reviewId = decodeURIComponent(directArtifactReviewRoundMatch[2]);
      const roundId = decodeURIComponent(directArtifactReviewRoundMatch[3]);
      const located = isModelReviewHandle(reviewId) ? { runsRoot, ...await withContextControlViewRead(config.scopeRoot,async()=>findArtifactReview({ runsRoot, reviewId,service:await contextControlForView(config),...(compact?{viewRoundId:roundId,viewMaterialIndex:material.startsWith("context:")?Number(material.slice(8)):undefined}:{}) })) } : await readViewRunById(config, runId);
      if (located.run.id !== runId) throw new Error("Run/Review identity mismatch");
      const review = located.run.artifactReviews?.find((candidate) => candidate.id === reviewId);
      if (!review) throw new Error(`Artifact Review not found: ${reviewId}`);
      const resolvedRoundId=roundId==="current"?review.currentRoundId:roundId;
      const round = review.rounds.find((candidate) => candidate.id === resolvedRoundId);
      if (!round) throw new Error(`Artifact Review Round not found: ${roundId}`);
      if(!actorId&&compact&&url.searchParams.get("auto_actor")==="true"){
        const humans=round.assignments.filter(a=>(a.actorKind??"human")==="human");if(humans.length===1)actorId=humans[0].actorId;
      }
      if (actorId) {
        const context = artifactReviewForActor({ run: located.run, review, roundId:resolvedRoundId, actorId });
        if ((context.assignment.actorKind ?? "human") !== "human") {
          throw new Error(`Agent Artifact Review assignment is not assigned to the Human View API: ${actorId}`);
        }
        sendJson(response, 200, await artifactReviewContextPayload(located.runsRoot, context,compact,material,url.searchParams.get("opinion_actor")??undefined));
      } else {
        sendJson(response, 200, await artifactReviewContextPayload(located.runsRoot, {
          run: located.run,
          review,
          round
        },compact,material,url.searchParams.get("opinion_actor")??undefined));
      }
    } catch (error) {
      sendArtifactReviewError(response, error);
    }
    return;
  }

  const artifactReviewActivityMatch = url.pathname.match(
    /^\/api\/artifact-reviews\/([^/]+)\/rounds\/([^/]+)\/assignments\/([^/]+)\/attempts\/(\d+)\/activity$/
  );
  if (request.method === "GET" && artifactReviewActivityMatch) {
    try {
      const reviewId = decodeURIComponent(artifactReviewActivityMatch[1]);
      const roundId = decodeURIComponent(artifactReviewActivityMatch[2]);
      const actorId = decodeURIComponent(artifactReviewActivityMatch[3]);
      const sequence = Number(artifactReviewActivityMatch[4]);
      const cursor = normalizeActivityInteger(url.searchParams.get("cursor"), 0, "cursor");
      const limit = normalizeActivityInteger(url.searchParams.get("limit"), 500, "limit");
      const located = await findViewArtifactReview(config, reviewId);
      const round = located.review.rounds.find((candidate) => candidate.id === roundId);
      if (!round) throw new Error(`Artifact Review Round not found: ${roundId}`);
      const assignment = round.assignments.find((candidate) => candidate.actorId === actorId);
      if (!assignment) throw new Error(`Actor is not assigned to Artifact Review Round: ${actorId}`);
      if ((assignment.actorKind ?? "human") !== "agent") {
        throw new Error(`Artifact Review Activity is read-only for Agent assignments: ${actorId}`);
      }
      const attempt = assignment.attempts?.find((candidate) => candidate.sequence === sequence);
      if (!attempt) throw new Error(`Agent Review attempt not found: ${sequence}`);
      const snapshot = await readAgentActivitySnapshot({
        runsRoot: located.runsRoot,
        runId: located.run.id,
        reviewId,
        roundId,
        assignmentId: artifactReviewAssignmentId(assignment),
        attemptId: attempt.id,
        workspaceRoot: dirname(config.scopeRoot)
      });
      sendJson(response, 200, agentActivityDelta(snapshot, cursor, limit));
    } catch (error) {
      sendArtifactReviewError(response, error);
    }
    return;
  }

  const artifactReviewAssignmentMatch = url.pathname.match(
    /^\/api\/artifact-reviews\/([^/]+)\/rounds\/([^/]+)\/assignments\/([^/]+)\/(draft|submit)$/
  );
  if (artifactReviewAssignmentMatch && ["PATCH", "POST"].includes(request.method ?? "")) {
    const reviewId = decodeURIComponent(artifactReviewAssignmentMatch[1]);
    const roundId = decodeURIComponent(artifactReviewAssignmentMatch[2]);
    const actorId = decodeURIComponent(artifactReviewAssignmentMatch[3]);
    const operation = artifactReviewAssignmentMatch[4];
    try {
      const body = await readJsonBody<{
        expectedRevision?: unknown;
        vote?: unknown;
        comments?: unknown;
      }>(request);
      const expectedRevision = normalizeExpectedRevision(body.expectedRevision);
      const context = operation === "draft"
        ? await updateArtifactReviewDraft({
            runsRoot,
            reviewId,
            roundId,
            actorId,
            expectedRevision,
            draft: normalizeArtifactReviewDraft(body)
          })
        : await submitArtifactReviewAssignment({
            runsRoot,
            reviewId,
            roundId,
            actorId,
            expectedRevision
          });
      sendJson(response, 200, await artifactReviewContextPayload(runsRoot, context));
    } catch (error) {
      sendArtifactReviewError(response, error);
    }
    return;
  }

  const artifactReviewRetryMatch = url.pathname.match(
    /^\/api\/artifact-reviews\/([^/]+)\/rounds\/([^/]+)\/assignments\/([^/]+)\/retry$/
  );
  if (request.method === "POST" && artifactReviewRetryMatch) {
    try {
      const context = await retryArtifactReviewAgentAssignment({
        runsRoot,
        reviewId: decodeURIComponent(artifactReviewRetryMatch[1]),
        roundId: decodeURIComponent(artifactReviewRetryMatch[2]),
        actorId: decodeURIComponent(artifactReviewRetryMatch[3])
      });
      await dispatchArtifactReviewAgents({ config, run: context.run });
      sendJson(response, 200, await artifactReviewContextPayload(runsRoot, context));
    } catch (error) {
      sendArtifactReviewError(response, error);
    }
    return;
  }

  const artifactReviewResolveMatch = url.pathname.match(
    /^\/api\/artifact-reviews\/([^/]+)\/rounds\/([^/]+)\/comments\/([^/]+)\/resolve$/
  );
  if (request.method === "POST" && artifactReviewResolveMatch) {
    try {
      const body = await readJsonBody<{
        disposition?: unknown;
        note?: unknown;
        validationSummary?: unknown;
      }>(request);
      const dispositions = ["accepted-fixed", "accepted-followup", "rejected-out-of-scope", "rejected-not-blocking", "rejected-invalid"] as const;
      if (!dispositions.includes(body.disposition as typeof dispositions[number])) {
        throw new Error("invalid Artifact Review Comment disposition");
      }
      const context = await resolveArtifactReviewComment({
        runsRoot,
        reviewId: decodeURIComponent(artifactReviewResolveMatch[1]),
        roundId: decodeURIComponent(artifactReviewResolveMatch[2]),
        commentId: decodeURIComponent(artifactReviewResolveMatch[3]),
        disposition: body.disposition as typeof dispositions[number],
        note: typeof body.note === "string" ? body.note : undefined,
        validationSummary: typeof body.validationSummary === "string" ? body.validationSummary : undefined
      });
      sendJson(response, 200, { review: artifactReviewSummary(context.review, context.run.controlPlane, context.run.language) });
    } catch (error) {
      sendArtifactReviewError(response, error);
    }
    return;
  }

  const eventContentMatch=url.pathname.match(/^\/api\/runs\/([^/]+)\/events\/(\d+)\/artifact$/);
  if(request.method==="GET"&&eventContentMatch){
    if(contextLocation){sendJson(response,404,{error:"Legacy artifact not found"});return;}
    const located=await readViewRunById(config,decodeURIComponent(eventContentMatch[1]));
    const event=located.run.events[Number(eventContentMatch[2])];
    if(!event?.artifact){sendJson(response,404,{error:"Artifact not found"});return;}
    const artifact=structuredClone(event.artifact);await hydrateArtifactContent(located.runsRoot,located.run.id,artifact);
    const {authorization:_authorization,...publicArtifact}=artifact;sendJson(response,200,{artifact:publicArtifact});return;
  }

  const runMatch = url.pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (request.method === "GET" && runMatch) {
    const runId = decodeURIComponent(runMatch[1]);
    if (contextLocation) {
      const representation=url.searchParams.get("representation");
      if(representation&&["overview","artifacts","action"].includes(representation)){
        const projection=await withContextControlViewRead(config.scopeRoot,()=>contextLocation.service.viewProjection(runId,representation as "overview"|"artifacts"|"action",url.searchParams.get("action")??undefined));
        if(projection){
          const payload=await contextRunDetailPayload(projection,true,{surface:representation as "overview"|"artifacts"|"action",actionId:url.searchParams.get("action")??undefined});
          const {memorySnapshot,permissionConfig,reviewConfig,...base}=payload;
          const {memorySnapshot:_memory,permissionConfig:_permissions,reviewConfig:_reviews,...run}=payload.context.run;
          sendJson(response,200,{run:{...base,context:{...payload.context,run,lazy:true}}});return;
        }
      }
      const action = representation === "action" ? { surface: "action" as const, actionId: url.searchParams.get("action") ?? undefined } : undefined;
      sendJson(response, 200, { run: await withContextControlViewRead(config.scopeRoot, async () => contextRunDetailPayload(await contextLocation.service.inspect(runId), false, action, config)) });
      return;
    }
    let located: Awaited<ReturnType<typeof readViewRunById>>;
    try {
      located = await readViewRunById(config, runId);
    } catch (error) {
      if (error instanceof Error && error.message === `Run not found: ${runId}`) {
        sendJson(response, 404, { code: "NOT_FOUND", error: RUN_NOT_FOUND_HINT });
        return;
      }
      throw error;
    }
    if (located.runsRoot === runsRoot) await dispatchArtifactReviewAgents({ config, run: located.run });
    const run = located.runsRoot === runsRoot
      ? await ensureCurrentSchemaDraft(
        located.runsRoot,
        await readRun(located.runsRoot, located.run.id)
      )
      : { ...located.run, readOnly: true as const };
    const payload = await toViewRunPayload(located.runsRoot, run, url.searchParams.get("representation")==="overview");
    sendJson(response, 200, {
      run: located.runsRoot === runsRoot ? payload : { ...(payload as Record<string, unknown>), archived: true }
    });
    return;
  }


  const restoreContextRunMatch = url.pathname.match(/^\/api\/archive\/runs\/([^/]+)\/restore$/);
  if (request.method === "POST" && restoreContextRunMatch) {
    const id = decodeURIComponent(restoreContextRunMatch[1]);
    const located = await contextRunForView(config, id);
    if (!located) {
      const run = await restoreRun({ archiveRoot, runsRoot, id });
      sendJson(response, 200, { run: await toViewRunPayload(runsRoot, run) }); return;
    }
    await located.service.archive(id, false);
    sendJson(response, 200, { run: await contextRunDetailPayload(await located.service.snapshot(id)) }); return;
  }
  const archiveRunMatch = url.pathname.match(/^\/api\/archive\/runs\/([^/]+)$/);
  if (request.method === "POST" && archiveRunMatch) {
    const id = decodeURIComponent(archiveRunMatch[1]);
    const located = await contextRunForView(config, id);
    if (located) {
      await located.service.archive(id);
      sendJson(response, 200, { archived: { kind: "runs", id, archived: true } }); return;
    }
    const entry = await archiveRun({
      archiveRoot,
      runsRoot,
      id: decodeURIComponent(archiveRunMatch[1])
    });
    sendJson(response, 200, { archived: entry });
    return;
  }

  const archiveChangeMatch = url.pathname.match(/^\/api\/archive\/changes\/([^/]+)$/);
  if (request.method === "POST" && archiveChangeMatch) {
    if (!config.project?.name) {
      sendJson(response, 404, { error: "No Project is currently selected" });
      return;
    }
    try {
      const body = await readJsonBody<{ expectedUpdatedAt?: unknown }>(request);
      const entry = await archiveMemoryChange({
        home: config.homeRoot,
        project: config.project.name,
        changeId: decodeURIComponent(archiveChangeMatch[1]),
        expectedUpdatedAt: typeof body.expectedUpdatedAt === "string" ? body.expectedUpdatedAt : undefined
      });
      sendJson(response, 200, { archived: entry });
    } catch (error) {
      sendMemoryChangeError(response, error);
    }
    return;
  }

  if (!["GET", "POST", "PATCH", "DELETE"].includes(request.method ?? "")) {
    sendText(response, 405, "Method Not Allowed");
    return;
  }

  sendText(response, 404, "Not Found");
}

async function readViewStartupConfig(): Promise<MemsphereConfig> {
  try {
    return await readViewConfig();
  } catch (error) {
    const first = (await listRegisteredProjects(resolveMemsphereHome())).find((project) => !project.missing);
    if (!first) throw error;
    return readProjectConfig(first.name);
  }
}

async function readViewServiceConfig(): Promise<MemsphereConfig> {
  try {
    return await readViewStartupConfig();
  } catch {
    const home = resolveMemsphereHome();
    return {
      configPath: join(home, "config.json"),
      scopeRoot: home,
      homeRoot: home,
      language: "zh-CN",
      memoryRoot: join(home, "projects"),
      runsRoot: join(home, "projects"),
      archiveRoot: join(home, "projects"),
      debug: { agentReview: false, root: join(home, ".runtime", "debug") },
      view: { host: "127.0.0.1", port: 0 }
    };
  }
}

function memoryPayloadFromSource(label: string, content: string): {
  id: string;
  kind: string;
  path: string;
  entity?: unknown;
  error?: string;
} {
  try {
    const entity = parseMemoryYaml(content);
    const kind = memoryKindFromSnapshot(label, entity);
    const primaryName = entity && typeof entity === "object" && Array.isArray((entity as { names?: unknown }).names)
      ? ((entity as { names: string[] }).names[0] ?? label)
      : label;
    return { id: `${kind}/${primaryName}`, kind, path: label, entity };
  } catch (error) {
    const kind = memoryKindFromSnapshot(label, undefined);
    const fileName = label.split(/[\\/]/).at(-1) ?? label;
    const name = fileName.replace(/\.ya?ml$/i, "") || "invalid";
    return {
      id: `${kind}/${name}`,
      kind,
      path: label,
      error: error instanceof Error ? error.message : String(error)
    };
  }
}

function memoryKindFromSnapshot(label: string, entity: unknown): string {
  const fromLabel = label.split(/[\\/]/)[0];
  if (["procedures", "schemas", "concepts", "statements"].includes(fromLabel)) return fromLabel;
  const tag = entity && typeof entity === "object" ? (entity as { tag?: unknown }).tag : undefined;
  if (tag === "!procedure") return "procedures";
  if (tag === "!schema") return "schemas";
  if (tag === "!concept") return "concepts";
  if (tag === "!statement") return "statements";
  return "memories";
}


async function buildMemoryFileIndex(memoryRoot: string): Promise<Map<string, { kind: MemoryKind; path: string }>> {
  const result = new Map<string, { kind: MemoryKind; path: string }>();
  for (const kind of memoryKinds) {
    const paths = await listMemoryFiles(memoryRoot, kind);
    for (const path of paths) {
      try {
        const file = await readMemoryFileSummary(kind, path);
        const primaryName = file.names[0];
        result.set(`${file.kind}/${primaryName}`, { kind: file.kind, path: file.path });
      } catch {
        // Invalid memories should not block creating a review for another file.
      }
    }
  }
  return result;
}

async function loadMemoryPayload(config: MemsphereConfig, viewCache: ViewMemoryCache, changeId?: string): Promise<MemoryPayload> {
  return withMemoryPayloadRoot(config, viewCache, changeId, (memoryRoot, source) =>
    loadMemoryPayloadFromRoot(config, changeId ? undefined : viewCache, memoryRoot, source)
  );
}


async function memoryChangeSummary(change: MemoryChangeSet): Promise<unknown> {
  const counts = { create: 0, update: 0, delete: 0, rename: 0 };
  for (const target of change.targets) counts[target.operation] += 1;
  const commentCounts = { pending: 0, processing: 0, completed: 0 };
  for (const comment of change.comments) commentCounts[comment.status] += 1;
  return {
    id: change.id,
    project: change.project,
    storeType: change.store_type,
    status: change.status,
    origin: change.origin,
    intent: change.intent,
    active: change.status === "active",
    baseRevision: change.base_revision,
    createdAt: change.created_at,
    updatedAt: change.updated_at,
    publishedRevision: change.published_revision,
    candidateRevision: change.candidate_revision,
    digest: change.checkpoint?.digest,
    validatedAt: change.checkpoint?.created_at,
    valid: change.checkpoint?.valid,
    issues: change.checkpoint?.issues ?? [],
    counts,
    targetCount: change.targets.length,
    bindings: change.bindings,
    emptyCandidate: Boolean(change.checkpoint) && change.targets.length === 0 && change.bindings !== undefined,
    scopeCount: change.scope.length,
    memoryPaths: [...new Set([
      ...change.scope.map((item) => item.path),
      ...change.targets.map((item) => item.destination_path ?? item.path)
    ])],
    commentCounts,
    createdBy: change.created_by,
    claimed: Boolean(change.claim),
    sourceWorktree: change.source_worktree ? {
      root: change.source_worktree.root,
      repositoryRoot: change.source_worktree.repository_root,
      memoryPath: change.source_worktree.memory_path,
      available: await pathAvailable(change.source_worktree.root)
    } : undefined
  };
}

async function pathAvailable(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function activeMarketImports(changes: readonly MemoryChangeSet[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const change of changes) {
    if (change.status !== "active" || change.intent !== "market_import") continue;
    for (const target of change.targets) {
      if (!result.has(target.reference)) result.set(target.reference, change.id);
    }
  }
  return result;
}

function resolveMemoryChangeActor(config: MemsphereConfig, input: unknown): MemoryChangeActor {
  if (!input || typeof input !== "object") throw new Error("operator is required");
  const operator = input as { kind?: unknown; id?: unknown };
  if (operator.kind === "human" && typeof operator.id === "string") {
    const actor = config.controlPlane?.actors?.[operator.id];
    if (!actor || actor.kind !== "human") throw new Error(config.controlPlane?.actorErrors?.get(operator.id) ?? `Human Actor not found: ${operator.id}`);
    return { kind: "human", id: operator.id, name: actor.name };
  }
  if (operator.kind === "browser" && typeof operator.id === "string") {
    return { kind: "browser", id: operator.id, name: "Browser user" };
  }
  throw new Error("operator must identify a configured Human Actor or a browser UUID");
}

function normalizeMemoryChangeLocation(input: unknown): { anchor: string; line?: number; hash?: string } | undefined {
  if (input === undefined) return undefined;
  if (!input || typeof input !== "object") throw new Error("location must be an object");
  const location = input as { anchor?: unknown; line?: unknown; hash?: unknown };
  if (typeof location.anchor !== "string" || !location.anchor.trim()) throw new Error("location.anchor is required");
  if (location.line !== undefined && (!Number.isInteger(location.line) || Number(location.line) < 1)) {
    throw new Error("location.line must be a positive integer");
  }
  if (location.hash !== undefined && typeof location.hash !== "string") throw new Error("location.hash must be a string");
  return {
    anchor: location.anchor.trim(),
    ...(location.line !== undefined ? { line: Number(location.line) } : {}),
    ...(typeof location.hash === "string" && location.hash ? { hash: location.hash } : {})
  };
}

function sendMemoryChangeError(response: ServerResponse, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof EmbeddedChangeAmbiguityError) {
    sendJson(response, 409, { code: error.code, error: message, candidates: error.candidates });
    return;
  }
  if (error instanceof MemoryChangeIntegrityError) {
    sendJson(response, 500, { code: error.code, error: message });
    return;
  }
  const missing = /not found/i.test(message);
  const conflict = /changed since|already |only |claimed|not part of|belongs to/i.test(message);
  sendJson(response, missing ? 404 : conflict ? 409 : 400, {
    code: missing ? "changeset_not_found" : conflict ? "changeset_conflict" : "invalid_changeset_request",
    error: message
  });
}

async function withMemoryPayloadRoot<T>(
  config: MemsphereConfig,
  viewCache: ViewMemoryCache,
  changeId: string | undefined,
  use: (memoryRoot: string, source: MemoryPayload["source"]) => Promise<T>
): Promise<T> {
  if (changeId) {
    if (!config.project?.name) throw new Error("No Project is currently selected");
    const change = await readMemoryChange({ home: config.homeRoot, project: config.project.name, memoryScope: "canonical", changeId });
    if (!change.checkpoint) {
      // A newly opened View ChangeSet already has a complete baseline candidate.
      return withMemoryChangeDetailSnapshot({
        home: config.homeRoot, project: config.project.name, memoryScope: "canonical", changeId,
        use: async ({ change, memoryRoot }) => use(memoryRoot, {
          mode: "changeset", changeId: change.id, storeType: change.store_type,
          baseRevision: change.base_revision, updatedAt: change.updated_at
        })
      });
    }
    return viewCache.previews.use({
      home: config.homeRoot,
      project: config.project.name,
      memoryScope: "canonical",
      changeId,
      use: async ({ change, memoryRoot }) => use(memoryRoot, {
        mode: "changeset",
        changeId: change.id,
        storeType: change.store_type,
        baseRevision: change.checkpoint?.base_revision,
        updatedAt: change.updated_at,
        valid: change.checkpoint?.valid,
        issues: change.checkpoint?.issues
      })
    });
  }
  return use(config.memoryRoot, { mode: "formal" });
}

async function loadMemoryPayloadFromRoot(
  config: MemsphereConfig,
  viewCache: ViewMemoryCache | undefined,
  memoryRoot: string,
  source: MemoryPayload["source"]
): Promise<MemoryPayload> {
  const memories: MemoryPayload["memories"] = [];
  const fileIndex = new Map<string, { kind: MemoryKind; path: string }>();
  const systemReferences = await systemMemoryReferences();
  const actorNames = Object.fromEntries(
    Object.entries(config.controlPlane?.actors ?? {}).map(([actorId, actor]) => [actorId, actor.name])
  );

  for (const kind of memoryKinds) {
    const paths = await listMemoryFiles(memoryRoot, kind);
    for (const path of paths) {
      const memory = await loadMemoryListItem(memoryRoot, kind, path, systemReferences);
      memories.push(memory);
      if (!memory.error) fileIndex.set(memory.id, { kind, path });
    }
  }

  viewCache?.replaceIndex(memoryRoot, fileIndex);
  return {
    memoryRoot: config.memoryRoot,
    actorNames,
    actorKinds: Object.fromEntries(
      Object.entries(config.controlPlane?.actors ?? {}).map(([actorId, actor]) => [actorId, actor.kind])
    ),
    memories,
    source
  };
}

async function loadMemorySummaryPayload(config: MemsphereConfig, viewCache: ViewMemoryCache, changeId?: string): Promise<MemoryPayload> {
  return withMemoryPayloadRoot(config, viewCache, changeId, (memoryRoot, source) =>
    loadMemorySummaryPayloadFromRoot(config, changeId ? undefined : viewCache, memoryRoot, source)
  );
}

async function loadMemorySummaryPayloadFromRoot(
  config: MemsphereConfig,
  viewCache: ViewMemoryCache | undefined,
  memoryRoot: string,
  source: MemoryPayload["source"]
): Promise<MemoryPayload> {
  const [systemReferences, pathsByKind] = await Promise.all([
    systemMemoryReferences(),
    Promise.all(memoryKinds.map(async kind => ({ kind, paths: await listMemoryFiles(memoryRoot, kind) })))
  ]);
  const memories: MemoryPayload["memories"] = [];
  const fileIndex = new Map<string, { kind: MemoryKind; path: string }>();
  const summaries = await Promise.all(pathsByKind.flatMap(({ kind, paths }) => paths.map(async path => {
    const relativePath = portableRelative(memoryRoot, path);
    try {
      return { ok: true as const, kind, path, relativePath, summary: await readMemoryFileSummary(kind, path) };
    } catch (error) {
      return { ok: false as const, kind, path, relativePath, error };
    }
  })));
  for (const item of summaries) {
    const { kind, path, relativePath } = item;
    if (item.ok) {
      const summary = item.summary;
      memories.push({
        id: `${kind}/${summary.names[0]}`,
        kind,
        path: relativePath,
        system: summary.names.some((name) => systemReferences.has(`${kind}/${name}`)),
        names: summary.names
      });
      fileIndex.set(`${kind}/${summary.names[0]}`, { kind, path });
    } else {
      memories.push({
        id: `${kind}/${relativePath}`,
        kind,
        path: relativePath,
        system: false,
        error: formatMemoryLoadError(item.error)
      });
    }
  }
  viewCache?.replaceIndex(memoryRoot, fileIndex);
  return {
    memoryRoot: config.memoryRoot,
    actorNames: Object.fromEntries(
      Object.entries(config.controlPlane?.actors ?? {}).map(([actorId, actor]) => [actorId, actor.name])
    ),
    actorKinds: Object.fromEntries(
      Object.entries(config.controlPlane?.actors ?? {}).map(([actorId, actor]) => [actorId, actor.kind])
    ),
    memories,
    source
  };
}

async function loadMemoryDetailPayload(
  config: MemsphereConfig,
  viewCache: ViewMemoryCache,
  kind: MemoryKind,
  name: string,
  changeId?: string,
  effective = false
): Promise<MemoryPayload["memories"][number] | undefined> {
  return withMemoryPayloadRoot(config, viewCache, changeId, async (memoryRoot) => {
    const file = changeId
      ? (await buildMemoryFileIndex(memoryRoot)).get(`${kind}/${name}`)
      : await viewCache.find(memoryRoot, `${kind}/${name}`);
    if (!file) return undefined;
    const memory = await loadMemoryListItem(memoryRoot, kind, file.path, await systemMemoryReferences());
    if (effective && memory.entity) await attachEffectiveRuleTrees(memoryRoot, memory.entity);
    return memory;
  });
}

function createStatementRuleLookup(memoryRoot: string): RuleLookup {
  let index: ReturnType<typeof buildMemoryFileIndex> | undefined;
  const statements = new Map<string, ReturnType<RuleLookup>>();
  return (target) => {
    let pending = statements.get(target);
    if (!pending) {
      pending = (async () => {
        index ??= buildMemoryFileIndex(memoryRoot);
        const file = (await index).get(target);
        if (!file || file.kind !== "statements") throw new Error(`Statement not found: ${target}`);
        const statement = (await readMemoryFile("statements", file.path)).entity;
        if (statement.tag !== "!statement") throw new Error(`Statement not found: ${target}`);
        return statement;
      })();
      statements.set(target, pending);
    }
    return pending;
  };
}

async function attachEffectiveRuleTrees(
  memoryRoot: string,
  entity: unknown,
  tolerateUnresolved = false,
  lookup: RuleLookup = createStatementRuleLookup(memoryRoot)
): Promise<void> {

  const visit = async (value: unknown): Promise<void> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const node = value as Record<string, unknown>;
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) await visit(item);
      } else {
        await visit(child);
      }
    }
    const effectiveRules: Record<string, unknown> = {};
    for (const channel of ["asserts", "suggests"] as const) {
      const parts = node[channel];
      if (!Array.isArray(parts) || !parts.some(isMemoryReferenceValue)) continue;
      try {
        Object.assign(effectiveRules, toEffectiveRuleDisplayTree(await resolveRuleParts(channel, parts, lookup)));
      } catch (error) {
        if (!tolerateUnresolved || !(error instanceof RuleResolutionError)) throw error;
        // Keep invalid declarations raw, while valid siblings still expand.
        const resolvableParts: typeof parts = [];
        for (const part of parts) {
          try {
            if (typeof part !== "string") await resolveRuleParts(channel, [part], lookup);
            resolvableParts.push(part);
          } catch (partError) {
            if (!(partError instanceof RuleResolutionError)) throw partError;
          }
        }
        Object.assign(effectiveRules, toEffectiveRuleDisplayTree(await resolveRuleParts(channel, resolvableParts, lookup)));
      }
    }
    if (Object.keys(effectiveRules).length) node.effectiveRules = effectiveRules;
  };
  await visit(entity);
}

function isMemoryReferenceValue(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { tag?: unknown }).tag === "!ref");
}

let systemMemoryReferencesPromise: Promise<Set<string>> | undefined;

async function systemMemoryReferences(): Promise<Set<string>> {
  systemMemoryReferencesPromise ??= readBundledSystemMemories().then(memories => new Set(
    memories.flatMap((memory) => memory.names.map((name) => `${memory.kind}/${name}`))
  ));
  return systemMemoryReferencesPromise;
}

// Existing embedders may supply a bare Run configuration. Model-backed Runs
// require a Project; never treat an actual Project Store failure as absence.
// Keyed by Project root plus the effective-binding snapshot and referenced credential revisions:
// a StoreSet switch or credential edit gives new requests a new service, while requests already
// running keep the snapshot they started with. Only the newest entry per root is retained.
const viewContextServices=new Map<string,{key:string;pending:ReturnType<typeof openContextControl>}>();
async function contextControlForView(config: MemsphereConfig) {
  if(!config.project)return undefined;
  const root=resolve(config.scopeRoot);
  const key=await viewContextServiceKey(root);
  const cached=viewContextServices.get(root);
  if(cached?.key===key)return cached.pending;
  const pending=openContextControl(root).then(service=>{if(!service&&viewContextServices.get(root)?.key===key)viewContextServices.delete(root);return service;}).catch(error=>{if(viewContextServices.get(root)?.key===key)viewContextServices.delete(root);throw error;});
  viewContextServices.set(root,{key,pending});
  return pending;
}
async function viewContextServiceKey(root: string): Promise<string> {
  const { readBusinessProject } = await import("../project/business-stores.js");
  const { resolveEffectiveBindings } = await import("../project/store-sets/effective.js");
  const { readModelOperationStamp } = await import("../project/model-operation.js");
  const project = await readBusinessProject(root);
  const effective = resolveEffectiveBindings(project);
  const credentials: string[] = [];
  for (const item of effective.bindings.values()) {
    const binding = item.binding;
    if ((binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json") && binding.config.credentials.source === "settings") {
      const { tosCredentialRevision } = await import("../tos-credentials.js");
      credentials.push(`${binding.config.credentials.id}:${await tosCredentialRevision(binding.config.credentials.id)}`);
    }
  }
  // The registered location groups are part of the admission (L7), so a change to them reopens the service.
  return JSON.stringify([effective.snapshotDigest, project.contextControlLocationHistory ?? [], await readModelOperationStamp(root), credentials.sort()]);
}

async function contextRunForView(config: MemsphereConfig, runId: string) {
  return withContextControlViewRead(config.scopeRoot, async () => {
  const service = await contextControlForView(config);
  const run = service && await service.findViewRun(runId);
  if (!run) return undefined;
  try { await readViewRunById(config, runId); }
  catch (error) {
    if (error instanceof Error && error.message === `Run not found: ${runId}`) return { service: service!, run };
    throw error;
  }
  throw new Error("Run ID exists in both legacy and model Stores");
  });
}

async function loadRunPayload(config: MemsphereConfig): Promise<unknown[]> {
  const runs = await listRuns(config.runsRoot);
  await Promise.all(runs.map((run) => dispatchArtifactReviewAgents({ config, run })));
  const refreshed = await listRuns(config.runsRoot);
  const restored = await Promise.all(
    refreshed.map((run) => ensureCurrentSchemaDraft(config.runsRoot, run))
  );
  const legacy = await Promise.all(restored.map((run) => toViewRunPayload(config.runsRoot, run)));
  const context = await contextRunSummaries(await contextControlForView(config));
  assertUniqueRunSources(restored, context);
  return [...legacy, ...context.filter(run => !run.archived)];
}

async function toViewRunPayload(runsRoot: string, run: RunState, lightweight=false): Promise<unknown> {
  const hydrated = lightweight?run:await hydrateRunArtifactContent(runsRoot, run);
  const { artifactReviews: _privateArtifactReviews, ...publicRun } = hydrated;
  const review = currentArtifactReview(hydrated);
  const schemaWriting = await schemaWritingPayload(runsRoot, hydrated);
  const summary=(candidate:NonNullable<RunState["artifactReviews"]>[number])=>{
    const value=artifactReviewSummary(candidate,hydrated.controlPlane,hydrated.language) as {id:string;stepId?:string;status:string;artifactName:string;currentRoundId:string;policyId?:string;round?:{id:string;sequence:number;total:number;submitted:number}};
    if(!lightweight)return value;
    const {id,stepId,status,artifactName,currentRoundId,policyId,round}=value;
    return {id,stepId,status,artifactName,currentRoundId,policyId,round:round?{id:round.id,sequence:round.sequence,total:round.total,submitted:round.submitted}:undefined};
  };
  return toEffectiveRuleDisplayValue({
    ...publicRun,
    ...(lightweight?{events:publicRun.events.map((event,index)=>{
      if(!event.artifact)return event;
      const {value,content,renderedContent,contentRef,...artifact}=event.artifact as typeof event.artifact & Record<string,unknown>;
      return {...event,artifact:{...artifact,lazyUrl:`/api/runs/${encodeURIComponent(run.id)}/events/${index}/artifact`}};
    })}:{}),
    bindingSnapshot: buildRunBindingSnapshot(hydrated),
    artifactReview: review ? summary(review) : undefined,
    artifactReviewSummaries: (hydrated.artifactReviews ?? []).map((candidate) =>
      summary(candidate)
    ),
    schemaWriting
  });
}

async function schemaWritingPayload(runsRoot: string, run: RunState): Promise<unknown> {
  const snapshot = buildSchemaWritingSnapshot(runsRoot, run);
  if (!snapshot) return snapshot;
  const publicSnapshot = { ...snapshot, readOnly: run.status !== "running" };
  if (!snapshot.draft) return publicSnapshot;
  try {
    const content = (await requireRunContent(runsRoot, "artifact", snapshot.draft.path)).toString("utf8");
    return {
      ...publicSnapshot,
      draft: {
        ...snapshot.draft,
        content,
        renderedContent: renderMarkdownContent(content)
      }
    };
  } catch (error) {
    return {
      ...publicSnapshot,
      draft: {
        ...snapshot.draft,
        contentError: error instanceof Error ? error.message : String(error)
      }
    };
  }
}

function artifactReviewSummary(
  review: NonNullable<RunState["artifactReviews"]>[number],
  controlPlane: RunState["controlPlane"],
  locale?: RunState["language"]
): unknown {
  const round = review.rounds.find((candidate) => candidate.id === review.currentRoundId);
  const runnerVote = round?.votes.find((vote) => vote.subject.kind === "runner");
  const submission = review.submissions.find((candidate) => candidate.id === round?.submissionId);
  const advisoryComments = (round?.assignments ?? [])
    .filter((assignment) => assignment.binding === "advisory")
    .flatMap((assignment) => assignment.submitted?.comments ?? []);
  const resolvedCommentIds = new Set((round?.commentDispositions ?? []).map((item) => item.commentId));
  const severity = {
    blocking: advisoryComments.filter((comment) => comment.severity === "blocking").length,
    risk: advisoryComments.filter((comment) => comment.severity === "risk").length,
    suggestion: advisoryComments.filter((comment) => comment.severity === "suggestion").length,
    unspecified: advisoryComments.filter((comment) => !comment.severity).length
  };
  const failures = (round?.assignments ?? []).flatMap((assignment) => assignment.attempts ?? [])
    .filter((attempt) => attempt.status === "failed" && attempt.failure)
    .map((attempt) => ({ attempt: attempt.sequence, ...attempt.failure!, category: artifactReviewFailureCategory(attempt.failure!) }));
  const runnerCanDecide = authorizeArtifactOperation({
    controlPlane: round ? artifactReviewRoundControlPlane(review, round) : review.controlPlane,
    subject: { kind: "runner" },
    permission: "decision.decide"
  }).allowed;
  return {
    id: review.id,
    stepId: review.stepId,
    artifactName: review.artifactName,
    policyId: review.policyId,
    status: review.status,
    currentRoundId: review.currentRoundId,
    createdAt: review.createdAt,
    updatedAt: review.updatedAt,
    roundCount: review.rounds.length,
    outcome: review.outcome ? {
      status: review.outcome.status,
      submissionId: review.outcome.submissionId,
      roundId: review.outcome.roundId,
      completedAt: review.outcome.completedAt
    } : undefined,
    round: round ? {
      id: round.id,
      sequence: round.sequence,
      revision: round.revision,
      status: round.status,
      // A Runner self-check is one of the round's reviewers alongside the Assignments.
      submitted: round.assignments.filter((assignment) => assignment.status === "submitted").length
        + (round.runnerSelfCheck?.status === "submitted" ? 1 : 0),
      total: round.assignments.length + (round.runnerSelfCheck ? 1 : 0),
      reviewProgress: round.reviewProgress,
      decisionReady: round.assignments.every((assignment) => assignment.status === "submitted")
        && (!round.runnerSelfCheck || round.runnerSelfCheck.status === "submitted"),
      bindingSource: round.bindingSource,
      severity,
      unresolvedBlocking: advisoryComments.filter((comment) => comment.severity === "blocking" && !resolvedCommentIds.has(reviewCommentId(comment))).length,
      failures,
      contextArtifactCount: submission?.contextArtifacts.length ?? 0,
      repeatedAdvisories: repeatedArtifactReviewAdvisories(review),
      commentDispositions: round.commentDispositions ?? [],
      assignments: round.assignments.map((assignment) => ({
        id: assignment.id,
        actorId: assignment.actorId,
        actorName: assignment.actorName,
        slotNames: artifactReviewSlotNames(assignment.slotIds),
        actorKind: assignment.actorKind ?? "human",
        binding: assignment.binding,
        status: assignment.status,
        attempt: publicArtifactReviewAttempt(assignment.attempts?.at(-1)),
        reviewProgress: reviewNodeProgress(assignment, assignment.status),
        vote: assignment.submitted?.vote,
        summary: assignment.submitted?.summary
      })),
      runner: runnerCanDecide || runnerVote || round.runnerSelfCheck ? {
        actorName: formatViewMessage(locale, "review.runner"),
        binding: "decision",
        status: round.runnerSelfCheck?.status ?? (runnerVote ? "submitted" : "pending"),
        vote: runnerVote?.value,
        automatic: runnerVote?.automatic ?? false,
        comment: runnerVote?.comment,
        // A Runner bound as reviewer shows its self-check like an Agent: slots and node progress.
        ...(round.runnerSelfCheck ? { slotNames: artifactReviewSlotNames(round.runnerSelfCheck.slotIds), reviewProgress: round.runnerSelfCheck.reviewProgress } : {})
      } : undefined,
      result: round.result
    } : undefined
  };
}

async function findViewArtifactReview(
  config: MemsphereConfig,
  reviewId: string
): Promise<{ runsRoot: string; run: RunState; review: NonNullable<RunState["artifactReviews"]>[number] }> {
  if (isModelReviewHandle(reviewId)) return { runsRoot: config.runsRoot, ...await findArtifactReview({ runsRoot: config.runsRoot, reviewId }) };
  const roots = [config.runsRoot, join(config.archiveRoot, "runs")];
  for (const runsRoot of roots) {
    try {
      await access(runsRoot);
      const located = await findArtifactReview({ runsRoot, reviewId });
      return { runsRoot, ...located };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      if (error instanceof Error && /Artifact Review not found/.test(error.message)) continue;
      throw error;
    }
  }
  throw new Error(`Artifact Review not found: ${reviewId}`);
}

async function readViewRunById(
  config: MemsphereConfig,
  runId: string
): Promise<{ runsRoot: string; run: RunState }> {
  if (!/^run-[a-zA-Z0-9-]+$/.test(runId)) throw new Error(`Run not found: ${runId}`);
  const archivedRunsRoot = join(config.archiveRoot, "runs");
  for (const candidateRoot of [config.runsRoot, archivedRunsRoot]) {
    try {
      const run = await readRun(candidateRoot, runId);
      return {
        runsRoot: candidateRoot,
        run: candidateRoot === archivedRunsRoot ? { ...run, readOnly: true } : run
      };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
  }
  throw new Error(`Run not found: ${runId}`);
}

function normalizeActivityInteger(value: string | null, fallback: number, name: string): number {
  if (value === null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`invalid Agent Activity ${name}`);
  return parsed;
}

async function artifactReviewContextPayload(
  runsRoot: string,
  context: Omit<ArtifactReviewContext, "assignment"> & { assignment?: ArtifactReviewContext["assignment"] },
  compact=false, material="candidate", opinionActor?:string
): Promise<unknown> {
  const submission = context.review.submissions.find((candidate) => candidate.id === context.round.submissionId);
  if (!submission) throw new Error(`Artifact Review Submission not found: ${context.round.submissionId}`);
  if(compact&&material!=="candidate"&&material!=="contract"&&(!/^context:(0|[1-9]\d*)$/.test(material)||Number(material.slice(8))>=submission.contextArtifacts.length))material="candidate";
  const artifact = structuredClone(submission.artifact) as RunState["events"][number]["artifact"] & {
    content?: string;
    contentError?: string;
    renderedContent?: string;
    renderedContentType?: string;
  };
  if(!compact||material==="candidate")await hydrateArtifactContent(runsRoot, context.run.id, artifact);
  if(compact&&material!=="candidate"){delete artifact.content;delete artifact.renderedContent;delete artifact.value;}
  const { authorization: _authorization, ...publicArtifact } = artifact;
  const reviewStep = findReviewStep(context.run, context.review.stepId);
  const contractArtifact = {
    name: "Frozen Review Contract",
    type: "object",
    format: { name: "json", options: {} },
    storage: "inline",
    value: {
      procedure: {
        name: context.run.procedureName,
        asserts: context.run.asserts ?? []
      },
      action: {
        instruction: reviewStep?.instruction ?? "",
        asserts: reviewStep?.asserts ?? [],
        suggests: reviewStep?.suggests ?? [],
        details: reviewStep?.details ?? []
      },
      artifact: {
        name: reviewStep?.artifact ?? context.review.artifactName,
        type: reviewStep?.type,
        format: reviewStep?.format,
        schema: reviewStep?.schema,
        final: reviewStep?.final ?? false,
        review: reviewStep?.reviewSlots ?? []
      }
    }
  };
  const contextArtifacts = structuredClone(submission.contextArtifacts).map((item, index) => {
    // Associate snapshots with the accepted review that existed when they were frozen.
    const event = context.run.events[index];
    const reviews = (context.run.artifactReviews ?? []).filter((candidate) =>
      event?.stepId === item.stepId && candidate.stepId === item.stepId &&
      candidate.outcome?.status === "passed" && candidate.outcome.completedAt === event.at &&
      candidate.outcome.completedAt <= submission.createdAt
    );
    const review = reviews.length === 1 ? reviews[0] : undefined;
    return {
      ...item,
      reviewContext: review&&(!compact||material===`context:${index}`) ? {
        review: artifactReviewSummary(review, context.run.controlPlane, context.run.language),
        rounds: publicArtifactReviewRounds(review,compact?review.outcome?.roundId:undefined,opinionActor)
      } : undefined
    };
  });
  for (const [index,item] of contextArtifacts.entries()) {
    if(!compact||material===`context:${index}`)await hydrateArtifactContent(runsRoot, context.run.id, item.artifact);
    else{const {value,content,renderedContent,...metadata}=item.artifact as typeof item.artifact & {renderedContent?:string;content?:string};item.artifact={...metadata,deferred:true} as typeof item.artifact;delete item.reviewContext; }
    const { authorization: _authorization, ...publicContextArtifact } = item.artifact;
    item.artifact = publicContextArtifact as typeof item.artifact;
  }
  return {
    review: compact?(()=>{const summary=artifactReviewSummary(context.review,context.run.controlPlane,context.run.language) as Record<string,any>;return {...summary,round:summary.round?{...summary.round,assignments:undefined}:undefined};})():artifactReviewSummary(context.review, context.run.controlPlane, context.run.language),
    submission: {
      id: submission.id,
      digest: submission.digest,
      createdAt: submission.createdAt,
      artifact: publicArtifact,
      contractArtifact,
      contextArtifacts,
      revisionSummary: submission.revisionSummary
    },
    assignment: context.assignment ? {
      id: context.assignment.id,
      actorId: context.assignment.actorId,
      actorName: context.assignment.actorName,
      actorKind: context.assignment.actorKind ?? "human",
      slotIds: context.assignment.slotIds,
      binding: context.assignment.binding,
      status: context.assignment.status,
      draft: (context.assignment.actorKind ?? "human") === "agent"
        ? undefined
        : structuredClone(context.assignment.draft),
      submitted: publicArtifactReviewOpinion(context.assignment.submitted,!compact||context.assignment.actorId===opinionActor),
      attempts: context.assignment.attempts?.map(publicArtifactReviewAttempt),
      slotNames: artifactReviewSlotNames(context.assignment.slotIds)
    } : undefined,
    rounds: publicArtifactReviewRounds(context.review,compact?context.round.id:undefined,opinionActor)
  };
}

function publicArtifactReviewRounds(review: ArtifactReviewContext["review"],selectedRoundId?:string,opinionActor?:string): unknown[] {
  return review.rounds.map((round) => selectedRoundId&&round.id!==selectedRoundId?{id:round.id,sequence:round.sequence,createdAt:round.createdAt}:({
    id: round.id,
    sequence: round.sequence,
    submissionId: round.submissionId,
    status: round.status,
    revision: round.revision,
    createdAt: round.createdAt,
    bindingSource: round.bindingSource,
    reviewProgress: round.reviewProgress,
    assignments: round.assignments.map((assignment) => ({
      id: assignment.id,
      actorId: assignment.actorId,
      actorName: assignment.actorName,
      slotNames: artifactReviewSlotNames(assignment.slotIds),
      actorKind: assignment.actorKind ?? "human",
      slotIds: assignment.slotIds,
      binding: assignment.binding,
      status: assignment.status,
      submitted: publicArtifactReviewOpinion(assignment.submitted,!selectedRoundId||assignment.actorId===opinionActor),
      reviewProgress: reviewNodeProgress(assignment, assignment.status),
      attempts: assignment.attempts?.map(publicArtifactReviewAttempt)
    })),
    votes: round.votes.map(vote=>selectedRoundId?{subject:vote.subject,binding:vote.binding,value:vote.value,automatic:vote.automatic,submittedAt:vote.submittedAt}:publicArtifactReviewVote(vote)),
    runnerOpinion: publicArtifactReviewOpinion(round.runnerOpinion),
    runnerSelfCheck: round.runnerSelfCheck ? { status: round.runnerSelfCheck.status, slotNames: artifactReviewSlotNames(round.runnerSelfCheck.slotIds),
      reviewProgress: round.runnerSelfCheck.reviewProgress } : undefined,
    result: round.result,
    commentDispositions: structuredClone(round.commentDispositions ?? []),
    revisionSummary: review.submissions.find((submission) => submission.id === round.submissionId)?.revisionSummary
  }));
}

function findReviewStep(run: RunState, stepId: string): RunStep | undefined {
  const visit = (steps: readonly RunStep[]): RunStep | undefined => {
    for (const step of steps) {
      if (step.id === stepId) return step;
      const nested = step.branches
        ? visit([...step.branches.truthy, ...step.branches.falsy])
        : step.loop
          ? visit(step.loop.body)
          : undefined;
      if (nested) return nested;
    }
    return undefined;
  };
  return visit(run.plan ?? []) ?? [...run.stack].reverse().map((frame) => visit(frame.steps)).find(Boolean);
}

function publicArtifactReviewAttempt(attempt: ArtifactReviewAgentAttempt | undefined): unknown {
  if (!attempt) return undefined;
  return {
    sequence: attempt.sequence,
    status: attempt.status,
    provider: attempt.provider,
    waitingForSession: attempt.waitingForSession,
    failure: attempt.failure ? {
      stage: attempt.failure.stage,
      code: attempt.failure.code,
      message: attempt.failure.message,
      category: artifactReviewFailureCategory(attempt.failure)
    } : undefined
  };
}

function publicArtifactReviewOpinion(opinion: ArtifactReviewSubmittedOpinion | undefined,includeDetails=true): unknown {
  if (!opinion) return undefined;
  return {
    commentCount: opinion.comments.length,
    comments: includeDetails?opinion.comments.map((comment) => ({
      ...structuredClone(comment),
      renderedBody: renderArtifactReviewMarkdown(comment.body)
    })):[],
    vote: opinion.vote,
    summary: includeDetails?opinion.summary:undefined,
    renderedSummary: includeDetails&&opinion.summary ? renderArtifactReviewMarkdown(opinion.summary) : undefined,
    detailsDeferred: !includeDetails,
    submittedAt: opinion.submittedAt,
    delegation: opinion.delegation ? {
      kind: opinion.delegation.kind,
      runId: opinion.delegation.runId,
      humanActorId: opinion.delegation.humanActorId,
      authorizationNote: opinion.delegation.authorizationNote
    } : undefined
  };
}

function publicArtifactReviewVote(vote: ArtifactReviewVote): unknown {
  return {
    subject: vote.subject,
    binding: vote.binding,
    value: vote.value,
    automatic: vote.automatic,
    comment: vote.comment,
    renderedComment: vote.comment ? renderArtifactReviewMarkdown(vote.comment) : undefined,
    submittedAt: vote.submittedAt
  };
}

function renderArtifactReviewMarkdown(value: string): string {
  const normalized = !value.includes("\n") && value.includes("\\n\\n")
    ? value.replace(/\\r\\n|\\n/g, "\n")
    : value;
  return renderMarkdownContent(normalized);
}

function artifactReviewSlotNames(slotIds: string[]): string[] {
  return slotIds.map((slotId) => slotId.includes("::") ? slotId.slice(slotId.lastIndexOf("::") + 2) : slotId);
}

export async function hydrateRunArtifactContent(runsRoot: string, run: RunState): Promise<RunState> {
  const hydrated = parseRunState(JSON.parse(JSON.stringify(run)));
  for (const event of hydrated.events) {
    const artifact = event.artifact as RunState["events"][number]["artifact"] & {
      content?: string;
      contentError?: string;
      renderedContent?: string;
      renderedContentType?: string;
    };
    await hydrateArtifactContent(runsRoot, hydrated.id, artifact);
  }
  return hydrated;
}

async function hydrateArtifactContent(
  runsRoot: string,
  runId: string,
  artifact: RunState["events"][number]["artifact"] & {
    content?: string;
    contentError?: string;
    renderedContent?: string;
    renderedContentType?: string;
  }
): Promise<void> {
  if (artifact.storage === "file" && artifact.path && isTextArtifactFormat(artifact.format.name)) {
    try {
      resolveRunArtifactPath(runsRoot, runId, artifact.path); // Keep the Run ownership guard.
      artifact.content = (await requireRunContent(runsRoot, "artifact", artifact.path)).toString("utf8");
    } catch (error) {
      artifact.contentError = error instanceof Error ? error.message : String(error);
    }
  }
  if (artifact.format.name === "markdown") {
    const value = artifact.content ?? artifact.value;
    if (typeof value === "string") {
      artifact.renderedContent = renderMarkdownContent(value);
      artifact.renderedContentType = "text/html";
    }
  }
}

export function renderMarkdownContent(value: string): string {
  try {
    return markdown.render(value).trim();
  } catch {
    return "";
  }
}

function createMarkdownRenderer(): MarkdownIt {
  const renderer = new MarkdownIt({
    html: false,
    linkify: false,
    breaks: true
  });
  renderer.enable(["table"]);
  renderer.validateLink = (url: string) => /^(https?:|mailto:)/i.test(url.trim());
  const defaultLinkOpen = renderer.renderer.rules.link_open;
  renderer.renderer.rules.link_open = (tokens, index, options, env, self) => {
    tokens[index]?.attrSet("target", "_blank");
    tokens[index]?.attrSet("rel", "noopener noreferrer nofollow");
    return defaultLinkOpen
      ? defaultLinkOpen(tokens, index, options, env, self)
      : self.renderToken(tokens, index, options);
  };
  const defaultTableOpen = renderer.renderer.rules.table_open;
  renderer.renderer.rules.table_open = (tokens, index, options, env, self) => {
    const table = defaultTableOpen
      ? defaultTableOpen(tokens, index, options, env, self)
      : self.renderToken(tokens, index, options);
    return `<div class="markdown-table-scroll">${table}`;
  };
  const defaultTableClose = renderer.renderer.rules.table_close;
  renderer.renderer.rules.table_close = (tokens, index, options, env, self) => {
    const table = defaultTableClose
      ? defaultTableClose(tokens, index, options, env, self)
      : self.renderToken(tokens, index, options);
    return `${table}</div>`;
  };
  return renderer;
}

function isTextArtifactFormat(format: string): boolean {
  return ["markdown", "yaml", "json", "schema", "string"].includes(format);
}

function resolveRunArtifactPath(runsRoot: string, runId: string, artifactPath: string): string {
  const artifactRoot = resolve(runsRoot, runId, "artifacts");
  const path = resolve(runsRoot, artifactPath);
  if (path !== artifactRoot && !path.startsWith(artifactRoot + sep)) {
    throw new Error(`invalid artifact path: ${artifactPath}`);
  }
  return path;
}

async function loadMemoryListItem(
  memoryRoot: string,
  kind: MemoryKind,
  path: string,
  systemReferences: ReadonlySet<string>
): Promise<MemoryPayload["memories"][number]> {
  const relativePath = portableRelative(memoryRoot, path);
  try {
    const file = await readMemoryFile(kind, path);
    const primaryName = Array.isArray(file.entity.names) ? file.entity.names[0] : file.path;
    return {
      id: `${file.kind}/${primaryName}`,
      kind: file.kind,
      path: relativePath,
      system: file.entity.names.some((name) => systemReferences.has(`${file.kind}/${name}`)),
      entity: file.entity
    };
  } catch (error) {
    return {
      id: `${kind}/${relativePath}`,
      kind,
      path: relativePath,
      system: false,
      error: formatMemoryLoadError(error)
    };
  }
}

function portableRelative(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

function globalSettingsPayload(
  document: GlobalConfigDocument,
  runningRevision: string,
  runningView: MemsphereConfig["view"],
  projects: ProjectConfigReference[],
  compositionBootSnapshot: ViewCompositionBootSnapshot
): Record<string, unknown> {
  const diskView = document.raw.view ?? { host: "127.0.0.1", port: 0 };
  return {
    configPath: document.configPath,
    scopeRoot: document.scopeRoot,
    runningRevision,
    runningView: { host: runningView.host, port: runningView.port },
    diskRevision: document.revision,
    restartRequired: !sameViewConfig(diskView, runningView),
    ...globalCompositionState(document.raw, document.revision, compositionBootSnapshot),
    operatorTokenConfigured: Boolean(document.raw.view?.operator_token),
    tosCredentialIds: Object.keys(document.raw.tosCredentials?.entries ?? {}).sort(),
    explicit: {
      language: Object.hasOwn(document.raw, "language"),
      view: Object.hasOwn(document.raw, "view"),
      acpProviders: Object.hasOwn(document.raw, "acp_providers")
    },
    config: editableGlobalConfigDraft(document),
    defaults: {
      language: "zh-CN",
      view: { host: "127.0.0.1", port: 0 }
    },
    acpProviderCatalog: listAcpProviderDefinitions().map((definition) => ({
      ...localizeAcpProviderDefinition(definition, document.raw.language),
      defaultInstance: defaultAcpProviderInstance(definition.type)
    })),
    providerReferences: providerReferenceMap(projects),
    runnerAgentTypes: agentTypes
  };
}

function sameViewConfig(
  left: { host: string; port: number; operator_token?: string },
  right: MemsphereConfig["view"]
): boolean {
  return left.host === right.host && left.port === right.port &&
    left.operator_token === right.operatorToken;
}

function projectSettingsPayload(
  document: ProjectConfigDocument,
  global: GlobalConfigDocument,
  running: ViewCompositionBootEntry | undefined
): Record<string, unknown> {
  return {
    configPath: document.configPath,
    projectName: document.resolved.project?.name,
    scopeRoot: document.scopeRoot,
    diskRevision: document.revision,
    restartRequired: false,
    ...projectCompositionState(document.raw.view, document.revision, global, running),
    explicit: { controlPlane: Object.hasOwn(document.raw, "control_plane") },
    config: editableProjectConfigDraft(document),
    store: document.raw.store,
    resolvedPaths: {
      modelsDirectory: resolve(document.scopeRoot, document.raw.modelsDirectory ?? "models/json-schema/draft-07"),
      memoryRoot: document.resolved.memoryRoot,
      runsRoot: document.resolved.runsRoot,
      archiveRoot: document.resolved.archiveRoot
    },
    permissionCatalog: listPermissionDefinitions()
      .filter((definition) => !hiddenSettingsPermissionIds.has(definition.id))
  };
}

function globalCompositionState(
  disk: Pick<GlobalConfigDocument["raw"], "view_packages" | "view_theme" | "view_composition">,
  diskRevision: string,
  running: ViewCompositionBootSnapshot
): Record<string, unknown> {
  const diskDigest = viewCompositionDigest({
    view_packages: disk.view_packages,
    view_theme: disk.view_theme,
    view_composition: disk.view_composition
  });
  return {
    restartPending: running.globalDigest !== diskDigest,
    composition: {
      runningDigest: running.globalDigest,
      diskDigest,
      runningRevision: running.globalRevision,
      diskRevision
    }
  };
}

function projectCompositionState(
  _projectView: NonNullable<MemsphereConfig["project"]>["view"],
  projectRevision: string,
  global: GlobalConfigDocument,
  running: ViewCompositionBootEntry | undefined
): Record<string, unknown> {
  const diskDigest = compositionConfigDigest(global.raw.view_packages, global.raw.view_theme, global.raw.view_composition);
  return {
    restartPending: !running || running.digest !== diskDigest,
    composition: {
      runningDigest: running?.digest,
      diskDigest,
      runningGlobalRevision: running?.globalRevision,
      diskGlobalRevision: global.revision,
      diskProjectRevision: projectRevision
    }
  };
}

function readGlobalSettingsDocument(config: MemsphereConfig): Promise<GlobalConfigDocument> {
  return readGlobalConfigDocument(homePaths(config.homeRoot).configPath);
}

/** StoreSet settings API: list, preview and execute share the CLI's activation logic. */
async function handleStoreSetSettings(url: URL, request: IncomingMessage, response: ServerResponse, config: MemsphereConfig, options: Parameters<typeof authorizeSettingsRequest>[3]) {
  const write = request.method !== "GET";
  if (!authorizeSettingsRequest(request, response, config, options, write)) return;
  const document = await readCurrentProjectSettingsDocument(config);
  if (!document) { sendJson(response, 404, { code: "project_unavailable", error: "No Project is currently selected" }); return; }
  const root = document.scopeRoot;
  const { listStoreSets, renderStoreSet, validateStoreSetDefinition } = await import("../project/store-sets/definitions.js");
  const { previewStoreSet, executeStoreSet } = await import("../project/store-sets/activation.js");
  const { createActivationDeps } = await import("../project/store-sets/runtime-deps.js");
  const { placementHook } = await import("../project/store-sets/bootstrap.js");
  const { readBusinessProject } = await import("../project/business-stores.js");
  const { resolveEffectiveBindings } = await import("../project/store-sets/effective.js");
  const { locationIdOf } = await import("../project/store-sets/locations.js");
  const deps = createActivationDeps({ paths: { root } as never, memoryRoot: document.resolved.memoryRoot });
  const fail = (error: unknown) => {
    const code = (error as { code?: string }).code ?? "INTERNAL_ERROR";
    const details = (error as { details?: unknown }).details;
    const status = code === "CONFIRMATION_STALE" || code === "STORE_SET_CONFLICT" || code === "CONFIG_REVISION_CONFLICT" ? 409
      : code === "INTERNAL_ERROR" ? 500 : 422;
    sendJson(response, status, { code, error: error instanceof Error ? error.message : String(error), ...(details !== undefined ? { details } : {}) });
  };
  try {
    const renderedMembers = async (definition: Parameters<typeof renderStoreSet>[0], vars: Parameters<typeof renderStoreSet>[1]) =>
      Promise.all(Object.entries(renderStoreSet(definition, vars).members).map(async ([storeId, member]) => member.ok
        ? { storeId, factory: member.binding.factory, model: member.binding.model, kind: member.binding.kind, location: await locationIdOf(root, member.binding) }
        : { storeId, missing: member.missing, ...(member.error ? { error: member.error.message } : {}) }));
    if (url.pathname === "/api/settings/project/store-sets" && request.method === "GET") {
      const project = await readBusinessProject(root);
      const effective = resolveEffectiveBindings(project);
      const items = await Promise.all(listStoreSets(project).map(async entry => {
        const active = project.activeStoreSets?.[entry.id];
        const members = await renderedMembers(entry.definition, (active?.vars ?? {}) as never);
        return { id: entry.id, builtin: entry.builtin, active: Boolean(active), definition: entry.definition, parameters: active?.vars ?? {}, members };
      }));
      const bindings = [...effective.bindings.values()].map(item => ({ storeId: item.id, source: item.source }));
      sendJson(response, 200, { items, bindings, lastOperation: project.lastBindingOperation ? { opId: project.lastBindingOperation.opId, kind: project.lastBindingOperation.kind, at: project.lastBindingOperation.at } : null });
      return;
    }
    const body = await readJsonBody<{ request?: unknown; confirm?: unknown; definition?: unknown }>(request, 128 * 1024);
    // Read-only rendering of an unsaved definition for the editor; nothing is written.
    if (url.pathname === "/api/settings/project/store-sets/render" && request.method === "POST") {
      // An invalid draft is an ordinary render result while typing, not a failed request.
      let definition;
      try { definition = validateStoreSetDefinition("draft", body.definition); }
      catch (error) {
        const { code, details } = error as { code?: string; details?: unknown };
        if (!code?.startsWith("STORE_SET_") && !code?.startsWith("TEMPLATE_")) throw error;
        sendJson(response, 200, { invalid: { code, error: error instanceof Error ? error.message : String(error), ...(details !== undefined ? { details } : {}) } });
        return;
      }
      // The editor shows the full rendered binding; TOS credentials are only references (names), never secrets.
      const rendered = renderStoreSet(definition, {} as never).members;
      const members = await renderedMembers(definition, {} as never);
      sendJson(response, 200, { members: members.map(member => { const item = rendered[member.storeId]; return item?.ok ? { ...member, config: item.binding.config } : member; }) });
      return;
    }
    const storeSetRequest = body.request as Parameters<typeof previewStoreSet>[2];
    if (!storeSetRequest || typeof storeSetRequest !== "object" || typeof (storeSetRequest as { storeSetId?: unknown }).storeSetId !== "string") {
      sendJson(response, 400, { code: "invalid_request", error: "request with kind and storeSetId is required" });
      return;
    }
    if (url.pathname === "/api/settings/project/store-sets/preview" && request.method === "POST") {
      const { preview } = await previewStoreSet({}, root, storeSetRequest, deps, placementHook);
      sendJson(response, 200, preview);
      return;
    }
    if (url.pathname === "/api/settings/project/store-sets/execute" && request.method === "POST") {
      const result = await executeStoreSet({}, root, storeSetRequest, typeof body.confirm === "string" ? body.confirm : undefined, deps, placementHook);
      sendJson(response, 200, result ?? {});
      return;
    }
    sendJson(response, 404, { code: "not_found", error: "Unknown StoreSet settings route" });
  } catch (error) { fail(error); }
}

function readCurrentProjectSettingsDocument(config: MemsphereConfig): Promise<ProjectConfigDocument | undefined> {
  if (!config.project?.name) return Promise.resolve(undefined);
  return readProjectConfigDocument(config.configPath, config);
}

async function readRegisteredProjectConfigs(home?: string): Promise<ProjectConfigReference[]> {
  const projects = (await listRegisteredProjects(home)).filter((project) => !project.missing);
  return Promise.all(projects.map(async (project) => ({
    name: project.name,
    config: parseProjectConfigSource(await readFile(join(project.root, "config.json"), "utf8"))
  })));
}

function providerReferenceMap(projects: ProjectConfigReference[]): Record<string, Array<{
  projectName: string;
  actorId: string;
  actorName?: string;
}>> {
  const references = new Map<string, Array<{ projectName: string; actorId: string; actorName?: string }>>();
  for (const project of projects) {
    for (const [actorId, actor] of Object.entries(validProjectActorEntries(project.config.control_plane?.actors ?? {}))) {
      if (actor.kind !== "agent" || !actor.agent?.provider) continue;
      const reference = {
        projectName: project.name,
        actorId,
        actorName: actor.name?.trim() ? actor.name : actorId
      };
      const entries = references.get(actor.agent.provider) ?? [];
      entries.push(reference);
      references.set(actor.agent.provider, entries);
    }
  }
  return Object.fromEntries(references);
}

function authorizeSettingsRequest(
  request: IncomingMessage,
  response: ServerResponse,
  config: MemsphereConfig,
  options: ViewServerOptions,
  verifyOrigin = false
): boolean {
  if (verifyOrigin) {
    const rejection = jsonMutationOriginRejection(request, config, "Settings");
    if (rejection) {
      sendJson(response, 403, { code: "request_origin_rejected", error: rejection });
      return false;
    }
  }

  if (isLoopbackHost(config.view.host)) return true;
  const expected = options.settingsToken;
  const authorization = request.headers.authorization;
  const provided = authorization?.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!expected || !constantTimeEqual(provided, expected)) {
    sendJson(response, 401, { code: "unauthorized", error: "Settings operator token is required" });
    return false;
  }
  return true;
}

function jsonMutationOriginRejection(
  request: IncomingMessage,
  config: MemsphereConfig,
  subject: string
): string | undefined {
  const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== "application/json") return `${subject} requests must use application/json`;

  const originHeader = request.headers.origin;
  const hostHeader = request.headers.host;
  if (!originHeader || !hostHeader) return `${subject} requests require Origin and Host headers`;

  let origin: URL;
  try {
    origin = new URL(originHeader);
  } catch {
    return `${subject} request Origin is invalid`;
  }
  if (!["http:", "https:"].includes(origin.protocol) || origin.host.toLowerCase() !== hostHeader.toLowerCase()) {
    return `${subject} request Origin must match the current View origin`;
  }

  const fetchSite = request.headers["sec-fetch-site"];
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return `Cross-site ${subject} requests are not allowed`;
  }

  if (isLoopbackHost(config.view.host) && !isLoopbackRequestHost(origin.hostname)) {
    return `Loopback ${subject} requests must use a loopback hostname`;
  }
  return undefined;
}

function isLoopbackRequestHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "localhost" || normalized === "127.0.0.1" || normalized === "::1";
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

async function readJsonBody<T>(request: IncomingMessage, limit = 512 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > limit) {
      throw new Error("request body is too large");
    }
    chunks.push(buffer);
  }

  if (!chunks.length) {
    return {} as T;
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
}

function normalizeExpectedRevision(value: unknown): number {
  if (!Number.isInteger(value) || Number(value) < 0) {
    throw new Error("expectedRevision must be a non-negative integer");
  }
  return Number(value);
}

function normalizeArtifactReviewDraft(input: { vote?: unknown; comments?: unknown }): ArtifactReviewDraftInput {
  const vote = input.vote === undefined
    ? undefined
    : input.vote === "approve" || input.vote === "request_changes" || input.vote === "abstain"
      ? input.vote
      : (() => { throw new Error("invalid Artifact Review vote"); })();
  if (!Array.isArray(input.comments)) throw new Error("Artifact Review comments must be an array");
  const comments = input.comments.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("invalid Artifact Review comment");
    }
    const comment = value as Record<string, unknown>;
    if (typeof comment.body !== "string") throw new Error("Artifact Review comment body must be a string");
    const severity = comment.severity;
    if (severity !== undefined && severity !== "blocking" && severity !== "risk" && severity !== "suggestion") {
      throw new Error("Artifact Review comment severity must be blocking, risk, or suggestion");
    }
    let anchor: ArtifactReviewDraftInput["comments"][number]["anchor"];
    if (comment.anchor !== undefined) {
      if (!comment.anchor || typeof comment.anchor !== "object" || Array.isArray(comment.anchor)) {
        throw new Error("invalid Artifact Review comment anchor");
      }
      const candidate = comment.anchor as Record<string, unknown>;
      if (
        typeof candidate.submissionId !== "string"
        || typeof candidate.target !== "string"
        || typeof candidate.sourceHash !== "string"
      ) {
        throw new Error("Artifact Review comment anchor requires submissionId, target, and sourceHash");
      }
      anchor = {
        submissionId: candidate.submissionId,
        target: candidate.target,
        sourceHash: candidate.sourceHash,
        location: typeof candidate.location === "string" ? candidate.location : undefined,
        context: typeof candidate.context === "string" ? candidate.context : undefined
      };
    }
    return {
      commentId: typeof comment.commentId === "string" ? comment.commentId : undefined,
      id: typeof comment.id === "string" ? comment.id : undefined,
      body: comment.body,
      severity: severity as ArtifactReviewDraftInput["comments"][number]["severity"],
      anchor
    };
  });
  return { vote, comments };
}

function sendArtifactReviewError(response: ServerResponse, error: unknown): void {
  if (error instanceof Error && "code" in error && ["REVIEW_CONFLICT", "PERMISSION_DENIED", "RUN_FINISHED", "NOT_FOUND"].includes(String(error.code))) {
    const status = error.code === "REVIEW_CONFLICT" ? 409 : error.code === "NOT_FOUND" ? 404 : 403;
    sendJson(response, status, { error: error.message, code: error.code }); return;
  }
  if (error instanceof ArtifactReviewSubmissionConflictError) {
    sendJson(response, 409, {
      error: error.message,
      code: error.code,
      assignmentId: error.assignmentId
    });
    return;
  }
  if (error instanceof ArtifactReviewConflictError) {
    sendJson(response, 409, {
      error: error.message,
      roundId: error.roundId,
      actualRevision: error.actualRevision
    });
    return;
  }
  if (error instanceof ArtifactAuthorizationFailure) {
    sendJson(response, 403, { error: error.message, decision: error.decision });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  const status = /not found/i.test(message) ? 404 : /not assigned|read-only/i.test(message) ? 403 : 400;
  sendJson(response, status, { error: message });
}


function formatError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function formatMemoryLoadError(error: unknown): MemoryLoadError {
  if (error instanceof ZodError) {
    const issues = summarizeZodIssues(error.issues);
    return {
      message: "This memory does not match the current memsphere YAML model.",
      issues
    };
  }

  return {
    message: "This memory could not be loaded.",
    issues: [formatError(error)]
  };
}

function summarizeZodIssues(issues: ZodIssue[]): string[] {
  const summary: string[] = [];
  const seen = new Set<string>();

  for (const issue of issues) {
    const text = summarizeZodIssue(issue);
    if (seen.has(text)) continue;
    seen.add(text);
    summary.push(text);
    if (summary.length >= 8) break;
  }

  const omitted = issues.length - summary.length;
  if (omitted > 0) {
    summary.push(`还有 ${omitted} 个类似问题，建议先运行 memsphere validate 查看完整列表。`);
  }

  return summary;
}

function summarizeZodIssue(issue: ZodIssue): string {
  const path = issue.path.join(".") || "(root)";

  if (issue.code === "invalid_union" && issue.path[0] === "flow" && typeof issue.path[1] === "number") {
    return `${path}: 流程步骤不符合当前 DSL。请使用 { action, artifact }，或 !if / !while / !call 结构。`;
  }

  if (issue.code === "invalid_type") {
    return `${path}: 类型不正确，期望 ${issue.expected}，实际 ${issue.received}。`;
  }

  if (issue.code === "unrecognized_keys") {
    return `${path}: 出现了当前模型不认识的字段：${issue.keys.join(", ")}。`;
  }

  return `${path}: ${issue.message}`;
}


function sendHtml(response: ServerResponse, body: string): void {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(body);
}

const compiledViewSdkUrl = new URL("../view/view-sdk.js", import.meta.url);
const compiledViewRuntimeUrl = new URL("../view/view-runtime.js", import.meta.url);
const sourceViewSdkUrl = new URL("../view/view-sdk.ts", import.meta.url);
const sourceViewRuntimeUrl = new URL("../view/view-runtime.ts", import.meta.url);
const viewRuntimeDependencies = new Map([
  ["/assets/app-settings-schema.js", {compiled:new URL("../view/app-settings-schema.js",import.meta.url),source:new URL("../view/app-settings-schema.ts",import.meta.url)}],
  ["/assets/app-settings-copy.js", {compiled:new URL("../view/app-settings-copy.js",import.meta.url),source:new URL("../view/app-settings-copy.ts",import.meta.url)}],
  ["/assets/settings-form.js", { compiled:new URL("../view/settings-form.js",import.meta.url), source:new URL("../view/settings-form.ts",import.meta.url) }],
  ["/assets/text-ref.js", { compiled:new URL("../view/text-ref.js",import.meta.url), source:new URL("../view/text-ref.ts",import.meta.url) }],
  ["/assets/app-settings-controller.js", { compiled:new URL("../view/app-settings-controller.js",import.meta.url), source:new URL("../view/app-settings-controller.ts",import.meta.url) }],
  ["/assets/procedure-graph-layout.js", { compiled: new URL("../view/procedure-graph-layout.js", import.meta.url), source: new URL("../../modules/shared/view/graph-layout.ts", import.meta.url) }],
  ["/assets/model-definition.js", {
    compiled: new URL("../view/model-definition.js", import.meta.url),
    source: new URL("../view/model-definition.ts", import.meta.url)
  }],
  ["/assets/model-definition-styles.js", {
    compiled: new URL("../view/model-definition-styles.js", import.meta.url),
    source: new URL("../view/model-definition-styles.ts", import.meta.url)
  }],
  ["/assets/system-icon.js", {
    compiled: new URL("../view/system-icon.js", import.meta.url),
    source: new URL("../view/system-icon.ts", import.meta.url)
  }],
  ["/assets/theme.js", {
    compiled: new URL("../view/theme.js", import.meta.url),
    source: new URL("../view/theme.ts", import.meta.url)
  }],
  ["/assets/ui-primitives.js", {
    compiled: new URL("../view/ui-primitives.js", import.meta.url),
    source: new URL("../view/ui-primitives.ts", import.meta.url)
  }],
  ["/assets/core-plugin.js", {
    compiled: new URL("../view/core-plugin.js", import.meta.url),
    source: new URL("../view/core-plugin.ts", import.meta.url)
  }],
  ["/assets/core-routes.js", {
    compiled: new URL("../view/core-routes.js", import.meta.url),
    source: new URL("../view/core-routes.ts", import.meta.url)
  }],
  ["/assets/shell/home.js", {
    compiled: new URL("../view/shell/home.js", import.meta.url),
    source: new URL("../view/shell/home.ts", import.meta.url)
  }]
]);

const viewSdkVersion = VIEW_SDK_VERSION;

function configuredThemeOverrides(config: MemsphereConfig): NonNullable<ViewHostBootInstance["themes"]> {
  const contributions: Array<NonNullable<ViewHostBootInstance["themes"]>[number]> = [];
  const add = (
    sourceId: string,
    layer: number,
    overrides: { light?: Record<string, string>; dark?: Record<string, string> } | undefined,
  ) => {
    if (!overrides) return;
    if (!overrides.light || !overrides.dark) throw new Error(`${sourceId} must provide both light and dark token overrides`);
    contributions.push(Object.freeze({
      sourceId,
      tokens: Object.freeze({ light: Object.freeze({ ...overrides.light }), dark: Object.freeze({ ...overrides.dark }) }),
      selected: true,
      layer
    }));
  };
  add("org.memsphere.user.home-overrides", VIEW_THEME_HOME_LAYER - 50, config.viewTheme?.overrides);
  return Object.freeze(contributions);
}

async function captureViewCompositionBootSnapshot(
  config: MemsphereConfig,
  assets: ViewPackageAssetRegistry
): Promise<ViewCompositionBootSnapshot> {
  const globalDocument = await readGlobalSettingsDocument(config);
  const viewPackages = structuredClone(config.viewPackages);
  const viewTheme = structuredClone(config.viewTheme);
  const viewComposition = structuredClone(config.viewComposition);
  const entries = new Map<string, ViewCompositionBootEntry>();
  const registered = (await listRegisteredProjects(config.homeRoot ?? resolveMemsphereHome()))
    .filter(project => !project.missing);
  const startupProjectId = config.project?.name;
  const projectIds = new Set(registered.map(project => project.name));
  if (startupProjectId) projectIds.add(startupProjectId);
  await Promise.all([...projectIds].map(async projectId => {
    const resolved = projectId === startupProjectId
      ? config
      : await readProjectConfig(projectId, config.homeRoot);
    try {
      await readProjectConfigDocument(resolved.configPath, resolved);
    } catch {
      // A Project removed during startup remains absent from the immutable boot snapshot.
      return;
    }
    const appView = await appViewComposition({ ...resolved, viewPackages, viewComposition });
    // Settings revisions compare the user's Home configuration, not derived App instances.
    const digest = compositionConfigDigest(viewPackages, viewTheme, viewComposition);
    const presentationConfig: MemsphereConfig = {
      ...resolved,
      viewPackages: appView.global,
      viewTheme,
      viewComposition: appView.composition
    };
    const composition = resolveViewPackageComposition({
      global: appView.global,
      globalThemeSource: viewTheme?.selected_source,
      composition: appView.composition,
      sdkVersion: viewSdkVersion
    }).then(value => ({ ...value, diagnostics: [...value.diagnostics, ...appView.diagnostics] }));
    const settingPackages = await appSettingsCompositions(await appProjectFromRoot(dirname(resolved.configPath),resolved.memoryRoot), (appView.global?.installed ?? []).map(p=>p.path));
    const settingsInstances = await Promise.all(settingPackages.result.map(async item => {
      const ids = new Map(item.composition.instances.map(instance=>[instance.instanceId,item.appId]));
      return externalViewInstances(presentationConfig,item.composition,assets,ids,true);
    }));
    const settingsFailures: ViewHostBootInstance[] = settingPackages.diagnostics.map(item=>({
      pluginPath:"/invalid-app-settings",loadError:item.error,config:{},
      module:{projectId,moduleId:`invalid.settings`,moduleVersion:"1.0.0",instanceId:`settings-error-${item.appId}`,appId:item.appId,settingsOnly:true}
    }));
    entries.set(projectId, Object.freeze({
      projectId,
      globalRevision: globalDocument.revision,
      appConfigurations: appView.configurations,
      viewPackages: appView.global,
      viewTheme,
      viewComposition: appView.composition,
      digest,
      composition,
      externalInstances: composition.then(async value => [...await externalViewInstances(presentationConfig, value, assets, appView.apps), ...settingsInstances.flat(), ...settingsFailures])
    }));
  }));
  await Promise.all([...entries.values()].map(entry => entry.externalInstances));
  return Object.freeze({
    globalRevision: globalDocument.revision,
    globalDigest: viewCompositionDigest({ view_packages: viewPackages, view_theme: viewTheme, view_composition: viewComposition }),
    registeredProjectIds: Object.freeze(new Set(registered.map(project => project.name))),
    entries
  });
}

function compositionConfigDigest(
  viewPackages: MemsphereConfig["viewPackages"],
  viewTheme: MemsphereConfig["viewTheme"],
  viewComposition: MemsphereConfig["viewComposition"]
): string {
  return viewCompositionDigest({
    view_packages: viewPackages,
    view_theme: viewTheme,
    view_composition: viewComposition
  });
}

function configWithViewCompositionSnapshot(
  config: MemsphereConfig,
  entry: ViewCompositionBootEntry
): MemsphereConfig {
  return {
    ...config,
    viewPackages: entry.viewPackages,
    viewTheme: entry.viewTheme,
    viewComposition: entry.viewComposition
  };
}

async function externalViewInstances(
  config: MemsphereConfig,
  composition: ResolvedViewPackageComposition,
  assets: ViewPackageAssetRegistry,
  apps: ReadonlyMap<string, string> = new Map(),
  settingsOnly = false,
): Promise<readonly ViewHostBootInstance[]> {
  const projectId = config.project?.name ?? "memsphere";
  return Promise.all(composition.instances.map(async instance => {
    try {
    const entry = await assets.register({
      projectId,
      instanceId: instance.instanceId,
      packageRoot: instance.package.root,
      file: instance.package.manifest.view.entry
    });
    const capabilities = instance.capabilities;
    const owner = `${instance.package.manifest.id}@${instance.package.manifest.version}:${instance.instanceId}`;
    const styles = await Promise.all((instance.package.manifest.view.styles ?? []).flatMap(style => {
      if (!instance.allowedStyleIds.has(style.id)) return [];
      const required = style.scope === "global" ? "styles.global" as const : "styles.scoped" as const;
      if (!capabilities.has(required)) return [];
      return [loadViewPackageStyle({ projectId, owner, instance, style, assets })];
    }));
    const selectedHomeTheme = config.viewTheme?.selected_source;
    const suppliesSelectedTheme = selectedHomeTheme?.split(":")[0] === instance.package.manifest.id;
    const themes = await Promise.all((instance.package.manifest.view.themes ?? []).flatMap(theme => {
      const sourceId = `${instance.package.manifest.id}:${theme.id}`;
      const selected = sourceId === selectedHomeTheme;
      return selected
        ? [loadViewPackageTheme({ projectId, sourceId, layer: VIEW_THEME_HOME_LAYER, selected, instance, file: theme.file, assets })]
        : [];
    }));
    return Object.freeze({
      pluginPath: `/assets/view-packages/${encodeURIComponent(projectId)}/${entry.key}`,
      ...(!settingsOnly && apps.has(instance.instanceId) ? { appApiBase: `/api/projects/${encodeURIComponent(projectId)}/apps/${encodeURIComponent(apps.get(instance.instanceId)!)}/operations` } : {}),
      config: instance.config,
      styles: Object.freeze(styles),
      themes: Object.freeze(themes),
      contributionPolicy: Object.freeze({
        registrations: instance.contributionPolicy.registrations,
        blockedCells: instance.contributionPolicy.blockedCells
      }),
      themeOperations: Object.freeze([
        ...(suppliesSelectedTheme && capabilities.has("theme.register") ? ["register" as const] : []),
        ...(suppliesSelectedTheme && capabilities.has("theme.override") ? ["override" as const] : [])
      ]),
      allowedServices: settingsOnly ? Object.freeze(["slots" as const,"ui" as const]) : Object.freeze([
        ...(apps.has(instance.instanceId) ? ["api" as const] : []),
        ...(apps.has(instance.instanceId) || capabilities.has("router.register") ? ["router" as const] : []),
        "slots" as const,
        "theme" as const,
        "presentation" as const,
        "ui" as const,
        ...(
          suppliesSelectedTheme && (capabilities.has("theme.register") || capabilities.has("theme.override"))
            ? ["themeRegistry" as const]
            : []
        )
      ]),
      module: Object.freeze({
        projectId,
        moduleId: instance.package.manifest.id,
        moduleVersion: instance.package.manifest.version,
        instanceId: instance.instanceId,
        ...(settingsOnly ? {appId:apps.get(instance.instanceId),settingsOnly:true} : {})
      })
    });
    } catch (error) {
      return Object.freeze({
        pluginPath: `/assets/view-packages/${encodeURIComponent(projectId)}/invalid`,
        loadError: error instanceof Error ? error.message : String(error),
        config: instance.config,
        module: Object.freeze({
          projectId,
          moduleId: instance.package.manifest.id,
          moduleVersion: instance.package.manifest.version,
          instanceId: instance.instanceId
        })
      });
    }
  }));
}

async function loadViewPackageTheme(input: {
  projectId: string;
  sourceId: string;
  layer: number;
  selected: boolean;
  instance: ResolvedViewPackageComposition["instances"][number];
  file: string;
  assets: ViewPackageAssetRegistry;
}): Promise<NonNullable<ViewHostBootInstance["themes"]>[number]> {
  const asset = await input.assets.register({
    projectId: input.projectId,
    instanceId: input.instance.instanceId,
    packageRoot: input.instance.package.root,
    file: input.file
  });
  const loaded = await input.assets.read(asset.key, input.projectId);
  if (!loaded) throw new Error(`Theme changed while composing View Package: ${input.file}`);
  const value = JSON.parse(loaded.body.toString("utf8")) as Record<string, unknown>;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Theme must be a JSON object: ${input.file}`);
  const light = value.light;
  const dark = value.dark;
  if (!light || typeof light !== "object" || Array.isArray(light) || !dark || typeof dark !== "object" || Array.isArray(dark)) {
    throw new Error(`Theme must provide light and dark token maps: ${input.file}`);
  }
  const complete = value.complete === true;
  validateViewThemePalette({ light, dark } as Parameters<typeof validateViewThemePalette>[0], complete);
  const required = complete ? "theme.register" as const : "theme.override" as const;
  if (!input.instance.capabilities.has(required)) throw new Error(`Theme contribution lacks declared ${required} capability: ${input.sourceId}`);
  return Object.freeze({
    sourceId: input.sourceId,
    tokens: Object.freeze({ light: Object.freeze({ ...light }), dark: Object.freeze({ ...dark }) }),
    ...(complete ? { complete: true } : {}),
    ...(input.selected ? { selected: true } : {}),
    layer: input.layer
  });
}

async function loadViewPackageStyle(input: {
  projectId: string;
  owner: string;
  instance: ResolvedViewPackageComposition["instances"][number];
  style: NonNullable<ResolvedViewPackageComposition["instances"][number]["package"]["manifest"]["view"]["styles"]>[number];
  assets: ViewPackageAssetRegistry;
}): Promise<{ id: string; css: string; scope: "module" | "global" }> {
  const styleAsset = await input.assets.register({
    projectId: input.projectId,
    instanceId: input.instance.instanceId,
    packageRoot: input.instance.package.root,
    file: input.style.file
  });
  const styleBody = await input.assets.read(styleAsset.key, input.projectId);
  if (!styleBody) throw new Error(`Style changed while composing View Package: ${input.style.file}`);
  const source = styleBody.body.toString("utf8");
  const validated = validateGlobalStyle(source, input.style.namespace);
  const urls = new Map<string, string>();
  for (const relativePath of validated.assets) {
    const asset = await input.assets.register({
      projectId: input.projectId,
      instanceId: input.instance.instanceId,
      packageRoot: input.instance.package.root,
      file: relativePath.startsWith("./") ? relativePath : `./${relativePath}`
    });
    urls.set(relativePath, `/assets/view-packages/${encodeURIComponent(input.projectId)}/${asset.key}`);
  }
  const scoped = input.style.scope === "module" ? scopePackageStyle(validated.css, input.owner) : validated.css;
  return Object.freeze({
    id: `${input.instance.package.manifest.id}:${input.instance.instanceId}:${input.style.id}`,
    css: rewriteGlobalStyleUrls(scoped, relativePath => {
      const url = urls.get(relativePath);
      if (!url) throw new Error(`Style references an unregistered asset: ${relativePath}`);
      return url;
    }),
    scope: input.style.scope
  });
}

function builtinAssetPath(moduleId: string): string {
  return `/assets/modules/${encodeURIComponent(moduleId)}/index.js`;
}

function builtinModuleAsset(pathname: string) {
  return builtinModuleCatalog.find(entry => builtinAssetPath(entry.moduleId) === pathname);
}

async function builtinViewInstances(config: MemsphereConfig): Promise<readonly ViewHostBootInstance[]> {
  const projectId = config.project?.name ?? "memsphere";
  const projectPrefix = `/projects/${encodeURIComponent(projectId)}`;
  const projectApiBase = `/api/projects/${encodeURIComponent(projectId)}`;
  return Promise.all(builtinModuleCatalog.map(async entry => {
    const { manifest } = await readBuiltinViewManifest(entry.packageDirectory, entry.moduleId);
    const homeRoute = entry.routes.find(route => route.id === entry.homeRouteId);
    const homeRouteParams = {
      ...(homeRoute?.path.split("/").includes(":projectId") ? { projectId } : {}),
      ...(entry.moduleId === "org.memsphere.settings" ? { module: "general" } : {})
    };
    return {
      pluginPath: builtinAssetPath(entry.moduleId),
      config: { projectApiBase },
      routeBasePath: ["org.memsphere.run", "org.memsphere.settings", "org.memsphere.model-prototype", "org.memsphere.models"].includes(entry.moduleId)
        ? projectPrefix
        : "/",
      routeGrants: entry.routes,
      home: {
        title: entry.moduleId === "org.memsphere.models" ? formatViewMessage(config.language, "models.title")
          : entry.moduleId === "org.memsphere.model-prototype" ? formatViewMessage(config.language, "modelPrototype.title") : entry.title,
        summary: entry.moduleId === "org.memsphere.models" ? formatViewMessage(config.language, "models.summary")
          : entry.moduleId === "org.memsphere.model-prototype" ? formatViewMessage(config.language, "modelPrototype.summary") : entry.summary,
        icon: entry.icon,
        routeId: entry.homeRouteId,
        ...(Object.keys(homeRouteParams).length ? { routeParams: homeRouteParams } : {})
      },
      module: {
        projectId,
        moduleId: entry.moduleId,
        moduleVersion: manifest.version,
        instanceId: entry.instanceId
      }
    };
  }));
}

async function readBuiltinViewManifest(packageDirectory: string, expectedModuleId: string) {
  const packageUrl = import.meta.url.endsWith(".ts")
    ? new URL(`../../modules/${packageDirectory}/`, import.meta.url)
    : new URL(`../modules/${packageDirectory}/`, import.meta.url);
  const manifest = await readModuleManifest(fileURLToPath(new URL("module.json", packageUrl)));
  if (manifest.id !== expectedModuleId) throw new Error(`Builtin Module id does not match catalog: ${expectedModuleId}`);
  if (!isViewSdkCompatible(manifest, viewSdkVersion)) throw new Error(`Builtin Module requires incompatible View SDK: ${manifest.view.sdk}`);
  return { manifest, packageUrl };
}

async function readBuiltinViewBundle(packageDirectory: string, expectedModuleId: string): Promise<string> {
  const { manifest, packageUrl } = await readBuiltinViewManifest(packageDirectory, expectedModuleId);
  const compiledPath = resolveModuleViewEntry(fileURLToPath(packageUrl), manifest);
  try {
    const bundle = await readFile(compiledPath, "utf8");
    if (!bundle.trim()) throw new Error(`Builtin View bundle is empty: ${compiledPath}`);
    return bundle;
  } catch (error) {
    if (!(import.meta.url.endsWith(".ts") && error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
    const [{ build }, source] = await Promise.all([
      import("esbuild"),
      Promise.resolve(new URL(`../../modules/${packageDirectory}/adapter/view/index.ts`, import.meta.url))
    ]);
    const result = await build({
      entryPoints: [fileURLToPath(source)], bundle: true, write: false, format: "esm", platform: "browser",
      target: "es2022", external: ["@memsphere/view-sdk"], logLevel: "silent"
    });
    const bundle = result.outputFiles[0]?.text;
    if (!bundle?.trim()) throw new Error(`Builtin View source bundle is empty: ${source.pathname}`);
    return bundle;
  }
}

async function readCompiledBrowserModule(compiledUrl: URL, sourceUrl: URL): Promise<string> {
  try {
    const source = await readFile(compiledUrl, "utf8");
    if (!source.trim()) throw new Error(`View browser module is empty: ${compiledUrl.pathname}`);
    return source;
  } catch (error) {
    if (
      import.meta.url.endsWith(".ts")
      && error && typeof error === "object" && "code" in error && error.code === "ENOENT"
    ) {
      if (compiledUrl.pathname.endsWith("/procedure-graph-layout.js")) {
        const { build } = await import("esbuild");
        const result = await build({ entryPoints: [fileURLToPath(sourceUrl)], bundle: true, write: false, format: "esm", platform: "browser", target: "es2022" });
        return result.outputFiles[0].text;
      }
      const [{ transpileModule, ModuleKind, ScriptTarget }, source] = await Promise.all([
        import("typescript"),
        readFile(sourceUrl, "utf8")
      ]);
      return transpileModule(source, {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 }
      }).outputText;
    }
    throw error;
  }
}

function sendJavaScript(request: IncomingMessage, response: ServerResponse, body: string): void {
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  const commonHeaders = {
    "cache-control": "no-cache",
    "etag": etag,
    "vary": "Accept-Encoding",
    "x-content-type-options": "nosniff"
  };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, commonHeaders);
    response.end();
    return;
  }
  const gzip = /(?:^|,)\s*gzip\s*(?:,|$)/i.test(request.headers["accept-encoding"] ?? "");
  const payload = gzip ? gzipSync(body) : body;
  response.writeHead(200, {
    "content-type": "text/javascript; charset=utf-8",
    ...commonHeaders,
    ...(gzip ? { "content-encoding": "gzip" } : {}),
    "content-length": Buffer.byteLength(payload)
  });
  response.end(payload);
}

async function sendSystemIcon(response: ServerResponse, name: string): Promise<void> {
  const supportedRegular = new Set([
    "archive", "arrow-right", "arrows-clockwise", "brain", "caret-down", "check", "check-circle", "circle-fill", "clock-counter-clockwise", "code", "cube", "dots-three", "file-text", "folder", "gear-six", "house", "magnifying-glass", "play-circle", "plus", "seal-check", "sidebar-simple", "sliders-horizontal", "sparkle", "stack", "storefront", "trash", "user", "warning-circle", "x"
  ]);
  const weighted = name.match(/^(brain|circle|cube|gear-six|house|play-circle|seal-check|stack)-(duotone|fill)$/);
  if (!supportedRegular.has(name) && !weighted) {
    sendText(response, 404, "Icon not found");
    return;
  }
  const iconUrl = weighted
    ? import.meta.resolve(`@phosphor-icons/core/${weighted[2]}/${weighted[1]}-${weighted[2]}.svg`)
    : import.meta.resolve(`@phosphor-icons/core/regular/${name}.svg`);
  const body = await readFile(fileURLToPath(iconUrl), "utf8");
  response.writeHead(200, {
    "content-type": "image/svg+xml; charset=utf-8",
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff"
  });
  response.end(body);
}

export function isViewPagePath(pathname: string): boolean {
  return coreViewRoutes.some(route => matchesViewRoute(route.path, pathname))
    || builtinModuleCatalog.some(module => module.routes.some(route => (
    [route.path, ...(route.aliases ?? [])].some(pattern => matchesViewRoute(pattern, pathname))
  )));
}

function matchProjectScopedPath(pathname: string, prefix: string): { projectId: string; remainder: string } | undefined {
  if (!pathname.startsWith(prefix)) return undefined;
  const tail = pathname.slice(prefix.length);
  const separator = tail.indexOf("/");
  const encodedProjectId = separator < 0 ? tail : tail.slice(0, separator);
  if (!encodedProjectId) return undefined;
  try {
    const projectId = decodeURIComponent(encodedProjectId);
    if (!projectId || projectId.includes("/")) return undefined;
    return { projectId, remainder: separator < 0 ? "/" : tail.slice(separator) };
  } catch {
    return undefined;
  }
}

function isProjectResourceApi(pathname: string): boolean {
  return [
    "/api/runs", "/api/artifact-reviews", "/api/memories", "/api/changes",
    "/api/market", "/api/models", "/api/archive/runs", "/api/archive/changes", "/api/settings/project", "/api/settings/apps"
  ].some(prefix => pathname === prefix || pathname.startsWith(`${prefix}/`));
}

function projectApiPath(projectId: string | undefined, resource: string): string {
  const suffix = resource.startsWith("/api/") ? resource.slice(4) : resource;
  return `/api/projects/${encodeURIComponent(projectId ?? "memsphere")}${suffix}`;
}

function projectPagePath(projectId: string | undefined, resource: string): string {
  const suffix = resource === "/" ? "" : resource;
  return `/projects/${encodeURIComponent(projectId ?? "memsphere")}${suffix}`;
}

function redirect(response: ServerResponse, status: 302 | 307, location: string): void {
  response.writeHead(status, { location, "cache-control": "no-store" });
  response.end();
}

function matchesViewRoute(pattern: string, pathname: string): boolean {
  if (pattern === "/" || pathname === "/") return pattern === pathname;
  const expected = pattern.split("/").filter(Boolean);
  const actual = pathname.split("/").filter(Boolean);
  return expected.length === actual.length && expected.every((segment, index) => (
    segment.startsWith(":") ? Boolean(actual[index]) : segment === actual[index]
  ));
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(JSON.stringify(body, null, 2));
}

function sendText(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store"
  });
  response.end(body);
}
const hiddenSettingsPermissionIds = new Set(["decision.challenge", "decision.override"]);
