import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFile, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { projectCreateCommand } from "../src/commands/project.js";
import { projectUpgradeCommand } from "../src/commands/project-upgrade.js";
import { createBusinessStore } from "../src/project/business-stores.js";
import { resolveProjectContext } from "../src/project/resolver.js";
import { readConfig } from "../src/config.js";
import { createMemoryCatalogForConfig, createProjectMemoryCatalogs } from "../src/memory/factory.js";
import { startGraphRun } from "../src/commands/procedure-graph.js";
import { checkApp, configureApp, installApp, setAppEnabled, uninstallApp, upgradeApp } from "../src/app/install.js";
import { readAppState } from "../src/app/state.js";
import { packageDigest } from "../src/app/files.js";
import { bindCli, checkCli, showCli } from "../src/tools/registry.js";
import { invokeAppOperation } from "../src/app/backend.js";

// Keep recovery subprocesses independent of concurrent builds replacing dist.
// The packed CLI is checked separately by the guide acceptance workflow.
const cliArguments = ["--import", import.meta.resolve("tsx"), resolve("src/cli.ts")];
const expenseExample = resolve("examples/apps/expense");
async function fixture(action: (root: string, context: Awaited<ReturnType<typeof resolveProjectContext>>, app: string) => Promise<void>, embedded = false) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-app-test-"));
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME, project: process.env.MEMSPHERE_PROJECT, gitConfig: process.env.GIT_CONFIG_GLOBAL,
    author: process.env.GIT_AUTHOR_NAME, authorEmail: process.env.GIT_AUTHOR_EMAIL, committer: process.env.GIT_COMMITTER_NAME, committerEmail: process.env.GIT_COMMITTER_EMAIL };
  try {
    // Supply installed native dependencies to the copied CLI integration fixture.
    // The guide E2E separately verifies npm installs the distributed package.
    await symlink(join(previous.cwd, "node_modules"), join(root, "node_modules"), "junction");
    process.chdir(root);
    process.env.MEMSPHERE_HOME = join(root, "home"); process.env.MEMSPHERE_PROJECT = "test";
    // Project bootstrap reads git config, not GIT_AUTHOR_*; never inherit a developer's identity.
    process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
    await writeFile(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = App Test\n\temail = app@example.test\n");
    Object.assign(process.env, { GIT_AUTHOR_NAME: "App Test", GIT_AUTHOR_EMAIL: "app@example.test", GIT_COMMITTER_NAME: "App Test", GIT_COMMITTER_EMAIL: "app@example.test" });
    if (embedded) {
      await mkdir(join(root, ".memsphere/memory"), { recursive: true });
      execFileSync("git", ["init", "-b", "master"], { cwd: root });
      execFileSync("git", ["commit", "--allow-empty", "-m", "initial"], { cwd: root });
    }
    await projectCreateCommand("test", embedded ? { embedded: ".memsphere/memory" } : {});
    const context = await resolveProjectContext({ project: "test" });
    const app = join(root, "app"); await mkdir(join(app, "memories"), { recursive: true });
    await writeFile(join(app, "app.json"), JSON.stringify({ schemaVersion: 1, id: "example.app", name: "Example", version: "1.0.0", description: "Example",
      assets: { memories: [{ key: "intro", path: "memories/intro.yaml" }] }, entrypoints: { agent: ["concepts/app-intro"] } }));
    await writeFile(join(app, "memories/intro.yaml"), "!concept\nsyntax: memsphere-20260721-stable\nnames: [app-intro]\ndefines: [App introduction]\n");
    await action(root, context, app);
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({ MEMSPHERE_HOME: previous.home, MEMSPHERE_PROJECT: previous.project, GIT_CONFIG_GLOBAL: previous.gitConfig,
      GIT_AUTHOR_NAME: previous.author, GIT_AUTHOR_EMAIL: previous.authorEmail, GIT_COMMITTER_NAME: previous.committer, GIT_COMMITTER_EMAIL: previous.committerEmail })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

test("CLI installs a minimal App and reports ownership without changing other Project Memory", async () => fixture(async (root, context, app) => {
  const invoke = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [...cliArguments, "--project", "test", ...args, "--output", "json"], { cwd: root, encoding: "utf8" }));
  assert.equal(invoke("app", "install", app).status, "installed");
  assert.equal(invoke("app", "enable", "example.app").enabled, true);
  assert.equal(invoke("app", "install", app).status, "unchanged");
  const catalog = createMemoryCatalogForConfig(await readConfig());
  assert.equal((await catalog.resolve("concepts/app-intro")).app?.id, "example.app");
  assert.equal((await catalog.read("concepts/app-intro")).names[0], "app-intro");
  assert.equal((await catalog.resolve("concepts/memsphere-memory")).app, undefined);
  await setAppEnabled(context, "example.app", false);
  assert.equal((await createMemoryCatalogForConfig(await readConfig()).resolve("concepts/app-intro")).app?.enabled, false);
}));

