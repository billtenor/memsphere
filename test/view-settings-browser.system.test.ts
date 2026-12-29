import { browserScope } from "./helpers/browser.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test, { type TestContext } from "node:test";
import { type Page } from "playwright";
import type { MemsphereConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";
import { currentMemorySyntax } from "../src/memory/syntax.js";

test("Settings browser preserves omitted sections and stays responsive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-settings-browser-"));
  const config = await settingsConfigFixture(dir, "127.0.0.1");
  const server = createViewServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const browser = await browserScope();

  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5_000);
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}`, { waitUntil: "domcontentloaded", timeout: 15_000 });
    const settingsButton = page.locator('[data-view-slot="sidebar.footer"]').getByRole("button", { name: "设置", exact: true });
    await settingsButton.waitFor({ timeout: 15_000 });
    const settingsButtonBox = await settingsButton.boundingBox();
    const sidebarBox = await page.locator(".view-shell-sidebar").boundingBox();
    assert.ok(settingsButtonBox && sidebarBox, JSON.stringify({ settingsButtonBox, sidebarBox }));
    assert.ok(settingsButtonBox.width >= 54);
    assert.ok(settingsButtonBox.height >= 44);
    assert.ok(sidebarBox.y + sidebarBox.height >= 840);
    assert.equal(await page.locator("#view-shell-project-trigger").isVisible(), true);
    await page.locator("#view-shell-project-trigger").click();
    await page.getByRole("menuitem", { name: /项目详情/ }).click();
    const projectDetails = page.getByRole("dialog", { name: "项目详情" });
    await projectDetails.waitFor();
    assert.equal((await projectDetails.locator('[data-project-detail="name"]').textContent())?.trim(), "demo");
    assert.equal((await projectDetails.locator('[data-project-detail="store"]').textContent())?.trim(), "managed");
    assert.match((await projectDetails.locator('[data-project-detail="root"]').textContent()) ?? "", /demo/);
    await projectDetails.getByRole("button", { name: "关闭", exact: true }).click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.equal((await settingsButton.textContent())?.trim(), "设置");
    assert.match(await settingsButton.locator(".mem-view-system-icon").getAttribute("style") ?? "", /gear-six\.svg/);
    await settingsButton.click();
    assert.equal(new URL(page.url()).pathname, "/projects/demo/settings/general");
    await page.locator("#memsphere-view-root .settings-detail-surface").waitFor();

    const settingsNav = page.locator('[data-view-slot="navigation.secondary"]');
    const generalSettings = settingsNav.getByRole("button", { name: "常规", exact: true });
    const participantSettings = settingsNav.getByRole("button", { name: "参与者配置", exact: true });
    await participantSettings.waitFor();
    assert.equal(await generalSettings.getAttribute("aria-current"), "page");
    assert.equal(await settingsNav.getByRole("button", { name: "概览", exact: true }).count(), 0);
    assert.equal(await settingsNav.getByRole("button", { name: "项目", exact: true }).count(), 0);
    assert.equal(await page.locator('[data-view-shell]').getAttribute("data-view-content-list"), "false");
    assert.equal(await page.locator(".view-shell-list-panel").evaluate(element => getComputedStyle(element).display), "none");
    await settingsNav.getByRole("button", { name: "界面服务", exact: true }).click();
    await page.getByRole("heading", { name: "界面服务", exact: true, level: 3 }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/projects/demo/settings/view");
    assert.equal(await page.getByText("当前运行地址").count(), 0);
    assert.equal(await page.getByText("保存并重启后地址").count(), 0);
    await participantSettings.click();
    assert.equal(new URL(page.url()).pathname, "/projects/demo/settings/participants");
    await page.goBack();
    await page.getByRole("heading", { name: "界面服务", exact: true, level: 3 }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/projects/demo/settings/view");
    await page.goForward();
    await participantSettings.and(page.locator('[aria-current="page"]')).waitFor();
    assert.equal(new URL(page.url()).pathname, "/projects/demo/settings/participants");
    const directSettings = await browser.newPage();
    await directSettings.goto(`http://127.0.0.1:${port}/settings/project`, { waitUntil: "networkidle" });
    await directSettings.locator(".settings-page-header h2", { hasText: "demo 项目设置" }).waitFor({ state: "attached" });
    await directSettings.close();
    await generalSettings.click();
    await page.getByText("工作语言", { exact: true }).waitFor();
    assert.equal(await page.getByText("工作语言", { exact: true }).count(), 1);
    await page.getByRole("combobox", { name: "工作语言" }).click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    assert.match(await page.locator("#settings-status").textContent() ?? "", /未保存修改/);
    await participantSettings.click();
    await generalSettings.click();
    assert.equal((await page.getByRole("combobox", { name: "工作语言" }).textContent())?.trim(), "English⌄");
    assert.match(await page.locator("#settings-status").textContent() ?? "", /未保存修改/);
    await page.getByRole("button", { name: "重新读取", exact: true }).click();
    await participantSettings.click();
    await page.getByRole("button", { name: "保存", exact: true }).click();

    await page.getByRole("heading", { name: "确认配置变更" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "确认保存" }).isDisabled(), true);
    assert.equal(await page.locator(".settings-change-list").textContent(), "没有配置变化。");
    await page.getByRole("button", { name: "返回编辑" }).click();
    assert.match(await page.locator("#settings-status").textContent() ?? "", /已保存/);
    assert.doesNotMatch(await page.locator("#settings-status").textContent() ?? "", /磁盘配置|运行配置|错误 0/);

    await page.getByRole("button", { name: "启用参与者配置" }).click();
    assert.equal(await page.getByText("执行者", { exact: true }).count(), 1);
    assert.equal(await page.getByText("Runner", { exact: true }).count(), 0);
    let runnerParticipant = page.locator(".settings-participant").first();
    await runnerParticipant.locator("summary").click();
    await runnerParticipant.getByRole("checkbox", { name: "artifact.read", exact: true }).check();
    runnerParticipant = page.locator(".settings-participant").first();
    assert.equal(
      await runnerParticipant.getByRole("checkbox", { name: "artifact.read", exact: true }).isChecked(),
      true
    );
    assert.equal(await runnerParticipant.getByRole("button", { name: "删除", exact: true }).isDisabled(), true);
    await page.getByRole("button", { name: "添加参与者" }).click();
    let participant = page.locator(".settings-participant").last();
    const editableId = participant.getByLabel("ID", { exact: true });
    await editableId.click();
    await editableId.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await editableId.pressSequentially("traex-new");
    assert.equal(await editableId.inputValue(), "traex-new");
    assert.equal(await editableId.evaluate(element => document.activeElement === element), true);
    await editableId.press("Tab");
    participant = page.locator(".settings-participant").last();
    assert.equal(await participant.getByLabel("ID", { exact: true }).inputValue(), "traex-new");
    await participant.getByRole("combobox", { name: "类型", exact: true }).click();
    await participant.getByRole("option", { name: "Agent", exact: true }).click();
    participant = page.locator(".settings-participant").last();
    assert.equal(await participant.getByText("ACP 提供方", { exact: true }).count(), 1);
    assert.equal(await participant.getByText("模型", { exact: true }).count(), 1);
    assert.equal(await participant.getByText("Prompt version", { exact: true }).count(), 0);
    assert.equal(await participant.getByText("Command", { exact: true }).count(), 0);
    assert.equal(await participant.getByText("Args（每行一个）", { exact: true }).count(), 0);
    const provider = participant.getByRole("combobox", { name: "ACP 提供方", exact: true });
    assert.equal((await provider.textContent())?.trim(), "traex · Traex · 待检测⌄");
    await provider.click();
    const providerMenu = participant.getByRole("listbox", { name: "ACP 提供方", exact: true });
    const providerBox = await provider.boundingBox();
    const providerMenuBox = await providerMenu.boundingBox();
    assert.ok(providerBox && providerMenuBox);
    assert.ok(providerMenuBox.y >= providerBox.y + providerBox.height);
    assert.ok(Math.abs(providerMenuBox.width - providerBox.width) < 2);
    await page.keyboard.press("Escape");
    assert.match(await page.locator("#settings-status").textContent() ?? "", /未保存修改/);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const idBox = await participant.getByLabel("ID", { exact: true }).boundingBox();
    const typeBox = await participant.getByRole("combobox", { name: "类型", exact: true }).boundingBox();
    const nameBox = await participant.getByLabel("名称", { exact: true }).boundingBox();
    const promptBox = await participant.getByLabel("系统提示词", { exact: true }).boundingBox();
    assert.ok(idBox && typeBox && nameBox && idBox.width <= 360);
    assert.ok(Math.abs(idBox.y - typeBox.y) < 2);
    assert.ok(Math.abs(idBox.y - nameBox.y) < 2);
    assert.ok(promptBox && promptBox.width > idBox.width * 2);
    await page.setViewportSize({ width: 390, height: 844 });

    await generalSettings.click();
    await page.getByRole("combobox", { name: "工作语言" }).click();
    await page.getByRole("option", { name: "English", exact: true }).click();
    await chooseProject(page, "beta");
    const switchConfirmation = page.locator("dialog.mem-view-confirm");
    assert.match(await switchConfirmation.innerText(), /未保存修改/);
    await switchConfirmation.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal((await page.locator("#view-shell-project-trigger").textContent())?.trim(), "demo");
    await chooseProject(page, "beta");
    await page.locator("dialog.mem-view-confirm").getByRole("button", { name: "切换 Project", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#view-shell-project-trigger")?.textContent?.trim() === "beta");
    await generalSettings.click();
    assert.equal((await page.getByRole("combobox", { name: "工作语言" }).textContent())?.trim(), "中文⌄");
    assert.match(await page.locator("#settings-status").textContent() ?? "", /已保存/);

    await settingsNav.getByRole("button", { name: "ACP 提供方", exact: true }).click();
    let traexProvider = page.locator(".settings-provider").filter({ hasText: "traex" }).first();
    await traexProvider.locator("summary").click();
    assert.equal(await page.getByRole("button", { name: "添加 Provider", exact: true }).count(), 0);
    assert.equal(await traexProvider.getByLabel("ID", { exact: true }).count(), 0);
    assert.equal(await traexProvider.getByRole("combobox", { name: "类型", exact: true }).count(), 0);
    const providerCommand = traexProvider.getByLabel("命令", { exact: true });
    assert.equal(await providerCommand.inputValue(), "traex");
    assert.equal(await providerCommand.isDisabled(), true);
    await traexProvider.getByLabel("参数（每行一个）", { exact: true }).fill("--verbose");
    traexProvider = page.locator(".settings-provider").filter({ hasText: "traex" }).first();
    const resetProvider = traexProvider.getByRole("button", { name: "恢复默认值", exact: true });
    assert.equal(await resetProvider.isDisabled(), false);
    assert.match(await traexProvider.locator("summary").textContent() ?? "", /待重新检测/);
    await page.getByRole("button", { name: "自动检测", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "自动检测", exact: true }).count(), 1);
    assert.equal(await page.getByRole("button", { name: "重新检测", exact: true }).count(), 0);
    assert.equal(
      await traexProvider.locator(".settings-provider-preview").textContent(),
      "实际启动：traex --sandbox workspace-write --ask-for-approval never -c sandbox_workspace_write.network_access=true -c 'model=\"<参与者模型>\"' --verbose acp serve"
    );
    await resetProvider.click();
    traexProvider = page.locator(".settings-provider").filter({ hasText: "traex" }).first();
    assert.equal(await traexProvider.evaluate(element => (element as HTMLDetailsElement).open), true);
    assert.equal(await traexProvider.getByRole("button", { name: "恢复默认值", exact: true }).isDisabled(), true);
    assert.match(await traexProvider.locator("summary").textContent() ?? "", /待重新检测/);

    const codexProvider = page.locator(".settings-provider").filter({ hasText: "codex" }).first();
    await codexProvider.locator("summary").click();
    const codexReset = codexProvider.getByRole("button", { name: "恢复默认值", exact: true });
    assert.equal(await codexReset.isDisabled(), true);
    assert.match(await codexReset.getAttribute("title") ?? "", /beta.*Beta reviewer/);
    assert.equal(
      await codexProvider.locator(".settings-provider-preview").textContent(),
      "实际启动：'CODEX_CONFIG={\"model\":\"<参与者模型>\"}' NO_BROWSER=1 "
        + "INITIAL_AGENT_MODE=agent codex-acp"
    );

    const deepseekProvider = page.locator('[data-provider-id="deepseek"]');
    await deepseekProvider.locator("summary").click();
    // The managed sandbox patch is the installed package file, so only its name is fixed.
    assert.match(
      await deepseekProvider.locator(".settings-provider-preview").textContent() ?? "",
      /^实际启动：dsh --profile acp --patch '?\S*deepseek-reviewer\.patch\.yml'? · 模型在 ACP 会话中设置$/
    );

    await page.getByRole("button", { name: "界面服务", exact: true }).click();
    const portInputBox = await page.getByLabel("端口", { exact: true }).boundingBox();
    const defaultViewBox = await page.getByText("使用默认界面配置", { exact: true }).boundingBox();
    assert.ok(portInputBox && defaultViewBox);
    assert.ok(defaultViewBox.y >= portInputBox.y + portInputBox.height + 12);
    await page.getByText("使用默认界面配置", { exact: true }).click();
    await page.locator(".settings-field").filter({ hasText: "端口" }).locator("input").fill("-1");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.locator(".settings-error").first().waitFor();
    assert.doesNotMatch(await page.locator("#settings-status").textContent() ?? "", /错误 0/);
    assert.deepEqual(pageErrors, []);
    const overflow = await page.evaluate(() => ({
      body: document.body.scrollWidth - document.body.clientWidth,
      detail: document.querySelector<HTMLElement>("#detail")!.scrollWidth
        - document.querySelector<HTMLElement>("#detail")!.clientWidth
    }));
    assert.ok(overflow.body <= 0);
    assert.equal(overflow.detail, 0);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("switching Projects replaces an entity URL with the new Project landing page", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-project-route-browser-"));
  const config = await settingsConfigFixture(dir, "127.0.0.1");
  const server = createViewServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const browser = await browserScope();

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    page.setDefaultTimeout(5_000);
    await page.goto(`http://127.0.0.1:${port}/memories/concepts/demo-memory`, { waitUntil: "networkidle" });
    const memoryHeading = page.locator('[data-view-slot="header.title"] h1');
    await memoryHeading.waitFor();
    assert.match(await memoryHeading.textContent() ?? "", /demo-memory|Demo memory/);
    await chooseProject(page, "beta");
    await page.waitForURL(`http://127.0.0.1:${port}/projects/beta/memories`);
    await page.locator("#view-shell-project-trigger", { hasText: "beta" }).waitFor();
    assert.equal(new URL(page.url()).pathname, "/projects/beta/memories");
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("Settings browser shows an inline error for an invalid operator token", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-settings-token-browser-"));
  const config = await settingsConfigFixture(dir, "0.0.0.0");
  const settingsToken = "correct-settings-token";
  const server = createViewServer(config, { settingsToken });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  const browser = await browserScope();

  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 760 } });
    page.setDefaultTimeout(5_000);
    await page.goto(`http://127.0.0.1:${port}`, { waitUntil: "networkidle" });
    await page.locator('[data-view-slot="sidebar.footer"]').getByRole("button", { name: "设置", exact: true }).click();

    let tokenInput = page.getByLabel("操作令牌", { exact: true });
    await page.reload({ waitUntil: "domcontentloaded" });
    tokenInput = page.getByLabel("操作令牌", { exact: true });
    await tokenInput.waitFor();
    assert.equal(await page.getByText("配置尚未加载。", { exact: true }).count(), 0);
    assert.equal(await page.getByText("操作令牌不正确，请检查后重试。", { exact: true }).count(), 0);
    await page.getByText("memsphere view status", { exact: true }).waitFor();
    assert.equal(await page.getByText("node dist/cli.js view status", { exact: true }).count(), 0);

    await tokenInput.fill("wrong-token");
    await page.getByRole("button", { name: "进入配置中心", exact: true }).click();
    const error = page.getByText("操作令牌不正确，请检查后重试。", { exact: true });
    await error.waitFor();
    assert.equal(await error.getAttribute("role"), "alert");
    assert.equal(await tokenInput.getAttribute("aria-invalid"), "true");

    await tokenInput.fill(settingsToken);
    assert.equal(await error.count(), 0);
    assert.equal(await tokenInput.getAttribute("aria-invalid"), null);
    assert.equal(await tokenInput.getAttribute("aria-describedby"), null);
    await page.getByRole("button", { name: "进入配置中心", exact: true }).click();
    await page.getByText("已保存", { exact: true }).first().waitFor();
    assert.equal(await page.getByText("操作令牌不正确，请检查后重试。", { exact: true }).count(), 0);

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByText("已保存", { exact: true }).first().waitFor();
    assert.equal(await page.getByLabel("操作令牌", { exact: true }).count(), 0);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

