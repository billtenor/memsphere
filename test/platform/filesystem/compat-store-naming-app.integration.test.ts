import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { projectCreateCommand } from "../../../src/commands/project.js";
import { resolveProjectContext } from "../../../src/project/resolver.js";
import { checkApp, configureApp, installApp, setAppEnabled } from "../../../src/app/install.js";
import { appStatePath, readAppState } from "../../../src/app/state.js";
import { packageDigest } from "../../../src/app/files.js";

// Apps packaged before the rename declare Store kinds with the legacy names. The platform reads them
// with the new kinds while the content-addressed cache keeps the published bytes untouched.
async function fixture(action: (root: string, context: Awaited<ReturnType<typeof resolveProjectContext>>, legacyApp: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-store-naming-app-"));
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME, project: process.env.MEMSPHERE_PROJECT, gitConfig: process.env.GIT_CONFIG_GLOBAL };
  try {
    await symlink(join(previous.cwd, "node_modules"), join(root, "node_modules"), "junction");
    process.chdir(root);
    process.env.MEMSPHERE_HOME = join(root, "home"); process.env.MEMSPHERE_PROJECT = "test";
    process.env.GIT_CONFIG_GLOBAL = join(root, "gitconfig");
    await writeFile(process.env.GIT_CONFIG_GLOBAL, "[user]\n\tname = App Test\n\temail = app@example.test\n");
    await projectCreateCommand("test", {});
    const context = await resolveProjectContext({ project: "test" });
    const legacyApp = join(root, "legacy-expense");
    await cp(resolve(previous.cwd, "examples/apps/expense"), legacyApp, { recursive: true });
    const manifest = JSON.parse(await readFile(join(legacyApp, "app.json"), "utf8"));
    for (const store of manifest.stores) store.kind = "ValueStore";
    await writeFile(join(legacyApp, "app.json"), JSON.stringify(manifest, null, 2));
    await action(root, context, legacyApp);
  } finally {
    process.chdir(previous.cwd);
    for (const [key, value] of Object.entries({ MEMSPHERE_HOME: previous.home, MEMSPHERE_PROJECT: previous.project, GIT_CONFIG_GLOBAL: previous.gitConfig })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}

test("a legacy App installs with new kinds in its record while the cache keeps the original bytes", async () => fixture(async (root, context, legacyApp) => {
  const installed = await installApp(context, legacyApp, { ledgerDirectory: join(root, "ledger") });
  assert.equal(installed.status, "installed");
  const app = (await readAppState(context.primary)).installations["org.memsphere.expense"];
  assert.equal(app.manifest.stores[0].kind, "EntityStore");
  assert.match(await readFile(appStatePath(context.primary), "utf8"), /"kind": ?"EntityStore"/);
  assert.match(await readFile(join(app.packageRoot, "app.json"), "utf8"), /"ValueStore"/);
  assert.equal(await packageDigest(app.packageRoot), app.packageDigest);
  assert.equal((await installApp(context, legacyApp, { ledgerDirectory: join(root, "ledger") })).status, "unchanged");
}));

test("an install record still holding legacy kinds is readable, checkable, and rewritten only by a normal state write", async () => fixture(async (root, context, legacyApp) => {
  await installApp(context, legacyApp, { ledgerDirectory: join(root, "ledger") });
  const path = appStatePath(context.primary);
  const state = JSON.parse(await readFile(path, "utf8"));
  state.installations["org.memsphere.expense"].manifest.stores[0].kind = "ValueStore";
  const legacyBytes = `${JSON.stringify(state, null, 2)}\n`;
  await writeFile(path, legacyBytes);
  assert.equal((await readAppState(context.primary)).installations["org.memsphere.expense"].manifest.stores[0].kind, "EntityStore");
  assert.equal((await checkApp(context.primary, "org.memsphere.expense")).items.find(item => item.name === "package")?.available, true);
  assert.equal(await readFile(path, "utf8"), legacyBytes, "reads and checks do not rewrite the record");
  await configureApp(context, "org.memsphere.expense", { ledgerDirectory: join(root, "moved-ledger") });
  assert.match(await readFile(path, "utf8"), /"kind": ?"EntityStore"/);
  assert.doesNotMatch(await readFile(path, "utf8"), /"ValueStore"/);
}));

test("a new-kind App installs and enables beside a legacy App in the same Project", async () => fixture(async (root, context, legacyApp) => {
  await installApp(context, legacyApp, { ledgerDirectory: join(root, "ledger") });
  const current = join(root, "current-expense");
  await cp(legacyApp, current, { recursive: true });
  const manifest = JSON.parse(await readFile(join(current, "app.json"), "utf8"));
  manifest.id = "org.example.current-expense";
  manifest.assets.memories = []; manifest.entrypoints.agent = [];
  for (const store of manifest.stores) store.kind = "EntityStore";
  for (const view of manifest.entrypoints.view ?? []) view.instanceId = `${view.instanceId}-current`;
  delete manifest.cliBindings; delete manifest.assets.cliDescriptors;
  manifest.dependencies = (manifest.dependencies ?? []).filter((dependency: { kind: string }) => dependency.kind !== "cli");
  await writeFile(join(current, "app.json"), JSON.stringify(manifest, null, 2));
  assert.equal((await installApp(context, current, { ledgerDirectory: join(root, "current-ledger") })).status, "installed");
  await setAppEnabled(context, "org.example.current-expense", true);
  const state = await readAppState(context.primary);
  assert.equal(state.installations["org.example.current-expense"].enabled, true);
  assert.equal(state.installations["org.memsphere.expense"].manifest.stores[0].kind, "EntityStore");
}));