test("Managed installation completes when Git stores CRLF Memory with LF line endings", async () => fixture(async (_root, context, app) => {
  // Windows Git defaults to core.autocrlf=true: the published blob differs from the App's raw bytes but holds the same file.
  await appendFile(process.env.GIT_CONFIG_GLOBAL!, "[core]\n\tautocrlf = true\n");
  await writeFile(join(app, "memories/intro.yaml"), "!concept\r\nsyntax: memsphere-20260721-stable\r\nnames: [app-intro]\r\ndefines: [App introduction]\r\n");
  assert.equal((await installApp(context, app)).status, "installed");
  assert.equal((await installApp(context, app)).status, "unchanged");
  assert.equal((await createMemoryCatalogForConfig(await readConfig()).read("concepts/app-intro")).names[0], "app-intro");
}));

for (const embedded of [false, true]) test(`${embedded ? "Embedded" : "Managed"} interrupted installation stays hidden after a new process starts and same-source retry completes`, async () => fixture(async (root, context, app) => {
  await assert.rejects(installApp(context, app, {}, { afterMemoryPublish: async () => { throw new Error("injected commit failure"); } }), /injected/);
  const pending = await readAppState(context.primary);
  assert.equal(Object.keys(pending.installations).length, 0);
  assert.equal(Object.keys(pending.operations).length, 1);
  const catalog = createMemoryCatalogForConfig(await readConfig());
  await assert.rejects(catalog.read("concepts/app-intro"), /not found/);
  assert.equal((await catalog.read("concepts/memsphere-memory")).names[0], "memsphere-memory");
  const result = JSON.parse(execFileSync(process.execPath, [...cliArguments, "--project", "test", "app", "install", app, "--output", "json"], { cwd: root, encoding: "utf8" }));
  assert.equal(result.status, "installed");
  assert.equal((await createMemoryCatalogForConfig(await readConfig()).resolve("concepts/app-intro")).app?.id, "example.app");
}, embedded));

test("Mounted write target is rejected before touching either the target or Home", async () => fixture(async (root, context, app) => {
  await projectCreateCommand("mounted");
  const mounted = (await resolveProjectContext({ project: "mounted" })).primary;
  const before = await packageDigest(context.home);
  await assert.rejects(installApp({ ...context, mounted: [mounted] }, app, {}, { target: mounted }), /Mounted/);
  await assert.rejects(setAppEnabled({ ...context, mounted: [mounted] }, "example.app", true, mounted), /Mounted/);
  assert.equal(await packageDigest(context.home), before);
}));

test("Disabled App procedures reject direct and file Run starts while existing Run sources stay frozen", async () => fixture(async (root, context, app) => {
  const manifest = JSON.parse(await readFile(join(app, "app.json"), "utf8"));
  manifest.assets.memories.push({ key: "procedure", path: "memories/procedure.yaml" });
  await writeFile(join(app, "app.json"), JSON.stringify(manifest));
  await writeFile(join(app, "memories/procedure.yaml"), "!procedure\nsyntax: memsphere-20261027-stable\nnames: [app-work]\ndefines: [App work]\nmode: graph\nactions:\n  - !action\n    id: note\n    description: Produce a note\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: note\n      model: {definedBy: raw.json, definition: '{}'}\n      payload: {contentType: text/markdown}\n");
  await installApp(context, app);
  const config = await readConfig();
  const input = () => ({ memoryRoot: config.memoryRoot, root: config.scopeRoot, name: "App task", language: config.language,
    catalog: createMemoryCatalogForConfig(config), projectCatalogs: createProjectMemoryCatalogs(config) });
  await assert.rejects(startGraphRun({ ...input(), procedure: "app-work" }), /disabled/);
  await setAppEnabled(context, "example.app", true);
  const run = (await startGraphRun({ ...input(), procedure: "app-work" })).run;
  assert.equal(run.memorySnapshot?.memories[run.memoryRef!]?.app?.id, "example.app");
  const before = JSON.stringify(run);
  await setAppEnabled(context, "example.app", false);
  assert.equal(JSON.stringify(run), before);
  const installed = (await readAppState(context.primary)).installations["example.app"];
  await assert.rejects(startGraphRun({ ...input(), file: join(config.memoryRoot, installed.memories.find(m => m.key === "procedure")!.path) }), /disabled/);
  assert.equal((await input().catalog.read("procedures/app-work")).names[0], "app-work");
}));

