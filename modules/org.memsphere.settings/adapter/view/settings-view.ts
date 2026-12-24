import { AppSettingsPage } from "./app-settings-page.js";
import { appSettingsText } from "../../../../src/view/app-settings-copy.js";
import { defaultContextContinuity, providerSupportsContextContinuity } from "../../../../src/control-plane/context-continuity.js";
import { modelRegistrationSetupEnabled } from "../../../shared/model-browser-features.js";
import type { RouteLocation, RouteTarget, RouteToken, ViewMount, ViewUi, SlotRegistry } from "@memsphere/view-sdk";
import type { SettingsViewConfig } from "./index.js";

type JsonObject = Record<string, any>;
type ScopeName = "global" | "project";
type SectionName = "overview" | "general" | "view" | "appearance" | "packages" | "composition" | "providers" | "runners" | "project" | "participants" | "models" | "apps" | "stores" | "tos-credentials" | "volcengine";

interface SettingsViewOptions {
  readonly ui:ViewUi;
  readonly slots:SlotRegistry;
  readonly projectId:string;
  readonly config: SettingsViewConfig;
  readonly route: RouteToken;
  readonly navigate: (target: RouteTarget) => Promise<void>;
  readonly onRoute?: (route: RouteLocation) => void;
}

interface ScopeState {
  data: JsonObject | null;
  draft: JsonObject | null;
  errors: JsonObject[];
  confirmation: JsonObject | null;
  notice: string;
}

const tokenKey = "memsphere.settingsToken.v1";
const detectionKey = "memsphere.settings.acp-provider-detection";
const sections: Record<SectionName, { scope: ScopeName; module: string }> = {
  stores: { scope: "project", module: "stores" },
  "tos-credentials": { scope: "global", module: "volcengine" },
  volcengine: { scope: "global", module: "volcengine" },
  overview: { scope: "global", module: "general" },
  general: { scope: "global", module: "general" },
  view: { scope: "global", module: "view" },
  appearance: { scope: "global", module: "appearance" },
  packages: { scope: "global", module: "appearance" },
  composition: { scope: "global", module: "appearance" },
  runners: { scope: "global", module: "runners" },
  providers: { scope: "global", module: "providers" },
  project: { scope: "project", module: "overview" },
  models: { scope: "project", module: "models" },
  apps: { scope: "project", module: "apps" },
  participants: { scope: "project", module: "participants" }
};

export function createSettingsViews(options: SettingsViewOptions): Readonly<{ list: ViewMount; detail: ViewMount; beforeLeave(): Promise<boolean>; hasChanges(): boolean; dispose(): void }> {
  const scopes: Record<ScopeName, ScopeState> = {
    global: { data: null, draft: null, errors: [], confirmation: null, notice: "" },
    project: { data: null, draft: null, errors: [], confirmation: null, notice: "" }
  };
  const controller = new AbortController();
  let scratch: HTMLElement | undefined;
  let app: SettingsApplication | undefined;
  let start: Promise<void> | undefined;
  let lastRoute = "";
  let update: Promise<void> | undefined;
  const ensure = (route: RouteLocation) => {
    scratch ??= document.createElement("div");
    if (!app) {
      app = new SettingsApplication(scratch, options, controller.signal, scopes, route);
      lastRoute = `${route.pathname}${route.search}${route.hash}`;
      options.onRoute?.(route);
    }
    start ??= app.start();
    return start;
  };
  const updateRoute = async (route: RouteLocation) => {
    options.onRoute?.(route);
    await ensure(route);
    const key = `${route.pathname}${route.search}${route.hash}`;
    if (key === lastRoute) return update;
    lastRoute = key;
    update = app!.updateRoute(route).finally(() => { update = undefined; });
    return update;
  };
  const surface = (kind: "list" | "detail"): ViewMount => ({
    async mount({ element }, context) {
      await ensure(context.route);
      app![kind === "list" ? "attachList" : "attachDetail"](element);
      await updateRoute(context.route);
      return () => {
        app?.[kind === "list" ? "detachList" : "detachDetail"](element);
        element.replaceChildren();
      };
    },
    update: context => updateRoute(context.route)
  });
  return {
    beforeLeave: () => app?.beforeLeave() ?? Promise.resolve(true),
    hasChanges: () => app?.hasChanges() ?? false,
    list: surface("list"),
    detail: surface("detail"),
    dispose() { controller.abort(); app?.dispose(); app = undefined; }
  };
}


/** Field-level reasons from a StoreSet validation error, as "path: message" pairs. */
function storeSetIssues(details: unknown): string {
  const value = details as { issues?: Array<{ path?: unknown[]; message?: string }>; path?: unknown; member?: unknown } | undefined;
  const issues = value?.issues;
  if (Array.isArray(issues) && issues.length) return ` (${issues.map(issue => `${(issue.path ?? []).join(".") || "/"}: ${issue.message ?? ""}`).join("; ")})`;
  const at = [value?.member, Array.isArray(value?.path) ? value.path.join(".") : value?.path].filter(part => part !== undefined && part !== "").join(" · ");
  return at ? ` (${at})` : "";
}

class SettingsApplication {
  readonly #root: HTMLElement;
  #listRoot: HTMLElement | null = null;
  #detailRoot: HTMLElement | null = null;
  readonly #options: SettingsViewOptions;
  readonly #signal: AbortSignal;
  readonly #config: SettingsViewConfig;
  #scope: ScopeName;
  #module: string;
  #meta: JsonObject | null = null;
  #projects: JsonObject[] = [];
  #currentProject = "";
  #loading = true;
  #appPage?: AppSettingsPage;
  #token = sessionStorage.getItem(tokenKey) ?? "";
  #tokenError = "";
  #operatorTokenDraft = "";
  #operatorTokenError = "";
  #providerDetection: JsonObject = {};
  #runnerDetection: JsonObject = {};
  #detecting = false;
  #expandedProviders = new Set<string>();
  #expandedParticipants = new Set<string>();
  #viewPackages: JsonObject = { installed: [], instances: [], diagnostics: [] };
  #packagePathDraft = "";
  #tosDraft: JsonObject = { kind: "data", dataTimeoutMs: "", controlTimeoutMs: "", id: "", model: "", region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "", prefix: "", mode: "revision", source: "settings", credentialId: "", accessKeyIdEnv: "TOS_ACCESS_KEY_ID", accessKeySecretEnv: "TOS_ACCESS_KEY_SECRET", stsTokenEnv: "" };
  #showTosStoreForm = false;
  #expandedStores = new Set<string>();
  #tosCredentialEditing: string | null | undefined = undefined;
  #tosCredentialSaving = false;
  #tosCredential: JsonObject = { id: "", accessKeyId: "", accessKeySecret: "", stsToken: "" };
  #storeSets: JsonObject | null = null;
  #storeSetsLoading = false;
  #storeSetPanel: { id: string; kind: "activate" | "deactivate" | "create" | "update"; params: string; replace: string[]; definition: string; preview?: JsonObject; error?: string; busy?: boolean; rendered?: string; fields?: Record<string, string> } | null = null;
  #storeSetMigration: { from: string; to: string; fields: Record<string, string>; busy?: boolean; error?: string; stores?: JsonObject[]; done?: boolean } | null = null;
  #storeSetRenderTimer: ReturnType<typeof setTimeout> | undefined;
  #storeSetRenderSeq = 0;
  readonly #scopes: Record<ScopeName, ScopeState>;

  constructor(root: HTMLElement, options: SettingsViewOptions, signal: AbortSignal, scopes: Record<ScopeName, ScopeState>, route: Readonly<RouteLocation>) {
    this.#root = root;
    this.#options = options;
    this.#signal = signal;
    this.#config = options.config;
    this.#scopes = scopes;
    const destination = destinationFromPath(route.pathname);
    this.#scope = destination.scope;
    this.#module = destination.module;
  }