async function chooseProject(page: Page, name: string): Promise<void> {
  await page.locator("#view-shell-project-trigger").click();
  await page.locator("#view-shell-project-menu").getByRole("menuitem", { name, exact: true }).click();
}

async function settingsConfigFixture(dir: string, host: string): Promise<MemsphereConfig> {
  const home = join(dir, "home");
  const projectRoot = join(home, "projects", "demo");
  const betaRoot = join(home, "projects", "beta");
  const memoryRoot = join(projectRoot, "memory");
  await Promise.all([
    mkdir(join(memoryRoot, "procedures"), { recursive: true }),
    mkdir(join(memoryRoot, "schemas"), { recursive: true }),
    mkdir(join(memoryRoot, "concepts"), { recursive: true }),
    mkdir(join(memoryRoot, "statements"), { recursive: true }),
    mkdir(join(projectRoot, "reviews"), { recursive: true }),
    mkdir(join(projectRoot, "runs"), { recursive: true }),
    mkdir(join(projectRoot, "archives"), { recursive: true }),
    mkdir(join(betaRoot, "memory", "concepts"), { recursive: true }),
    mkdir(join(betaRoot, "reviews"), { recursive: true }),
    mkdir(join(betaRoot, "runs"), { recursive: true }),
    mkdir(join(betaRoot, "archives"), { recursive: true })
  ]);
  await writeFile(join(home, "config.json"), `${JSON.stringify(
    {
      ...(host === "127.0.0.1" ? {} : { view: { host, port: 30002 } }),
      acp_providers: { codex: { idle_timeout_ms: 90000 } }
    },
    null,
    2
  )}\n`);
  await writeFile(join(projectRoot, "config.json"), `${JSON.stringify({
    store: { type: "managed", branch: "master", published_revision: "abc123" }
  }, null, 2)}\n`);
  await writeFile(join(memoryRoot, "concepts", "demo-memory.yaml"), [
    "!concept",
    `syntax: ${currentMemorySyntax}`,
    "names: [ demo-memory, Demo memory ]",
    "defines: [ A Project route fixture. ]"
  ].join("\n"));
  await Promise.all([
    writeFile(join(projectRoot, "project.json"), `${JSON.stringify({
      format_version: 1,
      name: "demo",
      created_at: "2026-08-18T00:00:00.000Z"
    }, null, 2)}\n`),
    writeFile(join(betaRoot, "project.json"), `${JSON.stringify({
      format_version: 1,
      name: "beta",
      created_at: "2026-08-18T00:00:00.000Z"
    }, null, 2)}\n`),
    writeFile(join(betaRoot, "config.json"), `${JSON.stringify({
      store: { type: "managed", branch: "master", published_revision: "beta123" },
      control_plane: {
        runner: { permissions: [] },
        actors: {
          reviewer: {
            kind: "agent",
            name: "Beta reviewer",
            permissions: ["artifact.read"],
            agent: { provider: "codex" }
          }
        }
      }
    }, null, 2)}\n`),
    writeFile(join(home, "registry.json"), `${JSON.stringify({
      format_version: 1,
      projects: { demo: { root: projectRoot }, beta: { root: betaRoot } },
      workspaces: {}
    }, null, 2)}\n`)
  ]);
  return {
    configPath: join(projectRoot, "config.json"),
    scopeRoot: projectRoot,
    homeRoot: home,
    language: "zh-CN",
    memoryRoot,
    reviewsRoot: join(projectRoot, "reviews"),
    runsRoot: join(projectRoot, "runs"),
    archiveRoot: join(projectRoot, "archives"),
    debug: { agentReview: false, root: join(home, ".runtime", "debug") },
    view: { host, port: 30002 },
    project: {
      name: "demo",
      store: { type: "managed", branch: "master", published_revision: "abc123" },
      mounted: []
    }
  };
}