test("Two Apps share one CLI descriptor with isolated bindings; Projects never inherit installations", async () => fixture(async (root, context, directory) => {
  const descriptor = { schemaVersion: 1, id: "shared.tool", name: "Shared", description: "Shared external tool", command: [process.execPath] };
  const manifest = JSON.parse(await readFile(join(directory, "app.json"), "utf8"));
  manifest.assets.cliDescriptors = [{ key: "tool", path: "tool.json" }];
  manifest.cliBindings = [{ cli: "shared.tool", args: ["--ledger", "one"] }];
  await writeFile(join(directory, "tool.json"), JSON.stringify(descriptor));
  await writeFile(join(directory, "app.json"), JSON.stringify(manifest));
  await installApp(context, directory);
  const second = join(root, "second"); await cp(directory, second, { recursive: true });
  manifest.id = "example.second"; manifest.assets.memories = []; manifest.entrypoints.agent = [];
  manifest.cliBindings[0].args[1] = "two";
  await writeFile(join(second, "app.json"), JSON.stringify(manifest));
  await installApp(context, second);
  assert.deepEqual((await showCli(context.primary, "shared.tool", "example.app")).invocation?.args, ["--ledger", "one"]);
  assert.deepEqual((await showCli(context.primary, "shared.tool", "example.second")).invocation?.args, ["--ledger", "two"]);
  assert.equal((await showCli(context.primary, "shared.tool")).status, "unresolved");
  await setAppEnabled(context, "example.second", true);
  await setAppEnabled(context, "example.app", false);
  assert.equal((await checkCli(context.primary, "shared.tool", "example.second")).status, "available");
  await projectCreateCommand("other");
  const other = await resolveProjectContext({ project: "other" });
  assert.equal(Object.keys((await readAppState(other.primary)).installations).length, 0);
  // Explicit context selects the target even while MEMSPHERE_PROJECT remains test.
  await installApp(other, directory);
  assert.equal(Object.keys((await readAppState(other.primary)).installations).length, 1);
  assert.equal((await readAppState(other.primary)).installations["example.app"].enabled, false);
}));

test("A ChangeSet freezes App ownership in its digest and rejects disabled candidate procedures", async () => fixture(async (root, context, directory) => {
  const manifest = JSON.parse(await readFile(join(directory, "app.json"), "utf8"));
  manifest.assets.memories = [{ key: "work", path: "work.yaml" }]; manifest.entrypoints.agent = ["procedures/app-work"];
  await writeFile(join(directory, "app.json"), JSON.stringify(manifest));
  await writeFile(join(directory, "work.yaml"), "!procedure\nsyntax: memsphere-20261027-stable\nnames: [app-work]\ndefines: [App work]\nmode: graph\nactions:\n  - !action\n    id: note\n    description: Produce a note\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: note\n      model: {definedBy: raw.json, definition: '{}'}\n      payload: {contentType: text/markdown}\n");
  await assert.rejects(installApp(context, directory, {}, { afterMemoryPublish: async () => { throw new Error("interrupted"); } }), /interrupted/);
  const state = await readAppState(context.primary);
  const changeId = state.operations["example.app"].changeId!;
  const { withMemoryChangePreview } = await import("../src/memory/changeset.js");
  const { AppSnapshotMemoryProvider } = await import("../src/app/ownership.js");
  const { DefaultMemoryCatalog } = await import("../src/memory/catalog.js");
  await withMemoryChangePreview({ home: context.home, project: "test", changeId, use: async preview => {
    assert.equal(Object.values(preview.change.app_ownership!)[0].id, "example.app");
    const catalog = new DefaultMemoryCatalog(new AppSnapshotMemoryProvider(preview.memoryRoot, preview.change.app_ownership));
    assert.equal((await catalog.resolve("procedures/app-work")).app?.enabled, false);
    const config = await readConfig();
    await assert.rejects(startGraphRun({ memoryRoot: preview.memoryRoot, root: config.scopeRoot, name: "Candidate", language: config.language, procedure: "app-work", catalog }), /disabled/);
  } });
}));

test("Shared Model Package remains usable when another App is disabled; separate Projects keep separate data", async () => fixture(async (root, context) => {
  const first = join(root, "expense-one"); await cp(expenseExample, first, { recursive: true });
  await installApp(context, first, { ledgerDirectory: join(root, "ledger-one") });
  const binding = join(root, "binding.json");
  await writeFile(binding, JSON.stringify({ schemaVersion: 1, executable: join(first, "cli/expense.cjs") }));
  await bindCli(context, "org.memsphere.expense-cli", binding, "org.memsphere.expense");
  await setAppEnabled(context, "org.memsphere.expense", true);
  await invokeAppOperation(context.primary, "org.memsphere.expense", "create", { description: "First Project", amount: 12 });
  const second = join(root, "expense-two"); await cp(first, second, { recursive: true });
  const manifest = JSON.parse(await readFile(join(second, "app.json"), "utf8"));
  manifest.id = "example.other-expense"; manifest.assets.memories = []; manifest.entrypoints = {};
  await writeFile(join(second, "app.json"), JSON.stringify(manifest));
  await installApp(context, second, { ledgerDirectory: join(root, "ledger-two") });
  await bindCli(context, "org.memsphere.expense-cli", binding, manifest.id);
  await setAppEnabled(context, manifest.id, true);
  await setAppEnabled(context, "org.memsphere.expense", false);
  const created = await invokeAppOperation(context.primary, manifest.id, "create", { description: "Shared Model", amount: 7 }) as { value: { amount: number } };
  assert.equal(created.value.amount, 7);
  await projectCreateCommand("separate");
  const separate = await resolveProjectContext({ project: "separate" });
  await installApp(separate, first, { ledgerDirectory: join(root, "ledger-separate") });
  await bindCli(separate, "org.memsphere.expense-cli", binding, "org.memsphere.expense");
  await assert.rejects(invokeAppOperation(separate.primary, "org.memsphere.expense", "list", {}), /disabled/);
  await setAppEnabled(separate, "org.memsphere.expense", true);
  assert.deepEqual((await invokeAppOperation(separate.primary, "org.memsphere.expense", "list", {}) as { records: unknown[] }).records, []);
  await assert.rejects(invokeAppOperation(separate.primary, "org.memsphere.expense", "undeclared", {}), /Undeclared/);
}));

