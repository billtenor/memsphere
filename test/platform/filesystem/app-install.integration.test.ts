import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { projectCreateCommand } from "../../../src/commands/project.js";
import { resolveProjectContext } from "../../../src/project/resolver.js";
import { bindCli, checkCli, listClis, registerCli, showCli } from "../../../src/tools/registry.js";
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

test("CLI discovery never launches a program; explicit check uses only its declared version probe", async () => fixture(async (root, context) => {
  const descriptor = join(root, "cli.json"), script = join(root, "tool.mjs"), counter = join(root, "counter");
  await writeFile(script, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(counter)}, 'probe'); console.log('1.2.3');`);
  await writeFile(descriptor, JSON.stringify({ schemaVersion: 1, id: "example.tool", name: "Tool", description: "Test", command: [process.execPath, script],
    versionProbe: { args: ["--version"], format: "semver" }, requirements: { version: "^1.0.0" } }));
  await registerCli(context, descriptor);
  const binding = join(root, "binding.json");
  await writeFile(binding, JSON.stringify({ schemaVersion: 1, args: ["a value with spaces"],
    files: [script], envFrom: { PRIVATE_TARGET_NAME: "PATH" } }));
  await bindCli(context, "example.tool", binding);
  await listClis(context.primary);
  assert.deepEqual((await showCli(context.primary, "example.tool")).invocation?.args, [script, "a value with spaces"]);
  await assert.rejects(readFile(counter), { code: "ENOENT" });
  const checked = await checkCli(context.primary, "example.tool");
  assert.equal(checked.status, "available");
  assert.deepEqual(checked.items.map(item => item.name).sort(), ["environment", "executable", "file", "version"]);
  assert.ok(!JSON.stringify(checked.items).includes(script));
  assert.ok(!JSON.stringify(checked.items).includes("PRIVATE_TARGET_NAME"));
  assert.equal(await readFile(counter, "utf8"), "probe");
  await writeFile(descriptor, JSON.stringify({ schemaVersion: 1, id: "example.unknown", name: "Unknown", description: "No probe protocol",
    command: [process.execPath], requirements: { version: "^1.0.0" } }));
  await registerCli(context, descriptor);
  assert.equal((await checkCli(context.primary, "example.unknown")).status, "unknown");
  assert.equal(await readFile(counter, "utf8"), "probe");
  await writeFile(descriptor, JSON.stringify({ schemaVersion: 1, id: "example.missing", name: "Missing", description: "Missing executable", command: [join(root, "not-installed")] }));
  await registerCli(context, descriptor);
  assert.equal((await checkCli(context.primary, "example.missing")).status, "unavailable");
}));