test("model registration settings select Store first, preserve drafts and explicitly confirm migration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-model-settings-browser-"));
  const config = await settingsConfigFixture(dir, "127.0.0.1");
  const existing = JSON.parse(await (await import("node:fs/promises")).readFile(config.configPath, "utf8"));
  const registration = { storeId: "first", stores: {
    first: { factory: "memsphere/filesystem-json", directory: "models/registrations-first" },
    second: { factory: "memsphere/filesystem-json", directory: "models/registrations-second" }
  } };
  await writeFile(config.configPath, JSON.stringify({ ...existing, modelRegistration: registration }));
  const server = createViewServer(config);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const browser = await browserScope();
  try {
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(8_000);
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/projects/demo/settings/models`, { waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "模型登记存储", exact: true }).waitFor();
    const directory = () => page.getByLabel("存储目录", { exact: true });
    assert.equal(await directory().inputValue(), "models/registrations-first");
    await page.getByRole("combobox", { name: "存储 ID", exact: true }).click();
    await page.getByRole("option", { name: "second", exact: true }).click();
    assert.equal(await directory().inputValue(), "models/registrations-second");
    await directory().fill("models/edited-second");
    await page.getByRole("combobox", { name: "存储 ID", exact: true }).click();
    await page.getByRole("option", { name: "first", exact: true }).click();
    assert.equal(await directory().inputValue(), "models/registrations-first");
    await page.getByRole("combobox", { name: "存储 ID", exact: true }).click();
    await page.getByRole("option", { name: "second", exact: true }).click();
    assert.equal(await directory().inputValue(), "models/edited-second");
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "放弃修改", exact: true }).click();
    assert.equal(await directory().inputValue(), "models/registrations-first");
    await directory().fill("");
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: /modelRegistration/ }).waitFor();
    await directory().fill("models/registrations-first");
    assert.equal(await page.getByRole("button", { name: "添加存储", exact: true }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "初始化模型登记", exact: true }).count(), 0);
    // Initialization is pre-existing data for the migration contract; its UI is deferred.
    const modelState = await (await page.request.get(`${origin}/api/projects/demo/models`)).json();
    const initialized = await page.request.post(`${origin}/api/projects/demo/models/initialize`, {
      headers: { origin }, data: { expectedRevision: modelState.configRevision }
    });
    assert.equal(initialized.status(), 200, await initialized.text());
    await page.reload();
    await page.getByRole("heading", { name: "模型登记存储", exact: true }).waitFor();
    await page.getByRole("combobox", { name: "存储 ID", exact: true }).click();
    await page.getByRole("option", { name: "second", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("button", { name: "确认保存", exact: true }).waitFor();
    page.once("dialog", dialog => { assert.match(dialog.message(), /迁移/); void dialog.dismiss(); });
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    assert.equal(JSON.parse(await (await import("node:fs/promises")).readFile(config.configPath, "utf8")).modelRegistration.storeId, "first");
    page.once("dialog", dialog => dialog.accept());
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    await page.getByText("配置已保存并生效。", { exact: true }).waitFor();
    assert.equal(JSON.parse(await (await import("node:fs/promises")).readFile(config.configPath, "utf8")).modelRegistration.storeId, "second");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

async function withActorSettingsBrowser(fn: (page: Page, config: MemsphereConfig) => Promise<void>, personId = "person"): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-actor-settings-browser-"));
  const config = await settingsConfigFixture(dir, "127.0.0.1");
  const raw = JSON.parse(await readFile(config.configPath, "utf8"));
  raw.control_plane = { runner: { permissions: [] }, actors: {
    [personId]: { kind: "human", name: "Alice", permissions: [] },
    bot: { kind: "agent", name: "   ", permissions: [], agent: { provider: "codex" } }
  } };
  await writeFile(config.configPath, JSON.stringify(raw));
  const server = createViewServer(config);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const browser = await browserScope();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/projects/demo/settings/participants`);
    await page.locator(`[data-participant="${personId}"]`).waitFor();
    await fn(page, config);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    // Windows can briefly retain directory entries after the browser and server close.
    // Retry only transient filesystem cleanup errors, with a bounded backoff.
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function saveActorSettings(page: Page): Promise<void> {
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.getByRole("heading", { name: "确认配置变更", exact: true }).waitFor();
  const saved = page.waitForResponse(response => response.url().endsWith("/settings/project") && response.request().method() === "PUT");
  await page.getByRole("button", { name: "确认保存", exact: true }).click();
  assert.equal((await saved).ok(), true);
  await page.waitForFunction(() => document.querySelector("#settings-status")?.textContent?.includes("已保存"));
}