test("Project upgrade completes every stage when a business Store uses a model provided by an installed App", async () => fixture(async (root, context) => {
  await installApp(context, expenseExample, { ledgerDirectory: join(root, "ledger") });
  const projectRoot = context.primary.paths.root;
  await createBusinessStore({}, projectRoot, "expenses", { model: "example/expense.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/expenses" } });
  const bindings = async () => JSON.parse(await readFile(join(projectRoot, "config.json"), "utf8")).dataStores;
  const before = await bindings();
  const exitCode = process.exitCode;
  try {
    const { facts } = await projectUpgradeCommand("test");
    const result = facts();
    assert.equal(result.failure, undefined, JSON.stringify(result));
    assert.equal(result.overall, "unchanged");
    assert.equal(result.validation, "passed");
  } finally { process.exitCode = exitCode; }
  assert.deepEqual(await bindings(), before);
}));

test("App show and check find renamed entrypoints beyond the first Memory page", async () => fixture(async (root, context, app) => {
  await installApp(context, app);
  const installed = (await readAppState(context.primary)).installations["example.app"];
  const memoryPath = join(context.primary.memoryRoot, installed.memories[0]!.path);
  await writeFile(memoryPath, (await readFile(memoryPath, "utf8")).replace("app-intro", "zzz-app-intro"));
  await Promise.all(Array.from({ length: 105 }, (_, index) => writeFile(
    join(context.primary.memoryRoot, "concepts", `before-${index}.yaml`),
    `!concept\nsyntax: memsphere-20260721-stable\nnames: [before-${index}]\ndefines: [Pagination fixture]\n`
  )));
  const shown = JSON.parse(execFileSync(process.execPath, [...cliArguments, "--project", "test", "app", "show", "example.app", "--output", "json"], { cwd: root, encoding: "utf8" }));
  assert.equal(shown.usage.agent[0].reference, "concepts/zzz-app-intro");
  const call = (args: string[], json = false) => execFileSync(process.execPath, [...cliArguments, "--project", "test",
    "app", ...args, ...(json ? ["--output", "json"] : [])], { cwd: root, encoding: "utf8" });
  const checked = JSON.parse(call(["check", "example.app"], true));
  assert.equal(checked.id, "example.app");
  assert.ok(checked.items.some((item: { name: string; status: string }) =>
    item.name === "entrypoint:concepts/app-intro" && item.status === "available"));
  assert.ok(call(["check", "example.app"]).includes("entrypoint:concepts/app-intro"));
  assert.equal(JSON.parse(call(["disable", "example.app"], true)).enabled, false);
  assert.ok(call(["disable", "example.app"]).includes("false"));
  assert.equal(JSON.parse(call(["list"], true)).apps[0].enabled, false);
  assert.equal((await checkApp(context.primary, "example.app")).items.find(item => item.name === "entrypoint:concepts/app-intro")?.available, true);
}, true));

const invokeCli = (root: string, ...args: string[]): { result?: Record<string, any>; error?: Record<string, any> } => {
  try { return { result: JSON.parse(execFileSync(process.execPath, [...cliArguments, "--project", "test", ...args, "--output", "json"], { cwd: root, encoding: "utf8", stdio: "pipe" })) }; }
  catch (error) { return { error: JSON.parse(String((error as { stderr?: string }).stderr)).error }; }
};
const commitAll = (root: string) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "add", "-A"], { cwd: root }) && execFileSync("git", ["commit", "-q", "-m", "commit", "--allow-empty"], { cwd: root });
const concept = (name: string, text = "App concept") => `!concept\nsyntax: memsphere-20260721-stable\nnames: [${name}]\ndefines: [${text}]\n`;
/** A second release of the fixture App: `intro` changes, `old` goes, `fresh` arrives. */
async function release(root: string, directory: string, changes: { version?: string; manifest?: (manifest: any) => void; files?: Record<string, string> } = {}) {
  const next = join(root, `release-${Math.random().toString(36).slice(2)}`); await cp(directory, next, { recursive: true });
  const manifest = JSON.parse(await readFile(join(next, "app.json"), "utf8"));
  if (changes.version) manifest.version = changes.version;
  changes.manifest?.(manifest);
  await writeFile(join(next, "app.json"), JSON.stringify(manifest));
  for (const [path, content] of Object.entries(changes.files ?? {})) { await mkdir(dirname(join(next, path)), { recursive: true }); await writeFile(join(next, path), content); }
  return next;
}
async function withOldMemory(app: string) {
  const manifest = JSON.parse(await readFile(join(app, "app.json"), "utf8"));
  manifest.assets.memories.push({ key: "old", path: "memories/old.yaml" });
  await writeFile(join(app, "app.json"), JSON.stringify(manifest));
  await writeFile(join(app, "memories/old.yaml"), concept("app-old"));
}
const secondRelease = (root: string, app: string) => release(root, app, {
  manifest: manifest => { manifest.assets.memories = [{ key: "intro", path: "memories/intro.yaml" }, { key: "fresh", path: "memories/fresh.yaml" }]; },
  files: { "memories/intro.yaml": concept("app-intro", "Revised App introduction"), "memories/fresh.yaml": concept("app-fresh") }
});

