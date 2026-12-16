import assert from "node:assert/strict";
import { after } from "node:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { readBundledSystemModels } from "../../src/reserved/models.js";
import { withCurrentMemorySyntax } from "./memory.js";

const cli = resolve("dist/cli.js");
const embeddedMemoryPath = ".memsphere/memory";
// Upgrade tests need an installed baseline, not repeated coverage of project create.
// Capture one real CLI-created baseline; each scenario owns a full byte copy and
// its own registry, Git object directory, model records and subsequent changes.
let managedTemplate: string | undefined;
let embeddedTemplate: string | undefined;
after(async () => {
  for (const directory of [managedTemplate, embeddedTemplate]) if (directory) await rm(directory, { recursive: true, force: true });
});
function copyInstalledBaseline(source: string, destination: string, memory = join(source, "memory")) {
  mkdirSync(destination, { recursive: true });
  // The installed baseline includes the context control Store directories under data/.
  for (const entry of ["config.json", "project.json", "models", "data"]) {
    cpSync(join(source, entry), join(destination, entry), { recursive: true });
  }
  cpSync(memory, join(destination, "memory"), { recursive: true });
  for (const entry of ["changes", "runs", "archive", "evals", ".runtime"]) mkdirSync(join(destination, entry));
}
export const memoryPath = "concepts/memsphere-framework.yaml";
export const systemModel = readBundledSystemModels().find(model => model.registration.modelRef === "memsphere/model-registration.json")!;
export const definitionPath = "models/registrations/system/definitions/json-schema/draft-07/memsphere/model-registration.json";