test("Settings shows partial ACP detection results and clears the error after repair", async () => {
  await withActorSettingsBrowser(async (page, config) => {
    const home = config.homeRoot!;
    const homeConfigPath = join(home, "config.json");
    const homeConfig = JSON.parse(await readFile(homeConfigPath, "utf8"));
    homeConfig.acp_providers = { qwen: { args: ["--model=invalid-fixture-value"] } };
    await writeFile(homeConfigPath, JSON.stringify(homeConfig));
    const bin = join(home, "fixture-bin");
    await mkdir(bin);
    const windows = process.platform === "win32";
    for (const provider of ["traex", "qwen", "kimi", "codex-acp"]) {
      const script = windows ? `@echo ${provider} 1.2.3\r\n` : `#!/bin/sh\nprintf '%s\\n' '${provider} 1.2.3'\n`;
      await writeFile(join(bin, windows ? `${provider}.cmd` : provider), script, { mode: 0o755 });
    }
    const previousPath = process.env.PATH;
    process.env.PATH = [bin, previousPath].filter(Boolean).join(delimiter);
    try {
      await page.reload();
      const nav = page.locator('[data-view-slot="navigation.secondary"]');
      await nav.getByRole("button", { name: "ACP 提供方", exact: true }).click();
      const detect = page.getByRole("button", { name: "自动检测", exact: true });
      const errors = page.locator(".settings-errors");
      const traex = page.locator('[data-provider-id="traex"] summary');
      const qwen = page.locator('[data-provider-id="qwen"]');
      const complete = page.getByText("ACP 提供方检测完成。", { exact: true });
      await detect.click();
      await errors.getByText(/acp_providers\.qwen.*--model/).waitFor();
      await traex.getByText("已安装", { exact: true }).waitFor();
      assert.match(await traex.textContent() ?? "", /traex 1\.2\.3/);
      assert.doesNotMatch(await errors.textContent() ?? "", /invalid-fixture-value/);
      assert.equal(await complete.isVisible(), false);

      await qwen.locator("summary").click();
      const timeout = qwen.getByLabel("启动超时（毫秒）", { exact: true });
      await timeout.fill("45000");
      await page.getByRole("button", { name: "保存", exact: true }).click();
      await page.getByRole("heading", { name: "确认配置变更" }).waitFor();
      const saved = page.waitForResponse(response => response.url().endsWith("/settings/global") && response.request().method() === "PUT");
      await page.getByRole("button", { name: "确认保存", exact: true }).click();
      assert.equal((await saved).ok(), true);
      await detect.click();
      await complete.waitFor();
      await qwen.locator("summary").getByText("已安装", { exact: true }).waitFor();
      assert.match(await qwen.locator("summary").textContent() ?? "", /qwen 1\.2\.3/);
      assert.equal(await errors.isVisible(), false);
      assert.equal(JSON.parse(await readFile(homeConfigPath, "utf8")).acp_providers.qwen.startup_timeout_ms, 45000);
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
    }
  });
});

test("Settings keep explicit modes on switching to TraeX and share the review default with Codex", async () => {
  await withActorSettingsBrowser(async (page, config) => {
    const bot = page.locator('[data-participant="bot"]');
    const field = bot.locator('[data-select-field="actor.bot.context_continuity"]');
    const choose = async (key: string, value: string) => {
      await bot.locator(`[data-select-field="actor.bot.${key}"]`).click();
      await bot.locator(`[data-select-option="actor.bot.${key}"][data-value="${value}"]`).click();
    };
    const read = async () => JSON.parse(await readFile(config.configPath, "utf8")).control_plane.actors.bot.agent;
    await bot.locator("summary").click();
    assert.match(await field.innerText(), /同一评审延续/);
    await choose("provider", "traex");
    assert.match(await field.innerText(), /同一评审延续/);
    await choose("provider", "codex");
    await choose("context_continuity", "run");
    await choose("provider", "traex");
    assert.match(await field.innerText(), /整个 Run/);
    await choose("context_continuity", "round");
    await saveActorSettings(page);
    assert.deepEqual(await read(), { provider: "traex", context_continuity: "round" });
    await page.reload();
    await bot.locator("summary").click();
    assert.match(await field.innerText(), /每轮新会话/);
    await choose("context_continuity", "review");
    await saveActorSettings(page);
    assert.deepEqual(await read(), { provider: "traex" });
    await page.reload();
    await bot.locator("summary").click();
    assert.match(await field.innerText(), /同一评审延续/);
    await choose("provider", "codex");
    await choose("context_continuity", "run");
    await choose("context_continuity", "review");
    await saveActorSettings(page);
    assert.deepEqual(await read(), { provider: "codex" });
  });
});

test("Settings saves an empty Actor name and shows its ID before and after reload", async () => {
  await withActorSettingsBrowser(async (page, config) => {
    const person = page.locator('[data-participant="person"]');
    const bot = page.locator('[data-participant="bot"]');
    assert.equal(await bot.locator("summary strong").textContent(), "bot");
    await person.locator("summary").click();
    const name = person.getByLabel("名称", { exact: true });
    assert.match(await name.getAttribute("placeholder") ?? "", /选填.*ID/);
    await name.fill("");
    assert.equal(await person.locator("summary strong").textContent(), "person");
    await name.fill("New name");
    assert.equal(await person.locator("summary strong").textContent(), "New name");
    await name.fill("   ");
    assert.equal(await person.locator("summary strong").textContent(), "person");
    await saveActorSettings(page);
    const raw = JSON.parse(await readFile(config.configPath, "utf8"));
    assert.equal(Object.hasOwn(raw.control_plane.actors.person, "name"), false);
    await page.reload();
    await person.waitFor();
    assert.equal(await person.locator("summary strong").textContent(), "person");
    assert.equal(await bot.locator("summary strong").textContent(), "bot");
    await person.locator("summary").click();
    assert.equal(await name.inputValue(), "");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  });
});

test("Changing Agent to Human removes the prompt field and its saved value", async () => {
  await withActorSettingsBrowser(async (page, config) => {
    const person = page.locator('[data-participant="person"]');
    await person.locator("summary").click();
    assert.equal(await person.getByLabel("系统提示词", { exact: true }).count(), 0);
    await person.getByRole("combobox", { name: "类型", exact: true }).click();
    await person.getByRole("option", { name: "Agent", exact: true }).click();
    await person.getByLabel("系统提示词", { exact: true }).fill("Agent-only prompt");
    await saveActorSettings(page);
    assert.equal(JSON.parse(await readFile(config.configPath, "utf8")).control_plane.actors.person.system_prompt, "Agent-only prompt");
    await person.getByRole("combobox", { name: "类型", exact: true }).click();
    await person.getByRole("option", { name: "人", exact: true }).click();
    assert.equal(await person.getByLabel("系统提示词", { exact: true }).count(), 0);
    await saveActorSettings(page);
    const saved = JSON.parse(await readFile(config.configPath, "utf8")).control_plane.actors.person;
    assert.equal(saved.kind, "human");
    assert.equal(Object.hasOwn(saved, "system_prompt"), false);
    assert.equal(Object.hasOwn(saved, "agent"), false);
    await page.reload();
    await person.waitFor();
    await person.locator("summary").click();
    assert.equal(await person.getByLabel("系统提示词", { exact: true }).count(), 0);
    await person.getByRole("combobox", { name: "类型", exact: true }).click();
    await person.getByRole("option", { name: "Agent", exact: true }).click();
    assert.equal(await person.getByLabel("系统提示词", { exact: true }).inputValue(), "");
  });
});