for (const embedded of [false, true]) test(`${embedded ? "Embedded" : "Managed"} upgrade follows the release and uninstall removes the App Memory`, async () => fixture(async (root, context, app) => {
  await withOldMemory(app);
  const manifest = JSON.parse(await readFile(join(app, "app.json"), "utf8"));
  manifest.assets.memories.push({ key: "work", path: "memories/work.yaml" });
  await writeFile(join(app, "app.json"), JSON.stringify(manifest));
  await writeFile(join(app, "memories/work.yaml"), "!procedure\nsyntax: memsphere-20261027-stable\nnames: [app-work]\ndefines: [App work]\nmode: graph\nactions:\n  - !action\n    id: note\n    description: Produce a note\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: note\n      model: {definedBy: raw.json, definition: '{}'}\n      payload: {contentType: text/markdown}\n");
  await installApp(context, app);
  await setAppEnabled(context, "example.app", true);
  if (embedded) commitAll(root);
  const config = await readConfig();
  await startGraphRun({ memoryRoot: config.memoryRoot, root: config.scopeRoot, name: "Before upgrade", language: config.language,
    procedure: "app-work", catalog: createMemoryCatalogForConfig(config), projectCatalogs: createProjectMemoryCatalogs(config) });
  const runs = await packageDigest(config.runsRoot);
  const installed = (await readAppState(context.primary)).installations["example.app"];
  const path = (key: string) => join(context.primary.memoryRoot, installed.memories.find(memory => memory.key === key)?.path ?? `concepts/app-${key}`);
  // Same version, different content: the release decides.
  const next = await release(root, app, {
    manifest: value => { value.assets.memories = value.assets.memories.filter((memory: { key: string }) => memory.key !== "old").concat({ key: "fresh", path: "memories/fresh.yaml" }); },
    files: { "memories/intro.yaml": concept("app-intro", "Revised App introduction"), "memories/fresh.yaml": concept("app-fresh") }
  });
  const upgraded = invokeCli(root, "app", "upgrade", "example.app", next).result!;
  assert.deepEqual(upgraded, { id: "example.app", status: "upgraded", fromVersion: "1.0.0", toVersion: "1.0.0", enabled: true,
    memory: { created: ["concepts/app-fresh"], updated: ["concepts/app-intro"], removed: ["concepts/app-old"] },
    nextAction: { kind: "command", launcher: "memsphere", args: ["--project", "test", "app", "show", "example.app"] } });
  assert.match(await readFile(path("intro"), "utf8"), /Revised/);
  await assert.rejects(readFile(path("old")), /ENOENT/);
  const catalog = createMemoryCatalogForConfig(await readConfig());
  assert.equal((await catalog.resolve("concepts/app-fresh")).app?.id, "example.app");
  assert.equal(invokeCli(root, "app", "upgrade", "example.app", next).result!.status, "unchanged");
  if (embedded) commitAll(root);
  const removed = invokeCli(root, "app", "uninstall", "example.app").result!;
  assert.deepEqual(removed, { id: "example.app", version: "1.0.0", status: "uninstalled", memory: { removed: ["concepts/app-intro", "procedures/app-work", "concepts/app-fresh"] } });
  assert.equal(await packageDigest(config.runsRoot), runs);
  await assert.rejects(readFile(path("intro")), /ENOENT/);
  assert.deepEqual(invokeCli(root, "app", "list").result!.apps, []);
  await assert.rejects(createMemoryCatalogForConfig(await readConfig()).read("concepts/app-intro"), /not found/);
  if (embedded) commitAll(root);
  assert.equal((await installApp(context, app)).status, "installed");
}, embedded));