type Fixture = Awaited<ReturnType<typeof fixture>>;
export async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "memsphere-upgrade-cli-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const gitconfig = join(root, "gitconfig");
  await writeFile(gitconfig, "[user]\n name = Upgrade Test\n email = upgrade@example.invalid\n");
  const env = { ...process.env, HOME: root, USERPROFILE: root, MEMSPHERE_HOME: home, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
  delete env.MEMSPHERE_PROJECT;
  const run = (args: string[], cwd = workspace) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: "utf8" });
  const moduleRun = async (args: string[], cwd = workspace) => {
    const { invokeCliModule } = await import("./cli-module.js");
    try { return { status: 0, ...await invokeCliModule(args, cwd, env, cli) }; }
    catch (error) {
      const result = error as { code?: number; stdout?: string; stderr?: string };
      if (typeof result.code !== "number" || result.stdout === undefined) throw error;
      return { status: result.code, stdout: result.stdout, stderr: result.stderr ?? "" };
    }
  };
  const git = (args: string[], cwd = workspace) => {
    const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const create = (name: string, options: string[] = []) => {
    const project = join(home, "projects", name);
    const embeddedIndex = options.indexOf("--embedded");
    const canSeed = options.length === 0 || (embeddedIndex === 0 && options.length === 3 && options[2] === "--bind");
    const template = embeddedIndex >= 0 ? embeddedTemplate ?? managedTemplate : managedTemplate;
    if (canSeed && template) {
      assert.equal(existsSync(project), false, "fixture Project must be new");
      copyInstalledBaseline(template, project);
      const metadataPath = join(project, "project.json");
      writeFileSync(metadataPath, JSON.stringify({ ...JSON.parse(readFileSync(metadataPath, "utf8")), name }));
      const registryPath = join(home, "registry.json");
      const registry = existsSync(registryPath) ? JSON.parse(readFileSync(registryPath, "utf8")) : { format_version: 1, projects: {}, workspaces: {} };
      assert.equal(registry.projects[name], undefined);
      registry.projects[name] = { root: project };
      writeFileSync(registryPath, JSON.stringify(registry));
      if (embeddedIndex >= 0) {
        const memoryRoot = realpathSync(options[embeddedIndex + 1]);
        cpSync(join(template, "memory"), memoryRoot, { recursive: true, filter: source => basename(source) !== ".git" });
        rmSync(join(project, "memory"), { recursive: true, force: true });
        const repository = realpathSync(workspace);
        const configPath = join(project, "config.json");
        const config = JSON.parse(readFileSync(configPath, "utf8"));
        assert.equal(realpathSync(join(repository, embeddedMemoryPath)), memoryRoot, "seeded Embedded fixture uses its declared Memory root");
        config.store = { type: "embedded", repository_path: repository, memory_path: embeddedMemoryPath };
        writeFileSync(configPath, JSON.stringify(config));
        const bound = run(["project", "bind", name]);
        assert.equal(bound.status, 0, bound.stderr || bound.stdout);
      }
    } else {
      const result = run(["project", "create", name, ...options]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      if (options.length === 0) {
        managedTemplate = mkdtempSync(join(tmpdir(), "memsphere-upgrade-baseline-"));
        copyInstalledBaseline(project, managedTemplate);
      } else if (canSeed && embeddedIndex >= 0) {
        embeddedTemplate = mkdtempSync(join(tmpdir(), "memsphere-upgrade-embedded-baseline-"));
        copyInstalledBaseline(project, embeddedTemplate, options[embeddedIndex + 1]);
      }
    }
    return project;
  };
  const upgrade = (name: string, args: string[] = [], cwd = workspace) => {
    const result = run(["project", "upgrade", name, "--output", "json", ...args], cwd);
    assert.ok(result.stdout.trim(), result.stderr);
    const value = JSON.parse(result.stdout);
    assert.equal(result.stdout.trim().split("\n").length, 1, "JSON stdout is a single object");
    return { result, value };
  };
  return { root, home, workspace, env, run, moduleRun, git, create, upgrade, cleanup: () => rm(root, { recursive: true, force: true }) };
}
/** Run the steps a failed project upgrade lists, in order; a dry-run step is confirmed through its own next action. */
export function runSteps(f: Fixture, steps: Array<{ args: string[] }>, upgradeCwd?: string) {
  for (const step of steps) {
    const upgrading = step.args.includes("upgrade");
    const result = f.run([...step.args, "--output", "json"], upgrading ? upgradeCwd : undefined);
    assert.equal(result.status, 0, `${step.args.join(" ")}: ${result.stderr}${result.stdout}`);
    if (!step.args.includes("--dry-run")) continue;
    const confirmed = f.run([...JSON.parse(result.stdout).nextAction.args, "--output", "json"]);
    assert.equal(confirmed.status, 0, `${step.args.join(" ")} confirm: ${confirmed.stderr}`);
  }
}
export async function alterDefinition(projectRoot: string) {
  const path = join(projectRoot, definitionPath);
  const definition = JSON.parse(await readFile(path, "utf8"));
  definition.description = "Previous supported system definition";
  await writeFile(path, `${JSON.stringify(definition, null, 2)}\n`);
}
export async function managedDrift(f: Fixture, projectRoot: string) {
  const path = join(projectRoot, "memory", memoryPath);
  await writeFile(path, `${await readFile(path, "utf8")}\n# Previous bundled version\n`);
  f.git(["add", "."], join(projectRoot, "memory"));
  f.git(["commit", "-m", "Previous published system memory"], join(projectRoot, "memory"));
  const configPath = join(projectRoot, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.store.published_revision = f.git(["rev-parse", "HEAD"], join(projectRoot, "memory"));
  await writeFile(configPath, JSON.stringify(config));
}
export async function registrations(projectRoot: string) {
  const directory = join(projectRoot, "models/registrations/system/registrations");
  return Promise.all((await readdir(directory)).map(async name => ({ name, path: join(directory, name), bytes: await readFile(join(directory, name), "utf8") })));
}

export async function embeddedFixture(f: Fixture, branch = "master") {
  f.git(["init", "-b", branch]);
  const memoryRoot = join(f.workspace, embeddedMemoryPath);
  await mkdir(memoryRoot, { recursive: true });
  const project = f.create("embedded", ["--embedded", memoryRoot, "--bind"]);
  await writeFile(join(memoryRoot, memoryPath), `${await readFile(join(memoryRoot, memoryPath), "utf8")}\n# Previous bundled version\n`);
  await writeFile(join(memoryRoot, "concepts/user.yaml"), withCurrentMemorySyntax("!concept\nnames: [user]\ndefines: [User-owned concept.]\n"));
  f.git(["add", "."]);
  f.git(["commit", "-m", "Previous project baseline"]);
  return { project, memoryRoot };
}