// Actor IDs allow dots; field paths must not confuse the ID with the property.
test("Settings edits an unnamed Actor with a dotted ID without losing its draft", async () => {
  await withActorSettingsBrowser(async (page, config) => {
    const person = page.locator('[data-participant="person.dotted"]');
    await person.locator("summary").click();
    await person.getByLabel("名称", { exact: true }).fill("");
    assert.equal(await person.locator("summary strong").textContent(), "person.dotted");
    await person.getByRole("combobox", { name: "类型", exact: true }).click();
    await person.getByRole("option", { name: "Agent", exact: true }).click();
    await person.getByLabel("系统提示词", { exact: true }).fill("Agent only");
    await person.getByRole("combobox", { name: "类型", exact: true }).click();
    await person.getByRole("option", { name: "人", exact: true }).click();
    await saveActorSettings(page);
    const raw = JSON.parse(await readFile(config.configPath, "utf8")).control_plane.actors["person.dotted"];
    assert.equal(raw.kind, "human");
    assert.equal(Object.hasOwn(raw, "name"), false);
    assert.equal(Object.hasOwn(raw, "system_prompt"), false);
    await page.reload();
    await person.waitFor();
    assert.equal(await person.locator("summary strong").textContent(), "person.dotted");
  }, "person.dotted");
});

test("Runner settings require installation detection and preserve identity/async dependencies after saving", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-runner-browser-"));
  const config = await settingsConfigFixture(dir, "127.0.0.1");
  const server = createViewServer(config);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const browser = await browserScope();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    let claudeAsyncSupported = false;
    await page.route("**/api/settings/global/runner-agents/detect", route => route.fulfill({ json: { results: [
      { id: "codex", status: "installed" }, { id: "traex", status: "missing" },
      { id: "claude", status: "installed", version: "2.1.333 (Claude Code)", asyncSupported: claudeAsyncSupported }
    ] } }));
    await page.goto(`${origin}/projects/demo/settings/runners`);
    const identity = () => page.locator('[data-field="runner.codex.identity_enabled"]');
    const asynchronous = () => page.locator('[data-field="runner.codex.async_enabled"]');
    const claudeIdentity = page.locator('[data-field="runner.claude.identity_enabled"]');
    const claudeAsync = page.locator('[data-field="runner.claude.async_enabled"]');
    const detect = page.getByRole("button", { name: "自动检测", exact: true });
    await identity().waitFor();
    assert.equal(await identity().isDisabled(), true);
    await detect.click();
    await page.waitForFunction(() => !(document.querySelector('[data-field="runner.codex.identity_enabled"]') as HTMLInputElement)?.disabled);
    assert.equal(await page.locator('[data-field="runner.traex.identity_enabled"]').isDisabled(), true);
    await page.getByText("Claude Code 异步通知仅支持 Linux。可使用同步等待。", { exact: true }).waitFor();
    await claudeIdentity.check();
    assert.equal(await claudeAsync.isDisabled(), true);
    claudeAsyncSupported = true;
    await detect.click();
    await page.getByText("异步等待时检查当前 Claude Code 会话是否有可用收件箱。", { exact: true }).waitFor();
    await claudeAsync.check();
    await claudeIdentity.uncheck();
    assert.equal(await claudeAsync.isChecked(), false);
    assert.equal(await claudeAsync.isDisabled(), true);
    await claudeIdentity.check();
    await claudeAsync.check();
    await identity().check(); await asynchronous().check(); await identity().uncheck();
    assert.equal(await asynchronous().isChecked(), false); assert.equal(await asynchronous().isDisabled(), true);
    await identity().check(); await asynchronous().check();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).waitFor();
    await page.reload(); await identity().waitFor();
    assert.equal(await identity().isChecked(), true); assert.equal(await asynchronous().isChecked(), true);
    assert.equal(await claudeIdentity.isChecked(), true);
    assert.equal(await claudeAsync.isChecked(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const saved = JSON.parse(await readFile(join(config.homeRoot!, "config.json"), "utf8"));
    assert.deepEqual(saved.acp_providers, { codex: { idle_timeout_ms: 90000 } });
    assert.deepEqual(saved.runner_agents.claude, { identity_enabled: true, async_enabled: true });
  } finally { await browser.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(dir, { recursive: true, force: true }); }
});