for (const embedded of [false, true]) test(`${embedded ? "Embedded" : "Managed"} interrupted upgrade and uninstall stay reserved until the same command completes them`, async () => fixture(async (root, context, app) => {
  const manifest = JSON.parse(await readFile(join(app, "app.json"), "utf8"));
  manifest.assets.cliDescriptors = [{ key: "tool", path: "tool.json" }];
  await writeFile(join(app, "tool.json"), JSON.stringify({ schemaVersion: 1, id: "example.tool", name: "Tool", description: "Tool", command: [process.execPath] }));
  await writeFile(join(app, "app.json"), JSON.stringify(manifest));
  await withOldMemory(app);
  await installApp(context, app);
  const other = await release(root, app, { manifest: manifest => { manifest.id = "example.other"; manifest.assets = { memories: [] }; manifest.entrypoints = {}; delete manifest.assets.cliDescriptors; } });
  await installApp(context, other);
  if (embedded) commitAll(root);
  const next = await secondRelease(root, app);
  const interrupt = { afterMemoryPublish: async () => { throw new Error("injected commit failure"); } };
  await assert.rejects(upgradeApp(context, "example.app", next, undefined, interrupt), /injected/);
  assert.equal(invokeCli(root, "app", "list").result!.pendingCount, 1);
  await assert.rejects(createMemoryCatalogForConfig(await readConfig()).read("concepts/app-intro"), /not found/);
  const binding = await bindingFile(root);
  for (const attempt of [() => configureApp(context, "example.app", {}), () => setAppEnabled(context, "example.app", true),
    () => bindCli(context, "example.tool", binding, "example.app")])
    await assert.rejects(attempt(), { code: "APP_INSTALL_PENDING" });
  await assert.rejects(upgradeApp(context, "example.app", app), { code: "APP_PENDING_CONFLICT" });
  await assert.rejects(upgradeApp(context, "example.app", next, { changed: true }), { code: "APP_PENDING_CONFLICT" });
  assert.deepEqual(invokeCli(root, "app", "uninstall", "example.app").error, { code: "APP_PENDING_CONFLICT", details: { app: "example.app", operation: "upgrade" } });
  // Reinstalling an installed App with the same content stays a read-only `unchanged`, even while another App's operation is unfinished.
  assert.equal(invokeCli(root, "app", "install", other).result!.status, "unchanged");
  const third = await release(root, app, { manifest: manifest => { manifest.id = "example.third"; manifest.assets = { memories: [] }; manifest.entrypoints = {}; } });
  assert.deepEqual(invokeCli(root, "app", "install", third).error, { code: "APP_INSTALL_PENDING", details: { app: "example.app", operation: "upgrade" } });
  if (embedded) {
    // Discard the interrupted writes and move HEAD: the retry rebuilds its ChangeSet on the new revision.
    execFileSync("git", ["checkout", "--", "."], { cwd: root }); execFileSync("git", ["clean", "-fdq", ".memsphere/memory"], { cwd: root });
    execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "move"], { cwd: root });
  }
  assert.equal(invokeCli(root, "app", "upgrade", "example.app", next).result!.status, "upgraded");
  assert.equal((await createMemoryCatalogForConfig(await readConfig()).resolve("concepts/app-fresh")).app?.id, "example.app");
  if (embedded) commitAll(root);
  await assert.rejects(uninstallApp(context, "example.app", interrupt), /injected/);
  assert.equal((await readAppState(context.primary)).operations["example.app"].kind, "uninstall");
  // The interrupted deletions stay uncommitted: they are this operation's own writes, not changes that block its retry.
  assert.equal(invokeCli(root, "app", "uninstall", "example.app").result!.status, "uninstalled");
  assert.equal(Object.keys((await readAppState(context.primary)).operations).length, 0);
}, embedded));
test("Upgrade whose configuration Schema rejects the current configuration needs a valid --config", async () => fixture(async (root, context) => {
  const first = join(root, "expense"); await cp(expenseExample, first, { recursive: true });
  const ledger = join(root, "ledger");
  await installApp(context, first, { ledgerDirectory: ledger });
  const schema = JSON.parse(await readFile(join(first, "config.schema.json"), "utf8"));
  schema.properties.currency = { type: "string", minLength: 1 }; schema.required.push("currency");
  const next = await release(root, first, { version: "0.2.0", files: { "config.schema.json": JSON.stringify(schema) } });
  const before = JSON.stringify(await readAppState(context.primary));
  assert.equal(invokeCli(root, "app", "upgrade", "org.memsphere.expense", next).error!.code, "APP_CONFIG_INVALID");
  assert.equal(JSON.stringify(await readAppState(context.primary)), before);
  const config = join(root, "config.json"); await writeFile(config, JSON.stringify({ ledgerDirectory: ledger, currency: "CNY" }));
  const upgraded = invokeCli(root, "app", "upgrade", "org.memsphere.expense", next, "--config", config).result!;
  assert.deepEqual([upgraded.status, upgraded.toVersion], ["upgraded", "0.2.0"]);
  assert.deepEqual((await readAppState(context.primary)).installations["org.memsphere.expense"].config, { ledgerDirectory: ledger, currency: "CNY" });
}));
async function bindingFile(root: string) {
  const file = join(root, "binding.json"); await writeFile(file, JSON.stringify({ schemaVersion: 1, executable: process.execPath })); return file;
}

test("Embedded upgrade and uninstall refuse uncommitted App Memory before reserving anything", async () => fixture(async (root, context, app) => {
  await installApp(context, app);
  const next = await secondRelease(root, app);
  const before = JSON.stringify(await readAppState(context.primary));
  const { error } = invokeCli(root, "app", "upgrade", "example.app", next);
  assert.equal(error!.code, "APP_UNCOMMITTED_CHANGES");
  assert.match(error!.details.paths[0], /^concepts\/app-[0-9a-f]{16}-intro\.yaml$/);
  await assert.rejects(uninstallApp(context, "example.app"), { code: "APP_UNCOMMITTED_CHANGES" });
  assert.equal(JSON.stringify(await readAppState(context.primary)), before);
  commitAll(root);
  assert.equal((await upgradeApp(context, "example.app", next)).status, "upgraded");
}, true));