  async start(): Promise<void> {
    window.addEventListener("memsphere:view-diagnostics-ready", () => this.render(), { signal: this.#signal });
    this.#root.innerHTML = `<div class="memsphere-settings"><style>${styles}</style><div class="settings-loading">${escapeHtml(this.t("settings.loading", "正在加载配置……"))}</div></div>`;
    await this.load();
  }

  attachList(root: HTMLElement): void { this.#listRoot = root; this.render(); }
  detachList(root: HTMLElement): void { if (this.#listRoot === root) this.#listRoot = null; }
  attachDetail(root: HTMLElement): void { this.#detailRoot = root; this.render(); }
  detachDetail(root: HTMLElement): void { if (this.#detailRoot === root) { this.#detailRoot = null; this.#appPage?.dispose(); this.#appPage = undefined; } }

  async updateRoute(route: Readonly<RouteLocation>): Promise<void> {
    this.#appPage?.dispose(); this.#appPage = undefined;
    const destination = destinationFromPath(route.pathname);
    this.#scope = destination.scope;
    this.#module = destination.module;
    if (this.state.data || this.#meta) {
      this.#loading = false;
      this.render();
      return;
    }
    await this.load();
  }

  async load(force?: ScopeName): Promise<void> {
    this.#loading = true;
    this.render();
    try {
      const [metaResponse, projectResponse, packageResponse] = await Promise.all([
        fetch("/api/settings/meta", { signal: this.#signal }),
        fetch("/api/projects", { signal: this.#signal }),
        this.settingsFetch("/api/settings/view-packages")
      ]);
      if (!metaResponse.ok) throw new Error(await metaResponse.text());
      this.#meta = await metaResponse.json() as JsonObject;
      if (packageResponse.ok && packageResponse.headers.get("content-type")?.includes("application/json")) {
        this.#viewPackages = await packageResponse.json() as JsonObject;
      }
      if (projectResponse.ok) {
        const payload = await projectResponse.json() as JsonObject;
        this.#projects = payload.projects ?? [];
        // The server's startup Project may differ from the Project in this
        // page, including when View started without any Project selected.
        this.#currentProject = this.#projects.some(project => project.name === this.#options.projectId && !project.missing)
          ? this.#options.projectId
          : payload.current ?? "";
      }

      const globalState = this.#scopes.global;
      if (!globalState.data || force === "global") {
        const response = await this.settingsFetch("/api/settings/global");
        if (response.status === 401) {
          globalState.data = null;
          globalState.draft = null;
          this.#scopes.project.data = null;
          this.#scopes.project.draft = null;
          this.#tokenError = this.#token ? this.t("settings.tokenInvalid", "操作令牌不正确，请检查后重试。") : "";
          sessionStorage.removeItem(tokenKey);
          return;
        }
        if (!response.ok) throw new Error(await response.text());
        globalState.data = await response.json() as JsonObject;
        globalState.draft = clone(globalState.data.config);
        globalState.errors = [];
        globalState.confirmation = null;
        globalState.notice = "";
        this.restoreDetection();
      }

      const projectState = this.#scopes.project;
      if (!this.#currentProject) {
        Object.assign(projectState, { data: null, draft: null, errors: [], confirmation: null, notice: "" });
      } else if (!projectState.data || projectState.data.projectName !== this.#currentProject || force === "project") {
        const response = await this.settingsFetch("/api/settings/project");
        if (response.status === 404) {
          Object.assign(projectState, { data: null, draft: null, errors: [], confirmation: null, notice: "" });
        } else {
          if (!response.ok) throw new Error(await response.text());
          projectState.data = await response.json() as JsonObject;
          projectState.draft = clone(projectState.data.config);
          projectState.errors = [];
          projectState.confirmation = null;
          projectState.notice = "";
        }
      }
      this.#tokenError = "";
      if (this.#token) sessionStorage.setItem(tokenKey, this.#token);
    } finally {
      this.#loading = false;
      this.render();
    }
  }

  beforeLeave(): Promise<boolean> { return this.#appPage?.beforeLeave() ?? Promise.resolve(true); }
  hasChanges(): boolean { return Boolean(this.#appPage?.dirty || this.#appPage?.busy); }
  dispose(): void { this.#appPage?.dispose(); }

  render(): void {
    if (this.#signal.aborted) return;
    const scope = this.state;
    const title = this.#module === "appearance"
      ? this.t("settings.appearance", "界面与主题")
      : this.#scope === "global"
      ? this.t("navigation.settingsLabel", "Memsphere 设置", { name: "Memsphere" })
      : this.t("navigation.projectSettingsLabel", `${this.#currentProject || "项目"} 项目设置`, { name: this.#currentProject || this.t("navigation.project", "项目") });
    const subtitle = this.#module === "appearance"
      ? this.t("settings.appearanceHelp", "安装和管理界面扩展包，并配置主题、页面、组件和样式。")
      : this.#scope === "global"
        ? this.t("navigation.globalSettingsSubtitle", "管理 Memsphere 全局配置。")
        : this.t("navigation.projectSettingsSubtitle", "管理当前项目配置。");
    const detail = `<section class="settings-content"><header class="settings-page-header"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(subtitle)}</p></header>
      <div id="detail">${this.#loading ? empty(this.t("settings.loading", "正在加载配置……")) : this.contentHtml(scope)}</div></section>`;
    if (this.#listRoot || this.#detailRoot) {
      if (this.#listRoot) this.#listRoot.innerHTML = `<div class="memsphere-settings settings-list-surface"><style>${styles}</style><aside class="settings-sidebar">${this.listHtml()}</aside></div>`;
      if (this.#detailRoot) this.#detailRoot.innerHTML = `<div class="memsphere-settings settings-detail-surface"><style>${styles}</style>${detail}</div>`;
      this.bind();
      this.mountAppPrototype();
      return;
    }
    this.#root.innerHTML = `<div class="memsphere-settings"><style>${styles}</style>
      <aside class="settings-sidebar">${this.navHtml()}</aside>
      ${detail}</div>`;
    this.bind();
    this.mountAppPrototype();
  }

  get state(): ScopeState {
    return this.#scopes[this.#scope];
  }

  navHtml(): string {
    const groups: Array<[ScopeName, string, Array<[SectionName, string]>]> = [
      ["global", "Memsphere", [
        ["overview", this.t("settings.overview", "概览")],
        ["general", this.t("settings.general", "常规")],
        ["view", this.t("settings.viewService", "界面服务")],
        ["appearance", this.t("settings.appearance", "界面与主题")],
        ["runners", this.t("settings.runners", "Runner Agent")],
        ["providers", this.t("settings.providers", "ACP 提供方")],
        ["volcengine", this.t("settings.volcengine", "火山云配置")]
      ]],
      ["project", `${this.t("navigation.project", "项目")} · ${this.#currentProject}`, [
        ["project", this.t("settings.overview", "概览")],
        ["models", this.t("settings.models", "模型存储")],
        ["stores", this.t("settings.businessStores", "业务 Store")],
        ["participants", this.t("settings.participants", "参与者配置")]
      ]]
    ];
    return groups.filter(([scope]) => scope === "global" || this.#currentProject).map(([scope, label, entries]) => `
      <div class="settings-nav-group${scope === this.#scope ? " active" : ""}" role="group" aria-label="${escapeAttr(label)}">
        <div class="settings-nav-heading">${escapeHtml(label)}</div>
        <div class="settings-nav-items">${entries.map(([section, name]) => {
          const target = sections[section];
          const active = target.scope === this.#scope && target.module === this.#module;
          return `<button type="button" class="settings-nav-item${active ? " active" : ""}" data-section="${section}"${active ? ' aria-current="page"' : ""}>${escapeHtml(name)}</button>`;
        }).join("")}</div>
      </div>`).join("");
  }

  listHtml(): string {
    const names: Record<string, string> = {
      overview: this.t("settings.overview", "设置概览"),
      general: this.t("settings.general", "通用设置"),
      view: this.t("settings.viewService", "界面服务"),
      appearance: this.t("settings.appearance", "界面与主题"),
      runners: this.t("settings.runners", "Runner Agent"),
      providers: this.t("settings.providers", "模型提供商"),
      project: this.t("navigation.project", "当前项目"),
      stores: this.t("settings.businessStores", "业务 Store"),
      volcengine: this.t("settings.volcengine", "火山云配置"),
      models: this.t("settings.models", "模型存储"),
      participants: this.t("settings.participants", "参与者")
    };
    const section = this.#scope === "project" && this.#module === "overview" ? "project" : this.#module;
    const title = names[section] ?? names.overview;
    const records = section === "providers"
      ? ((this.#scopes.global.data?.acpProviderCatalog ?? []) as JsonObject[]).slice(0, 8).map(provider => [String(provider.name ?? provider.id ?? "Provider"), this.t("settings.providers", "模型提供商"), String(provider.description ?? provider.command ?? "")])
      : section === "participants"
        ? [[this.t("settings.participants", "参与者"), this.#currentProject || "Project", this.t("navigation.projectSettingsSubtitle", "管理当前项目的参与者配置。")]]
        : section === "project"
          ? [[this.#currentProject || this.t("navigation.project", "当前项目"), "Project", this.t("navigation.projectSettingsSubtitle", "管理当前项目配置。")], [this.t("settings.store", "存储"), "Persistence", this.t("settings.storageLocation", "存储位置")]]
          : section === "view"
            ? [[this.t("settings.viewService", "界面服务"), "ViewHost", this.t("navigation.globalSettingsSubtitle", "管理 Memsphere 全局配置。")], [this.t("settings.scope", "作用范围"), "Memsphere", this.t("settings.scope.global", "全局配置")]]
            : section === "general"
              ? [[this.t("settings.language", "工作语言"), this.#config.locale ?? "zh-CN", this.t("settings.languageHelp", "影响 View 的显示语言")], [this.t("settings.scope", "作用范围"), "Memsphere", this.t("settings.scope.global", "全局配置")]]
              : [[this.t("settings.language", "工作语言"), this.#config.locale ?? "zh-CN", this.t("settings.languageHelp", "影响 View 的显示语言")], [this.t("navigation.project", "当前项目"), this.#currentProject || "-", this.t("navigation.projectSettingsSubtitle", "Project 级设置与数据边界")], [this.t("settings.status", "服务状态"), this.t("service.healthy", "运行正常"), "ViewHost"]];
    const cards = records.length ? records : [[title, this.t("common.settings", "设置"), this.t("settings.notLoaded", "配置尚未加载。")]];
    return `<header class="settings-list-header"><div><small>${escapeHtml(this.t("common.settings", "设置"))}</small><h2>${escapeHtml(title)}</h2></div><button type="button" data-action="reload" aria-label="${escapeAttr(this.t("settings.reload", "重新读取"))}"><img src="/assets/system-icons/arrows-clockwise.svg" alt=""></button></header>
      <label class="settings-local-search"><img src="/assets/system-icons/magnifying-glass.svg" alt=""><input type="search" placeholder="${escapeAttr(this.t("settings.search", `搜索${title}`))}" aria-label="${escapeAttr(this.t("settings.search", `搜索${title}`))}"></label>
      <div class="settings-record-list">${cards.map(([name, meta, summary], index) => `<article class="settings-record${index === 0 ? " active" : ""}"><span class="settings-record-icon"><img src="/assets/system-icons/gear-six.svg" alt=""></span><span><strong>${escapeHtml(name)}</strong><small>${escapeHtml(meta)}</small><p>${escapeHtml(summary)}</p></span><img class="settings-record-caret" src="/assets/system-icons/caret-down.svg" alt=""></article>`).join("")}</div>
      <footer class="settings-list-footer">${cards.length} ${escapeHtml(this.t("settings.results", "条结果"))}</footer>`;
  }

  contentHtml(scope: ScopeState): string {
    if (this.#meta?.requiresToken && !this.#scopes.global.data) return this.tokenHtml();
    if ((!scope.data || !scope.draft) && this.#module === "apps") return empty(appSettingsText(this.#config.locale ?? "zh-CN", "chooseProject"));
    if (!scope.data || !scope.draft) return empty(this.#scope === "project"
      ? this.t("settings.projectUnavailable", "当前没有可管理的项目，但仍可管理 Memsphere 全局设置。")
      : this.t("settings.notLoaded", "配置尚未加载。"));
    if (this.#module === "apps") return `<div data-app-settings-page></div>`;
    if (this.#module === "appearance") return this.appearanceHtml();
    if (scope.confirmation) return this.confirmationHtml(scope);
    const status = this.#module === "volcengine" ? "" : this.statusHtml(scope);
    const notice = scope.notice ? `<div class="settings-notice" role="status">${escapeHtml(scope.notice)}</div>` : "";
    const panel = this.#module === "general" ? this.generalHtml(scope)
      : this.#module === "view" ? this.viewHtml(scope)
      : this.#module === "runners" ? this.runnersHtml(scope)
      : this.#module === "providers" ? this.providersHtml(scope)
      : this.#module === "participants" ? this.participantsHtml(scope)
      : this.#module === "stores" ? this.storesHtml(scope)
      : this.#module === "volcengine" ? this.tosCredentialsHtml(scope)
      : this.#module === "models" ? this.modelsHtml(scope)
      : this.overviewHtml(scope);
    const actions = ["general", "view", "runners", "providers", "participants", "models", "stores"].includes(this.#module)
      ? `<div class="settings-actions"><button class="btn" data-action="reload">${escapeHtml(this.t("settings.reload", "重新读取"))}</button>${this.#module === "models" ? `<button class="btn" data-action="discard-project">${escapeHtml(this.t("settings.discard", "放弃修改"))}</button>` : ""}<button class="btn primary" data-action="validate">${escapeHtml(this.t("common.save", "保存"))}</button></div>` : "";
    return `<div class="settings-layout">${status}${notice}${panel}${actions}</div>`;
  }

  private tosCredentialIds(): string[] {
    return [...(this.#scopes.global.data?.tosCredentialIds ?? [])].sort();
  }

  tosReferenceHtml(path: string, ref: JsonObject): string {
    const source = selectField(`${path}.source`, this.t("settings.tosCredentialSource", "凭据来源"), ref.source, [["settings", this.t("settings.tosSavedCredential", "已保存凭据")], ["env", this.t("settings.tosEnvironment", "环境变量")]]);
    if (ref.source !== "settings") return source + ["accessKeyIdEnv", "accessKeySecretEnv", "stsTokenEnv"].map(key => inputField(`${path}.${key}`, key, ref[key] ?? "")).join("");
    const ids = this.tosCredentialIds(), selected = ref.id ?? "";
    const missing = selected && !ids.includes(selected);
    const options: Array<[string, string]> = [["", this.t("settings.chooseCredential", "请选择凭据")], ...ids.map(id => [id, id] as [string, string])];
    if (missing) options.push([selected, `${selected} (${this.t("settings.credentialUnavailable", "已不可用")})`]);
    return source + selectField(`${path}.id`, this.t("settings.tosCredentialId", "凭据名称"), selected, options) +
      (!ids.length ? `<p class="settings-help">${escapeHtml(this.t("settings.addCredentialFirst", "请先在火山云配置中新增 TOS 凭据。"))}</p><button class="btn" data-section="volcengine">${escapeHtml(this.t("settings.openVolcengine", "前往火山云配置"))}</button>` : "") +
      (missing ? `<p class="settings-error" role="alert">${escapeHtml(this.t("settings.chooseAvailableCredential", "所选凭据已不可用，请重新选择。"))}</p>` : "");
  }

  private tosTimeoutFields(path: string, config: JsonObject): string {
    return (["dataTimeoutMs", "controlTimeoutMs"] as const).map(key => inputField(`${path}.${key}`,
      this.t(`settings.tos.${key}`, key === "dataTimeoutMs" ? "数据请求超时（毫秒）" : "控制请求超时（毫秒）"),
      config[key] === undefined ? "" : String(config[key]), { type: "number", min: "1", max: "2147483647", placeholder: "120000" })).join("");
  }
  private tosTimeoutValues(form: JsonObject): JsonObject {
    const result: JsonObject = {};
    for (const key of ["dataTimeoutMs", "controlTimeoutMs"]) if (form[key] !== "" && form[key] !== undefined) {
      const value = Number(form[key]);
      if (!Number.isInteger(value) || value < 1 || value > 2147483647) throw new Error(this.t("settings.tosInvalidTimeout", "超时必须为 1–2147483647 毫秒的整数。"));
      result[key] = value;
    }
    return result;
  }

  private storeFacts(entries: Array<[string, string]>): string {
    return `<dl class="settings-store-facts">${entries.map(([label, value]) => `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`).join("")}</dl>`;
  }

  storesHtml(scope: ScopeState): string {
    const entries = Object.entries(scope.draft!.dataStores ?? {}).filter(([id]) => !/^context_control\/(runs|steps|artifacts|externals|reviews)$/.test(id)) as Array<[string, JsonObject]>;
    const existing = entries.map(([id, binding]) => {
      const tos = binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json", config = binding.config;
      const mode = config.mode === "revision" ? this.t("settings.tosRevision", "带 revision") : this.t("settings.tosRaw", "不带 revision");
      const place = tos ? `TOS · ${config.bucket}/${config.prefix}` : `${this.t("settings.ss.local", "本地")} · ${config.directory}`;
      return `<li class="ss-row ss-store settings-store-card" data-store-row="${escapeAttr(id)}"><div class="ss-store-head"><div class="ss-main"><div class="ss-title"><strong class="mono">${escapeHtml(id)}</strong></div><div class="ss-summary">${escapeHtml(place)} · ${escapeHtml(this.t("settings.ss.modelIs", "模型 {model}", { model: String(binding.model) }))}<span class="ss-provides">${escapeHtml(this.t("settings.ss.manual", "手动配置"))}</span></div></div><div class="settings-row-actions"><button type="button" class="btn" data-toggle-store aria-expanded="${this.#expandedStores.has(id)}">${escapeHtml(this.#expandedStores.has(id) ? this.t("settings.collapseStore", "收起") : this.t("settings.configureStore", "配置"))}</button><button class="btn" data-remove-store="${escapeAttr(id)}" aria-label="${escapeAttr(this.t("settings.deleteNamedStore", "删除 Store {id}", {id}))}" title="${escapeAttr(this.t("settings.unbindStore", "解除绑定（保留数据）"))}">${escapeHtml(this.t("common.delete", "删除"))}</button></div></div><details data-business-store="${escapeAttr(id)}"${this.#expandedStores.has(id) ? " open" : ""}><summary class="settings-store-disclosure" hidden>${escapeHtml(this.t("settings.configureStore", "配置"))}</summary><div class="settings-store-detail"><span class="settings-store-type">${escapeHtml(tos ? `TOS · ${binding.kind === "value" ? "ValueStore" : mode}` : this.t("settings.localFilesystem", "本地文件系统"))}</span>
        ${this.storeFacts([[this.t("settings.tos.model", "模型 ID"), binding.model], ...(tos ? [[this.t("settings.tos.bucket", "存储桶"), config.bucket], [this.t("settings.tos.prefix", "对象前缀"), config.prefix], [this.t("settings.tos.region", "地域"), config.region], [this.t("settings.tos.endpoint", "访问端点"), config.endpoint]] as Array<[string,string]> : [[this.t("settings.storeDirectory", "存储目录"), config.directory]] as Array<[string,string]> )])}
        ${tos ? `<div class="settings-store-credentials"><h4>${escapeHtml(this.t("settings.storeCredentials", "访问凭据"))}</h4><div class="settings-grid">${this.tosReferenceHtml(`tosRef.${encodeURIComponent(id).replaceAll(".", "%2E")}`, config.credentials)}</div><div class="settings-grid">${this.tosTimeoutFields(`tosTimeout.${encodeURIComponent(id).replaceAll(".", "%2E")}`, config)}</div></div>` : ""}
        <div class="settings-store-footer"><span class="settings-help">${escapeHtml(this.t("settings.storeBindingHelp", "位置、模型和模式创建后固定；解除绑定不会删除数据。"))}</span></div></div></details></li>`;
    }).join("");
    const draft = this.#tosDraft;
    const field = (key: string) => inputField(`tosDraft.${key}`, this.t(`settings.tos.${key}`, key), draft[key]);
    const group = (title: string, content: string, help = "") => `<fieldset class="settings-store-group"><legend>${escapeHtml(title)}</legend>${help ? `<p class="settings-help">${escapeHtml(help)}</p>` : ""}<div class="settings-grid">${content}</div></fieldset>`;
    const form = !this.#showTosStoreForm ? "" : `<section class="settings-section settings-store-form"><h3>${escapeHtml(this.t("settings.addTosStore", "新增 TOS Store"))}</h3>
      ${group(this.t("settings.storeIdentity", "基本信息"), selectField("tosDraft.kind", this.t("settings.tos.kind", "Store 类型"), draft.kind, [["data", "DataStore"], ["value", "ValueStore"]]) + field("id") + field("model"), this.t("settings.storeIdentityHelp", "Store ID 用来区分存储；模型 ID 需已在本项目登记。"))}
      ${group(this.t("settings.storeLocation", "云端位置"), field("bucket") + field("prefix") + field("region") + field("endpoint"), this.t("settings.storeLocationHelp", "使用已有存储桶；对象前缀以 / 结尾，不同 Store 使用独立前缀。"))}
      <p class="settings-help">${escapeHtml(this.t("settings.tosNeverVersioned", "仅支持从未启用过版本控制的桶。"))}</p>
      ${draft.kind === "value" ? `<p class="settings-help">${escapeHtml(this.t("settings.tosValueHelp", "JSON 值；支持原子 upsert；更新和删除可选 revision，冲突直接报错；删除后可重新创建。"))}</p>` : group(this.t("settings.storeWritePolicy", "写入与删除"), selectField("tosDraft.mode", this.t("settings.tos.mode", "模式"), draft.mode, [["revision", this.t("settings.tosRevision", "带 revision")], ["raw", this.t("settings.tosRaw", "不带 revision")]]))}
      <p class="settings-store-policy">${escapeHtml(draft.kind === "value" ? this.t("settings.tosValueLimit", "完整 JSON 对象最多 4 GiB，读取完整值需要足够内存。") : draft.mode === "revision" ? this.t("settings.revisionModeHelp", "允许更新；更新和删除都需要匹配的 revision。删除后保留删除标记，可再次写入，不保留旧正文。") : this.t("settings.rawModeHelp", "只允许新增，不能覆盖更新；删除会物理移除对象。正文保留原始格式。"))}</p>
      ${draft.kind === "data" ? `<p class="settings-help">${escapeHtml(this.t("settings.storeLimitsHelp", "模式创建后不能修改。单个对象最多 5 GiB；带 revision 时正文上限少 14 字节。"))}</p>` : ""}
      ${group(this.t("settings.storeCredentials", "访问凭据"), this.tosReferenceHtml("tosDraft.credentials", this.tosDraftReference()))}
      <div class="settings-grid">${this.tosTimeoutFields("tosDraft", draft)}</div>
      <div class="settings-actions"><button class="btn" data-action="cancel-tos-store">${escapeHtml(this.t("common.cancel", "取消"))}</button><button class="btn primary" data-action="add-tos-store">${escapeHtml(this.t("settings.addStore", "添加存储"))}</button></div>
      <p class="settings-help">${escapeHtml(this.t("settings.storeDraftHelp", "添加到列表后，点击页面底部“保存”以生效。"))}</p></section>`;
    // Every Store the Project uses, in one list: rows a StoreSet provides are read-only, manual rows are edited here and saved below.
    const rows = this.providedStoresHtml() + existing;
    return `${this.storeSetsHtml()}<section class="settings-section ss-section"><div class="settings-section-head"><div><h3>${escapeHtml(this.t("settings.ss.storesTitle", "Store"))}</h3><p class="settings-help">${escapeHtml(this.t("settings.ss.storesHelp", "本项目实际使用的全部 Store。由 StoreSet 提供的只读，请在上方 StoreSet 中修改；手动配置的修改后点击页面底部“保存”生效。"))}</p></div><button class="btn primary" data-action="new-tos-store">${escapeHtml(this.t("settings.addTosStore", "新增 TOS Store"))}</button></div>${rows ? `<ul class="ss-list ss-store-list">${rows}</ul>` : `<div class="empty">${escapeHtml(this.t("settings.noBusinessStores", "还没有业务 Store。"))}</div>`}</section>${form}${this.errorsHtml(scope)}`;
  }

  /** A location identity ("fs:rel:…", "fs:abs:…", "tos:region/bucket/prefix") as people read it. */
  private storeSetPlace(location: unknown): { kind: string; path: string } {
    const value = String(location ?? "");
    if (value.startsWith("fs:rel:")) return { kind: this.t("settings.ss.local", "本地"), path: value.slice(7) };
    if (value.startsWith("fs:abs:")) return { kind: this.t("settings.ss.local", "本地"), path: value.slice(7) };
    if (value.startsWith("tos:")) { const [, ...rest] = value.slice(4).split("/"); return { kind: "TOS", path: rest.join("/") }; }
    return { kind: "", path: value };
  }

  private storeSetPlaceText(location: unknown): string {
    const place = this.storeSetPlace(location);
    return place.kind ? `${place.kind} · ${place.path}` : place.path;
  }

  /** One line that says where a set keeps its Stores: the shared folder or prefix of its members. */
  private storeSetSummary(item: JsonObject): string {
    const members = (item.members ?? []) as JsonObject[];
    const missing = [...new Set(members.flatMap(member => (member.missing ?? []) as string[]))];
    if (members.some(member => member.error)) return this.t("settings.ss.invalid", "定义有误，请编辑修正");
    if (missing.length) return this.t("settings.ss.needsParams", "生效时需填写：{names}", { names: missing.join("、") });
    const places = members.map(member => this.storeSetPlace(member.location));
    if (!places.length) return this.t("settings.storeSetNoMembers", "没有成员。");
    const kinds = [...new Set(places.map(place => place.kind))];
    const parts = places.map(place => place.path.split("/"));
    let common = parts[0];
    for (const path of parts.slice(1)) { let i = 0; while (i < common.length && i < path.length && common[i] === path[i]) i++; common = common.slice(0, i); }
    const shared = parts.length > 1 && common.length ? `${common.join("/")}/` : places[0].path;
    return `${kinds.join(" / ")} · ${shared}`;
  }

  /** Where a member will live, with parameters that are still unset shown as {name} placeholders. */
  private storeSetMemberPattern(item: JsonObject, storeId: string, extra: JsonObject = {}): string {
    const definition = (item.definition ?? {}) as JsonObject, template = (definition.template ?? {}) as JsonObject;
    const config = (template.config ?? {}) as JsonObject;
    // Same rule as the server: activation parameters only fill variables a member leaves unset.
    const vars: JsonObject = { storeId, ...(item.parameters ?? {}), ...extra, ...(definition.vars ?? {}), ...(((definition.members ?? {}) as JsonObject)[storeId] ?? {}) };
    const fill = (value: unknown) => String(value ?? "").replace(/\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (_, name: string) => typeof vars[name] === "string" || typeof vars[name] === "number" ? String(vars[name]) : `{${name}}`);
    const factory = fill(template.factory);
    if (factory === "memsphere/tos" || factory === "memsphere/tos-json") return `TOS · ${fill(config.bucket)}/${fill(config.prefix)}`;
    return `${this.t("settings.ss.local", "本地")} · ${fill(config.directory)}`;
  }

  private storeSetMembersHtml(item: JsonObject): string {
    const members = (item.members ?? []) as JsonObject[];
    // Members repeat no messages: each row shows its location; unset parameters stay visible as {name}.
    return `<table class="ss-members"><tbody>${members.map(member => `<tr><td class="mono">${escapeHtml(String(member.storeId))}</td><td>${member.location
      ? escapeHtml(this.storeSetPlaceText(member.location))
      : member.error ? `<span class="ss-error-text">${escapeHtml(String(member.error))}</span>`
      : `<span class="ss-muted">${escapeHtml(this.storeSetMemberPattern(item, String(member.storeId)))}</span>`}</td></tr>`).join("")}</tbody></table>`;
  }

  private storeSetRowHtml(item: JsonObject, contextControl: boolean, showProvides = !contextControl): string {
    const id = String(item.id), key = escapeAttr(encodeURIComponent(id)), active = Boolean(item.active);
    const members = (item.members ?? []) as JsonObject[];
    const badges = item.builtin ? `<span class="pill" title="${escapeAttr(this.t("settings.ss.builtinHint", "系统预置的 StoreSet 不能修改或删除；需要调整时请复制一份再改。"))}">${escapeHtml(this.t("settings.ss.builtin", "预置 · 只读"))}</span>` : "";
    const provides = !showProvides ? "" : `<span class="ss-provides">${escapeHtml(this.t("settings.ss.provides", "提供 {ids}", { ids: members.map(member => String(member.storeId)).join("、") }))}</span>`;
    // The activation button always comes last, so every row lines up on the right.
    const primary = active
      ? `<button class="btn ss-primary" disabled>${escapeHtml(this.t("settings.ss.isActive", "已生效"))}</button>`
      : `<button class="btn primary ss-primary" data-action="storeset-open:activate:${key}">${escapeHtml(this.t("settings.storeSetActivate", "生效"))}</button>`;
    const copy = `<button class="btn" data-action="storeset-open:copy:${key}">${escapeHtml(this.t("settings.ss.copy", "复制"))}</button>`;
    const manage = item.builtin ? copy : `<button class="btn" data-action="storeset-open:update:${key}">${escapeHtml(this.t("common.edit", "编辑"))}</button>${copy}${active ? "" : `<button class="btn" data-action="storeset-remove:${key}">${escapeHtml(this.t("common.delete", "删除"))}</button>`}`;
    const stopActive = active ? `<p class="ss-muted ss-stop">${escapeHtml(contextControl
      ? this.t("settings.ss.deactivateHint", "停用后将无法新建 Run，直到另一个 StoreSet 生效。")
      : this.t("settings.ss.deactivateOtherHint", "停用后这些 Store 解除绑定，数据保留。"))} <button class="btn" data-action="storeset-open:deactivate:${key}">${escapeHtml(this.t("settings.storeSetDeactivate", "停用"))}</button></p>` : "";
    return `<li class="ss-row" data-store-set="${escapeAttr(id)}">
      <div class="ss-main"><div class="ss-title"><strong class="mono">${escapeHtml(id)}</strong>${badges}</div><div class="ss-summary">${escapeHtml(this.storeSetSummary(item))}${provides}</div>
        <details class="ss-details"><summary>${escapeHtml(this.t("settings.ss.showMembers", "查看成员（{count}）", { count: members.length }))}</summary>${this.storeSetMembersHtml(item)}${stopActive}</details></div>
      <div class="settings-row-actions">${manage}${primary}</div></li>`;
  }

  /** StoreSets: which configuration plans exist, which one is in use, and switching between them. */
  storeSetsHtml(): string {
    if (!this.#storeSets && !this.#storeSetsLoading) { this.#storeSetsLoading = true; void this.loadStoreSets(); }
    const data = this.#storeSets;
    if (!data) return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.ss.title", "StoreSet"))}</h3><div class="empty">${escapeHtml(this.t("settings.loading", "加载中……"))}</div></section>`;
    const items = (data.items ?? []) as JsonObject[];
    const isContextControl = (item: JsonObject) => ((item.members ?? []) as JsonObject[]).some(member => String(member.storeId).startsWith("context_control/"));
    const isRunArchive = (item: JsonObject) => ((item.members ?? []) as JsonObject[]).some(member => String(member.storeId).startsWith("context_control_archive/"));
    const runPlans = items.filter(isContextControl), archivePlans = items.filter(item => !isContextControl(item) && isRunArchive(item));
    const otherPlans = items.filter(item => !runPlans.includes(item) && !archivePlans.includes(item));
    const noRunPlan = !runPlans.some(item => item.active);
    return `<section class="settings-section ss-section"><div class="settings-section-head"><div><h3>${escapeHtml(this.t("settings.ss.title", "StoreSet"))}</h3><p class="settings-help">${escapeHtml(this.t("settings.ss.help", "一组 Store 的配置模板，生效后由它提供这些 Store 的配置。生效、停用和编辑在弹窗中确认后立即生效；切换只改变存储位置，数据不迁移；需要时先用“迁移数据”复制。"))}</p></div><div class="settings-row-actions"><button class="btn" data-action="storeset-migrate-open">${escapeHtml(this.t("settings.ss.migrate", "迁移数据"))}</button><button class="btn" data-action="storeset-open:create:">${escapeHtml(this.t("settings.ss.new", "新建 StoreSet"))}</button></div></div>
      <h4>${escapeHtml(this.t("settings.ss.runPlans", "context_control"))}</h4><p class="settings-help">${escapeHtml(this.t("settings.ss.runPlansHelp", "Run、步骤、产物、外部资料和评审这 5 个 Store，由其中一个 StoreSet 整体提供。"))}</p>
      ${noRunPlan ? `<p class="ss-warning" role="status">${escapeHtml(this.t("settings.ss.noRunPlan", "当前没有生效的 context_control StoreSet，新建 Run 会失败。请让其中一个生效。"))}</p>` : ""}
      <ul class="ss-list">${runPlans.map(item => this.storeSetRowHtml(item, true)).join("")}</ul>
      ${archivePlans.length ? `<h4>${escapeHtml(this.t("settings.ss.archivePlans", "上下文控制归档"))}</h4><p class="settings-help">${escapeHtml(this.t("settings.ss.archivePlansHelp", "同样的 5 个 Store，存放已归档的 Run，由其中一个StoreSet整体提供。生效后，归档会把 Run 的数据移到这里；未启用时，归档只改标记。启用前归档的 Run，用命令 memsphere archive migrate 移过来后才能查到。"))}</p><ul class="ss-list">${archivePlans.map(item => this.storeSetRowHtml(item, false, false)).join("")}</ul>` : ""}
      ${otherPlans.length ? `<h4>${escapeHtml(this.t("settings.ss.otherPlans", "业务 Store"))}</h4><ul class="ss-list">${otherPlans.map(item => this.storeSetRowHtml(item, false)).join("")}</ul>` : ""}
      ${this.#storeSetPanel ? this.storeSetDialogHtml(items) : ""}${this.#storeSetMigration ? this.storeSetMigrationHtml(items) : ""}</section>`;
  }

  /** Copying all data of one StoreSet to another with the same Stores; which one is active does not change. */
  private storeSetMigrationHtml(items: JsonObject[]): string {
    const state = this.#storeSetMigration!, disabled = state.busy ? " disabled" : "";
    const storeIds = (item?: JsonObject) => ((item?.members ?? []) as JsonObject[]).map(member => String(member.storeId)).sort().join("\n");
    const from = items.find(item => item.id === state.from), targets = items.filter(item => item !== from && storeIds(item) === storeIds(from));
    const to = targets.find(item => item.id === state.to);
    const choice = (id: string, label: string, list: JsonObject[], selected: string) => `<div class="settings-field"><label for="${id}">${escapeHtml(label)}</label><select id="${id}" class="settings-input" data-storeset-migrate${disabled}><option value="">${escapeHtml(this.t("settings.ss.migrateChoose", "请选择"))}</option>${list.map(item => `<option value="${escapeAttr(String(item.id))}"${item.id === selected ? " selected" : ""}>${escapeHtml(`${item.id}${item.active ? ` · ${this.t("settings.ss.isActive", "已生效")}` : ""}`)}</option>`).join("")}</select></div>`;
    const params = [from, to].flatMap(item => item ? [this.storeSetParamFields(item, state.fields)] : []).join("");
    const results = state.stores?.length ? `<table class="ss-members" data-storeset-migration-result><tbody>${state.stores.map(store => `<tr><td class="mono">${escapeHtml(String(store.storeId))}</td><td>${escapeHtml(this.t("settings.ss.migrateCounts", "复制 {copied}，已有相同 {existing}，冲突 {conflicts}", { copied: Number(store.copied ?? 0), existing: Number(store.existing ?? 0), conflicts: Number(store.conflicts ?? 0) }))}${(store.conflictIds as string[] | undefined)?.length ? `<br><small class="mono ss-muted">${escapeHtml((store.conflictIds as string[]).join("、"))}</small>` : ""}</td></tr>`).join("")}</tbody></table>` : "";
    return `<div class="ss-overlay"><div class="ss-dialog" role="dialog" aria-modal="true" aria-labelledby="ss-migrate-title" data-storeset-panel>
      <header><h3 id="ss-migrate-title">${escapeHtml(this.t("settings.ss.migrateTitle", "迁移 StoreSet 数据"))}</h3><button class="btn" data-action="storeset-cancel" aria-label="${escapeAttr(this.t("common.close", "关闭"))}"${disabled}>×</button></header>
      <div class="ss-dialog-body"><p class="settings-help">${escapeHtml(this.t("settings.ss.migrateHelp", "把来源的全部记录复制到目标，不改变哪个生效。来源数据会保留，目标中已有的记录不会被覆盖；中断后可以重新执行。"))}</p><p class="ss-warning">${escapeHtml(this.t("settings.ss.migrateStop", "从开始迁移到切换完成，请停止写入这两个 StoreSet；期间的写入不会同步，重新执行也不会更正。"))}</p>
        <div class="settings-grid">${choice("storeset-migrate-from", this.t("settings.ss.migrateFrom", "来源"), items, state.from)}${choice("storeset-migrate-to", this.t("settings.ss.migrateTo", "目标"), targets, state.to)}${params}</div>
        ${from && !targets.length ? `<p class="settings-help">${escapeHtml(this.t("settings.ss.migrateNoTarget", "没有包含相同 Store 的其他 StoreSet。"))}</p>` : ""}
        ${state.done ? `<p role="status">${escapeHtml(this.t("settings.ss.migrateDone", "迁移完成。让目标生效后，才会使用新的位置。"))}</p>` : ""}${results}${state.error ? `<p class="ss-error" role="alert">${escapeHtml(state.error)}</p>` : ""}</div>
      <footer><button class="btn" data-action="storeset-cancel"${disabled}>${escapeHtml(state.done ? this.t("common.close", "关闭") : this.t("common.cancel", "取消"))}</button><button class="btn primary" data-action="storeset-migrate-run"${!from || !to || state.busy || state.done ? " disabled" : ""}>${escapeHtml(state.busy ? this.t("settings.ss.migrating", "正在迁移…") : this.t("settings.ss.migrateRun", "开始迁移"))}</button></footer></div></div>`;
  }

  private readStoreSetMigration(): void {
    const state = this.#storeSetMigration!, root = this.detailRoot();
    state.fields = { ...state.fields, ...this.storeSetFieldValues() };
    const from = root.querySelector<HTMLSelectElement>("#storeset-migrate-from")?.value ?? state.from;
    state.to = from === state.from ? root.querySelector<HTMLSelectElement>("#storeset-migrate-to")?.value ?? state.to : "";
    state.from = from;
  }

  private async runStoreSetMigration(): Promise<void> {
    const state = this.#storeSetMigration!, items = (this.#storeSets?.items ?? []) as JsonObject[];
    this.readStoreSetMigration();
    // Only the inputs shown for the chosen StoreSets are sent.
    const parameters: JsonObject = {}, shown = this.storeSetFieldValues();
    for (const id of [state.from, state.to]) this.addStoreSetParameters(parameters, items.find(item => item.id === id), shown);
    Object.assign(state, { busy: true, done: false, error: undefined, stores: undefined }); this.render();
    try {
      state.stores = (await this.storeSetCall("migrate", { from: state.from, to: state.to, parameters })).stores as JsonObject[];
      state.done = true;
    } catch (error) {
      const { code, details } = error as { code?: string; details?: JsonObject };
      state.stores = details?.stores as JsonObject[] | undefined;
      state.error = `${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}${storeSetIssues(details)}`;
    } finally { state.busy = false; this.render(); }
  }

  private storeSetFieldValues(): Record<string, string> {
    return Object.fromEntries([...this.detailRoot().querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-storeset-param]")].map(input => [input.dataset.storesetParam!, input.value]));
  }

  /** Text inputs are sent exactly as typed; the credentials field (select or typed reference) is a JSON object. */
  private addStoreSetParameters(parameters: JsonObject, item: JsonObject | undefined, fields: Record<string, string>): void {
    for (const [name, value] of Object.entries(fields)) {
      if (!value.trim()) continue;
      if (this.isCredentialParam(item, name)) { try { parameters[name] = JSON.parse(value); } catch { parameters[name] = value; } }
      else parameters[name] ??= value;
    }
  }

  /** Read-only rows for Stores a StoreSet provides; they are changed through that StoreSet. */
  private providedStoresHtml(): string {
    const data = this.#storeSets;
    if (!data) return "";
    const members = new Map<string, JsonObject>();
    for (const item of (data.items ?? []) as JsonObject[]) if (item.active) for (const member of (item.members ?? []) as JsonObject[]) members.set(String(member.storeId), member);
    const provided = ((data.bindings ?? []) as JsonObject[]).filter(binding => String(binding.source).startsWith("storeSet:"));
    return provided.map(binding => {
      const id = String(binding.storeId), setId = String(binding.source).slice("storeSet:".length), member = members.get(id);
      const place = member?.location ? this.storeSetPlaceText(member.location) : "";
      const model = member?.model ? ` · ${this.t("settings.ss.modelIs", "模型 {model}", { model: String(member.model) })}` : "";
      return `<li class="ss-row ss-store" data-provided-store="${escapeAttr(id)}"><div class="ss-store-head"><div class="ss-main"><div class="ss-title"><strong class="mono">${escapeHtml(id)}</strong></div><div class="ss-summary">${escapeHtml(place + model)}<span class="ss-provides">${escapeHtml(this.t("settings.ss.providedBy", "由 StoreSet"))} <button type="button" class="btn-link" data-action="storeset-focus:${escapeAttr(encodeURIComponent(setId))}" title="${escapeAttr(this.t("settings.ss.readOnlyHint", "由 StoreSet 提供，请在 StoreSet 中修改"))}">${escapeHtml(setId)}</button> ${escapeHtml(this.t("settings.ss.providedSuffix", "提供 · 只读"))}</span></div></div><div class="settings-row-actions"></div></div></li>`;
    }).join("");
  }

  /** One sentence per kind of change, so a switch reads as "what moves where" before the per-Store detail. */
  private storeSetChangeSummary(preview: JsonObject, showDeactivated = true): string[] {
    const changes = (preview.changes ?? []) as JsonObject[];
    const moves = new Map<string, string[]>(), added: string[] = [], removed: string[] = [];
    const folder = (location: unknown) => { const text = this.storeSetPlaceText(location); return text.includes("/") ? text.slice(0, text.lastIndexOf("/") + 1) : text; };
    for (const change of changes) {
      const before = change.before as JsonObject | undefined, after = change.after as JsonObject | undefined;
      if (before && after) {
        // Whether a Store moves is decided on the full location; folders only group the lines.
        const same = String(before.location) === String(after.location);
        let from = folder(before.location), to = folder(after.location);
        if (!same && from === to) { from = this.storeSetPlaceText(before.location); to = this.storeSetPlaceText(after.location); }
        // The short text drops the TOS region; fall back to the full location so a move never reads as "same place".
        if (!same && from === to) { from = String(before.location); to = String(after.location); }
        const key = `${same ? "=" : ">"}\u0000${from}\u0000${to}`;
        moves.set(key, [...(moves.get(key) ?? []), String(change.storeId)]);
      }
      else if (after) added.push(String(change.storeId));
      else removed.push(String(change.storeId));
    }
    const lines = [...moves].map(([key, ids]) => { const [same, from, to] = key.split("\u0000"); return same === "="
      ? this.t("settings.ss.rebind", "{count} 个 Store 位置不变（{at}），改由本 StoreSet 提供", { count: ids.length, at: to })
      : this.t("settings.ss.move", "{count} 个 Store 从 {from} 改到 {to}", { count: ids.length, from, to }); });
    if (added.length) lines.push(this.t("settings.ss.add", "新增 {ids}", { ids: added.join("、") }));
    if (removed.length) lines.push(this.t("settings.ss.remove", "不再提供 {ids}（解除绑定，数据保留）", { ids: removed.join("、") }));
    const deactivated = (preview.deactivated ?? []) as string[];
    if (deactivated.length && showDeactivated) lines.push(this.t("settings.ss.deactivates", "StoreSet {ids} 将停用", { ids: deactivated.join("、") }));
    if (!lines.length) lines.push(this.t("settings.noChanges", "没有配置变化。"));
    return lines;
  }

  private storeSetWarnings(preview: JsonObject): string[] {
    const runtime = (preview.runtime ?? {}) as JsonObject, lines: string[] = [];
    const count = (key: string) => { const entry = (runtime[key] ?? {}) as JsonObject; return { ids: (entry.ids ?? []) as string[], status: String(entry.status ?? "known"), reason: entry.reason ? String(entry.reason) : "" }; };
    const runs = count("runs"), apps = count("apps"), procedures = count("procedures");
    if (runs.ids.length) lines.push(this.t("settings.ss.warnRuns", "{count} 个进行中的 Run 在切回原位置前看不到", { count: runs.ids.length }));
    if (apps.ids.length) lines.push(this.t("settings.ss.warnApps", "{count} 个 App 绑定了这些 Store，需要重新打开后才能继续写入", { count: apps.ids.length }));
    if (procedures.ids.length) lines.push(this.t("settings.ss.warnProcedures", "{count} 个流程冻结了这些 Store，将判定目标已变化", { count: procedures.ids.length }));
    // Internal reasons stay out of the dialog; only say which kind of impact could not be fully checked.
    if (runs.status !== "known") lines.push(this.t("settings.ss.partialRuns", "进行中的 Run 未能全部检查"));
    if (apps.status !== "known") lines.push(this.t("settings.ss.partialApps", "App 绑定未能全部检查"));
    if (procedures.status === "unknown") lines.push(this.t("settings.ss.partialProcedures", "冻结了这些 Store 的流程未能检查"));
    return lines;
  }

  /** "Will be stored at …" for the first member, updated while parameters are typed. */
  private storeSetWhereText(target: JsonObject | undefined, fields: Record<string, string>): string {
    const members = (target?.members ?? []) as JsonObject[];
    if (!target || !members.length) return "";
    const values: JsonObject = {};
    // Plain inputs are text as typed; credentials do not appear in the location text.
    for (const [name, raw] of Object.entries(fields)) if (raw.trim()) values[name] = raw;
    const first = this.storeSetMemberPattern(target, String(members[0].storeId), values);
    return members.length > 1
      ? this.t("settings.ss.whereMany", "将存放到 {place} 等 {count} 个 Store", { place: first, count: members.length })
      : this.t("settings.ss.whereOne", "将存放到 {place}", { place: first });
  }

  /** A parameter is a TOS credential only when the template uses it as the whole `config.credentials` value, never by its name. */
  isCredentialParam(item: JsonObject | undefined, name: string): boolean {
    const credentials = ((((item?.definition ?? {}) as JsonObject).template ?? {}) as JsonObject).config;
    const value = credentials && typeof credentials === "object" ? (credentials as JsonObject).credentials : undefined;
    return typeof value === "string" && value.trim() === `{{${name}}}`;
  }

  /** Inputs for the parameters a StoreSet still needs. */
  private storeSetParamFields(item: JsonObject, fields: Record<string, string>): string {
    const missingByMember = ((item.members ?? []) as JsonObject[]).filter(member => ((member.missing ?? []) as string[]).length);
    const usage = new Map<string, string[]>();
    for (const member of missingByMember) for (const name of (member.missing ?? []) as string[]) usage.set(name, [...(usage.get(name) ?? []), String(member.storeId)]);
    const credentialIds = this.tosCredentialIds();
    // Known template parameters get a readable label and an example; the variable name stays as a hint.
    const known: Record<string, [string, string]> = {
      region: [this.t("settings.tos.region", "地域"), "cn-beijing"], endpoint: [this.t("settings.tos.endpoint", "访问端点"), "tos-cn-beijing.volces.com"],
      bucket: [this.t("settings.tos.bucket", "存储桶"), "my-bucket"], prefix: [this.t("settings.ss.prefixLabel", "对象前缀（以 / 结尾）"), "memsphere/"],
      credentials: [this.t("settings.storeCredentials", "访问凭据"), '{"source":"env","accessKeyIdEnv":"TOS_AK","accessKeySecretEnv":"TOS_SK"}']
    };
    const memberCount = ((item.members ?? []) as JsonObject[]).length;
    return [...usage].map(([name, members]) => {
      const value = fields[name] ?? "";
      const [title, example] = known[name] ?? [name, ""];
      // Only a parameter that some members already set needs to say which members it fills.
      const scope = members.length < memberCount ? `<span class="ss-muted ss-scope">${escapeHtml(this.t("settings.ss.onlyFor", "仅用于 {ids}", { ids: members.join("、") }))}</span>` : "";
      const label = `<label for="storeset-param-${escapeAttr(name)}">${escapeHtml(title)}${scope}</label>`;
      const credential = this.isCredentialParam(item, name);
      const input = credential && credentialIds.length
        ? `<select id="storeset-param-${escapeAttr(name)}" class="settings-input" data-storeset-param="${escapeAttr(name)}"><option value="">${escapeHtml(this.t("settings.storeSetChooseCredential", "选择已保存的 TOS 凭据"))}</option>${credentialIds.map(id => { const encoded = JSON.stringify({ source: "settings", id }); return `<option value="${escapeAttr(encoded)}"${value === encoded ? " selected" : ""}>${escapeHtml(id)}</option>`; }).join("")}</select>`
        : `<input id="storeset-param-${escapeAttr(name)}" class="settings-input mono" data-storeset-param="${escapeAttr(name)}" value="${escapeAttr(value)}"${example ? ` placeholder="${escapeAttr(example)}"` : ""}>`;
      const noSaved = credential && !credentialIds.length
        ? `<span class="ss-muted ss-scope">${escapeHtml(this.t("settings.ss.noSavedCredentials", "还没有已保存的 TOS 凭据，可先在“火山云配置”中添加；也可以填环境变量引用。"))}</span>` : "";
      return `<div class="settings-field">${label}${input}${noSaved}</div>`;
    }).join("");
  }

  storeSetDialogHtml(items: JsonObject[]): string {
    const panel = this.#storeSetPanel!;
    const preview = panel.preview;
    const target = items.find(item => item.id === panel.id);
    const runPlan = Boolean(target && ((target.members ?? []) as JsonObject[]).some(member => String(member.storeId).startsWith("context_control/")));
    const titles: Record<string, string> = {
      activate: runPlan ? this.t("settings.ss.titleSwitch", "context_control 切换到 {id}", { id: panel.id }) : this.t("settings.ss.titleActivate", "生效 StoreSet {id}", { id: panel.id }),
      deactivate: this.t("settings.ss.titleDeactivate", "停用 StoreSet {id}", { id: panel.id }),
      create: this.t("settings.ss.titleCreate", "新建 StoreSet"),
      update: this.t("settings.ss.titleUpdate", "编辑 StoreSet {id}", { id: panel.id })
    };
    const needsParams = ((target?.members ?? []) as JsonObject[]).some(member => ((member.missing ?? []) as string[]).length);
    const paramFields = needsParams ? this.storeSetParamFields(target!, panel.fields ?? {}) : "";
    // Number the steps only when there is more than one (parameters, then changes).
    const step = (n: number, title: string, body: string) => `<section class="ss-step"><h4>${n ? `<span class="ss-step-n">${n}</span>` : ""}${escapeHtml(title)}</h4>${body}</section>`;
    const params = panel.kind === "activate" && needsParams
      ? step(1, this.t("settings.ss.stepParams", "填写参数"), `<div class="settings-grid">${paramFields}</div><p class="ss-where" data-storeset-where>${escapeHtml(this.storeSetWhereText(target, panel.fields ?? {}))}</p><details class="ss-advanced"${panel.params.trim() && panel.params.trim() !== "{}" ? " open" : ""}><summary>${escapeHtml(this.t("settings.storeSetAdvancedParams", "高级：其他生效参数（JSON 对象）"))}</summary><p class="settings-help">${escapeHtml(this.t("settings.storeSetParamsHelp", "值按 JSON 解析，解析不了时作为字符串；同名参数只补给缺少它的成员。"))}</p><textarea id="storeset-params" class="settings-input mono" rows="3">${escapeHtml(panel.params)}</textarea></details>`)
      : panel.kind === "activate" ? `<textarea id="storeset-params" hidden>${escapeHtml(panel.params)}</textarea>` : "";
    const replace = panel.kind === "activate" && panel.replace.length ? `<ul class="ss-replace">${panel.replace.map(id => `<li data-storeset-replace="${escapeAttr(id)}">${escapeHtml(this.t("settings.ss.willDeactivate", "当前生效的 StoreSet {id} 将同时停用", { id }))}</li>`).join("")}</ul>` : "";
    const changeDetail = preview ? `<details class="ss-details"><summary>${escapeHtml(this.t("settings.ss.changeDetail", "查看每个 Store 的变化"))}</summary><table class="ss-members"><tbody>${((preview.changes ?? []) as JsonObject[]).map(change => `<tr><td class="mono">${escapeHtml(String(change.storeId))}</td><td>${escapeHtml(change.before ? this.storeSetPlaceText((change.before as JsonObject).location) : "—")}</td><td aria-hidden="true">→</td><td>${escapeHtml(change.after ? this.storeSetPlaceText((change.after as JsonObject).location) : this.t("settings.storeSetUnbound", "解除绑定"))}</td></tr>`).join("")}</tbody></table></details>` : "";
    const warnings = preview ? this.storeSetWarnings(preview) : [];
    const changes = panel.kind === "activate" || panel.kind === "deactivate" || panel.kind === "update"
      ? step(panel.kind === "activate" && needsParams ? 2 : 0, this.t("settings.ss.stepChanges", "确认变化"), `${replace}${preview
          ? `<ul class="ss-change-summary" data-storeset-summary>${this.storeSetChangeSummary(preview, panel.kind !== "activate").map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>${warnings.length ? `<ul class="ss-warnings">${warnings.map(line => `<li>${escapeHtml(line)}</li>`).join("")}</ul>` : ""}${changeDetail}`
          : `<p class="settings-help">${escapeHtml(this.t("settings.ss.previewFirst", "先查看这次会改变什么，再确认。"))}</p>`}<div><button class="btn" data-action="storeset-preview"${panel.busy ? " disabled" : ""}>${escapeHtml(preview ? this.t("settings.ss.previewAgain", "重新查看变化") : this.t("settings.ss.preview", "查看变化"))}</button></div>`)
      : "";
    const editor = panel.kind === "create" || panel.kind === "update"
      ? `<div class="ss-editor"><div class="ss-editor-input">${panel.kind === "create" ? `<div class="settings-field"><label for="storeset-id">${escapeHtml(this.t("settings.ss.id", "StoreSet 名称"))}</label><input id="storeset-id" class="settings-input mono" value="${escapeAttr(panel.id)}"></div>` : ""}<div class="settings-field"><label for="storeset-definition">${escapeHtml(this.t("settings.storeSetDefinition", "定义（JSON：template、vars、members）"))}</label><textarea id="storeset-definition" class="settings-input mono" rows="16">${escapeHtml(panel.definition)}</textarea></div></div><div class="ss-editor-output"><h4>${escapeHtml(this.t("settings.storeSetRendered", "渲染结果"))}</h4><div data-storeset-render aria-live="polite">${panel.rendered ?? ""}</div></div></div>`
      : "";
    const editsActive = panel.kind === "update" && items.some(item => item.id === panel.id && item.active);
    const needsConfirm = panel.kind === "activate" || panel.kind === "deactivate" || editsActive;
    const confirmLabel = panel.kind === "activate" ? (runPlan ? this.t("settings.ss.confirmSwitch", "确认切换") : this.t("settings.ss.confirmActivate", "确认生效"))
      : panel.kind === "deactivate" ? this.t("settings.ss.confirmDeactivate", "确认停用") : this.t("common.save", "保存");
    return `<div class="ss-overlay"><div class="ss-dialog${editor ? " wide" : ""}" role="dialog" aria-modal="true" aria-labelledby="ss-dialog-title" data-storeset-panel>
      <header><h3 id="ss-dialog-title">${escapeHtml(titles[panel.kind])}</h3><button class="btn" data-action="storeset-cancel" aria-label="${escapeAttr(this.t("common.close", "关闭"))}">×</button></header>
      <div class="ss-dialog-body">${editor}${params}${panel.kind === "update" && !editsActive ? "" : changes}${panel.error ? `<p class="ss-error" role="alert">${escapeHtml(panel.error)}</p>` : ""}</div>
      <footer><button class="btn" data-action="storeset-cancel">${escapeHtml(this.t("common.cancel", "取消"))}</button><button class="btn primary" data-action="storeset-confirm"${needsConfirm && !preview ? " disabled" : ""}${panel.busy ? " disabled" : ""}>${escapeHtml(confirmLabel)}</button></footer></div></div>`;
  }

  /** Render the definition being edited without saving it; only the result area is replaced so typing is not interrupted. */
  scheduleStoreSetRender(definition: string): void {
    const panel = this.#storeSetPanel;
    if (!panel) return;
    panel.definition = definition;
    if (panel.rendered === undefined) panel.rendered = "";
    clearTimeout(this.#storeSetRenderTimer);
    this.#storeSetRenderTimer = setTimeout(() => void this.renderStoreSetDraft(definition), 300);
  }

  async renderStoreSetDraft(definition: string): Promise<void> {
    const seq = ++this.#storeSetRenderSeq;
    let html: string;
    try {
      const response = await this.settingsFetch("/api/settings/project/store-sets/render", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ definition: JSON.parse(definition) }) });
      const body = await response.json();
      if (!response.ok) throw new Error(`${body.code ? `${body.code}: ` : ""}${body.error ?? response.status}${storeSetIssues(body.details)}`);
      if (body.invalid) throw new Error(`${body.invalid.code}: ${body.invalid.error}${storeSetIssues(body.invalid.details)}`);
      const members = (body.members ?? []) as JsonObject[];
      html = members.length ? `<ul class="ss-rendered">${members.map(member => `<li data-storeset-rendered="${escapeAttr(String(member.storeId))}"><span class="mono">${escapeHtml(String(member.storeId))}</span> → ${member.location ? `<span>${escapeHtml(this.storeSetPlaceText(member.location))}</span><br><small class="mono ss-muted">${escapeHtml(`${member.factory} · ${member.kind} · ${member.model}`)}</small><br><code class="mono ss-config">${escapeHtml(JSON.stringify(member.config))}</code>` : escapeHtml(member.error ? String(member.error) : this.t("settings.storeSetNeedsParams", "需要生效参数：{names}", { names: ((member.missing ?? []) as string[]).join(", ") }))}</li>`).join("")}</ul>` : `<p class="settings-help">${escapeHtml(this.t("settings.storeSetNoMembers", "没有成员。"))}</p>`;
    } catch (error) {
      html = `<p class="settings-help" role="alert">${escapeHtml(error instanceof Error ? error.message : String(error))}</p>`;
    }
    if (seq !== this.#storeSetRenderSeq || !this.#storeSetPanel) return;
    this.#storeSetPanel.rendered = html;
    const target = this.detailRoot().querySelector<HTMLElement>("[data-storeset-render]");
    if (target) target.innerHTML = html;
  }

  async loadStoreSets(): Promise<void> {
    try {
      const response = await this.settingsFetch("/api/settings/project/store-sets");
      const body = await response.json();
      if (!response.ok) throw new Error(String(body.error ?? body.code ?? response.status));
      this.#storeSets = body;
    } catch (error) {
      this.#storeSets = { items: [], bindings: [] };
      this.state.errors = [{ path: "storeSets", message: String(error instanceof Error ? error.message : error) }];
    } finally { this.#storeSetsLoading = false; this.render(); }
  }

  storeSetRequest(): JsonObject {
    const panel = this.#storeSetPanel!;
    const root = this.detailRoot();
    if (panel.kind === "activate") {
      panel.params = root.querySelector<HTMLTextAreaElement>("#storeset-params")?.value ?? panel.params;
      panel.fields = this.storeSetFieldValues();
      // Other typed values go in the advanced JSON.
      const parameters: JsonObject = panel.params.trim() ? JSON.parse(panel.params) : {};
      const typed: JsonObject = {};
      this.addStoreSetParameters(typed, ((this.#storeSets?.items ?? []) as JsonObject[]).find(item => item.id === panel.id), panel.fields);
      Object.assign(parameters, typed);
      return { kind: "activate", storeSetId: panel.id, parameters, replace: panel.replace };
    }
    if (panel.kind === "create" || panel.kind === "update") {
      panel.definition = root.querySelector<HTMLTextAreaElement>("#storeset-definition")?.value ?? panel.definition;
      if (panel.kind === "create") panel.id = root.querySelector<HTMLInputElement>("#storeset-id")?.value.trim() ?? panel.id;
      return { kind: panel.kind, storeSetId: panel.id, definition: JSON.parse(panel.definition) };
    }
    return { kind: "deactivate", storeSetId: panel.id };
  }

  async storeSetCall(path: "preview" | "execute" | "migrate", body: JsonObject): Promise<JsonObject> {
    const response = await this.settingsFetch(`/api/settings/project/store-sets/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(String(result.error ?? result.code)), { code: result.code, details: result.details });
    return result;
  }

  async storeSetAction(name: string): Promise<void> {
    const panel = this.#storeSetPanel;
    if (name.startsWith("storeset-open:copy:")) {
      // Copying is how a builtin is customized and how a removed plan is brought back.
      const id = decodeURIComponent(name.slice("storeset-open:copy:".length));
      const item = ((this.#storeSets?.items ?? []) as JsonObject[]).find(entry => entry.id === id);
      const taken = new Set(((this.#storeSets?.items ?? []) as JsonObject[]).map(entry => String(entry.id)));
      let copyId = `${id}-copy`; for (let n = 2; taken.has(copyId); n++) copyId = `${id}-copy-${n}`;
      this.#storeSetPanel = { id: copyId, kind: "create", params: "{}", replace: [], definition: JSON.stringify(item?.definition ?? {}, null, 2) };
      this.render();
      return;
    }
    if (name.startsWith("storeset-open:")) {
      const [, kind, encoded] = name.split(":");
      const id = decodeURIComponent(encoded ?? "");
      const item = ((this.#storeSets?.items ?? []) as JsonObject[]).find(entry => entry.id === id);
      const conflicts = ((this.#storeSets?.items ?? []) as JsonObject[]).filter(entry => entry.active && entry.id !== id && ((entry.members ?? []) as JsonObject[]).some(m => ((item?.members ?? []) as JsonObject[]).some(n => n.storeId === m.storeId))).map(entry => String(entry.id));
      this.#storeSetPanel = { id, kind: kind as "activate", params: item?.active ? JSON.stringify(item.parameters ?? {}, null, 2) : "{}", replace: conflicts,
        definition: item ? JSON.stringify(item.definition, null, 2) : JSON.stringify({ template: { factory: "memsphere/filesystem-json", model: "", config: { directory: "data/{{name}}" } }, members: {} }, null, 2) };
      this.render();
      // Nothing to fill in: show what the switch changes right away.
      const needsParams = ((item?.members ?? []) as JsonObject[]).some(member => ((member.missing ?? []) as string[]).length);
      if (kind === "deactivate" || (kind === "activate" && !needsParams)) await this.storeSetAction("storeset-preview");
      return;
    }
    if (name === "storeset-cancel") { if (this.#storeSetMigration?.busy) return; this.#storeSetPanel = null; this.#storeSetMigration = null; this.render(); return; }
    if (name === "storeset-migrate-open") { this.#storeSetMigration = { from: "", to: "", fields: {} }; this.render(); return; }
    if (name === "storeset-migrate-run") { await this.runStoreSetMigration(); return; }
    if (name.startsWith("storeset-focus:")) {
      const card = this.detailRoot().querySelector<HTMLElement>(`[data-store-set="${CSS.escape(decodeURIComponent(name.slice("storeset-focus:".length)))}"]`);
      card?.querySelector<HTMLDetailsElement>("details")?.setAttribute("open", "");
      card?.scrollIntoView({ block: "center" }); card?.querySelector<HTMLElement>("summary")?.focus();
      return;
    }
    if (name.startsWith("storeset-remove:")) {
      const id = decodeURIComponent(name.slice("storeset-remove:".length));
      if (!window.confirm(this.t("settings.storeSetRemoveConfirm", "删除 StoreSet {id}？只删除定义，不删除任何数据。", { id }))) return;
      await this.storeSetCall("execute", { request: { kind: "remove", storeSetId: id } });
      this.#storeSets = null; this.render();
      return;
    }
    if (!panel) return;
    // Read the form before re-rendering: rendering rebuilds the inputs from the panel state.
    let request: JsonObject;
    try { request = this.storeSetRequest(); }
    catch (error) { panel.error = error instanceof Error ? error.message : String(error); this.render(); return; }
    panel.busy = true; panel.error = undefined; this.render();
    try {
      if (name === "storeset-preview") panel.preview = await this.storeSetCall("preview", { request });
      else if (name === "storeset-confirm") {
        const confirm = panel.preview?.digest as string | undefined;
        const result = await this.storeSetCall("execute", { request, ...(confirm ? { confirm } : {}) });
        this.#storeSetPanel = null; this.#storeSets = null;
        // The write went through but could not be read back: say so, so the user checks the list instead of retrying blindly.
        this.state.notice = result?.durability === "unconfirmed"
          ? this.t("settings.storeSetUnconfirmed", "存储集已写入，但未能读回确认；请刷新本页核对当前生效情况，不要重复提交。")
          : this.t("settings.storeSetDone", "StoreSet 已更新。");
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "CONFIRMATION_STALE" && (error as { details?: JsonObject }).details?.preview) {
        panel.preview = (error as { details: JsonObject }).details.preview as JsonObject;
        panel.error = this.t("settings.storeSetStale", "配置已变化，已刷新预览，请重新确认。");
      } else panel.error = `${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}${storeSetIssues((error as { details?: unknown }).details)}`;
    } finally { if (this.#storeSetPanel) this.#storeSetPanel.busy = false; this.render(); }
  }

  tosDraftReference(): JsonObject {
    const draft = this.#tosDraft;
    return draft.source === "settings" ? { source: "settings", id: draft.credentialId } : { source: "env", accessKeyIdEnv: draft.accessKeyIdEnv, accessKeySecretEnv: draft.accessKeySecretEnv, ...(draft.stsTokenEnv ? { stsTokenEnv: draft.stsTokenEnv } : {}) };
  }

  tosCredentialsHtml(scope: ScopeState): string {
    const ids = this.tosCredentialIds(), editing = this.#tosCredentialEditing;
    const form = editing === undefined ? "" : `<section class="settings-credential-editor"><h3>${escapeHtml(editing === null ? this.t("settings.newTosCredential", "新增 TOS 凭据") : this.t("settings.editTosCredential", "编辑 TOS 凭据"))}</h3>
      <div class="settings-grid">${["id", "accessKeyId", "accessKeySecret", "stsToken"].map(key => inputField(`tosCredential.${key}`, this.t(`settings.tosCredential.${key}`, key), this.#tosCredential[key], { type: key === "id" ? "text" : "password", disabled: this.#tosCredentialSaving || key === "id" && editing !== null })).join("")}</div>
      <p class="settings-help">${escapeHtml(editing === null ? this.t("settings.newCredentialHelp", "使用不同名称保存多组凭据。AK/SK 必填，临时凭据另填 STS Token。") : this.t("settings.editCredentialHelp", "凭据名称不变；密钥留空保留原值，填写新值则替换。已保存的密钥不会回显。"))}</p>
      <p class="settings-help">${escapeHtml(this.t("settings.credentialStorageHelp", "凭据在本机加密保存，可供不同项目引用。加密密钥也在本机设置中。"))}</p>
      <div class="settings-actions"><button class="btn" data-action="cancel-tos-credential"${this.#tosCredentialSaving ? " disabled" : ""}>${escapeHtml(this.t("common.cancel", "取消"))}</button><button class="btn primary" data-action="save-tos-credential"${this.#tosCredentialSaving ? " disabled" : ""}>${escapeHtml(this.t("settings.saveTosCredential", "保存凭据"))}</button></div></section>`;
    const list = ids.length ? `<div class="settings-credential-list">${ids.map(id => `<div class="settings-credential-item" data-credential="${escapeAttr(id)}"><div class="settings-credential-row"><div class="settings-credential-heading"><strong>${escapeHtml(id)}</strong><span class="settings-help">${escapeHtml(this.t("settings.credentialStored", "已保存，可供 Store 引用"))}</span></div><div class="settings-row-actions"><button class="btn" data-edit-tos-credential="${escapeAttr(id)}"${this.#tosCredentialSaving ? " disabled" : ""} aria-label="${escapeAttr(this.t("settings.editNamedCredential", "编辑 {id}", {id}))}">${escapeHtml(this.t("common.edit", "编辑"))}</button><button class="btn" data-action="delete-tos-credential:${escapeAttr(encodeURIComponent(id))}"${this.#tosCredentialSaving ? " disabled" : ""} aria-label="${escapeAttr(this.t("settings.deleteNamedCredential", "删除凭据 {id}", {id}))}">${escapeHtml(this.t("common.delete", "删除"))}</button></div></div>${editing === id ? form : ""}</div>`).join("")}</div>` : `<div class="empty">${escapeHtml(this.t("settings.tosNoCredentials", "尚未保存凭据"))}</div>`;
    return `<section class="settings-section"><div class="settings-section-head"><div><h3>${escapeHtml(this.t("settings.tosCredentials", "TOS 凭据"))}</h3><p class="settings-help">${escapeHtml(this.t("settings.credentialListHelp", "按名称管理多组凭据，Store 通过名称选择使用。"))}</p></div><button class="btn primary" data-action="new-tos-credential"${this.#tosCredentialSaving ? " disabled" : ""}>${escapeHtml(this.t("settings.newCredential", "新增凭据"))}</button></div>${editing === null ? form : ""}${list}${this.errorsHtml(scope)}</section>`;
  }

  private editTosCredential(id: string | null): void {
    this.#tosCredentialEditing = id;
    this.#tosCredential = { id: id ?? "", accessKeyId: "", accessKeySecret: "", stsToken: "" };
    this.#scopes.global.errors = []; this.#scopes.global.notice = ""; this.render();
    this.detailRoot().querySelector<HTMLInputElement>(`[data-field="tosCredential.${id === null ? "id" : "accessKeyId"}"]`)?.focus();
  }

  async saveTosCredential(): Promise<void> {
    if (this.#tosCredentialSaving || this.#tosCredentialEditing === undefined) return;
    const scope = this.#scopes.global;
    if (JSON.stringify(scope.draft) !== JSON.stringify(scope.data?.config)) throw new Error(this.t("settings.saveBeforeCredential", "请先保存或取消 Home 配置修改，再保存凭据。"));
    const { accessKeyId, accessKeySecret, stsToken } = this.#tosCredential;
    const id = this.#tosCredentialEditing ?? this.#tosCredential.id;
    if (this.#tosCredentialEditing === null && this.tosCredentialIds().includes(id)) throw new Error(this.t("settings.credentialNameExists", "凭据名称已存在，请使用列表中的编辑操作。"));
    this.#tosCredentialSaving = true; this.render();
    try {
      const response = await this.settingsFetch("/api/settings/global/tos-credentials", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, expectedRevision: scope.data!.diskRevision, credentials: { accessKeyId, accessKeySecret, ...(stsToken ? { stsToken } : {}) } }) });
      if (!response.ok) { const payload = await response.json() as JsonObject; throw new Error(payload.error ?? this.t("settings.saveFailed", "保存失败")); }
      this.#tosCredential = { id: "", accessKeyId: "", accessKeySecret: "", stsToken: "" }; this.#tosCredentialEditing = undefined;
      await this.load("global"); scope.notice = this.t("settings.tosCredentialSaved", "凭据已保存。");
    } finally { this.#tosCredentialSaving = false; this.render(); if (this.#tosCredentialEditing === undefined) this.detailRoot().querySelector<HTMLElement>('[data-action="new-tos-credential"]')?.focus(); }
  }

  async deleteTosCredential(id: string): Promise<void> {
    if (this.#tosCredentialSaving) return;
    const scope = this.#scopes.global;
    if (JSON.stringify(scope.draft) !== JSON.stringify(scope.data?.config)) throw new Error(this.t("settings.saveBeforeCredential", "请先保存或取消 Home 配置修改，再保存凭据。"));
    if (!window.confirm(this.t("settings.deleteCredentialConfirm", "删除凭据“{id}”？引用它的 Store 需更换凭据才能继续访问 TOS。此操作不会删除 Store 或云端数据。", {id}))) return;
    this.#tosCredentialSaving = true; this.render();
    try {
      const response = await this.settingsFetch("/api/settings/global/tos-credentials", {method:"DELETE", headers:{"content-type":"application/json"}, body:JSON.stringify({id,expectedRevision:scope.data!.diskRevision})});
      const result = await response.json(); if (!response.ok) throw new Error(result.error ?? response.statusText);
      if (this.#tosCredentialEditing === id) { this.#tosCredentialEditing = undefined; this.#tosCredential = {id:"",accessKeyId:"",accessKeySecret:"",stsToken:""}; }
      await this.load("global"); scope.notice = this.t("settings.tosCredentialDeleted", "凭据已删除。");
    } finally { this.#tosCredentialSaving = false; this.render(); }
  }

  tokenHtml(): string {
    return `<section class="settings-section settings-token"><h3>${escapeHtml(this.t("settings.validatePermission", "验证配置操作权限"))}</h3>
      <div class="settings-field"><label for="settings-token">${escapeHtml(this.t("settings.token", "操作令牌"))}</label>
      <input id="settings-token" class="settings-input" type="password" value="${escapeAttr(this.#token)}"${this.#tokenError ? ' aria-invalid="true" aria-describedby="settings-token-error"' : ""}>
      ${this.#tokenError ? `<div id="settings-token-error" class="settings-error" role="alert">${escapeHtml(this.#tokenError)}</div>` : ""}
      <div class="settings-help">${escapeHtml(this.t("settings.tokenHelpPrefix", "不知道令牌？请在启动界面的工作区执行："))}<code>memsphere view status</code>${escapeHtml(this.t("settings.tokenHelpSuffix", "。"))}</div></div>
      <button class="btn primary" data-action="token">${escapeHtml(this.t("settings.enter", "进入配置中心"))}</button></section>`;
  }

  statusHtml(scope: ScopeState, scopeName: ScopeName = this.#scope): string {
    const dirty = JSON.stringify(scope.draft) !== JSON.stringify(scope.data?.config);
    const id = this.#module === "appearance" ? `settings-status-${scopeName}` : "settings-status";
    return `<div id="${id}" data-settings-status="${scopeName}" class="settings-status">
      ${pill(dirty
        ? this.t("settings.unsaved", "有未保存修改")
        : this.t(scope.data?.restartRequired || scope.data?.restartPending ? "settings.restartPending" : "settings.saved", scope.data?.restartRequired || scope.data?.restartPending ? "已保存，重启后生效" : "已保存"), dirty || scope.data?.restartRequired || scope.data?.restartPending ? "warn" : "done")}
      ${scope.errors.length ? pill(this.t("settings.errorCount", `有 ${scope.errors.length} 项需要修改`, { count: scope.errors.length }), "warn") : ""}
    </div>`;
  }

  overviewHtml(scope: ScopeState): string {
    const data = scope.data!;
    const rows = this.#scope === "global" ? [
      [this.t("settings.scope", "范围"), "Memsphere Home"],
      [this.t("settings.scope.global", "全局配置"), data.configPath],
      [this.t("settings.registeredProjects", "已注册项目"), String(this.#projects.length)],
      [this.t("settings.providerCount", "ACP 提供方"), String(data.acpProviderCatalog?.length ?? 0)]
    ] : [
      [this.t("navigation.project", "项目"), data.projectName ?? "-"],
      [this.t("settings.scope.project", "项目配置"), data.configPath],
      [this.t("settings.storeType", "存储类型"), data.store?.type ?? "-"],
      [this.t("settings.store", "存储"), JSON.stringify(data.store ?? {})]
    ];
    const paths = this.#scope === "project" ? `<h4>${escapeHtml(this.t("settings.storageLocation", "存储位置"))}</h4><div class="settings-grid">${[
      ["memoryRoot", this.t("settings.memoryRoot", "Memory 根目录")], ["runsRoot", this.t("settings.runsRoot", "Run 根目录")], ["archiveRoot", this.t("settings.archiveRoot", "归档根目录")]
    ].map(([key, label]) => readOnly(label, data.resolvedPaths?.[key] ?? "-")).join("")}</div>` : "";
    return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.overview", "概览"))}</h3><div class="settings-grid">${rows.map(([label, value]) => readOnly(label, value)).join("")}</div>${paths}</section>`;
  }

  generalHtml(scope: ScopeState): string {
    return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.general", "常规"))}</h3><div class="settings-grid">
      ${selectField("language", this.t("settings.workingLanguage", "工作语言"), scope.draft?.language ?? "zh-CN", [["zh-CN", "中文"], ["en", "English"]])}
    </div><div class="settings-token-management"><div class="settings-section-head"><div><h4>${escapeHtml(this.t("settings.operatorTokenTitle", "操作令牌"))}</h4><p class="settings-section-subtitle">${escapeHtml(scope.data?.operatorTokenConfigured
      ? this.t("settings.operatorTokenConfigured", "已设置固定令牌；Memsphere 重启后继续使用它。")
      : this.t("settings.operatorTokenRandom", "未设置固定令牌；每次启动会生成新的随机令牌。"))}</p></div>${pill(scope.data?.operatorTokenConfigured
      ? this.t("settings.configured", "已设置")
      : this.t("settings.randomEachStart", "每次随机"), scope.data?.operatorTokenConfigured ? "done" : "")}</div>
      <div class="settings-token-editor"><div class="settings-field"><label for="settings-operator-token">${escapeHtml(this.t("settings.newOperatorToken", "新操作令牌"))}</label><input id="settings-operator-token" class="settings-input" data-operator-token type="password" autocomplete="new-password" value="${escapeAttr(this.#operatorTokenDraft)}" placeholder="${escapeAttr(this.t("settings.operatorTokenPlaceholder", "输入任意令牌"))}"${this.#operatorTokenError ? ' aria-invalid="true" aria-describedby="settings-operator-token-error"' : ""}></div>
      <div class="settings-token-buttons"><button class="btn primary" data-action="save-operator-token">${escapeHtml(this.t("settings.saveOperatorToken", "设置固定令牌"))}</button>${scope.data?.operatorTokenConfigured ? `<button class="btn" data-action="clear-operator-token">${escapeHtml(this.t("settings.clearOperatorToken", "恢复每次随机"))}</button>` : ""}</div></div>
      ${this.#operatorTokenError ? `<div id="settings-operator-token-error" class="settings-error" role="alert">${escapeHtml(this.#operatorTokenError)}</div>` : ""}
      <p class="settings-help">${escapeHtml(this.t("settings.operatorTokenHelp", "令牌不会在页面中回显。修改后请重启 View；当前会话仍使用旧令牌。"))}</p></div>${this.errorsHtml(scope)}</section>`;
  }

  viewHtml(scope: ScopeState): string {
    const explicit = Boolean(scope.draft?.view);
    const view = scope.draft?.view ?? scope.data?.defaults?.view ?? { host: "127.0.0.1", port: 3000 };
    return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.viewService", "界面服务"))}</h3><div class="settings-grid">
      ${inputField("view.host", this.t("settings.host", "主机"), view.host ?? "", { disabled: !explicit })}
      ${inputField("view.port", this.t("settings.port", "端口"), String(view.port ?? ""), { type: "number", disabled: !explicit, min: "0", max: "65535" })}
      </div><label class="settings-check settings-default-toggle"><input data-field="view.default" type="checkbox"${explicit ? "" : " checked"}><span>${escapeHtml(this.t("settings.useDefaultView", "使用默认界面配置"))}</span></label>
      <p class="settings-help">${escapeHtml(this.t("settings.viewRestartHelp", "保存后执行 memsphere view restart，使主机与端口配置生效。"))}</p>${this.errorsHtml(scope)}</section>`;
  }

  appearanceHtml(): string {
    const global = this.#scopes.global;
    const notices = [...new Set([global.notice].filter(Boolean))];
    return `<div class="settings-layout settings-appearance">
      ${this.appearanceStatusHtml()}${notices.map(notice => `<div class="settings-notice" role="status">${escapeHtml(notice)}</div>`).join("")}${this.packagesHtml(global)}${this.compositionHtml(global)}
      <div class="settings-actions"><button class="btn" data-action="reload-appearance">${escapeHtml(this.t("settings.reload", "重新读取"))}</button><button class="btn primary" data-action="save-appearance">${escapeHtml(this.t("common.save", "保存"))}</button></div>
    </div>`;
  }

  appearanceStatusHtml(): string {
    const scopes = [this.#scopes.global];
    const dirty = scopes.some(scope => JSON.stringify(scope.draft) !== JSON.stringify(scope.data?.config));
    const restart = scopes.some(scope => scope.data?.restartRequired || scope.data?.restartPending);
    const errors = scopes.reduce((count, scope) => count + scope.errors.length, 0);
    return `<div id="settings-status-appearance" class="settings-status">${pill(dirty ? this.t("settings.unsaved", "有未保存修改") : restart ? this.t("settings.restartPending", "已保存，重启后生效") : this.t("settings.saved", "已保存"), dirty || restart ? "warn" : "done")}${errors ? pill(this.t("settings.errorCount", `有 ${errors} 项需要修改`, { count: errors }), "warn") : ""}</div>`;
  }

  confirmationPanelHtml(scopeName: ScopeName, scope: ScopeState): string {
    const confirmation = scope.confirmation!;
    const changes = confirmation.changes ?? [];
    return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.confirmChanges", "确认配置变更"))}</h3><ul class="settings-change-list">${changes.length ? changes.map((change: JsonObject) => `<li>${escapeHtml(`${change.path} · ${change.kind} · ${compact(change.before)} → ${compact(change.after)}`)}</li>`).join("") : `<li>${escapeHtml(this.t("settings.noChanges", "没有配置变化。"))}</li>`}</ul><div class="settings-actions"><button class="btn" data-action="back-${scopeName}">${escapeHtml(this.t("settings.backToEdit", "返回编辑"))}</button><button class="btn primary" data-action="save-${scopeName}"${changes.length ? "" : " disabled"}>${escapeHtml(this.t("settings.confirmSave", "确认保存"))}</button></div></section>`;
  }

  packagesHtml(scope: ScopeState): string {
    const records = scope.draft?.view_packages?.installed ?? [];
    const resolved = new Map((this.#viewPackages.installed ?? []).map((item: JsonObject) => [item.path, item]));
    const diagnostics = this.#viewPackages.diagnostics ?? [];
    const themeOptions: Array<[string, string]> = [["", "系统默认主题"], ...(this.#viewPackages.installed ?? []).flatMap((item: JsonObject) => (item.themes ?? []).map((theme: JsonObject) => [`${item.id}:${theme.id}`, `${item.id} · ${theme.id}`] as [string, string]))];
    const cards = records.map((record: JsonObject, index: number) => {
      const item = resolved.get(record.path) as JsonObject | undefined;
      const diagnostic = diagnostics.find((entry: JsonObject) => entry.path === record.path);
      const content = item ? [`${(item.themes ?? []).length} 个主题`, `${(item.contributions ?? []).length} 个界面扩展`, `${(item.styles ?? []).length} 个样式`].join(" · ") : "保存并重启后读取扩展包内容";
      const packageStatus = diagnostic?.message ? pill("读取失败", "warn") : item ? pill("已安装", "done") : pill("待保存并重启", "warn");
      return `<article class="settings-provider settings-view-package"><div class="settings-section-head"><div><div class="settings-package-title"><strong>${escapeHtml(item ? `${item.id}@${item.version}` : record.path)}</strong>${packageStatus}</div><p class="settings-package-path"><span>本地路径</span><code class="mono">${escapeHtml(record.path)}</code></p></div><button class="btn danger" data-remove-view-package="${index}">卸载</button></div>
        <div class="settings-package-summary"><span>${escapeHtml(content)}</span>${item ? `<button class="btn" data-apply-view-package="${escapeAttr(`${item.id}@${item.version}`)}">一键应用全部</button>` : ""}</div>
        ${diagnostic?.message ? `<div class="settings-error">${escapeHtml(diagnostic.message)}</div>` : ""}</article>`;
    }).join("");
    return `<section class="settings-section"><div class="settings-section-head"><div><h3>安装新扩展包</h3><p class="settings-section-subtitle">选择包含 module.json 的本地扩展包文件夹。</p></div></div>
      <div class="settings-token-editor"><div class="settings-field"><label for="settings-package-path">扩展包文件夹</label><input id="settings-package-path" class="settings-input mono" value="${escapeAttr(this.#packagePathDraft)}" placeholder="/absolute/path/to/package"></div><button class="btn" data-action="add-view-package">安装</button></div>${this.errorsHtml(scope)}</section>
      <section class="settings-section"><div class="settings-section-head"><div><h3>已安装扩展包（${records.length}）</h3><p class="settings-section-subtitle">查看包内内容或卸载扩展包。</p></div></div>
      <div class="settings-providers settings-installed-packages">${cards || empty("尚未安装界面扩展包。")}</div></section>
      <section class="settings-section"><div class="settings-section-head"><div><h3>主题配置</h3><p class="settings-section-subtitle">选择主题和明暗模式。</p></div></div><div class="settings-grid">${selectField("view_theme.mode", "明暗模式", scope.draft?.view_theme?.mode ?? "system", [["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]])}${selectField("view_theme.selected_source", "主题", scope.draft?.view_theme?.selected_source ?? "", themeOptions)}</div></section>`;
  }

  compositionHtml(scope: ScopeState): string {
    const view = scope.draft?.view_composition ?? { packages: [] };
    const selected = view.packages ?? [];
    const installed = this.#viewPackages.installed ?? [];
    const slotDefinitions: JsonObject[] = this.#viewPackages.configurableSlots ?? [];
    const slotFields = slotDefinitions.map(slot => {
      const cell = String(slot.id);
      const [label, help] = cell === "org.memsphere.models.page.presentation@1:page"
        ? [this.t("settings.slotModelsPage", "模型模块 / 整体页面"), this.t("settings.slotModelsPageHelp", "模型详情页的整体展示")]
        : cell === "org.memsphere.models.definition.renderer@1:definition"
          ? [this.t("settings.slotModelDefinition", "模型模块 / 定义正文"), this.t("settings.slotModelDefinitionHelp", "模型结构或原始定义的内容区域")]
          : viewSlotLabel(cell);
      const candidates: Array<{ identity: string; label: string; packageIdentity: string }> = [];
      for (const item of installed) {
        const record = selected.find((entry: JsonObject) => entry.id === item.id && entry.version === item.version);
        const instanceId = record?.instance_id ?? item.id;
        if (cell === "styles.global@1") {
          for (const style of item.styles ?? []) if (style.scope === "global") candidates.push({ identity: `${item.id}:${instanceId}:${style.id}`, label: `${item.id} · ${style.id}`, packageIdentity: `${item.id}@${item.version}` });
        } else {
          for (const contribution of item.contributions ?? []) if (contribution.slotId === cell) candidates.push({ identity: `${item.id}:${instanceId}:${contribution.id}`, label: `${item.id} · ${contribution.id}`, packageIdentity: `${item.id}@${item.version}` });
        }
      }
      const legacy = selected.filter((entry: JsonObject) => entry.enabled !== false).flatMap((record: JsonObject) => {
        const item = installed.find((entry: JsonObject) => entry.id === record.id && entry.version === record.version);
        return (item?.contributions ?? []).filter((entry: JsonObject) => entry.slotId === cell).sort((left: JsonObject, right: JsonObject) => left.priority - right.priority).map((entry: JsonObject) => `${item.id}:${record.instance_id ?? item.id}:${entry.id}`);
      })[0] ?? "";
      if (slot.kind === "list") {
        const configured = view.slots?.[cell];
        const defaults = cell === "styles.global@1" && view.styles
          ? candidates.filter(candidate => view.styles[candidate.identity]).map(candidate => candidate.identity)
          : candidates.filter(candidate => selected.some((record: JsonObject) => record.enabled !== false && candidate.identity.startsWith(`${record.id}:${record.instance_id ?? record.id}:`))).map(candidate => candidate.identity);
        const active = new Set(Array.isArray(configured) ? configured : configured ? [configured] : configured === undefined ? defaults : []);
        return `<tr><td><strong>${escapeHtml(label)}</strong><small>${escapeHtml(help)}</small></td><td>可多选</td><td>${multiSelectField(cell, `选择${label}使用的内容`, candidates, active)}</td></tr>`;
      }
      if (!candidates.length) {
        return `<tr><td><strong>${escapeHtml(label)}</strong><small>${escapeHtml(help)}</small></td><td>单选</td><td>${emptyExtensionSelection()}</td></tr>`;
      }
      const options: Array<[string, string]> = [["", "使用系统默认"], ...candidates.map(candidate => [candidate.identity, candidate.label] as [string, string])];
      const configured = view.slots?.[cell];
      const current = Object.prototype.hasOwnProperty.call(view.slots ?? {}, cell) ? (typeof configured === "string" ? configured : "") : legacy;
      return `<tr><td><strong>${escapeHtml(label)}</strong><small>${escapeHtml(help)}</small></td><td>单选</td><td>${selectField(`view_composition.slot.${cell}`, `选择${label}使用的内容`, current, options)}</td></tr>`;
    }).join("");
    return `<section class="settings-section"><div class="settings-section-head"><div><h3>界面配置</h3><p class="settings-section-subtitle">为每个界面位置选择系统默认内容，或选用任意已安装扩展包提供的页面、组件和样式。</p></div></div><div class="settings-table-wrap"><table class="settings-config-table"><thead><tr><th>界面位置</th><th>类型</th><th>使用内容</th></tr></thead><tbody>${slotFields}</tbody></table></div>${this.errorsHtml(scope)}</section>`;
  }

  modelsHtml(scope: ScopeState): string {
    const registration = scope.draft!.modelRegistration ?? { storeId: "memsphere/model-registrations", stores: { "memsphere/model-registrations": { factory: "memsphere/filesystem-json", directory: "models/registrations" } } };
    const store = registration.stores[registration.storeId];
    return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.models", "模型存储"))}</h3>
      ${inputField("modelsDirectory", this.t("settings.modelsDirectory", "模型目录"), scope.draft!.modelsDirectory ?? "models/json-schema/draft-07")}
      <p class="settings-help">${escapeHtml(this.t("settings.modelsHelp", "相对路径以登记的 Project 根目录为基准，也可填写绝对路径。更改目录只切换位置，不搬运原文件。"))}</p>
      <dl class="settings-model-info"><dt>${escapeHtml(this.t("settings.projectRoot", "Project 根目录"))}</dt><dd class="mono">${escapeHtml(scope.data!.scopeRoot ?? "")}</dd>
      <dt>${escapeHtml(this.t("settings.modelsResolved", "当前生效目录"))}</dt><dd class="mono">${escapeHtml(scope.data!.resolvedPaths?.modelsDirectory ?? "")}</dd></dl></section>
      <section class="settings-section"><h3>${escapeHtml(this.t("settings.modelRegistrationStorage", "模型登记存储"))}</h3>
      ${selectField("modelRegistration.storeId", this.t("settings.storeId", "存储 ID"), registration.storeId, Object.keys(registration.stores).map(id => [id, id]))}
${modelRegistrationSetupEnabled ? `<button class="btn" data-action="add-model-registration-store">${escapeHtml(this.t("settings.addStore", "添加存储"))}</button>` : ""}
      ${store ? `<h4>${escapeHtml(this.t("settings.selectedStoreConfiguration", "所选存储的详细配置"))}</h4>
      ${selectField("modelRegistration.factory", this.t("settings.storeType", "存储类型"), store.factory, [["memsphere/filesystem-json", "filesystem ValueStore"]])}
      ${inputField("modelRegistration.directory", this.t("settings.storeDirectory", "存储目录"), store.directory)}` : ""}
      <dl class="settings-model-info"><dt>${escapeHtml(this.t("settings.registrationModel", "登记模型"))}</dt><dd class="mono">memsphere/model-registration.json</dd></dl>
      <p class="settings-help">${escapeHtml(this.t("settings.registrationStorageHelp", "先选择存储 ID，再配置该存储。已有数据时切换存储或修改目录须确认迁移；旧数据保留。"))}</p>
${modelRegistrationSetupEnabled ? `<button class="btn" data-action="initialize-model-registrations">${escapeHtml(this.t("settings.initializeRegistrations", "初始化模型登记"))}</button>` : ""}
      ${this.errorsHtml(scope)}</section>`;
  }

  participantsHtml(scope: ScopeState): string {
    const draft = scope.draft!;
    if (!draft.control_plane) return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.participants", "参与者配置"))}</h3><p class="muted">${escapeHtml(this.t("settings.participantDisabled", "当前未启用参与者控制平面。"))}</p><button class="btn" data-action="enable-participants">${escapeHtml(this.t("settings.enableParticipants", "启用参与者配置"))}</button></section>`;
    const runner = this.participantHtml("runner", draft.control_plane.runner ?? { permissions: [] }, true, scope);
    const actors = Object.entries(draft.control_plane.actors ?? {}).map(([id, actor]) => this.participantHtml(id, actor as JsonObject, false, scope)).join("");
    return `<section class="settings-section"><div class="settings-section-head"><div><h3>${escapeHtml(this.t("settings.participants", "参与者配置"))}</h3><p class="settings-section-subtitle">${escapeHtml(this.t("settings.participantHelp", "按参与者展开编辑权限；Agent 只选择 ACP 提供方与模型。"))}</p></div><button class="btn" data-action="add-participant">${escapeHtml(this.t("settings.addParticipant", "添加参与者"))}</button></div><div class="settings-participants">${runner}${actors}</div>${this.errorsHtml(scope)}</section>`;
  }

  participantHtml(id: string, actor: JsonObject, runner: boolean, scope: ScopeState): string {
    const open = this.#expandedParticipants.has(id);
    const permissionCatalog = scope.data?.permissionCatalog ?? [];
    const known = new Set(permissionCatalog.map((item: JsonObject) => item.id));
    const count = (actor.permissions ?? []).filter((permission: string) => known.has(permission)).length;
    const permissions = permissionCatalog.map((definition: JsonObject) => `<div class="settings-permission"><label class="settings-check"><input type="checkbox" data-permission="${escapeAttr(definition.id)}" data-actor="${escapeAttr(id)}"${(actor.permissions ?? []).includes(definition.id) ? " checked" : ""}><span>${escapeHtml(definition.id)}</span></label><p>${escapeHtml(definition.descriptions?.[this.#config.locale ?? "zh-CN"] ?? definition.id)}</p></div>`).join("");
    const basic = runner ? "" : `<div class="settings-grid settings-compact-grid settings-participant-basic">
      ${inputField(`actor.${id}.id`, "ID", id, { commit: true })}
      ${selectField(`actor.${id}.kind`, this.t("settings.type", "类型"), actor.kind ?? "human", [["human", this.t("settings.human", "Human")], ["agent", this.t("settings.agent", "Agent")]])}
      ${inputField(`actor.${id}.name`, this.t("settings.name", "名称"), actor.name ?? "", { placeholder: this.t("settings.optionalActorName", "选填，未填时显示 ID") })}
      ${actor.kind === "agent" ? textAreaField(`actor.${id}.system_prompt`, this.t("settings.systemPrompt", "系统提示词"), actor.system_prompt ?? "") : ""}
    </div>`;
    const runtime = !runner && actor.kind === "agent" ? `<div><h4>${escapeHtml(this.t("settings.agentRuntime", "Agent 运行"))}</h4><div class="settings-grid settings-compact-grid">
      ${selectField(`actor.${id}.provider`, this.t("settings.providers", "ACP 提供方"), actor.agent?.provider ?? "traex", this.providerEntries().map(entry => [entry.id, `${entry.id} · ${entry.definition.name} · ${this.providerStatus(entry.id)}`]))}
      ${inputField(`actor.${id}.model`, this.t("settings.model", "模型"), actor.agent?.model ?? "")}
      ${this.continuityField(id, actor)}
    </div></div>` : "";
    return `<details class="settings-participant" data-participant="${escapeAttr(id)}"${open ? " open" : ""}><summary class="settings-participant-summary"><div><strong>${escapeHtml(runner ? this.t("runner", "执行者") : actor.name?.trim() ? actor.name : id)}</strong> ${pill(runner ? "runner" : actor.kind)}<div class="settings-participant-summary-meta">${escapeHtml(this.t("settings.permissionCount", `${count} 项权限`, { count }))}</div></div></summary><div class="settings-participant-body"><div class="settings-participant-actions"><button class="btn danger" data-remove-participant="${escapeAttr(id)}"${runner ? " disabled" : ""}>${escapeHtml(this.t("common.delete", "删除"))}</button></div>${basic}<h4>${escapeHtml(this.t("settings.permissions", "权限"))}</h4><div class="settings-permissions">${permissions}</div>${runtime}</div></details>`;
  }

  /** Default context continuity of an Agent participant's reviews; a Provider type that cannot resume a session stays round. */
  continuityField(id: string, actor: JsonObject): string {
    const label = this.t("settings.contextContinuity", "评审上下文连续性");
    const provider = actor.agent?.provider ?? "traex";
    const providerType = String(this.#scopes.global.draft?.acp_providers?.[provider]?.type ?? provider);
    if (!providerSupportsContextContinuity(providerType)) return `<div class="settings-field"><div class="settings-label">${escapeHtml(label)}</div><p class="settings-help">${escapeHtml(this.t("settings.contextContinuityUnsupported", "暂不支持"))}</p></div>`;
    return selectField(`actor.${id}.context_continuity`, label, actor.agent?.context_continuity ?? defaultContextContinuity(providerType), [
      ["round", this.t("settings.contextContinuity.round", "每轮新会话")],
      ["review", this.t("settings.contextContinuity.review", "同一评审延续")],
      ["run", this.t("settings.contextContinuity.run", "整个 Run 延续")]
    ]);
  }

  providersHtml(scope: ScopeState): string {
    const entries = this.providerEntries().map(entry => this.providerHtml(entry)).join("");
    return `<section class="settings-section"><div class="settings-section-head"><div><h3>${escapeHtml(this.t("settings.providers", "ACP 提供方"))}</h3><p class="settings-section-subtitle">${escapeHtml(this.t("settings.providerHelp", "管理 Agent CLI、启动参数与安装检测；认证仍由各提供方自身管理。"))}</p></div><button class="btn" data-action="detect"${this.#detecting ? " disabled" : ""}>${escapeHtml(this.t(this.#detecting ? "settings.detecting" : "settings.autoDetect", this.#detecting ? "检测中……" : "自动检测"))}</button></div><div class="settings-providers">${entries}</div>${this.errorsHtml(scope)}</section>`;
  }

  providerHtml(entry: JsonObject): string {
    const provider = entry.value;
    const references = this.providerReferences(entry.id);
    const detection = this.#providerDetection[entry.id];
    const open = this.#expandedProviders.has(entry.id);
    const disabled = references.length > 0 || !entry.explicit;
    const title = references.length ? this.t("settings.referencedBy", `以下参与者仍在引用：${references.join("、")}`, { references: references.join("、") }) : !entry.explicit ? this.t("settings.defaultInUse", "当前正在使用系统默认值") : "";
    return `<details class="settings-provider settings-participant" data-provider-id="${escapeAttr(entry.id)}"${open ? " open" : ""}><summary class="settings-participant-summary"><div><strong>${escapeHtml(entry.id)}</strong> ${pill(entry.definition.name)} ${pill(this.providerStatus(entry.id), detection?.status === "installed" ? "done" : detection?.status === "missing" || detection?.status === "failed" ? "warn" : "", "settings-provider-detection")}<div class="settings-participant-summary-meta">${escapeHtml([detection?.path, detection?.version || detection?.reason || this.t("settings.notDetected", "未检测"), this.t("settings.participantReferences", `${references.length} 个参与者引用`, { count: references.length })].filter(Boolean).join(" · "))}</div></div></summary><div class="settings-participant-body"><div class="settings-participant-actions"><button class="btn" data-reset-provider="${escapeAttr(entry.id)}"${disabled ? " disabled" : ""} title="${escapeAttr(title)}">${escapeHtml(this.t("settings.restoreDefaults", "恢复默认值"))}</button></div>
      ${detection && ["missing", "failed"].includes(detection.status) ? `<div class="settings-error" role="alert">${escapeHtml([detection.reason, detection.installHelp].filter(Boolean).join(" "))}</div>` : ""}
      <div class="settings-grid">${inputField(`provider.${entry.id}.command`, this.t("settings.command", "命令"), provider.command ?? entry.definition.defaultCommand, { disabled: true })}</div>
      <div class="settings-grid settings-participant-basic">${inputField(`provider.${entry.id}.startup_timeout_ms`, this.t("settings.startupTimeout", "启动超时（毫秒）"), String(provider.startup_timeout_ms ?? 60000), { type: "number", min: "1" })}${inputField(`provider.${entry.id}.idle_timeout_ms`, this.t("settings.idleTimeout", "空闲超时（毫秒）"), String(provider.idle_timeout_ms ?? 120000), { type: "number", min: "1" })}${inputField(`provider.${entry.id}.max_runtime_ms`, this.t("settings.maxRuntime", "最长运行时间（毫秒）"), provider.max_runtime_ms == null ? "" : String(provider.max_runtime_ms), { type: "number", min: "1" })}</div>
      ${textAreaField(`provider.${entry.id}.args`, this.t("settings.args", "参数（每行一个）"), (provider.args ?? []).join("\n"))}${textAreaField(`provider.${entry.id}.env`, this.t("settings.env", "环境变量（每行 KEY=VALUE；禁止凭据）"), Object.entries(provider.env ?? {}).map(([key, value]) => `${key}=${String(value)}`).join("\n"))}
      <div class="settings-provider-preview mono">${escapeHtml(this.t("settings.actualLaunch", `实际启动：${this.providerPreview(provider)}`, { command: this.providerPreview(provider) }))}</div></div></details>`;
  }

  confirmationHtml(scope: ScopeState): string {
    const confirmation = scope.confirmation!;
    const changes = confirmation.changes ?? [];
    return `<div class="settings-layout">${this.statusHtml(scope)}<section class="settings-section"><h3>${escapeHtml(this.t("settings.confirmChanges", "确认配置变更"))}</h3><ul class="settings-change-list">${changes.length ? changes.map((change: JsonObject) => `<li>${escapeHtml(`${change.path} · ${change.kind} · ${compact(change.before)} → ${compact(change.after)}`)}</li>`).join("") : `<li>${escapeHtml(this.t("settings.noChanges", "没有配置变化。"))}</li>`}</ul>${confirmation.migrationRequired ? `<p class="settings-help" role="status">${escapeHtml(this.t("settings.registrationMigrationRequired", "已有模型登记数据，需要重新校验并明确确认迁移。"))}</p>` : ""}<h4>${escapeHtml(this.t("settings.jsonDiff", "JSON diff"))}</h4><pre class="settings-code mono">${escapeHtml(confirmation.normalizedJson ?? JSON.stringify(scope.draft, null, 2))}</pre><div class="settings-actions"><button class="btn" data-action="back">${escapeHtml(this.t("settings.backToEdit", "返回编辑"))}</button><button class="btn primary" data-action="save"${changes.length ? "" : " disabled"}>${escapeHtml(this.t("settings.confirmSave", "确认保存"))}</button></div></section></div>`;
  }

  errorsHtml(scope: ScopeState): string {
    if (!scope.errors.length) return "";
    return `<div class="settings-errors" role="alert">${scope.errors.map(error => `<div class="settings-error">${escapeHtml([error.path, error.message].filter(Boolean).join(" · "))}</div>`).join("")}</div>`;
  }

  bind(): void {
    for (const root of this.surfaceRoots()) this.bindRoot(root);
  }

  private bindRoot(root: HTMLElement): void {
    root.querySelectorAll<HTMLDetailsElement>("details[data-business-store]").forEach(item => {
      const button = item.closest(".settings-store-card")!.querySelector<HTMLButtonElement>("[data-toggle-store]")!;
      button.addEventListener("click", event => { event.preventDefault(); event.stopPropagation(); item.open = !item.open; }, { signal: this.#signal });
      item.addEventListener("toggle", () => {
        toggleSet(this.#expandedStores, item.dataset.businessStore!, item.open);
        button.textContent = item.open ? this.t("settings.collapseStore", "收起") : this.t("settings.configureStore", "配置");
        button.setAttribute("aria-expanded", String(item.open));
      }, { signal: this.#signal });
    });
    root.querySelectorAll<HTMLDetailsElement>("details[data-provider-id]").forEach(item => item.addEventListener("toggle", () => toggleSet(this.#expandedProviders, item.dataset.providerId!, item.open), { signal: this.#signal }));
    root.querySelectorAll<HTMLDetailsElement>("details[data-participant]").forEach(item => item.addEventListener("toggle", () => toggleSet(this.#expandedParticipants, item.dataset.participant!, item.open), { signal: this.#signal }));
    root.querySelectorAll<HTMLButtonElement>("[data-section]").forEach(button => button.addEventListener("click", () => void this.activate(button.dataset.section as SectionName), { signal: this.#signal }));
    root.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("[data-field]").forEach(field => {
      const event = field.dataset.commit === "true" ? "change" : field instanceof HTMLSelectElement || field.type === "checkbox" ? "change" : "input";
      field.addEventListener(event, () => this.updateField(field, field.closest<HTMLElement>("[data-settings-scope]")?.dataset.settingsScope as ScopeName | undefined), { signal: this.#signal });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-select-field]").forEach(trigger => {
      const positionMenu = (menu: HTMLElement) => {
        const triggerBox = trigger.getBoundingClientRect();
        const clipBox = menu.closest<HTMLElement>(".settings-table-wrap")?.getBoundingClientRect();
        const topEdge = Math.max(8, clipBox?.top ?? 8);
        const bottomEdge = Math.min(window.innerHeight - 8, clipBox?.bottom ?? window.innerHeight - 8);
        const desiredHeight = Math.min(menu.scrollHeight, 240) + 4;
        const spaceAbove = triggerBox.top - topEdge;
        const spaceBelow = bottomEdge - triggerBox.bottom;
        menu.dataset.placement = spaceBelow < desiredHeight && spaceAbove > spaceBelow ? "top" : "bottom";
      };
      trigger.addEventListener("click", () => {
        const menu = trigger.nextElementSibling as HTMLElement;
        const open = menu.hidden;
        root.querySelectorAll<HTMLElement>(".settings-select-menu:not([hidden])").forEach(other => {
          other.hidden = true;
          other.previousElementSibling?.setAttribute("aria-expanded", "false");
        });
        menu.hidden = !open;
        trigger.setAttribute("aria-expanded", String(open));
        if (open) positionMenu(menu);
      }, { signal: this.#signal });
      trigger.addEventListener("keydown", event => {
        const menu = trigger.nextElementSibling as HTMLElement;
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          menu.hidden = false;
          trigger.setAttribute("aria-expanded", "true");
          positionMenu(menu);
          menu.querySelector<HTMLButtonElement>('[aria-selected="true"]')?.focus();
        } else if (event.key === "Escape") {
          menu.hidden = true;
          trigger.setAttribute("aria-expanded", "false");
        }
      }, { signal: this.#signal });
    });
    root.querySelectorAll<HTMLButtonElement>("[data-select-option]").forEach(option => {
      option.addEventListener("click", () => this.updateNamedField(option.dataset.selectOption!, option.dataset.value!, true, undefined, option.closest<HTMLElement>("[data-settings-scope]")?.dataset.settingsScope as ScopeName | undefined), { signal: this.#signal });
    });
    root.querySelector<HTMLInputElement>("#settings-token")?.addEventListener("input", event => {
      this.#token = (event.currentTarget as HTMLInputElement).value.trim();
      this.#tokenError = "";
      root.querySelector("#settings-token-error")?.remove();
      (event.currentTarget as HTMLInputElement).removeAttribute("aria-invalid");
      (event.currentTarget as HTMLInputElement).removeAttribute("aria-describedby");
    }, { signal: this.#signal });
    root.querySelector<HTMLInputElement>("[data-operator-token]")?.addEventListener("input", event => {
      this.#operatorTokenDraft = (event.currentTarget as HTMLInputElement).value;
      this.#operatorTokenError = "";
      (event.currentTarget as HTMLInputElement).removeAttribute("aria-invalid");
      (event.currentTarget as HTMLInputElement).removeAttribute("aria-describedby");
      root.querySelector("#settings-operator-token-error")?.remove();
    }, { signal: this.#signal });
    root.querySelectorAll<HTMLInputElement>("[data-permission]").forEach(input => input.addEventListener("change", () => this.updatePermission(input), { signal: this.#signal }));
    root.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-storeset-param]").forEach(input => input.addEventListener("input", () => {
      const panel = this.#storeSetPanel;
      if (!panel) return;
      panel.fields = Object.fromEntries([...root.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-storeset-param]")].map(field => [field.dataset.storesetParam!, field.value]));
      const target = ((this.#storeSets?.items ?? []) as JsonObject[]).find(item => item.id === panel.id);
      const where = root.querySelector<HTMLElement>("[data-storeset-where]");
      if (where) where.textContent = this.storeSetWhereText(target, panel.fields);
    }, { signal: this.#signal }));
    root.querySelectorAll<HTMLSelectElement>("[data-storeset-migrate]").forEach(select => select.addEventListener("change", () => {
      this.readStoreSetMigration();
      Object.assign(this.#storeSetMigration!, { error: undefined, stores: undefined, done: false });
      this.render();
      this.detailRoot().querySelector<HTMLElement>(`#${select.id}`)?.focus();
    }, { signal: this.#signal }));
    root.querySelector<HTMLElement>("[data-storeset-panel]")?.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); void this.storeSetAction("storeset-cancel"); }
    }, { signal: this.#signal });
    const storeSetDefinition = root.querySelector<HTMLTextAreaElement>("#storeset-definition");
    if (storeSetDefinition) {
      storeSetDefinition.addEventListener("input", () => this.scheduleStoreSetRender(storeSetDefinition.value), { signal: this.#signal });
      if (this.#storeSetPanel && this.#storeSetPanel.rendered === undefined) this.scheduleStoreSetRender(storeSetDefinition.value);
    }
    root.querySelectorAll<HTMLButtonElement>("[data-edit-tos-credential]").forEach(button => button.addEventListener("click", () => this.editTosCredential(button.dataset.editTosCredential!), { signal: this.#signal }));
    root.querySelectorAll<HTMLButtonElement>("[data-action]").forEach(button => button.addEventListener("click", () => void this.action(button.dataset.action!), { signal: this.#signal }));
    root.querySelectorAll<HTMLButtonElement>("[data-remove-store]").forEach(button => button.addEventListener("click", () => {
      const id = button.dataset.removeStore!;
      if (!window.confirm(this.t("settings.deleteStoreConfirm", "删除 Store“{id}”的绑定？数据将保留，点击页面保存后生效。", {id}))) return;
      delete this.state.draft!.dataStores[id]; this.state.confirmation = null; this.render();
    }, { signal: this.#signal }));
    root.querySelectorAll<HTMLButtonElement>("[data-remove-participant]").forEach(button => button.addEventListener("click", () => this.removeParticipant(button.dataset.removeParticipant!), { signal: this.#signal }));
    root.querySelectorAll<HTMLButtonElement>("[data-reset-provider]").forEach(button => button.addEventListener("click", () => this.resetProvider(button.dataset.resetProvider!), { signal: this.#signal }));
    root.querySelector<HTMLInputElement>("#settings-package-path")?.addEventListener("input", event => { this.#packagePathDraft = (event.currentTarget as HTMLInputElement).value; }, { signal: this.#signal });
    root.querySelectorAll<HTMLButtonElement>("[data-remove-view-package]").forEach(button => button.addEventListener("click", () => this.removeViewPackage(Number(button.dataset.removeViewPackage)), { signal: this.#signal }));
    root.querySelectorAll<HTMLButtonElement>("[data-apply-view-package]").forEach(button => button.addEventListener("click", () => this.applyViewPackage(button.dataset.applyViewPackage!), { signal: this.#signal }));
    root.querySelectorAll<HTMLInputElement>("[data-project-view-slot-list]").forEach(input => input.addEventListener("change", () => this.updateProjectViewSlotList(input), { signal: this.#signal }));
    root.querySelectorAll<HTMLInputElement>("[data-project-view-slot-list]").forEach(input => input.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      const details = input.closest<HTMLDetailsElement>("[data-multiselect-field]");
      if (!details) return;
      details.open = false;
      details.querySelector<HTMLElement>("summary")?.focus();
    }, { signal: this.#signal }));
  }

  private mountAppPrototype(): void {
    if (this.#module !== "apps") { this.#appPage?.dispose(); this.#appPage = undefined; return; }
    const root = this.detailRoot().querySelector<HTMLElement>("[data-app-settings-page]");
    if (!root) return;
    this.#appPage ??= new AppSettingsPage(this.#options.projectId,this.#options.ui,this.#options.slots,(url,init)=>this.settingsFetch(url,init),async id=>{
      await this.#options.navigate(this.#options.route.to({module:"apps"},{query:{app:id}}));
    },this.#config.locale);
    this.#appPage.mount(root,new URLSearchParams(location.search).get("app")??undefined);
  }

  private surfaceRoots(): readonly HTMLElement[] { return [this.#listRoot, this.#detailRoot].filter((root): root is HTMLElement => Boolean(root)).concat(this.#listRoot || this.#detailRoot ? [] : [this.#root]); }
  private detailRoot(): HTMLElement { return this.#detailRoot ?? this.#root; }

  async activate(sectionName: SectionName): Promise<void> {
    const destination = sections[sectionName];
    await this.#options.navigate(this.#options.route.to({ module: sectionName }));
  }

  async action(name: string): Promise<void> {
    try {
      if (name === "token") {
        this.#token = this.detailRoot().querySelector<HTMLInputElement>("#settings-token")?.value.trim() ?? "";
        await this.load();
      } else if (name === "reload") await this.load(this.#scope);
      else if (name === "reload-global") await this.load("global");
      else if (name === "reload-project") await this.load("project");
      else if (name === "discard-project") {
        if (window.confirm(this.t("settings.discardConfirm", "放弃当前项目未保存的修改？"))) {
          this.state.draft = clone(this.state.data!.config); this.state.errors = []; this.state.confirmation = null; this.render();
        }
      }
      else if (name === "reload-appearance") { await this.load("global"); await this.load("project"); }
      else if (name === "new-tos-credential") this.editTosCredential(null);
      else if (name === "cancel-tos-credential") { this.#tosCredentialEditing = undefined; this.#tosCredential = { id: "", accessKeyId: "", accessKeySecret: "", stsToken: "" }; this.state.errors = []; this.state.notice = ""; this.render(); this.detailRoot().querySelector<HTMLElement>('[data-action="new-tos-credential"]')?.focus(); }
      else if (name === "new-tos-store") { this.#showTosStoreForm = true; this.render(); this.detailRoot().querySelector<HTMLInputElement>('[data-field="tosDraft.id"]')?.focus(); }
      else if (name === "cancel-tos-store") { this.#showTosStoreForm = false; this.state.errors = []; this.state.notice = ""; this.render(); this.detailRoot().querySelector<HTMLElement>('[data-action="new-tos-store"]')?.focus(); }
      else if (name === "save-tos-credential") await this.saveTosCredential();
      else if (name.startsWith("storeset-")) await this.storeSetAction(name);
      else if (name.startsWith("delete-tos-credential:")) await this.deleteTosCredential(decodeURIComponent(name.slice("delete-tos-credential:".length)));
      else if (name === "add-tos-store") {
        const form = this.#tosDraft, stores = this.state.draft!.dataStores ??= {};
        if (!form.id.trim() || form.id === "__proto__" || Object.hasOwn(stores, form.id)) throw new Error(this.t("settings.tosInvalidStoreId", "请输入尚未使用的 Store ID。"));
        if (form.source === "settings" && !this.tosCredentialIds().includes(form.credentialId)) throw new Error(this.t("settings.chooseAvailableCredential", "请选择已保存的凭据。"));
        stores[form.id] = { kind: form.kind, factory: form.kind === "value" ? "memsphere/tos-json" : "memsphere/tos", model: form.model, config: { region: form.region, endpoint: form.endpoint, bucket: form.bucket, prefix: form.prefix, ...(form.kind === "data" ? { mode: form.mode } : {}), credentials: this.tosDraftReference(), ...this.tosTimeoutValues(form) } };
        this.#expandedStores.add(form.id); form.id = ""; this.#showTosStoreForm = false; this.state.confirmation = null; this.render();
      }
      else if (name === "validate") await this.validate();
      else if (name === "validate-global") await this.validateScope("global");
      else if (name === "validate-project") await this.validateScope("project");
      else if (name === "save") await this.save();
      else if (name === "save-global") await this.saveScope("global");
      else if (name === "save-project") await this.saveScope("project");
      else if (name === "save-appearance") await this.saveAppearance();
      else if (name === "back") { this.state.confirmation = null; this.render(); }
      else if (name === "back-global") { this.#scopes.global.confirmation = null; this.render(); }
      else if (name === "back-project") { this.#scopes.project.confirmation = null; this.render(); }
      else if (name === "detect-runners") await this.detectRunners();
      else if (name === "detect") await this.detectProviders();
      else if (name === "save-operator-token") await this.saveOperatorToken(false);
      else if (name === "clear-operator-token") await this.saveOperatorToken(true);
      else if (name === "add-view-package") this.addViewPackage();
      else if (name === "add-model-registration-store") {
        const draft = this.state.draft!;
        const registration = draft.modelRegistration ??= { storeId: "memsphere/model-registrations", stores: { "memsphere/model-registrations": { factory: "memsphere/filesystem-json", directory: "models/registrations" } } };
        let suffix = 1; while (registration.stores[`model-registrations-${suffix}`]) suffix++;
        const id = `model-registrations-${suffix}`;
        registration.stores[id] = { factory: "memsphere/filesystem-json", directory: `models/registrations-${suffix}` };
        registration.storeId = id; this.state.confirmation = null; this.render();
      } else if (name === "initialize-model-registrations") {
        if (JSON.stringify(this.state.draft) !== JSON.stringify(this.state.data?.config)) throw new Error(this.t("settings.saveBeforeInitialize", "请先保存或取消配置修改，再初始化模型登记。"));
        const response = await this.settingsFetch("/api/models/initialize", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedRevision: this.state.data!.diskRevision }) });
        const payload = await response.json() as JsonObject;
        if (!response.ok) throw new Error(payload.error ?? this.t("settings.initializeFailed", "初始化失败"));
        await this.load("project"); this.state.notice = this.t("settings.initializedRegistrations", "模型登记已初始化。"); this.render();
      }
      else if (name === "enable-participants") {
        this.state.draft!.control_plane = { runner: { permissions: [] }, actors: {} };
        this.render();
      } else if (name === "add-participant") this.addParticipant();
    } catch (error) { this.fail(error); }
  }

  updateField(field: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, scopeName?: ScopeName): void {
    this.updateNamedField(field.dataset.field!, field.value, field instanceof HTMLSelectElement || field.dataset.commit === "true", field, scopeName);
  }

  private renderTosSelection(path: string): void {
    this.render();
    this.detailRoot().querySelector<HTMLElement>(`[data-select-field="${CSS.escape(path)}"]`)?.focus();
  }

  updateNamedField(
    path: string,
    value: string,
    structural: boolean,
    field?: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement,
    scopeName: ScopeName = this.#scope
  ): void {
    const scope = this.#scopes[scopeName];
    const draft = scope.draft!;
    if (path.startsWith("tosCredential.")) { this.#tosCredential[path.slice(14)] = value; return; }
    if (path.startsWith("tosDraft.")) {
      const key = path.slice(9);
      this.#tosDraft[key === "credentials.id" ? "credentialId" : key.replace("credentials.", "")] = value;
      if (key === "kind") this.render(); else if (structural) this.renderTosSelection(path); return;
    }
    if (path.startsWith("tosTimeout.")) {
      const [, encodedId, key] = path.split(".");
      const config = draft.dataStores[decodeURIComponent(encodedId)].config;
      if (!value) delete config[key]; else config[key] = Number(value);
      scope.confirmation = null; this.refreshStatus(scopeName); return;
    }
    if (path.startsWith("tosRef.")) {
      const [, encodedId, key] = path.split(".");
      const config = draft.dataStores[decodeURIComponent(encodedId)].config;
      if (key === "source") config.credentials = value === "settings" ? { source: value, id: "" } : { source: value, accessKeyIdEnv: "TOS_ACCESS_KEY_ID", accessKeySecretEnv: "TOS_ACCESS_KEY_SECRET" };
      else if (key === "stsTokenEnv" && !value) delete config.credentials[key];
      else config.credentials[key] = value;
      scope.confirmation = null; if (structural) this.renderTosSelection(path); else this.refreshStatus(scopeName); return;
    }
    if (path.startsWith("runner.")) {
      const [, agent, key] = path.split(".");
      const options = (draft.runner_agents ??= {})[agent] ??= { identity_enabled: false, async_enabled: false };
      options[key] = (field as HTMLInputElement).checked;
      if (!options.identity_enabled) options.async_enabled = false;
      this.render();
      return;
    }
    if (path === "language") draft.language = value;
    else if (path === "modelsDirectory") draft.modelsDirectory = value;
    else if (path.startsWith("modelRegistration.")) {
      const registration = draft.modelRegistration ??= { storeId: "memsphere/model-registrations", stores: { "memsphere/model-registrations": { factory: "memsphere/filesystem-json", directory: "models/registrations" } } };
      if (path === "modelRegistration.storeId") registration.storeId = value;
      else if (path === "modelRegistration.directory") registration.stores[registration.storeId].directory = value;
      else if (path === "modelRegistration.factory") registration.stores[registration.storeId].factory = value;
    }
    else if (path === "view_theme.mode") (draft.view_theme ??= { mode: "system" }).mode = value;
    else if (path === "view_theme.selected_source") {
      draft.view_theme ??= { mode: "system" };
      setOptional(draft.view_theme, "selected_source", value);
    } else if (path.startsWith("view_composition.slot.")) {
      const cell = path.slice("view_composition.slot.".length);
      const view = (draft.view_composition ??= { packages: [] });
      (view.slots ??= {})[cell] = value || null;
      if (value) this.ensureViewPackage(value.split(":")[0]!);
    }
    else if (path === "view.default") {
      if ((field as HTMLInputElement).checked) delete draft.view;
      else draft.view = clone(scope.data!.defaults.view);
      this.render();
      return;
    } else if (path === "view.host") draft.view.host = value;
    else if (path === "view.port") draft.view.port = Number(value);
    else if (path.startsWith("actor.")) this.updateActorField(path, value);
    else if (path.startsWith("provider.")) this.updateProviderField(path, value);
    scope.confirmation = null;
    if (structural) this.render();
    else {
      this.refreshStatus(scopeName);
      if (path.startsWith("actor.") && path.endsWith(".name")) {
        const id = path.slice("actor.".length, -".name".length);
        const summary = this.detailRoot().querySelector<HTMLElement>(`[data-participant="${CSS.escape(id)}"] summary strong`);
        if (summary) summary.textContent = value.trim() ? value : id;
      }
      if (path.startsWith("provider.")) {
        const id = path.split(".")[1]!;
        const preview = this.detailRoot().querySelector<HTMLElement>(`[data-provider-id="${CSS.escape(id)}"] .settings-provider-preview`);
        const provider = this.providerEntries().find(entry => entry.id === id)?.value;
        if (preview && provider) preview.textContent = this.t("settings.actualLaunch", `实际启动：${this.providerPreview(provider)}`, { command: this.providerPreview(provider) });
        const detection = this.detailRoot().querySelector<HTMLElement>(`[data-provider-id="${CSS.escape(id)}"] .settings-provider-detection`);
        if (detection) detection.textContent = this.t("settings.pendingDetection", "待重新检测");
        const reset = this.detailRoot().querySelector<HTMLButtonElement>(`[data-reset-provider="${CSS.escape(id)}"]`);
        if (reset && this.providerReferences(id).length === 0) { reset.disabled = false; reset.title = ""; }
      }
    }
  }

  refreshStatus(scopeName: ScopeName = this.#scope): void {
    const current = this.detailRoot().querySelector(`[data-settings-status="${scopeName}"]`);
    if (!current) return;
    const template = document.createElement("template");
    template.innerHTML = this.statusHtml(this.#scopes[scopeName], scopeName);
    current.replaceWith(template.content.firstElementChild!);
  }

  refreshAppearanceStatus(): void {
    const current = this.detailRoot().querySelector("#settings-status-appearance");
    if (!current) return;
    const template = document.createElement("template");
    template.innerHTML = this.appearanceStatusHtml();
    current.replaceWith(template.content.firstElementChild!);
  }

  updateActorField(path: string, value: string): void {
    const separator = path.lastIndexOf(".");
    const id = path.slice("actor.".length, separator);
    const key = path.slice(separator + 1);
    const actors = this.state.draft!.control_plane.actors as JsonObject;
    const actor = actors[id];
    if (key === "id") {
      const next = value.trim();
      if (!next || next === id) return;
      if (actors[next]) { this.state.notice = this.t("settings.participantIdExists", `参与者 ID 已存在：${next}`, { id: next }); return; }
      actors[next] = actor;
      delete actors[id];
      this.#expandedParticipants.delete(id);
      this.#expandedParticipants.add(next);
    } else if (key === "kind") {
      actor.kind = value;
      if (value === "agent") actor.agent ??= { provider: "traex" };
      else { delete actor.agent; delete actor.system_prompt; }
    } else if (key === "name") setOptional(actor, "name", value);
    else if (key === "system_prompt") setOptional(actor, "system_prompt", value);
    else if (key === "provider") { actor.agent ??= {}; actor.agent.provider = value; if (value === "traex") delete actor.agent.context_continuity; }
    else if (key === "model") { actor.agent ??= {}; setOptional(actor.agent, "model", value); }
    // review is the default: it is not written, so the Project file stays as it was.
    else if (key === "context_continuity") { actor.agent ??= {}; setOptional(actor.agent, "context_continuity", value === "review" ? "" : value); }
  }

  updatePermission(input: HTMLInputElement): void {
    const id = input.dataset.actor!;
    const control = this.state.draft!.control_plane;
    const actor = id === "runner" ? control.runner : control.actors[id];
    const permissions = [...(actor.permissions ?? [])];
    const index = permissions.indexOf(input.dataset.permission!);
    if (input.checked && index < 0) permissions.push(input.dataset.permission!);
    if (!input.checked && index >= 0) permissions.splice(index, 1);
    actor.permissions = permissions;
    this.render();
  }

  updateProviderField(path: string, value: string): void {
    const [, id, key] = path.split(".");
    const provider = this.ensureProvider(id);
    if (key === "args") provider.args = value.split(/\r?\n/).filter(Boolean);
    else if (key === "env") provider.env = Object.fromEntries(value.split(/\r?\n/).filter(line => line.includes("=")).map(line => [line.slice(0, line.indexOf("=")).trim(), line.slice(line.indexOf("=") + 1)]));
    else if (key === "max_runtime_ms") provider[key] = value.trim() ? Number(value) : null;
    else provider[key] = Number(value);
    this.#providerDetection[id] = { status: "pending_redetect" };
  }

  addParticipant(): void {
    const actors = this.state.draft!.control_plane.actors as JsonObject;
    let index = Object.keys(actors).length + 1;
    while (actors[`actor${index}`]) index += 1;
    const id = `actor${index}`;
    actors[id] = { kind: "human", permissions: [] };
    this.#expandedParticipants.add(id);
    this.render();
  }

  removeParticipant(id: string): void {
    if (!window.confirm(this.t("settings.deleteParticipantConfirm", "删除参与者“{id}”？点击页面保存后生效。", {id}))) return;
    delete this.state.draft!.control_plane.actors[id];
    this.#expandedParticipants.delete(id);
    this.render();
  }

  resetProvider(id: string): void {
    delete this.#scopes.global.draft!.acp_providers?.[id];
    this.#providerDetection[id] = { status: "pending_redetect" };
    this.#expandedProviders.add(id);
    this.render();
  }

  addViewPackage(): void {
    const scope = this.#scopes.global;
    const path = this.#packagePathDraft.trim();
    if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) {
      scope.errors = [{ path: "view_packages.installed", message: this.t("settings.absolutePathRequired", "请输入绝对路径。") }];
      this.render();
      return;
    }
    const installed = (scope.draft!.view_packages ??= { installed: [] }).installed as JsonObject[];
    if (!installed.some(entry => entry.path === path)) installed.push({ path });
    this.#packagePathDraft = "";
    scope.errors = [];
    this.render();
  }

  removeViewPackage(index: number): void {
    if (!window.confirm(this.t("settings.removeViewPackageConfirm", "卸载此界面包配置？本地文件将保留，点击页面保存后生效。"))) return;
    (this.#scopes.global.draft?.view_packages?.installed ?? []).splice(index, 1);
    this.render();
  }

  ensureViewPackage(packageId: string): JsonObject | undefined {
    const item = (this.#viewPackages.installed ?? []).find((entry: JsonObject) => entry.id === packageId);
    if (!item || !this.#scopes.global.draft) return undefined;
    const packages = (this.#scopes.global.draft.view_composition ??= { packages: [] }).packages as JsonObject[];
    let record = packages.find(entry => entry.id === item.id && entry.version === item.version);
    if (!record) {
      record = { id: item.id, version: item.version, enabled: true };
      packages.push(record);
    } else {
      record.enabled = true;
    }
    return record;
  }

  applyViewPackage(identity: string): void {
    const separator = identity.lastIndexOf("@");
    const packageId = separator > 0 ? identity.slice(0, separator) : identity;
    const version = separator > 0 ? identity.slice(separator + 1) : "";
    const item = (this.#viewPackages.installed ?? []).find((entry: JsonObject) => entry.id === packageId && entry.version === version);
    const global = this.#scopes.global;
    if (!item || !global.draft) return;
    const record = this.ensureViewPackage(packageId)!;
    const view = global.draft.view_composition;
    const instanceId = record.instance_id ?? item.id;
    if ((item.themes ?? []).length) {
      (this.#scopes.global.draft!.view_theme ??= { mode: "system" }).selected_source = `${item.id}:${item.themes[0].id}`;
    }
    view.slots ??= {};
    for (const contribution of item.contributions ?? []) {
      const identity = `${item.id}:${instanceId}:${contribution.id}`;
      const slot = (this.#viewPackages.configurableSlots ?? []).find((entry: JsonObject) => entry.id === contribution.slotId);
      if (slot?.kind === "list") view.slots[contribution.slotId] = [...new Set([...(Array.isArray(view.slots[contribution.slotId]) ? view.slots[contribution.slotId] : []), identity])];
      else view.slots[contribution.slotId ?? contribution.cell] = identity;
    }
    const globalStyles = (item.styles ?? []).filter((style: JsonObject) => style.scope === "global").map((style: JsonObject) => `${item.id}:${instanceId}:${style.id}`);
    if (globalStyles.length) view.slots["styles.global@1"] = [...new Set([...(Array.isArray(view.slots["styles.global@1"]) ? view.slots["styles.global@1"] : []), ...globalStyles])];
    delete view.styles;
    global.notice = `已选用 ${item.id} 提供的全部界面内容；你仍可在下方逐项调整，完成后点击页面底部的保存。`;
    this.render();
  }

  updateProjectViewSlotList(input: HTMLInputElement): void {
    const global = this.#scopes.global;
    if (!global.draft) return;
    const [packageId] = input.dataset.packageIdentity!.split("@");
    this.ensureViewPackage(packageId!);
    const view = (global.draft.view_composition ??= { packages: [] });
    const slotId = input.dataset.projectViewSlotList!;
    const current = Array.isArray(view.slots?.[slotId]) ? view.slots[slotId] as string[] : [];
    (view.slots ??= {})[slotId] = toggleValue(current, input.dataset.value!, input.checked);
    if (slotId === "styles.global@1") delete view.styles;
    const option = input.closest<HTMLElement>("[role=option]");
    option?.setAttribute("aria-selected", String(input.checked));
    const details = input.closest<HTMLDetailsElement>("[data-multiselect-field]");
    const selectedInputs = [...(details?.querySelectorAll<HTMLInputElement>("[data-project-view-slot-list]:checked") ?? [])];
    const labels = selectedInputs.map(candidate => candidate.dataset.label ?? candidate.value);
    const summary = details?.querySelector<HTMLElement>("[data-multiselect-summary]");
    if (summary) {
      summary.textContent = multiSelectSummary(labels);
      summary.title = labels.join("、");
    }
    this.refreshAppearanceStatus();
  }

  updateViewPreference(select: HTMLSelectElement): void {
    const cell = select.dataset.viewPreference!;
    for (const record of this.#scopes.project.draft!.view.packages as JsonObject[]) {
      if (!record.enabled) continue;
      record.preferences ??= {};
      if (select.value) record.preferences[cell] = select.value;
      else delete record.preferences[cell];
      if (!Object.keys(record.preferences).length) delete record.preferences;
    }
    this.refreshStatus("project");
  }

  async validate(): Promise<void> {
    await this.validateScope(this.#scope);
  }

  async validateScope(scopeName: ScopeName): Promise<void> {
    const scope = this.#scopes[scopeName];
    scope.errors = [];
    scope.notice = "";
    const response = await this.settingsFetch(`/api/settings/${scopeName}/validate`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: scope.data!.diskRevision, config: scope.draft })
    });
    const payload = await response.json() as JsonObject;
    if (response.status === 409) scope.notice = this.t("settings.configChanged", "配置文件已在磁盘上变化，请重新读取后再编辑。");
    else if (!response.ok || !payload.valid) scope.errors = payload.errors ?? [{ path: "", message: payload.error ?? this.t("settings.validationFailed", "配置校验失败") }];
    else scope.confirmation = payload;
    this.render();
  }

  async save(): Promise<void> {
    await this.saveScope(this.#scope);
  }

  async saveAppearance(): Promise<void> {
    const availableScopes: ScopeName[] = ["global"];
    const scopeNames = availableScopes.filter(scopeName => {
      const scope = this.#scopes[scopeName];
      return JSON.stringify(scope.draft) !== JSON.stringify(scope.data?.config);
    });
    if (!scopeNames.length) {
      this.#scopes.global.notice = this.t("settings.noChanges", "没有需要保存的修改。");
      this.render();
      return;
    }
    for (const scopeName of scopeNames) {
      await this.validateScope(scopeName);
      if (!this.#scopes[scopeName].confirmation) return;
    }
    for (const scopeName of scopeNames) await this.saveScope(scopeName);
  }

  async saveScope(scopeName: ScopeName): Promise<void> {
    const scope = this.#scopes[scopeName];
    const migrateModelRegistrations = scopeName === "project" && scope.confirmation?.migrationRequired === true;
    if (migrateModelRegistrations && !window.confirm(this.t("settings.confirmRegistrationMigration", "此变更需要迁移模型登记及导入模型。完成后切换配置，旧数据保留。确认迁移？"))) return;
    const response = await this.settingsFetch(`/api/settings/${scopeName}`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: scope.data!.diskRevision, config: scope.draft, migrateModelRegistrations })
    });
    const payload = await response.json() as JsonObject;
    if (response.status === 409) { scope.confirmation = null; scope.notice = payload.code === "MODEL_REGISTRATION_MIGRATION_REQUIRED"
      ? this.t("settings.registrationMigrationRequired", "已有模型登记数据，需要重新校验并明确确认迁移。")
      : this.t("settings.saveConflict", "保存失败：配置已被其他进程修改，请先重新读取。"); }
    else if (!response.ok) { scope.confirmation = null; scope.errors = payload.errors ?? [{ path: "", message: payload.error ?? this.t("settings.saveFailed", "保存失败") }]; }
    else {
      scope.data = payload;
      scope.draft = clone(payload.config);
      if (payload.composition) this.#viewPackages.composition = payload.composition;
      scope.confirmation = null;
      scope.errors = [];
      scope.notice = payload.restartRequired
        ? this.t("settings.savedRestart", `配置已保存。请执行 memsphere view restart；重启后地址为 ${viewUrl(payload.config.view ?? payload.defaults.view)}。`, { url: viewUrl(payload.config.view ?? payload.defaults.view) })
        : payload.restartPending
          ? this.t("settings.savedCompositionRestart", "界面组合已保存，当前服务仍使用启动快照；请执行 memsphere view restart 后生效。")
          : this.t("settings.savedApplied", "配置已保存并应用。");
    }
    this.render();
  }

  async saveOperatorToken(clear: boolean): Promise<void> {
    const global = this.#scopes.global;
    const token = clear ? null : this.#operatorTokenDraft.trim();
    if (!clear && !token) {
      this.#operatorTokenError = this.t("settings.operatorTokenInvalid", "操作令牌不能为空。");
      this.render();
      return;
    }
    const response = await this.settingsFetch("/api/settings/global/operator-token", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: global.data!.diskRevision, token })
    });
    const payload = await response.json() as JsonObject;
    if (response.status === 409) {
      global.notice = this.t("settings.configChanged", "配置文件已在磁盘上变化，请重新读取后再编辑。");
    } else if (!response.ok) {
      this.#operatorTokenError = payload.error ?? this.t("settings.saveFailed", "保存失败");
    } else {
      global.data!.diskRevision = payload.diskRevision;
      global.data!.operatorTokenConfigured = payload.operatorTokenConfigured;
      global.data!.restartRequired = true;
      this.#operatorTokenDraft = "";
      global.notice = payload.operatorTokenConfigured
        ? this.t("settings.operatorTokenSaved", "固定令牌已保存，重启 View 后生效。")
        : this.t("settings.operatorTokenCleared", "固定令牌已清除；重启 View 后将恢复每次随机生成。");
    }
    this.render();
  }

  runnersHtml(scope: ScopeState): string {
    const runnerTypes: string[] = scope.data?.runnerAgentTypes ?? ["codex", "traex"];
    return `<section class="settings-section"><h3>${escapeHtml(this.t("settings.runners", "Runner Agent"))}</h3><button class="btn" data-action="detect-runners">${escapeHtml(this.t("settings.autoDetect", "自动检测"))}</button>${runnerTypes.map(agent => {
      const result = this.#runnerDetection[agent];
      const installed = result?.status === "installed";
      const options = scope.draft?.runner_agents?.[agent] ?? {};
      const asyncAvailable = installed && options.identity_enabled && result.asyncSupported !== false;
      const status = result?.version ?? result?.status ?? this.t("settings.pendingDetection", "需要检测");
      const help = agent === "claude" && installed ? (result.asyncSupported
        ? this.t("settings.runnerClaudeSessionCheck", "异步等待时检查当前 Claude Code 会话是否有可用收件箱。")
        : this.t("settings.runnerClaudeSyncHelp", "Claude Code 异步通知仅支持 Linux。可使用同步等待。")) : "";
      return `<div class="settings-participant"><h4>${escapeHtml(agent === "claude" ? "Claude Code" : agent)}</h4><p>${escapeHtml(status)}</p>${help ? `<p>${escapeHtml(help)}</p>` : ""}<label><input type="checkbox" data-field="runner.${agent}.identity_enabled"${options.identity_enabled ? " checked" : ""}${installed || options.identity_enabled ? "" : " disabled"}>${escapeHtml(this.t("settings.runnerIdentity", "开启 Agent 身份"))}</label><label><input type="checkbox" data-field="runner.${agent}.async_enabled"${options.async_enabled ? " checked" : ""}${asyncAvailable || options.async_enabled ? "" : " disabled"}>${escapeHtml(this.t("settings.runnerAsync", "开启 Agent 异步执行"))}</label></div>`;
    }).join("")}${this.errorsHtml(scope)}</section>`;
  }
  async detectRunners(): Promise<void> {
    const response = await this.settingsFetch("/api/settings/global/runner-agents/detect", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const payload = await response.json() as JsonObject;
    if (!response.ok) throw new Error(payload.error ?? "Runner detection failed");
    this.#runnerDetection = Object.fromEntries(payload.results.map((result: JsonObject) => [result.id, result]));
    this.render();
  }

  async detectProviders(): Promise<void> {
    this.#detecting = true;
    this.render();
    try {
      const global = this.#scopes.global;
      const response = await this.settingsFetch("/api/settings/global/acp-providers/detect", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedRevision: global.data!.diskRevision, config: global.draft })
      });
      const payload = await response.json() as JsonObject;
      if (!response.ok) this.state.errors = payload.errors ?? [{ path: "", message: payload.error ?? this.t("settings.providerDetectionFailed", "ACP 提供方检测失败") }];
      else {
        this.#providerDetection = Object.fromEntries((payload.results ?? []).map((result: JsonObject) => [result.id, result]));
        this.persistDetection();
        this.state.errors = payload.errors ?? [];
        this.state.notice = this.state.errors.length ? "" : this.t("settings.providerDetectionCompleted", "ACP 提供方检测完成。");
      }
    } finally { this.#detecting = false; this.render(); }
  }

  providerEntries(): JsonObject[] {
    const global = this.#scopes.global;
    const explicit = global.draft?.acp_providers ?? {};
    return (global.data?.acpProviderCatalog ?? []).map((definition: JsonObject) => ({
      id: definition.type, definition, explicit: Boolean(explicit[definition.type]),
      value: { ...this.defaultProvider(definition.type), ...(explicit[definition.type] ?? {}), type: definition.type, command: definition.defaultCommand }
    }));
  }

  defaultProvider(type: string): JsonObject {
    const definition = (this.#scopes.global.data?.acpProviderCatalog ?? []).find((candidate: JsonObject) => candidate.type === type);
    const value = definition?.defaultInstance ?? { type, command: definition?.defaultCommand ?? type, args: [], env: {}, startupTimeoutMs: 60000, idleTimeoutMs: 120000, maxRuntimeMs: null };
    return { type: value.type, command: value.command, args: [...(value.args ?? [])], env: { ...(value.env ?? {}) }, startup_timeout_ms: value.startupTimeoutMs ?? 60000, idle_timeout_ms: value.idleTimeoutMs ?? 120000, max_runtime_ms: value.maxRuntimeMs ?? null };
  }

  ensureProvider(id: string): JsonObject {
    const providers = this.#scopes.global.draft!.acp_providers ??= {};
    providers[id] ??= (() => { const value = this.defaultProvider(id); return { args: [...value.args], env: { ...value.env }, startup_timeout_ms: value.startup_timeout_ms, idle_timeout_ms: value.idle_timeout_ms, max_runtime_ms: value.max_runtime_ms }; })();
    return providers[id];
  }

  providerReferences(id: string): string[] {
    return (this.#scopes.global.data?.providerReferences?.[id] ?? []).map((reference: JsonObject) => `${reference.projectName} / ${reference.actorName?.trim() ? reference.actorName : reference.actorId}`);
  }

  providerStatus(id: string): string {
    const status = this.#providerDetection[id]?.status;
    const labels: Record<string, string> = {
      installed: this.t("settings.provider.detection.installed", "已安装"), version_unknown: this.t("settings.provider.detection.versionUnknown", "已找到 · 版本未知"),
      missing: this.t("settings.provider.detection.notInstalled", "未安装"), failed: this.t("settings.provider.detection.failedLabel", "检测失败"), pending_redetect: this.t("settings.pendingDetection", "待重新检测")
    };
    return labels[status] ?? this.t("settings.provider.detection.pending", "待检测");
  }

  providerPreview(provider: JsonObject): string {
    // Fixed launch arguments come from the server-side Provider adapter; the
    // edited arguments go between them, and the model token is localized here.
    const definition = (this.#scopes.global.data?.acpProviderCatalog ?? []).find((candidate: JsonObject) => candidate.type === provider.type);
    const preview = definition?.launchPreview ?? { before: [], after: [], env: {}, modelToken: "" };
    const model = `<${this.t("settings.participantModelPlaceholder", "参与者模型")}>`;
    const localize = (value: string) => preview.modelToken ? value.replaceAll(preview.modelToken, model) : value;
    const env = Object.entries(preview.env as Record<string, string>).map(([name, value]) => `${name}=${localize(value)}`);
    const args = [...env, provider.command, ...preview.before.map(localize), ...(provider.args ?? []), ...preview.after.map(localize)];
    return args.map(shellArgument).join(" ");
  }

  persistDetection(): void {
    const global = this.#scopes.global;
    localStorage.setItem(detectionKey, JSON.stringify({ diskRevision: global.data?.diskRevision, providerConfig: JSON.stringify(global.draft?.acp_providers ?? {}), detectedAt: Date.now(), results: this.#providerDetection }));
  }

  restoreDetection(): void {
    try {
      const cached = JSON.parse(localStorage.getItem(detectionKey) ?? "{}");
      const global = this.#scopes.global;
      if (cached.diskRevision === global.data?.diskRevision && cached.providerConfig === JSON.stringify(global.draft?.acp_providers ?? {}) && Date.now() - cached.detectedAt < 86_400_000) this.#providerDetection = cached.results ?? {};
      else this.#providerDetection = {};
    } catch { this.#providerDetection = {}; }
  }

  settingsFetch(url: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.#token) headers.set("authorization", `Bearer ${this.#token}`);
    const scopedUrl = this.#config.projectApiBase && (url === "/api/models/initialize" || url === "/api/settings/view-packages" || url === "/api/settings/project" || url.startsWith("/api/settings/project/") || url === "/api/settings/apps" || url.startsWith("/api/settings/apps/"))
      ? `${this.#config.projectApiBase}${url.slice(4)}`
      : url;
    return fetch(scopedUrl, { ...init, headers, signal: init.signal ? AbortSignal.any([this.#signal,init.signal]) : this.#signal });
  }

  fail(error: unknown): void {
    if (this.#signal.aborted) return;
    this.state.notice = error instanceof Error ? error.message : String(error);
    this.#loading = false;
    this.render();
  }

  t(key: string, fallback: string, params: Readonly<Record<string, string | number>> = {}): string {
    const candidate = this.#config.messages?.[key];
    const template = typeof candidate === "string"
      ? candidate
      : isPluralMessage(candidate)
        ? candidate[new Intl.PluralRules(this.#config.locale === "en" ? "en" : "zh-CN").select(Number(params.count)) === "one" ? "one" : "other"]
        : fallback;
    return template.replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? `{${name}}`));
  }
}

function destinationFromPath(pathname: string): { scope: ScopeName; module: string } {
  const parts = pathname.split("/").filter(Boolean);
  const settingsIndex = parts.indexOf("settings");
  const name = decodeURIComponent(parts[settingsIndex + 1] ?? "general") as SectionName;
  return sections[name] ?? sections.general;
}

function inputField(path: string, label: string, value: string, options: { type?: string; disabled?: boolean; min?: string; max?: string; commit?: boolean; placeholder?: string } = {}): string {
  const id = `settings-input-${safeId(path)}`;
  return `<div class="settings-field"><label for="${id}">${escapeHtml(label)}</label><input id="${id}" class="settings-input" data-field="${escapeAttr(path)}"${options.commit ? ' data-commit="true"' : ""} type="${options.type ?? "text"}" value="${escapeAttr(value)}"${options.placeholder ? ` placeholder="${escapeAttr(options.placeholder)}"` : ""}${options.disabled ? " disabled" : ""}${options.min ? ` min="${options.min}"` : ""}${options.max ? ` max="${options.max}"` : ""}></div>`;
}

function textAreaField(path: string, label: string, value: string): string {
  const id = `settings-textarea-${safeId(path)}`;
  return `<div class="settings-field wide"><label for="${id}">${escapeHtml(label)}</label><textarea id="${id}" data-field="${escapeAttr(path)}">${escapeHtml(value)}</textarea></div>`;
}

function selectField(path: string, label: string, value: string, options: Array<[string, string]>): string {
  const selected = options.find(([option]) => option === value)?.[1] ?? value;
  return `<div class="settings-field"><div class="settings-label">${escapeHtml(label)}</div><div class="settings-select-wrap">
    <button type="button" class="settings-select settings-select-trigger" role="combobox" aria-label="${escapeAttr(label)}" aria-haspopup="listbox" aria-expanded="false" data-select-field="${escapeAttr(path)}"><span>${escapeHtml(selected)}</span><span class="settings-select-caret" aria-hidden="true">⌄</span></button>
    <div class="settings-select-menu" role="listbox" aria-label="${escapeAttr(label)}" hidden>${options.map(([option, name]) => `<button type="button" class="settings-select-option" role="option" aria-selected="${String(option === value)}" data-select-option="${escapeAttr(path)}" data-value="${escapeAttr(option)}">${escapeHtml(name)}</button>`).join("")}</div>
  </div></div>`;
}

function multiSelectField(
  path: string,
  label: string,
  options: Array<{ identity: string; label: string; packageIdentity: string }>,
  selected: ReadonlySet<string>
): string {
  if (!options.length) return emptyExtensionSelection();
  const selectedLabels = options.filter(option => selected.has(option.identity)).map(option => option.label);
  return `<details class="settings-multiselect" data-multiselect-field="${escapeAttr(path)}"><summary class="settings-select settings-multiselect-trigger" aria-label="${escapeAttr(label)}"><span data-multiselect-summary title="${escapeAttr(selectedLabels.join("、"))}">${escapeHtml(multiSelectSummary(selectedLabels))}</span><span class="settings-select-caret" aria-hidden="true">⌄</span></summary><div class="settings-multiselect-menu" role="listbox" aria-label="${escapeAttr(label)}" aria-multiselectable="true">${options.map(option => `<label class="settings-multiselect-option" role="option" aria-selected="${String(selected.has(option.identity))}"><input type="checkbox" data-project-view-slot-list="${escapeAttr(path)}" data-value="${escapeAttr(option.identity)}" data-label="${escapeAttr(option.label)}" data-package-identity="${escapeAttr(option.packageIdentity)}"${selected.has(option.identity) ? " checked" : ""}><span>${escapeHtml(option.label)}</span></label>`).join("")}</div></details>`;
}

function emptyExtensionSelection(): string {
  return `<div class="settings-select settings-select-disabled muted">暂无可选扩展，使用系统默认</div>`;
}

function multiSelectSummary(labels: readonly string[]): string {
  if (!labels.length) return "未选择";
  if (labels.length === 1) return labels[0]!;
  return `已选择 ${labels.length} 项`;
}

function readOnly(label: string, value: unknown): string { return `<div class="settings-field"><div class="settings-label">${escapeHtml(label)}</div><div class="mono">${escapeHtml(String(value ?? ""))}</div></div>`; }
function empty(message: string): string { return `<div class="empty">${escapeHtml(message)}</div>`; }
function pill(label: string, tone = "", extra = ""): string { return `<span class="pill ${escapeAttr(tone)} ${escapeAttr(extra)}">${escapeHtml(label)}</span>`; }
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function safeId(value: string): string { return value.replace(/[^A-Za-z0-9_-]/g, "-"); }
function compact(value: unknown): string { const text = value === undefined ? "未设置" : typeof value === "string" ? value : JSON.stringify(value); return text.length > 90 ? `${text.slice(0, 87)}...` : text; }
function viewUrl(view: JsonObject): string { return `http://${view?.host ?? "127.0.0.1"}:${Number(view?.port ?? 0)}`; }
function setOptional(target: JsonObject, key: string, value: string): void { if (value.trim()) target[key] = value; else delete target[key]; }
function toggleSet(set: Set<string>, value: string, enabled: boolean): void { if (enabled) set.add(value); else set.delete(value); }
function toggleValue(values: string[], value: string, enabled: boolean): string[] {
  const next = values.filter(candidate => candidate !== value);
  if (enabled) next.push(value);
  return next.sort();
}
function viewSlotLabel(slotId: string): [string, string] {
  return ({
    "navigation.primary@1": ["主导航", "左侧一级导航入口"],
    "navigation.secondary@1": ["次级导航", "当前模块的二级导航"],
    "content.list@1": ["内容列表", "页面左侧或列表区域"],
    "search.providers@1": ["全局搜索来源", "加入全局搜索的数据来源"],
    "header.title@1": ["页面标题", "标题、说明和面包屑"],
    "header.actions@1": ["页面操作", "标题栏右侧的操作按钮"],
    "side.panel@1": ["侧边面板", "页面辅助信息面板"],
    "header.account@1": ["账户区域", "顶部账户与身份区域"],
    "sidebar.footer@1": ["侧栏底部", "侧栏底部状态与入口"],
    "home.attention@1": ["首页待处理", "首页需要关注的事项"],
    "home.continue@1": ["首页继续处理", "首页可继续的工作"],
    "home.modules@1": ["首页模块", "首页模块入口"],
    "main.view@1": ["主内容区域", "路由对应的主要页面内容"],
    "overlay@1": ["浮层", "对话框与抽屉内容"],
    "styles.global@1": ["全局样式", "可同时使用多个扩展包提供的全局样式"],
    "content.document@1:default": ["公共组件 / 内容画布", "记忆与运行共用的内容容器"],
    "content.flow@1:default": ["公共组件 / 流程展示", "记忆与运行共用的步骤、分支和循环"],
    "content.disclosure@1:default": ["公共组件 / 折叠字段", "共用的字段标题、数量及展开正文"],
    "org.memsphere.memory.page.presentation@1:page": ["记忆模块 / 整体页面", "整个记忆模块页面"],
    "org.memsphere.memory.detail.renderer@1:detail": ["记忆模块 / 详情正文", "单条记忆的内容区域"],
    "org.memsphere.run.page.presentation@1:page": ["运行模块 / 整体页面", "整个运行模块页面"],
    "org.memsphere.run.artifact.renderer@1:artifact": ["运行模块 / 产物正文", "运行产物的内容区域"]
  } as Record<string, [string, string]>)[slotId] ?? [slotId, "扩展包提供的界面位置"];
}
function shellArgument(value: unknown): string { const text = String(value); return /^[A-Za-z0-9_./:=+-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`; }
function isPluralMessage(value: unknown): value is { one: string; other: string } { return Boolean(value && typeof value === "object" && typeof (value as JsonObject).one === "string" && typeof (value as JsonObject).other === "string"); }
function escapeAttr(value: unknown): string { return escapeHtml(String(value)).replace(/`/g, "&#96;"); }
function escapeHtml(value: unknown): string { return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\"/g, "&quot;").replace(/'/g, "&#39;"); }

const styles = `
  .app-settings-page {display:grid;gap:var(--mem-view-space-4);min-width:0;}
  .app-settings-page > header {display:grid;gap:12px;justify-items:start;}
  .app-settings-page > h2,.app-settings-page > p,.app-settings-page > header > h2,.app-settings-item > h3,.app-settings-item > p {margin:0;overflow-wrap:anywhere;}
  .app-settings-page > header > h2 {font-size:22px;font-weight:600;line-height:1.35;}
  .app-settings-identity {display:flex;flex-wrap:wrap;gap:6px 20px;margin:0;font-size:12px;line-height:1.5;}
  .app-settings-identity > div {display:flex;flex-wrap:wrap;gap:6px;min-width:0;}
  .app-settings-identity dt {color:var(--mem-view-color-text-muted);}
  .app-settings-identity dd {margin:0;overflow-wrap:anywhere;}
  .app-settings-body {display:flex;flex-direction:column;align-items:flex-start;gap:16px;min-width:0;}
  .app-settings-body > .mem-view-settings-form {width:100%;}
  .app-settings-body > h3,.app-settings-body > p,.app-settings-body > pre {margin:0;}
  .app-settings-body > h3 {font-size:14px;font-weight:600;}
  .app-settings-page > .app-settings-save-state {color:var(--mem-view-color-text-muted);font-size:12px;line-height:1.6;}
  .app-settings-actions {display:flex;flex-wrap:wrap;gap:var(--mem-view-space-2);}
  .app-settings-page [hidden] {display:none;}
  .app-settings-item {padding:var(--mem-view-space-5);border:1px solid var(--mem-view-color-border);border-radius:var(--mem-view-radius-lg);background:var(--mem-view-color-surface);display:grid;gap:var(--mem-view-space-3);justify-items:start;}

  .memsphere-settings { --surface:var(--mem-view-color-surface);--line:var(--mem-view-color-border);--soft:var(--mem-view-color-subtle);--text:var(--mem-view-color-text);--muted:var(--mem-view-color-text-muted);--accent:var(--mem-view-color-accent);--accent-soft:var(--mem-view-color-accent-soft);--danger:var(--mem-view-color-danger);--shadow:var(--mem-view-shadow-card); display:grid;grid-template-columns:240px minmax(0,1fr);min-height:calc(100vh - 82px);background:var(--mem-view-color-canvas);color:var(--text);font:14px/1.45 ui-sans-serif,system-ui,sans-serif;box-sizing:border-box }
  .memsphere-settings.settings-list-surface,.memsphere-settings.settings-detail-surface{display:block;min-height:100%;background:transparent}.settings-list-surface .settings-sidebar{min-height:100%;border-right:0;background:transparent;padding:0 8px 12px}.settings-detail-surface .settings-content{width:100%;max-width:980px;min-height:100%;margin:0 auto}.settings-detail-surface .settings-page-header{display:none}
  .memsphere-settings * { box-sizing:border-box } .settings-sidebar{padding:24px 16px;border-right:1px solid var(--line);background:var(--mem-view-color-subtle)}.settings-content{min-width:0;padding:22px 28px 48px}.settings-page-header h2{margin:0;font-size:24px}.settings-page-header p{margin:5px 0 22px;color:var(--muted)}
  .settings-list-header{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:19px 10px 10px}.settings-list-header small{display:block;margin-bottom:4px;color:var(--mem-view-color-text-muted);font-size:10px;font-weight:700;letter-spacing:.09em;text-transform:uppercase}.settings-list-header h2{margin:0;font-size:18px;line-height:1.3;letter-spacing:-.02em}.settings-list-header button{display:grid;width:32px;height:32px;place-items:center;border:0;border-radius:8px;background:transparent;cursor:pointer}.settings-list-header button:hover{background:var(--mem-view-color-subtle)}.settings-list-header button img{width:17px;height:17px;opacity:.7}.settings-local-search{display:flex;height:36px;align-items:center;gap:7px;margin:0 6px 10px;border:1px solid var(--mem-view-color-border);border-radius:9px;background:var(--mem-view-color-subtle);padding:0 10px;color:var(--mem-view-color-text-muted)}.settings-local-search:focus-within{border-color:var(--mem-view-color-border-strong);box-shadow:0 0 0 3px var(--mem-view-color-focus-ring)}.settings-local-search img{width:16px;height:16px;opacity:.55}.settings-local-search input{width:100%;min-width:0;border:0;outline:0;background:transparent;font-size:12px;color:var(--mem-view-color-text)}.settings-record-list{display:grid;gap:2px}.settings-record{display:grid;min-height:66px;grid-template-columns:34px minmax(0,1fr) 14px;align-items:start;gap:9px;border-radius:10px;padding:10px 9px}.settings-record:hover{background:var(--mem-view-color-subtle)}.settings-record.active{background:var(--mem-view-color-accent-soft)}.settings-record-icon{display:grid;width:34px;height:34px;place-items:center;border-radius:10px;background:var(--mem-view-color-subtle)}.settings-record.active .settings-record-icon{background:var(--mem-view-color-surface)}.settings-record-icon img{width:18px;height:18px;opacity:.72}.settings-record strong,.settings-record small,.settings-record p{display:block;overflow:hidden;margin:0;text-overflow:ellipsis;white-space:nowrap}.settings-record strong{font-size:13px;line-height:1.35}.settings-record small{margin-top:3px;color:var(--mem-view-color-text-muted);font-size:10px}.settings-record p{margin-top:5px;color:var(--mem-view-color-text-muted);font-size:11px}.settings-record-caret{width:14px;height:14px;margin-top:8px;opacity:.55;transform:rotate(-90deg)}.settings-list-footer{margin-top:auto;border-top:1px solid var(--mem-view-color-border);padding:10px 9px;color:var(--mem-view-color-text-muted);font-size:10px}
  .settings-nav-group{overflow:hidden;margin-bottom:12px;border:1px solid var(--line);border-radius:7px;background:var(--surface)}.settings-nav-group.active{border-color:var(--mem-view-color-border-strong)}.settings-nav-heading{padding:9px 10px;background:var(--soft);color:var(--muted);font-size:11px;font-weight:700;text-transform:uppercase}.settings-nav-items{display:grid;gap:2px;padding:4px}.settings-nav-item{border:0;border-radius:4px;background:transparent;padding:8px 9px;text-align:left;font-weight:600;color:var(--text);cursor:pointer}.settings-nav-item:hover{background:var(--soft)}.settings-nav-item.active{background:var(--accent-soft);color:var(--mem-view-color-accent)}
  .settings-layout{display:grid;min-width:0;gap:14px;max-width:1120px}.settings-section{min-width:0;background:var(--surface);border:1px solid var(--line);border-radius:12px;box-shadow:var(--mem-view-shadow-card);padding:21px 22px}.settings-section h3{margin:0 0 14px;font-size:17px}.settings-section h4{margin:18px 0 8px;font-size:14px}.settings-section-head{display:flex;gap:12px;align-items:center;justify-content:space-between;margin-bottom:14px}.settings-section-head h3{margin:0}.settings-section-subtitle{margin:4px 0 0;color:var(--muted);font-size:12px}
  .settings-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 16px}.settings-compact-grid{grid-template-columns:repeat(auto-fit,minmax(240px,360px));justify-content:start}.settings-participant-basic{grid-template-columns:repeat(3,minmax(0,1fr))}.settings-field{display:grid;gap:6px;min-width:0}.settings-field.wide{grid-column:1/-1}.settings-field>label,.settings-label{color:var(--mem-view-color-text);font-size:12px;font-weight:700}.settings-input,.settings-select,.settings-field textarea{width:100%;min-width:0;border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--text);padding:8px 10px;outline:none}.settings-field textarea{min-height:92px;resize:vertical}.settings-input:focus,.settings-select:focus,.settings-field textarea:focus{border-color:var(--accent);box-shadow:0 0 0 3px var(--mem-view-color-focus-ring)}.settings-input:disabled{border-style:dashed;background:var(--soft);color:var(--muted)}.settings-select-wrap{position:relative;min-width:0}.settings-select-trigger,.settings-multiselect-trigger{display:flex;align-items:center;justify-content:space-between;gap:8px;text-align:left;cursor:pointer}.settings-select-caret{color:var(--muted)}.settings-select-disabled{cursor:not-allowed;background:var(--soft)}.settings-select-menu{position:absolute;top:calc(100% + 4px);right:0;left:0;z-index:40;display:grid;gap:2px;max-height:240px;overflow-y:auto;padding:4px;border:1px solid var(--line);border-radius:6px;background:var(--surface);box-shadow:var(--mem-view-shadow-popover)}.settings-select-menu[data-placement="top"]{top:auto;bottom:calc(100% + 4px)}.settings-select-menu[hidden]{display:none}.settings-select-option{width:100%;border:0;border-radius:4px;background:transparent;color:var(--text);padding:7px 8px;text-align:left;cursor:pointer}.settings-select-option:hover,.settings-select-option:focus-visible{outline:0;background:var(--soft)}.settings-select-option[aria-selected="true"]{background:var(--accent-soft);color:var(--mem-view-color-accent)}.settings-multiselect{min-width:0}.settings-multiselect>summary{list-style:none}.settings-multiselect>summary::-webkit-details-marker{display:none}.settings-multiselect-menu{display:grid;gap:2px;max-height:220px;overflow-y:auto;margin-top:4px;padding:4px;border:1px solid var(--line);border-radius:6px;background:var(--surface);box-shadow:var(--mem-view-shadow-popover)}.settings-multiselect-option{display:flex;align-items:flex-start;gap:8px;border-radius:4px;padding:8px;cursor:pointer}.settings-multiselect-option:hover,.settings-multiselect-option:focus-within,.settings-multiselect-option[aria-selected="true"]{background:var(--accent-soft)}.settings-multiselect-option input{width:16px;height:16px;margin:1px 0 0;accent-color:var(--accent)}
  .settings-status{display:flex;gap:8px;flex-wrap:wrap;align-items:center}.pill{display:inline-flex;border:1px solid var(--line);border-radius:999px;background:var(--mem-view-color-surface);padding:2px 8px;color:var(--muted);font-size:12px}.pill.done{border-color:var(--mem-view-color-success);background:var(--mem-view-color-success-soft);color:var(--mem-view-color-success)}.pill.warn{border-color:var(--mem-view-color-warning);background:var(--mem-view-color-warning-soft);color:var(--mem-view-color-warning)}.pill.strong{font-weight:700}.settings-actions,.settings-participant-actions{display:flex;gap:8px;justify-content:flex-end}.btn{border:1px solid var(--line);border-radius:6px;background:var(--surface);color:var(--text);padding:8px 12px;cursor:pointer}.btn:hover{background:var(--soft)}.btn.primary{border-color:var(--accent);background:var(--accent);color:var(--mem-view-color-on-accent)}.btn.danger{color:var(--danger)}.btn:disabled{cursor:not-allowed;opacity:.5}
  .settings-check{display:flex;gap:8px;align-items:flex-start}.settings-check input{width:16px;height:16px;margin-top:2px;accent-color:var(--accent)}.settings-default-toggle{margin-top:14px}.settings-token-management{margin-top:28px;padding-top:24px;border-top:1px solid var(--line)}.settings-token-management h4{margin:0 0 6px;font-size:16px}.settings-token-editor{display:flex;align-items:end;gap:12px;margin-top:18px}.settings-token-editor .settings-field{flex:1;margin:0}.settings-token-buttons{display:flex;gap:8px;padding-bottom:1px;white-space:nowrap}.settings-help,.settings-error{font-size:12px;overflow-wrap:anywhere}.settings-help{color:var(--muted)}.settings-error{color:var(--danger)}.settings-notice{border-left:3px solid var(--accent);padding:10px 12px;background:var(--accent-soft)}.settings-token{max-width:520px}.settings-token .btn{margin-top:14px}.empty{padding:30px;border:1px dashed var(--line);border-radius:8px;color:var(--muted);text-align:center}.settings-installed-packages{border:1px solid var(--line);border-radius:8px;overflow:hidden}.settings-view-package{padding:16px}.settings-view-package+.settings-view-package{border-top:1px solid var(--line)}.settings-view-package .settings-section-head{align-items:flex-start;margin-bottom:0}.settings-view-package .settings-section-head>.btn{flex:none;white-space:nowrap}.settings-package-title{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.settings-package-path{display:grid;grid-template-columns:auto minmax(0,1fr);gap:8px;margin:7px 0 0;color:var(--muted);font-size:12px}.settings-package-path span{white-space:nowrap}.settings-package-path code{min-width:0}.settings-package-summary{display:flex;align-items:center;justify-content:space-between;gap:12px;margin:14px 0 10px;color:var(--muted)}.settings-table-wrap{width:100%;min-width:0;overflow-x:auto;border:1px solid var(--line);border-radius:8px}.settings-config-table{width:100%;border-collapse:collapse;min-width:620px}.settings-config-table th,.settings-config-table td{padding:11px 12px;border-bottom:1px solid var(--line);text-align:left;vertical-align:top}.settings-config-table th{background:var(--soft);color:var(--muted);font-size:12px;font-weight:600}.settings-config-table tbody tr:last-child td{border-bottom:0}.settings-config-table td:first-child{width:28%}.settings-config-table td:first-child small{display:block;margin-top:3px;color:var(--muted);font-weight:400}.settings-config-table td:nth-child(2){width:18%;color:var(--muted)}.settings-config-table .settings-field{margin:0}.settings-config-table .settings-label{display:none}
  .settings-participants,.settings-providers{border-top:1px solid var(--line)}.settings-participant{border-bottom:1px solid var(--line)}.settings-participant>summary{list-style:none}.settings-participant>summary::-webkit-details-marker{display:none}.settings-participant-summary{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:center;min-height:58px;padding:10px 4px;cursor:pointer}.settings-participant-summary:hover{background:var(--mem-view-color-subtle)}.settings-participant-summary-meta{margin-top:5px;color:var(--muted);font-size:12px;overflow-wrap:anywhere}.settings-participant-body{padding:2px 4px 18px}.settings-permissions{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px 14px}.settings-permission{border-left:2px solid var(--line);padding-left:9px}.settings-permission p{margin:3px 0 0 24px;color:var(--muted);font-size:12px}.settings-provider-preview{margin:12px 0 0;padding:10px 12px;border:1px solid var(--line);border-radius:6px;background:var(--mem-view-color-subtle);overflow-wrap:anywhere}.settings-change-list{display:grid;min-width:0;gap:8px;padding:0;list-style:none}.settings-change-list li{min-width:0;border-left:3px solid var(--accent);padding:7px 10px;background:var(--mem-view-color-subtle);overflow-wrap:anywhere}.settings-code{width:100%;min-width:0;max-width:100%;max-height:440px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word;background:var(--mem-view-color-subtle);border:1px solid var(--line);border-radius:6px;padding:12px}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere}.muted{color:var(--muted)}
  .memsphere-settings .settings-model-info { display:grid; gap:var(--mem-view-space-2); margin:var(--mem-view-space-4) 0 0; min-width:0; }
  .memsphere-settings .settings-model-info dt { margin:0; color:var(--mem-view-color-text-muted); font-size:var(--mem-view-font-size-sm); font-weight:600; }
  .memsphere-settings .settings-model-info dd { margin:0 0 var(--mem-view-space-3); min-width:0; overflow-wrap:anywhere; }
  .settings-store-header,.settings-credential-row{display:flex;justify-content:space-between;align-items:center;gap:20px}.settings-store-heading,.settings-credential-heading{min-width:0;flex:1;overflow-wrap:anywhere}.settings-store-heading strong{font-size:16px}.settings-store-heading p{margin:8px 0 0}.settings-row-actions{display:flex;align-items:center;gap:12px;flex:none}.settings-row-actions .btn{flex:none}.settings-store-disclosure{display:none}.settings-store-detail>.settings-store-type{display:inline-block;margin-top:12px}.settings-store-detail{border-top:1px solid var(--line);margin-top:16px;padding-top:4px}
  .settings-store-facts{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 24px;margin:16px 0}.settings-store-facts dt{font-size:12px;color:var(--muted);margin-bottom:4px}.settings-store-facts dd{margin:0;overflow-wrap:anywhere}.settings-store-type{font-size:12px;border-radius:16px;background:var(--soft);padding:5px 10px;white-space:nowrap}.settings-store-credentials{border-top:1px solid var(--line);padding-top:16px}.settings-store-credentials h4{margin:0 0 12px}.settings-store-footer{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-top:12px}.settings-store-group{border:0;border-top:1px solid var(--line);margin:20px 0 0;padding:16px 0 0;min-width:0}.settings-store-group legend{font-weight:600;padding-right:12px}.settings-store-policy{background:var(--soft);border-radius:6px;padding:12px;line-height:1.6}.settings-credential-item{border-top:1px solid var(--line)}.settings-credential-row{padding:14px 0}.settings-credential-heading{display:grid;gap:5px}.settings-credential-editor{width:100%;border-top:1px solid var(--line);padding:16px 0;margin-bottom:4px}.settings-credential-editor .settings-grid{gap:14px 20px}.settings-store-form .settings-grid{gap:12px 20px}
  @media(max-width:760px){.settings-store-header,.settings-credential-row{gap:12px}.settings-row-actions{gap:8px}.settings-store-facts{grid-template-columns:minmax(0,1fr)}.settings-store-footer{align-items:flex-start;flex-direction:column}}
  .ss-section h4{margin:20px 0 4px;font-size:14px}.ss-section>.settings-section-head .btn{white-space:nowrap;flex:none}.ss-section h4+.settings-help{margin:0 0 10px}.ss-list{list-style:none;margin:0;padding:0;border:1px solid var(--line);border-radius:10px;overflow:hidden}.ss-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;align-items:start;padding:14px 16px;border-top:1px solid var(--line)}.ss-row:first-child{border-top:0}.ss-main{min-width:0}.ss-title{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.ss-title strong{font-size:15px}.ss-summary{margin-top:4px;color:var(--muted);font-size:13px;overflow-wrap:anywhere}.ss-provides{display:block;margin-top:2px}.ss-details{margin-top:8px}.ss-details>summary{cursor:pointer;color:var(--muted);font-size:13px;width:max-content}.ss-members{width:100%;border-collapse:collapse;margin-top:8px;font-size:13px}.ss-members td{padding:6px 8px;border-top:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere}.ss-members td:first-child{width:40%}.ss-muted{color:var(--muted)}.ss-error-text{color:var(--danger)}.ss-warning{margin:0 0 10px;padding:10px 12px;border-radius:8px;background:var(--mem-view-color-warning-soft,var(--soft));color:var(--text)}.btn-link{border:0;background:none;padding:0;color:var(--accent);cursor:pointer;font:inherit;text-decoration:underline}
  .ss-store-list .ss-row{display:block}.ss-store-head{display:flex;justify-content:space-between;align-items:flex-start;gap:12px}.ss-store .settings-store-detail{margin-top:12px}.ss-primary{min-width:84px;justify-content:center}.ss-stop{margin:10px 0 0}.ss-stop .btn{margin-left:8px}
  .ss-overlay{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--mem-view-color-overlay,rgba(0,0,0,.35))}.ss-dialog{display:flex;flex-direction:column;width:min(640px,100%);max-height:min(88vh,900px);background:var(--surface);border:1px solid var(--line);border-radius:12px;box-shadow:var(--mem-view-shadow-overlay,0 12px 40px rgba(0,0,0,.2))}.ss-dialog.wide{width:min(1040px,100%)}.ss-dialog>header,.ss-dialog>footer{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:14px 20px}.ss-dialog>header{border-bottom:1px solid var(--line)}.ss-dialog>header h3{margin:0;font-size:16px;overflow-wrap:anywhere}.ss-dialog>footer{justify-content:flex-end;border-top:1px solid var(--line)}.ss-dialog-body{overflow:auto;padding:16px 20px;display:grid;gap:16px}.ss-step h4{display:flex;align-items:center;gap:8px;margin:0 0 10px;font-size:14px}.ss-step-n{display:inline-flex;align-items:center;justify-content:center;width:20px;height:20px;border-radius:50%;background:var(--accent);color:var(--mem-view-color-on-accent,#fff);font-size:12px}.ss-step ul{margin:0 0 10px;padding-left:20px;line-height:1.7}.ss-replace{color:var(--text)}.ss-change-summary li{font-weight:500}.ss-warnings{color:var(--mem-view-color-warning,var(--text))}.ss-warnings li::marker{content:"⚠  "}.ss-advanced{margin-top:10px}.ss-advanced>summary{cursor:pointer;color:var(--muted);font-size:13px}.ss-scope{display:block;font-size:12px;font-weight:400}.ss-where{margin:12px 0 0;padding:10px 12px;border-radius:8px;background:var(--soft);font-size:13px;overflow-wrap:anywhere}.ss-error{margin:0;padding:10px 12px;border-radius:8px;background:var(--mem-view-color-danger-soft,var(--soft));color:var(--danger);overflow-wrap:anywhere}
  .ss-editor{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:20px}.ss-editor textarea{min-height:320px}.ss-editor-output h4{margin:0 0 8px}.ss-rendered{list-style:none;margin:0;padding:0;display:grid;gap:8px}.ss-rendered li{padding:10px 12px;border:1px solid var(--line);border-radius:8px;font-size:13px;overflow-wrap:anywhere}.ss-config{display:block;margin-top:4px;font-size:12px;white-space:pre-wrap}
  @media(max-width:760px){.ss-row{grid-template-columns:minmax(0,1fr)}.ss-row>.settings-row-actions{flex-wrap:wrap}.ss-overlay{padding:0;align-items:stretch}.ss-dialog,.ss-dialog.wide{width:100%;max-height:none;border-radius:0}.ss-editor{grid-template-columns:minmax(0,1fr)}.ss-editor textarea{min-height:200px}.ss-members td:first-child{width:auto}}
  @media(max-width:760px){.memsphere-settings{grid-template-columns:1fr}.settings-sidebar{border-right:0;border-bottom:1px solid var(--line)}.settings-content{padding:18px 16px 36px}.settings-grid,.settings-compact-grid,.settings-participant-basic,.settings-permissions{grid-template-columns:minmax(0,1fr)}.settings-section{padding:14px}.settings-section-head{align-items:flex-start}.settings-token-editor,.settings-token-buttons{align-items:stretch;flex-direction:column}.settings-token-buttons .btn{width:100%}}
  [data-view-theme-mode="dark"] .memsphere-settings .btn.primary { background:color-mix(in srgb,var(--mem-view-color-accent) 45%,var(--mem-view-color-canvas)); color:var(--mem-view-color-text); }
  [data-view-theme-mode="dark"] .memsphere-settings .btn.primary:hover:not(:disabled) { background:color-mix(in srgb,var(--mem-view-color-accent) 55%,var(--mem-view-color-canvas)); color:var(--mem-view-color-text); }
`;