test("TOS settings save credentials and a Store binding through real settings APIs", { timeout: 30_000 }, async t => {
  await withTosSettingsPage(t, "memsphere-tos-settings-browser-", async dir => {
    const config = await settingsConfigFixture(dir, "127.0.0.1");
    const { initializeProjectModelRegistrations } = await import("../src/project/model-registration.js");
    await initializeProjectModelRegistrations({ signal: t.signal }, { root: config.scopeRoot });
    const { useTosService } = await import("./support/tos-sdk-service.js");
    return { config, service: useTosService(t) };
  }, async (page, { config, service }, origin) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/projects/demo/settings/tos-credentials`, { waitUntil: "networkidle" });
    await page.getByRole("button", {name:"新增凭据",exact:true}).click();
    await page.locator('[data-field="tosCredential.id"]').fill("test");
    await page.locator('[data-field="tosCredential.accessKeyId"]').fill("fixture-ak");
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("fixture-secret");
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').getAttribute("type"), "password");
    await page.getByRole("button", { name: "保存凭据", exact: true }).click();
    await page.getByText("凭据已保存。", { exact: true }).waitFor();
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').count(), 0);
    await page.locator('[data-view-slot="navigation.secondary"]').getByRole("button", { name: "业务存储", exact: true }).click();
    await page.getByRole("button",{name:"新增 TOS 存储",exact:true}).click();
    const values = { id: "assets", model: "memsphere/run/artifact.json", bucket: "test-bucket", prefix: "assets/" };
    for (const [key, value] of Object.entries(values)) await page.locator(`[data-field="tosDraft.${key}"]`).fill(value);
    await selectTosSetting(page,"tosDraft.credentials.id","test");
    await page.getByRole("button", { name: "添加存储", exact: true }).click();
    await page.getByRole("button", { name: "保存", exact: true }).click();
    await page.getByRole("button", { name: "确认保存", exact: true }).waitFor();
    assert.equal(service.calls.length, 0, "Pure validation must not contact or scan TOS");
    const saving = page.waitForResponse(response => response.url().endsWith("/settings/project") && response.request().method() === "PUT");
    await page.getByRole("button", { name: "确认保存", exact: true }).click();
    const savedResponse = await saving;
    assert.equal(savedResponse.status(), 200, await savedResponse.text());
    await openTosStore(page,"assets");
    await page.locator('[data-select-field="tosRef.assets.id"]').waitFor();
    assert.equal(service.calls.filter(call => call.method === "VERSIONING").length, 1); assert.equal(service.calls.filter(call => call.method === "LIST").length, 1);
    const saved = JSON.parse(await readFile(config.configPath, "utf8"));
    assert.equal(saved.dataStores.assets.config.credentials.id, "test");
    assert.equal(saved.dataStores.assets.config.mode, "revision");
    assert.equal((await page.locator('[data-select-field="tosRef.assets.id"]').innerText()).replace("⌄", "").trim(), "test");
    assert.equal(await page.locator('[data-field="tosRef.assets.mode"]').count(), 0);
    await page.reload();
    await openTosStore(page,"assets");
    await page.locator('[data-select-field="tosRef.assets.id"]').waitFor();
    assert.equal((await page.locator('[data-select-field="tosRef.assets.id"]').innerText()).replace("⌄", "").trim(), "test");
    await page.locator('[data-view-slot="navigation.secondary"]').getByRole("button", {name:"火山云配置",exact:true}).click();
    await page.getByRole("button",{name:"新增凭据",exact:true}).click();
    await page.locator('[data-field="tosCredential.id"]').fill("alternate");
    await page.locator('[data-field="tosCredential.accessKeyId"]').fill("fixture-other-ak");
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("fixture-other-secret");
    await page.getByRole("button",{name:"保存凭据",exact:true}).click();
    await page.getByText("凭据已保存。",{exact:true}).waitFor();
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').count(),0);
    await page.locator('[data-view-slot="navigation.secondary"]').getByRole("button",{name:"业务存储",exact:true}).click();
    await openTosStore(page,"assets");
    await selectTosSetting(page,"tosRef.assets.id","alternate");
    await page.getByRole("button",{name:"保存",exact:true}).click();
    await page.getByRole("button",{name:"确认保存",exact:true}).click();
    await openTosStore(page,"assets");
    await page.locator('[data-select-field="tosRef.assets.id"]').waitFor();
    await page.reload();await openTosStore(page,"assets");await page.locator('[data-select-field="tosRef.assets.id"]').waitFor();
    assert.equal((await page.locator('[data-select-field="tosRef.assets.id"]').innerText()).replace("⌄", "").trim(),"alternate");
    assert.equal(JSON.parse(await readFile(config.configPath,"utf8")).dataStores.assets.config.credentials.id,"alternate");
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    assert.deepEqual(errors, []);
  });
});

test("TOS raw/env settings survive reload and preserve an unsaved reference after a real CAS conflict",{timeout:30_000},async t=>{
  const names=["BROWSER_TOS_AK","BROWSER_TOS_SK","BROWSER_TOS_AK_UPDATED"];
  await withTosSettingsPage(t, "memsphere-tos-raw-browser-", async dir => {
    const config=await settingsConfigFixture(dir,"127.0.0.1");
    const { initializeProjectModelRegistrations }=await import("../src/project/model-registration.js");
    await initializeProjectModelRegistrations({signal:t.signal}, {root:config.scopeRoot});
    const { useTosService }=await import("./support/tos-sdk-service.js");useTosService(t);
    const previous=names.map(name=>process.env[name]);
    names.forEach(name=>{process.env[name]="fixture-value";});
    return { config, dispose:()=>names.forEach((name,i)=>{if(previous[i]===undefined)delete process.env[name];else process.env[name]=previous[i];}) };
  }, async(page,{config},origin)=>{
    await page.setViewportSize({width:390,height:844});
    await page.goto(`${origin}/projects/demo/settings/stores`,{waitUntil:"networkidle"});
    await page.getByRole("button",{name:"新增 TOS 存储",exact:true}).click();
    await page.getByText("请先在火山云配置中新增 TOS 凭据。",{exact:true}).waitFor();
    for(const [key,value] of Object.entries({id:"raw-assets",model:"memsphere/run/artifact.json",bucket:"test-bucket",prefix:"raw-assets/"})) await page.locator(`[data-field="tosDraft.${key}"]`).fill(value);
    const beforeEmptySelection=await readFile(config.configPath,"utf8");
    await page.getByRole("button",{name:"添加存储",exact:true}).click();
    await page.getByText("请选择已保存且可用的凭据。",{exact:true}).waitFor();
    assert.equal(await readFile(config.configPath,"utf8"),beforeEmptySelection);
    assert.equal(await page.locator('[data-field="tosDraft.id"]').inputValue(),"raw-assets");
    await page.locator('[data-select-field="tosDraft.mode"]').click();await page.getByRole("option",{name:"不带 revision",exact:true}).click();
    await page.locator('[data-select-field="tosDraft.credentials.source"]').click();await page.getByRole("option",{name:"环境变量",exact:true}).click();
    await page.locator('[data-field="tosDraft.credentials.accessKeyIdEnv"]').fill(names[0]);
    await page.locator('[data-field="tosDraft.credentials.accessKeySecretEnv"]').fill(names[1]);
    await page.getByRole("button",{name:"添加存储",exact:true}).click();
    await page.getByRole("button",{name:"保存",exact:true}).click();await page.getByRole("button",{name:"确认保存",exact:true}).click();
    await page.locator('[data-field="tosRef.raw-assets.accessKeyIdEnv"]').waitFor();
    await page.reload();await openTosStore(page,"raw-assets");await page.locator('[data-field="tosRef.raw-assets.accessKeyIdEnv"]').waitFor();
    const saved=JSON.parse(await readFile(config.configPath,"utf8"));assert.equal(saved.dataStores["raw-assets"].config.mode,"raw");
    assert.deepEqual(saved.dataStores["raw-assets"].config.credentials,{source:"env",accessKeyIdEnv:names[0],accessKeySecretEnv:names[1]});
    await page.locator('[data-field="tosRef.raw-assets.accessKeyIdEnv"]').fill(names[2]);
    await page.getByRole("button",{name:"保存",exact:true}).click();await page.getByRole("button",{name:"确认保存",exact:true}).waitFor();
    const external=saved;await writeFile(config.configPath,JSON.stringify(external)+"\n\n");
    const response=page.waitForResponse(r=>r.url().endsWith("/settings/project") && r.request().method()==="PUT");
    await page.getByRole("button",{name:"确认保存",exact:true}).click();assert.equal((await response).status(),409);
    assert.deepEqual(JSON.parse(await readFile(config.configPath,"utf8")),external);
    await page.getByText("保存失败：配置文件已被其他进程修改，请重新读取。",{exact:true}).waitFor();
    assert.equal(await page.locator('[data-field="tosRef.raw-assets.accessKeyIdEnv"]').inputValue(),names[2]);
    await page.getByRole("button",{name:"重新读取",exact:true}).click();
    await page.waitForFunction(name=>(document.querySelector('[data-field="tosRef.raw-assets.accessKeyIdEnv"]') as HTMLInputElement)?.value === name,names[0]);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
  });
});

test("TOS credential settings reject unauthenticated writes and recover through the operation-token UI",{timeout:30_000},async t=>{
  await withTosSettingsPage(t, "memsphere-tos-auth-browser-", async dir => {
    const config=await settingsConfigFixture(dir,"0.0.0.0"),homeFile=join(config.homeRoot!,"config.json");
    return {config,homeFile,before:await readFile(homeFile,"utf8")};
  }, async(page,{homeFile,before},origin)=>{
    await page.goto(`${origin}/projects/demo/settings/tos-credentials`,{waitUntil:"domcontentloaded",timeout:15000});
    const unauthorized=await page.evaluate(async()=>{
      const response=await fetch("/api/settings/global/tos-credentials",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({id:"forbidden",expectedRevision:"bad",credentials:{accessKeyId:"fixture-ak",accessKeySecret:"fixture-secret"}})});
      return {status:response.status,text:await response.text()};
    });
    assert.equal(unauthorized.status,401);assert.ok(!unauthorized.text.includes("fixture-secret"));assert.equal(await readFile(homeFile,"utf8"),before);
    await page.getByLabel("操作令牌",{exact:true}).fill("wrong-token");await page.getByRole("button",{name:"进入配置中心",exact:true}).click();
    await page.getByText("操作令牌不正确，请检查后重试。",{exact:true}).waitFor();
    assert.equal(await readFile(homeFile,"utf8"),before);
    await page.getByLabel("操作令牌",{exact:true}).fill("fixture-operation-token");await page.getByRole("button",{name:"进入配置中心",exact:true}).click();
    await page.getByRole("button",{name:"新增凭据",exact:true}).click();
    await page.locator('[data-field="tosCredential.id"]').waitFor();
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').inputValue(),"");
  }, {settingsToken:"fixture-operation-token"});
});



test("TOS credential editing retains omitted fields and isolates other credentials", {timeout:30_000}, async t => {
  await withTosCredentialPage(t, async (page, config) => {
    assert.equal(await page.getByRole("button",{name:"TOS 凭据",exact:true}).count(),0,"Credentials are not a top-level section");
    await page.getByRole("button",{name:"编辑 alternate",exact:true}).click();
    const item=page.locator('[data-credential="alternate"]'),editor=item.locator(".settings-credential-editor");
    assert.equal(await editor.count(),1,"Editor expands inside the selected credential item");
    const rowBox=await item.locator(".settings-credential-row").boundingBox(),editorBox=await editor.boundingBox();
    assert.ok(rowBox&&editorBox);assert.ok(Math.abs(rowBox.x-editorBox.x)<1&&Math.abs(rowBox.width-editorBox.width)<1,"Credential row and editor must have equal width and aligned edges");
    await assertSettingActionsAligned(item.locator(".settings-row-actions"));
    assert.equal(await page.locator('[data-field="tosCredential.id"]').isDisabled(),true);
    assert.equal(await page.locator('[data-field="tosCredential.accessKeyId"]').inputValue(),"");
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').inputValue(),"");
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("replacement-secret");
    await page.getByRole("button",{name:"保存凭据",exact:true}).click();
    await page.getByText("凭据已保存。",{exact:true}).waitFor();
    const {decryptTosCredential}=await import("../src/tos-credential-codec.js");
    const homeFile=join(config.homeRoot!,"config.json");
    const home=JSON.parse(await readFile(homeFile,"utf8"));
    assert.deepEqual(Object.keys(home.tosCredentials.entries).sort(),["alternate","test"]);
    assert.deepEqual(decryptTosCredential("alternate",home.tosCredentials),{accessKeyId:"fixture-other-ak",accessKeySecret:"replacement-secret"});
    assert.equal(decryptTosCredential("test",home.tosCredentials).accessKeySecret,"fixture-secret");
    await page.reload();
    await page.getByRole("button",{name:"编辑 test",exact:true}).waitFor();
    await page.getByRole("button",{name:"编辑 alternate",exact:true}).waitFor();
    assert.ok(!(await page.locator("body").innerText()).includes("replacement-secret"));
  });
});

test("TOS credential creation rejects duplicate names without replacing saved credentials", {timeout:30_000}, async t => {
  await withTosCredentialPage(t, async (page, config) => {
    const homeFile=join(config.homeRoot!,"config.json");
    const beforeDuplicate=await readFile(homeFile,"utf8");
    await page.getByRole("button",{name:"新增凭据",exact:true}).click();
    await page.locator('[data-field="tosCredential.id"]').fill("test");
    await page.locator('[data-field="tosCredential.accessKeyId"]').fill("unused-ak");
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("unused-secret");
    await page.getByRole("button",{name:"保存凭据",exact:true}).click();
    await page.getByText("凭据名称已存在，请使用列表中的编辑操作。",{exact:false}).waitFor();
    assert.equal(await readFile(homeFile,"utf8"),beforeDuplicate);
    await page.getByRole("button",{name:"取消",exact:true}).click();
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').count(),0);
    await page.reload();
    await page.getByRole("button",{name:"编辑 test",exact:true}).waitFor();
    await page.getByRole("button",{name:"编辑 alternate",exact:true}).waitFor();
    assert.ok(!(await page.locator("body").innerText()).includes("unused-secret"));
  });
});

test("TOS credential editing preserves the draft and external Home on CAS conflict", {timeout:30_000}, async t => {
  await withTosCredentialPage(t, async (page, config) => {
    const homeFile=join(config.homeRoot!,"config.json");
    await page.getByRole("button",{name:"编辑 alternate",exact:true}).click();
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("not-committed-secret");
    const externalHome=(await readFile(homeFile,"utf8"))+"\n";
    await writeFile(homeFile,externalHome);
    const conflictingSave=page.waitForResponse(response=>response.url().endsWith("/tos-credentials")&&response.request().method()==="PUT");
    await page.getByRole("button",{name:"保存凭据",exact:true}).click();
    assert.equal((await conflictingSave).status(),409);
    await page.getByText("Settings changed; reload before saving credentials",{exact:true}).waitFor();
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').inputValue(),"not-committed-secret");
    assert.equal(await readFile(homeFile,"utf8"),externalHome);
    await page.getByRole("button",{name:"取消",exact:true}).click();
  });
});

test("TOS credential deletion requires confirmation and removes only the selected credential", {timeout:30_000}, async t => {
  await withTosCredentialPage(t, async (page,config) => {
    const homeFile=join(config.homeRoot!,"config.json"),before=await readFile(homeFile,"utf8"),projectBefore=await readFile(config.configPath,"utf8");
    page.once("dialog",dialog=>dialog.dismiss());
    await page.getByRole("button",{name:"删除凭据 alternate",exact:true}).click();
    assert.equal(await readFile(homeFile,"utf8"),before);
    await page.getByRole("button",{name:"编辑 alternate",exact:true}).click();
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("unsaved-secret");
    page.once("dialog",async dialog=>{assert.match(dialog.message(),/不会删除存储或云端数据/);await dialog.accept();});
    await page.getByRole("button",{name:"删除凭据 alternate",exact:true}).click();
    await page.getByText("凭据已删除。",{exact:true}).waitFor();
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').count(),0);
    const after=JSON.parse(await readFile(homeFile,"utf8"));
    assert.equal(after.tosCredentials.entries.alternate,undefined);
    assert.deepEqual(after.tosCredentials.entries.test,JSON.parse(before).tosCredentials.entries.test);
    assert.equal(await readFile(config.configPath,"utf8"),projectBefore);
    await page.reload();await page.getByRole("button",{name:"编辑 test",exact:true}).waitFor();
    assert.equal(await page.getByRole("button",{name:"删除凭据 alternate",exact:true}).count(),0);
    await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
  });
});

test("TOS credential deletion rejects a stale Home revision and keeps the edit draft", {timeout:30_000}, async t => {
  await withTosCredentialPage(t,async(page,config)=>{
    const homeFile=join(config.homeRoot!,"config.json");
    await page.getByRole("button",{name:"编辑 alternate",exact:true}).click();
    await page.locator('[data-field="tosCredential.accessKeySecret"]').fill("unsaved-secret");
    const external=(await readFile(homeFile,"utf8"))+"\n";await writeFile(homeFile,external);
    page.once("dialog",dialog=>dialog.accept());
    const response=page.waitForResponse(r=>r.url().endsWith("/tos-credentials")&&r.request().method()==="DELETE");
    await page.getByRole("button",{name:"删除凭据 alternate",exact:true}).click();assert.equal((await response).status(),409);
    await page.getByText("Settings changed; reload before saving credentials",{exact:true}).waitFor();
    assert.equal(await readFile(homeFile,"utf8"),external);
    assert.equal(await page.locator('[data-field="tosCredential.accessKeySecret"]').inputValue(),"unsaved-secret");
    assert.equal(await page.getByRole("button",{name:"删除凭据 alternate",exact:true}).isEnabled(),true);
  });
});

test("Store deletion is available while collapsed and only unbinds after confirmed save", {timeout:30_000}, async t => {
  await withTosCredentialPage(t,async(page,config)=>{
    const {initializeProjectModelRegistrations}=await import("../src/project/model-registration.js");
    await initializeProjectModelRegistrations({}, {root:config.scopeRoot});
    const raw=JSON.parse(await readFile(config.configPath,"utf8"));
    raw.dataStores={assets:{kind:"data",model:"memsphere/run/artifact.json",factory:"memsphere/tos",config:{bucket:"test-bucket",prefix:"assets/",region:"cn-beijing",endpoint:"tos-cn-beijing.volces.com",mode:"revision",credentials:{source:"settings",id:"test"}}}};
    await writeFile(config.configPath,JSON.stringify(raw)+"\n");
    const before=await readFile(config.configPath,"utf8"), homeBefore=await readFile(join(config.homeRoot!,"config.json"),"utf8");
    const origin=new URL(page.url()).origin;
    await page.goto(`${origin}/projects/demo/settings/stores`,{waitUntil:"networkidle"});
    const row=page.locator('details[data-business-store="assets"]');await row.waitFor({state:"attached"});assert.equal(await row.getAttribute("open"),null);
    const remove=()=>page.getByRole("button",{name:"删除存储 assets",exact:true});
    assert.equal(await remove().isVisible(),true);assert.equal(await remove().evaluate(el=>el.closest("details")),null);
    await assertSettingActionsAligned(row.locator("..").locator(".settings-row-actions"));
    await page.setViewportSize({width:390,height:844});assert.equal(await remove().isVisible(),true);
    await assertSettingActionsAligned(row.locator("..").locator(".settings-row-actions"));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.equal(await row.locator(".settings-store-type").isVisible(),false);
    await row.locator("..").getByRole("button",{name:"配置",exact:true}).click();
    await row.locator("..").getByRole("button",{name:"收起",exact:true}).waitFor();
    assert.equal(await row.locator(".settings-store-type").isVisible(),true);
    await row.locator("..").getByRole("button",{name:"收起",exact:true}).click();
    await row.locator("..").getByRole("button",{name:"配置",exact:true}).waitFor();
    assert.equal(await row.locator(".settings-store-type").isVisible(),false);
    page.once("dialog",dialog=>dialog.dismiss());await remove().click();assert.equal(await row.count(),1);
    assert.equal(await readFile(config.configPath,"utf8"),before);
    page.once("dialog",dialog=>dialog.accept());
    await remove().click();assert.equal(await row.count(),0);assert.equal(await readFile(config.configPath,"utf8"),before);
    await page.getByRole("button",{name:"重新读取",exact:true}).click();await remove().waitFor();
    page.once("dialog",dialog=>dialog.accept());
    await remove().click();await page.getByRole("button",{name:"保存",exact:true}).click();
    await page.getByRole("button",{name:"确认保存",exact:true}).click();await page.getByRole("button",{name:"保存",exact:true}).waitFor();
    assert.equal(JSON.parse(await readFile(config.configPath,"utf8")).dataStores?.assets,undefined);
    assert.equal(await readFile(join(config.homeRoot!,"config.json"),"utf8"),homeBefore);
    await page.reload();await page.getByRole("button",{name:"新增 TOS 存储",exact:true}).waitFor();assert.equal(await row.count(),0);
  });
});

test("Participant deletion requires confirmation before changing the draft", async () => {
  await withActorSettingsBrowser(async(page,config)=>{
    const before=await readFile(config.configPath,"utf8"),person=page.locator('[data-participant="person"]');
    await person.locator("summary").click();
    page.once("dialog",dialog=>dialog.dismiss());await person.getByRole("button",{name:"删除",exact:true}).click();
    assert.equal(await person.count(),1);assert.equal(await readFile(config.configPath,"utf8"),before);
    page.once("dialog",dialog=>dialog.accept());await person.getByRole("button",{name:"删除",exact:true}).click();
    assert.equal(await person.count(),0);assert.equal(await readFile(config.configPath,"utf8"),before);
    await page.getByRole("button",{name:"重新读取",exact:true}).click();await person.waitFor();
  });
});

test("View package removal requires confirmation and preserves its files",async t=>{
  await withTosCredentialPage(t,async(page,config)=>{
    const homeFile=join(config.homeRoot!,"config.json"),packagePath=join(config.homeRoot!,"fixture-package");
    await mkdir(packagePath);await writeFile(join(packagePath,"keep.txt"),"keep");
    const raw=JSON.parse(await readFile(homeFile,"utf8"));raw.view_packages={installed:[{path:packagePath}]};await writeFile(homeFile,JSON.stringify(raw));
    const before=await readFile(homeFile,"utf8");
    await page.goto(`${new URL(page.url()).origin}/projects/demo/settings/appearance`,{waitUntil:"networkidle"});
    const remove=page.getByRole("button",{name:"卸载",exact:true});await remove.waitFor();
    page.once("dialog",dialog=>dialog.dismiss());await remove.click();assert.equal(await remove.count(),1);
    assert.equal(await readFile(homeFile,"utf8"),before);
    page.once("dialog",dialog=>dialog.accept());await remove.click();assert.equal(await remove.count(),0);
    assert.equal(await readFile(homeFile,"utf8"),before);assert.equal(await readFile(join(packagePath,"keep.txt"),"utf8"),"keep");
  });
});

async function assertSettingActionsAligned(actions: import("playwright").Locator): Promise<void> {
  const buttons=actions.getByRole("button"),first=await buttons.nth(0).boundingBox(),second=await buttons.nth(1).boundingBox();
  assert.ok(first&&second);assert.ok(Math.abs(first.y-second.y)<1&&Math.abs(first.height-second.height)<1,"Row action buttons must share a baseline and height");
}

async function withTosCredentialPage(t: TestContext, action: (page: Page, config: MemsphereConfig) => Promise<void>): Promise<void> {
  await withTosSettingsPage(t, "memsphere-tos-credential-browser-", async dir => {
    const config = await settingsConfigFixture(dir, "127.0.0.1");
    const { listTosCredentials, saveTosCredential } = await import("../src/tos-credentials.js");
    const homeFile = join(config.homeRoot!, "config.json");
    for (const [id, accessKeyId, accessKeySecret] of [["test", "fixture-ak", "fixture-secret"], ["alternate", "fixture-other-ak", "fixture-other-secret"]]) {
      t.signal.throwIfAborted();
      const { revision } = await listTosCredentials(homeFile);
      t.signal.throwIfAborted();
      await saveTosCredential(homeFile, id!, { accessKeyId: accessKeyId!, accessKeySecret: accessKeySecret! }, revision);
    }
    return {config};
  }, async(page,{config},origin)=>{
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}/projects/demo/settings/volcengine`, {waitUntil:"networkidle"});
    await page.getByRole("button", {name:"编辑 alternate",exact:true}).waitFor();
    await action(page, config);
    assert.deepEqual(errors, []);
  });
}