test("Embedded retry after an interrupted upgrade completes over its own uncommitted writes", async () => fixture(async (root, context, app) => {
  await installApp(context, app);
  commitAll(root);
  const next = await secondRelease(root, app);
  await assert.rejects(upgradeApp(context, "example.app", next, undefined, { afterMemoryPublish: async () => { throw new Error("injected commit failure"); } }), /injected/);
  assert.notEqual(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }), "");
  const retried = invokeCli(root, "app", "upgrade", "example.app", next);
  assert.equal(retried.error, undefined);
  assert.equal(retried.result!.status, "upgraded");
  assert.equal(Object.keys((await readAppState(context.primary)).operations).length, 0);
}, true));

test("Upgrade with the installed content is unchanged and install of an installed App points to upgrade", async () => fixture(async (root, context, app) => {
  await installApp(context, app);
  const before = JSON.stringify(await readAppState(context.primary));
  assert.equal(invokeCli(root, "app", "upgrade", "example.app", app).result!.status, "unchanged");
  assert.deepEqual(invokeCli(root, "app", "install", await release(root, app, { version: "1.1.0" })).error, { code: "APP_ALREADY_INSTALLED", details: { app: "example.app" } });
  assert.equal(JSON.stringify(await readAppState(context.primary)), before);
}));

test("Upgrade and uninstall refuse without changing the installation", async () => fixture(async (root, context, app) => {
  await installApp(context, app);
  const state = async () => JSON.stringify(await readAppState(context.primary));
  const before = await state();
  // Another App depends on this one.
  const dependent = await release(root, app, { manifest: manifest => {
    manifest.id = "example.dependent"; manifest.assets = { memories: [] }; manifest.entrypoints = {};
    manifest.dependencies = [{ kind: "app", id: "example.app", version: "^1.0.0" }];
  } });
  await installApp(context, dependent);
  const withDependent = await state();
  assert.deepEqual(invokeCli(root, "app", "uninstall", "example.app").error, { code: "APP_DEPENDED_ON", details: { apps: ["example.dependent"] } });
  await assert.rejects(upgradeApp(context, "example.app", await release(root, app, { version: "2.0.0" })), { code: "APP_DEPENDED_ON" });
  assert.equal(await state(), withDependent);
  await uninstallApp(context, "example.dependent");
  assert.equal(await state().then(value => JSON.parse(value).installations["example.app"].operationId), JSON.parse(before).installations["example.app"].operationId);
  const baseline = await state();
  // Other Memory still references the Memory an uninstall or upgrade would remove.
  await writeFile(join(context.primary.memoryRoot, "statements/uses-app.yaml"),
    "!statement\nsyntax: memsphere-20260721-stable\nnames: [uses-app]\ndefines: [Uses the App]\nasserts:\n  - !ref\n    target: concepts/app-intro\n");
  const invalid = invokeCli(root, "app", "uninstall", "example.app").error!;
  assert.equal(invalid.code, "APP_MEMORY_INVALID");
  await assert.rejects(upgradeApp(context, "example.app", await release(root, app, { manifest: manifest => { manifest.assets.memories = []; manifest.entrypoints = {}; } })), { code: "APP_MEMORY_INVALID" });
  assert.equal(await state(), baseline);
  await rm(join(context.primary.memoryRoot, "statements/uses-app.yaml"));
  assert.deepEqual(invokeCli(root, "app", "upgrade", "example.app", dependent).error, { code: "APP_ID_MISMATCH", details: { app: "example.dependent" } });
  await assert.rejects(upgradeApp(context, "example.app", app, { extra: true }), { code: "APP_CONFIG_CHANGED" });
  assert.equal(await state(), baseline);
  // A new asset never takes over Memory it does not own.
  const { digest } = await import("../src/app/files.js");
  const taken = `concepts/app-${digest("example.app").slice(0, 16)}-fresh.yaml`;
  await writeFile(join(context.primary.memoryRoot, taken), concept("project-owned"));
  assert.deepEqual(invokeCli(root, "app", "upgrade", "example.app", await secondRelease(root, app)).error, { code: "APP_MEMORY_CONFLICT", details: { path: taken } });
  assert.equal(await state(), baseline);
  await rm(join(context.primary.memoryRoot, taken));
  // An enabled App upgrades only to content that passes the enable check.
  await setAppEnabled(context, "example.app", true);
  const enabled = await state();
  await assert.rejects(upgradeApp(context, "example.app", await release(root, app, { manifest: manifest => { manifest.dependencies = [{ kind: "app", id: "missing.app" }]; } })), { code: "APP_NOT_READY" });
  assert.equal(await state(), enabled);
  await projectCreateCommand("mounted");
  const mounted = (await resolveProjectContext({ project: "mounted" })).primary;
  await assert.rejects(upgradeApp({ ...context, mounted: [mounted] }, "example.app", app, undefined, { target: mounted }), /Mounted/);
  await assert.rejects(uninstallApp({ ...context, mounted: [mounted] }, "example.app", { target: mounted }), /Mounted/);
  assert.equal(await state(), enabled);
  assert.deepEqual(invokeCli(root, "app", "uninstall", "missing.app").error, { code: "APP_NOT_FOUND" });
}));