// Node runs after hooks as soon as a test times out, before its async body settles.
// Interrupt browser actions first, then drain the body and requests before removing their files.
async function withTosSettingsPage<T extends { config: MemsphereConfig; dispose?: () => void }>(
  t: TestContext, prefix: string, prepare: (dir: string) => Promise<T>,
  action: (page: Page, fixture: T, origin: string) => Promise<void>,
  options: Parameters<typeof createViewServer>[1] = {}
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  let fixture: T | undefined, server: ReturnType<typeof createViewServer> | undefined;
  let browser: Awaited<ReturnType<typeof browserScope>> | undefined;
  let listening: Promise<void> | undefined, openingPage: Promise<Page> | undefined, stopping: Promise<void> | undefined;
  const requests = new Set<Promise<unknown>>();
  const stop = () => stopping ??= (async () => {
    await Promise.allSettled([listening, openingPage]);
    try { await browser?.close(); }
    finally {
      if (server) {
        const closed = new Promise<void>(resolve => server!.close(() => resolve()));
        server.closeAllConnections();
        await closed;
        await Promise.allSettled([...requests]);
      }
    }
  })();
  // The after hook awaits the same promise and reports any cleanup failure.
  const cancel = () => { void stop().catch(() => {}); };
  t.signal.addEventListener("abort", cancel, { once: true });
  const work = (async () => {
    t.signal.throwIfAborted();
    fixture = await prepare(dir);
    t.signal.throwIfAborted();
    server = createViewServer(fixture.config, options);
    // Track the real async handler, including writes that outlive a disconnected response.
    const handler = server.listeners("request")[0]!;
    server.removeListener("request", handler);
    server.on("request", (request, response) => {
      const pending = Promise.resolve(handler.call(server, request, response));
      requests.add(pending);
      void pending.then(() => requests.delete(pending), () => requests.delete(pending));
    });
    listening = new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", resolve);
    });
    await listening;
    t.signal.throwIfAborted();
    browser = await browserScope();
    t.signal.throwIfAborted();
    openingPage = browser.newPage({ viewport: { width: 1280, height: 900 } });
    const page = await openingPage;
    t.signal.throwIfAborted();
    page.setDefaultTimeout(5000);
    await action(page, fixture, `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  })();
  t.after(async () => {
    try {
      await stop();
    } finally {
      // A cancelled setup may finish after stop() observed no resources.
      await work.catch(() => {});
      t.signal.removeEventListener("abort", cancel);
      fixture?.dispose?.();
      await rm(dir, { recursive: true, force: true });
    }
  });
  try { await work; }
  finally { await stop(); }
}

async function selectTosSetting(page: Page, path: string, name: string): Promise<void> {
  await page.locator(`[data-select-field="${path}"]`).press("ArrowDown");
  await page.getByRole("option",{name,exact:true}).focus();
  await page.keyboard.press("Enter");
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement)?.dataset.selectField),path,"Selection must return keyboard focus to its dropdown");
}

async function openTosStore(page: Page, id: string): Promise<void> {
  const row=page.locator(`details[data-business-store="${id}"]`);
  await row.waitFor({state:"attached"});
  if(await row.getAttribute("open")===null)await row.locator("..").getByRole("button",{name:"配置",exact:true}).click();
}