test("Ordinary ChangeSets still cannot remove App Memory", async () => fixture(async (root, context, app) => {
  await installApp(context, app);
  const installed = (await readAppState(context.primary)).installations["example.app"];
  const { deleteMemoriesByIdentity, validateMemoryChange } = await import("../src/memory/changeset.js");
  const baseDigest = execFileSync("git", ["hash-object", installed.memories[0].path], { cwd: context.primary.memoryRoot, encoding: "utf8" }).trim();
  const { change } = await deleteMemoriesByIdentity({ targets: [{ reference: "concepts/app-intro", path: installed.memories[0].path, baseDigest }] });
  await assert.rejects(validateMemoryChange(change.id, { context }), { code: "APP_ASSET_REQUIRED" });
}));

test("Upgrade replaces derived capabilities, keeps configuration, enabled state and CLI overrides; uninstall keeps data and frozen Runs", async () => fixture(async (root, context) => {
  const first = join(root, "expense"); await cp(expenseExample, first, { recursive: true });
  const ledger = join(root, "ledger");
  await installApp(context, first, { ledgerDirectory: ledger });
  const binding = join(root, "binding.json");
  await writeFile(binding, JSON.stringify({ schemaVersion: 1, executable: join(first, "cli/expense.cjs") }));
  await bindCli(context, "org.memsphere.expense-cli", binding, "org.memsphere.expense");
  await setAppEnabled(context, "org.memsphere.expense", true);
  await invokeAppOperation(context.primary, "org.memsphere.expense", "create", { description: "Kept", amount: 3 });
  const descriptor = JSON.parse(await readFile(join(first, "cli/descriptor.json"), "utf8"));
  const model = JSON.parse(await readFile(join(first, "models/expense.json"), "utf8"));
  const viewModule = JSON.parse(await readFile(join(first, "view/module.json"), "utf8"));
  const next = await release(root, first, { version: "0.2.0", manifest: value => { value.description = "Second release"; },
    files: { "cli/descriptor.json": JSON.stringify({ ...descriptor, description: "Second release CLI" }),
      "models/expense.json": JSON.stringify({ ...model, title: "Second release model" }),
      "view/module.json": JSON.stringify({ ...viewModule, version: "0.2.0" }) } });
  const upgraded = await upgradeApp(context, "org.memsphere.expense", next);
  assert.equal(upgraded.restartRequired, true);
  assert.deepEqual(upgraded.memory, { created: [], updated: [], removed: [] });
  const app = (await readAppState(context.primary)).installations["org.memsphere.expense"];
  assert.equal(app.manifest.version, "0.2.0");
  assert.equal(app.enabled, true);
  assert.equal(app.config.ledgerDirectory, ledger);
  assert.equal(app.bindings["org.memsphere.expense-cli"].executable, join(first, "cli/expense.cjs"));
  assert.equal((await showCli(context.primary, "org.memsphere.expense-cli", "org.memsphere.expense")).status !== undefined, true);
  const { cliCatalog } = await import("../src/tools/registry.js");
  assert.equal((await cliCatalog(context.primary)).registry.descriptors["org.memsphere.expense-cli"].description, "Second release CLI");
  const { createProjectModelHost } = await import("../src/project/models.js");
  const models = async () => (await (await createProjectModelHost({}, { root: context.primary.paths.root, memoryRoot: context.primary.memoryRoot,
    modelsDirectory: context.primary.config.modelsDirectory, modelRegistration: context.primary.config.modelRegistration })).list()).map(model => model.id);
  assert.ok((await models()).includes("example/expense.json"));
  // Derived Model and View capabilities come from the new release.
  const { appDataComposition, appViewComposition } = await import("../src/app/composition.js");
  assert.equal(JSON.parse((await appDataComposition(context.primary)).models.get("example/expense.json")!.source).title, "Second release model");
  const view = await appViewComposition(await readConfig());
  assert.equal(view.composition.packages.find(instance => instance.instance_id === "expense")?.version, "0.2.0");
  // Installed View paths are real paths; a temporary directory may be reached through a symbolic link (macOS /var).
  const packageRoot = await realpath(app.packageRoot);
  assert.ok(view.global.installed.some(record => record.path.startsWith(packageRoot)));
  const removed = invokeCli(root, "app", "uninstall", "org.memsphere.expense").result!;
  assert.deepEqual(removed.retainedStores, [{ key: "ledger", directory: ledger }]);
  assert.equal(removed.restartRequired, true);
  assert.deepEqual(removed.nextAction, { kind: "command", launcher: "memsphere", args: ["view", "restart"] });
  assert.ok(!(await models()).includes("example/expense.json"));
  assert.equal((await cliCatalog(context.primary)).registry.descriptors["org.memsphere.expense-cli"], undefined);
  assert.equal((await appViewComposition(await readConfig())).apps.size, 0);
  assert.ok((await import("node:fs")).existsSync(ledger));
}));
