import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { MemsphereConfig } from "../src/config.js";
import { startGraphRun } from "../src/commands/procedure-graph.js";
import { graphMemoryCatalog } from "../src/context_control/memory-provider.js";
import type { Run } from "../src/context_control/types.js";
import { DefaultMemoryCatalog } from "../src/memory/catalog.js";
import { FileMemoryProvider } from "../src/memory/file-provider.js";
import { memoryKinds } from "../src/memory/kinds.js";
import { RetiredFlowMemoryError } from "../src/memory/retired-flow.js";
import { readMemoryRoot } from "../src/memory/store.js";
import { controlPlaneMemorySyntax, currentMemorySyntax, graphMemorySyntax } from "../src/memory/syntax.js";
import { checkMemorySyntaxMigration, writeMemorySyntaxMigration } from "../src/migration/memory-syntax.js";
import { validateMemoryRoot } from "../src/validation.js";
import { runGit } from "../src/git.js";
import { editMemories, listMemoryChanges, publishMemoryChange, renameMemory, validateMemoryChange } from "../src/memory/changeset.js";
import { ProjectMemoryProvider } from "../src/memory/project-provider.js";
import { readProjectRegistry } from "../src/project/registry.js";
import { managedProjectFixture } from "./helpers/project.js";
import { readAppPackage } from "../src/app/package.js";
import { AppSnapshotMemoryProvider } from "../src/app/ownership.js";

const flowProcedure = (name: string, syntax = graphMemorySyntax) => `!procedure
syntax: ${syntax}
names: [${name}]
defines: [A flow Procedure]
flow:
  - !action
    action: Work
`;

const graphProcedure = (name: string) => `!procedure
syntax: ${graphMemorySyntax}
mode: graph
names: [${name}]
defines: [A graph Procedure]
actions:
  - !action
    id: produce
    description: Produce a result
    dependencies:
      - !dependency
        from: START
    artifact:
      name: Result
      model:
        definedBy: json-schema/draft-07.json
        definition: '{"type":"object"}'
      payload:
        contentType: application/json
`;

const concept = (name: string, syntax = graphMemorySyntax) => `!concept
syntax: ${syntax}
names: [${name}]
defines: [A concept]
`;

async function memoryRoot(t: TestContext, files: Record<string, string>) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-retired-flow-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const memory = join(root, "memory");
  for (const kind of memoryKinds) await mkdir(join(memory, kind), { recursive: true });
  for (const [path, text] of Object.entries(files)) await writeFile(join(memory, path), text);
  return { root, memory };
}

// Windows may spell the temp directory in its 8.3 short form on one side; compare the canonical paths.
const samePath = (a: string, b: string) => a === b || realpathSync.native(a) === realpathSync.native(b);
const retired = (path: string) => (error: unknown) => error instanceof RetiredFlowMemoryError && samePath(error.memory.path, path);

test("readers skip flow Memory, list it as needing migration and refuse to read it, while other Memory stays usable", async t => {
  const { memory } = await memoryRoot(t, {
    "procedures/old.yaml": flowProcedure("old-flow"),
    "procedures/new.yaml": graphProcedure("new-graph"),
    "concepts/term.yaml": concept("term")
  });
  const oldPath = join(memory, "procedures", "old.yaml");

  const contents = await readMemoryRoot(memory);
  assert.deepEqual(contents.files.map(file => file.entity.names[0]).sort(), ["new-graph", "term"]);
  assert.deepEqual(contents.retiredFlowMemories, [{ kind: "procedures", names: ["old-flow"], path: oldPath }]);

  const catalog = new DefaultMemoryCatalog(new FileMemoryProvider(memory));
  const page = await catalog.list();
  assert.deepEqual(page.items.map(item => [item.reference, item.retiredFlow ?? false]),
    [["concepts/term", false], ["procedures/new-graph", false], ["procedures/old-flow", true]]);
  await assert.rejects(catalog.read("old-flow"), retired(oldPath));
  await assert.rejects(catalog.resolve("procedures/old-flow"), retired(oldPath));
  assert.equal((await catalog.read("new-graph")).names[0], "new-graph");
  const snapshot = await catalog.snapshot();
  await assert.rejects(snapshot.read("old-flow"), retired(oldPath));
  assert.equal((await snapshot.read("term")).names[0], "term");

  const validation = await validateMemoryRoot(memory);
  assert.deepEqual(validation.issues, []);
  assert.deepEqual(validation.retiredFlowMemories.map(item => item.path), [oldPath]);
});

test("a flow Memory still owns its names: a graph Memory of the same name is a duplicate", async t => {
  const { memory } = await memoryRoot(t, {
    "procedures/old.yaml": flowProcedure("shared"),
    "procedures/converted.yaml": graphProcedure("shared")
  });
  const validation = await validateMemoryRoot(memory);
  assert.equal(validation.issues.length, 1);
  assert.match(validation.issues[0]!.message, /memory name "shared" conflicts within procedures/);
  assert.equal(validation.retiredFlowMemories.length, 1);
});

test("a graph Run snapshot lists a frozen flow Procedure as retired and refuses to read it", async () => {
  const run = { id: "run-1", memorySnapshot: { memories: {
    "procedures/old-flow": { memoryRef: "procedures/old-flow", payload: { contentType: "application/yaml", content: flowProcedure("old-flow") } },
    "concepts/term": { memoryRef: "concepts/term", payload: { contentType: "application/yaml", content: concept("term") } }
  } } } as unknown as Run;
  const catalog = graphMemoryCatalog(run);
  assert.deepEqual((await catalog.list()).items.map(item => [item.reference, item.retiredFlow ?? false]),
    [["concepts/term", false], ["procedures/old-flow", true]]);
  await assert.rejects(catalog.read("procedures/old-flow"), retired("procedures/old-flow"));
});

test("run start refuses a flow Procedure by name and by --file before creating anything", async t => {
  const { root, memory } = await memoryRoot(t, { "procedures/old.yaml": flowProcedure("old-flow") });
  const catalog = new DefaultMemoryCatalog(new FileMemoryProvider(memory));
  const start = { catalog, memoryRoot: memory, root, name: "Run", language: "en" as const };
  await assert.rejects(startGraphRun({ ...start, procedure: "old-flow" }), retired(join(memory, "procedures", "old.yaml")));
  await assert.rejects(startGraphRun({ ...start, file: join(memory, "procedures", "old.yaml") }), retired(join(memory, "procedures", "old.yaml")));
  await assert.rejects(readFile(join(root, "data"), "utf8"), { code: "ENOENT" });
});

function syntaxConfig(root: string, memory: string): MemsphereConfig {
  return {
    configPath: join(root, "config.json"), scopeRoot: root, memoryRoot: memory, reviewsRoot: join(root, "reviews"),
    runsRoot: join(root, "runs"), archiveRoot: join(root, "archives"), view: { host: "127.0.0.1", port: 0 }
  };
}

test("migrate syntax upgrades the other Memory of an old syntax and leaves flow Procedures listed for conversion", async t => {
  const { root, memory } = await memoryRoot(t, {
    "procedures/old.yaml": flowProcedure("old-flow", controlPlaneMemorySyntax),
    "concepts/term.yaml": concept("term", controlPlaneMemorySyntax)
  });
  const config = syntaxConfig(root, memory);
  const checked = await checkMemorySyntaxMigration(config);
  assert.equal(checked.manifest.status, "ready");
  assert.deepEqual(checked.manifest.issues, []);
  assert.deepEqual(checked.manifest.retiredFlowMemories, ["procedures/old.yaml"]);
  assert.deepEqual(checked.manifest.files.map(file => [file.path, file.changed]), [["procedures/old.yaml", false], ["concepts/term.yaml", true]]);

  const written = await writeMemorySyntaxMigration(config);
  assert.equal(written.status, "ready");
  assert.match(await readFile(join(memory, "concepts", "term.yaml"), "utf8"), new RegExp(`syntax: ${currentMemorySyntax}`));
  assert.equal(await readFile(join(memory, "procedures", "old.yaml"), "utf8"), flowProcedure("old-flow", controlPlaneMemorySyntax));
});

test("Memory without a declared syntax asks for the old memsphere in migrate syntax and validate", async t => {
  const { root, memory } = await memoryRoot(t, { "concepts/legacy.yaml": "!concept\nname: legacy\ndefines: [Legacy.]\n" });
  const checked = await checkMemorySyntaxMigration(syntaxConfig(root, memory));
  assert.equal(checked.manifest.status, "blocked");
  assert.deepEqual(checked.manifest.issues.map(issue => [issue.code, issue.file]), [["migration.syntax.start_retired", "concepts/legacy.yaml"]]);
  assert.match(checked.manifest.issues[0]!.message, /memsphere 0\.1\.5/);
  await assert.rejects(writeMemorySyntaxMigration(syntaxConfig(root, memory)), /blocked/);

  const validation = await validateMemoryRoot(memory);
  assert.deepEqual(validation.issues.map(issue => [issue.code, issue.migration]), [["START_SYNTAX_RETIRED", undefined]]);
  assert.match(validation.issues[0]!.message, /memsphere 0\.1\.5/);
});

/** A Managed Project whose published Memory holds a flow Procedure next to a graph Procedure. */
async function managedProject(t: TestContext) {
  const fixture = await mkdtemp(join(tmpdir(), "memsphere-retired-flow-changeset-"));
  const workspace = join(fixture, "workspace"), gitConfig = join(fixture, "gitconfig");
  const previous = { cwd: process.cwd(), home: process.env.MEMSPHERE_HOME, gitConfig: process.env.GIT_CONFIG_GLOBAL };
  t.after(async () => {
    process.chdir(previous.cwd);
    for (const [key, value] of [["MEMSPHERE_HOME", previous.home], ["GIT_CONFIG_GLOBAL", previous.gitConfig]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(fixture, { recursive: true, force: true });
  });
  await mkdir(workspace);
  await writeFile(gitConfig, "[user]\n\tname = Test User\n\temail = test@example.com\n");
  await runGit(["init", "-b", "master"], { cwd: workspace });
  process.env.MEMSPHERE_HOME = join(fixture, "home");
  process.env.GIT_CONFIG_GLOBAL = gitConfig;
  process.chdir(workspace);
  await managedProjectFixture("project", { bind: true, systemMemory: false });
  const root = (await readProjectRegistry(join(fixture, "home"))).projects.project.root;
  const memory = join(root, "memory");
  await writeFile(join(memory, "procedures", "old.yaml"), flowProcedure("old-flow"));
  await writeFile(join(memory, "procedures", "other.yaml"), flowProcedure("other-flow"));
  await writeFile(join(memory, "procedures", "live.yaml"), graphProcedure("live-graph"));
  await runGit(["add", "."], { cwd: memory });
  await runGit(["commit", "-m", "flow and graph"], { cwd: memory });
  const configPath = join(root, "config.json"), config = JSON.parse(await readFile(configPath, "utf8"));
  config.store.published_revision = (await runGit(["rev-parse", "HEAD"], { cwd: memory })).stdout;
  await writeFile(configPath, JSON.stringify(config));
  return { root, memory };
}

const candidate = (change: { candidateRoot: string }, path: string) => join(change.candidateRoot, path);

test("a ChangeSet is refused only for the flow Memory it creates or keeps; deleting or converting flow Memory publishes", async t => {
  const { memory } = await managedProject(t);

  // Untouched flow Memory does not block an unrelated change and is reported by count only.
  const unrelated = await editMemories({ references: ["concepts/term"] });
  await writeFile(candidate(unrelated, "concepts/term.yaml"), concept("term"));
  const clean = await validateMemoryChange(unrelated.change.id);
  assert.deepEqual(clean.issues, []);
  assert.equal(clean.retiredFlowCount, 2);
  await publishMemoryChange(unrelated.change.id);

  // A new Procedure starts from a graph skeleton; saving flow content into it is refused.
  const created = await editMemories({ references: ["procedures/brand-new"] });
  assert.match(await readFile(candidate(created, "procedures/brand-new.yaml"), "utf8"), /^mode: graph$/m);
  await writeFile(candidate(created, "procedures/brand-new.yaml"), flowProcedure("brand-new"));
  const refused = await validateMemoryChange(created.change.id);
  assert.deepEqual(refused.issues.map(issue => issue.code), ["FLOW_MEMORY_RETIRED"]);
  assert.equal(refused.retiredFlowCount, 2);
  await assert.rejects(publishMemoryChange(created.change.id), /ChangeSet validation failed/);

  // Editing a flow Memory copies it as it is; keeping it flow is refused, replacing it with graph content publishes.
  const edited = await editMemories({ references: ["procedures/old-flow"] });
  assert.equal(await readFile(candidate(edited, "procedures/old.yaml"), "utf8"), flowProcedure("old-flow"));
  assert.deepEqual((await validateMemoryChange(edited.change.id)).issues.map(issue => issue.code), ["FLOW_MEMORY_RETIRED"]);
  await writeFile(candidate(edited, "procedures/old.yaml"), graphProcedure("old-flow"));
  const converted = await validateMemoryChange(edited.change.id);
  assert.deepEqual(converted.issues, []);
  assert.equal(converted.retiredFlowCount, 1);
  await publishMemoryChange(edited.change.id);
  assert.equal(await readFile(join(memory, "procedures", "old.yaml"), "utf8"), graphProcedure("old-flow"));

  // Deleting a flow Memory publishes.
  const deleted = await editMemories({ references: ["procedures/other-flow"], operation: "delete" });
  assert.deepEqual((await validateMemoryChange(deleted.change.id)).issues, []);
  await publishMemoryChange(deleted.change.id);
  await assert.rejects(readFile(join(memory, "procedures", "other.yaml")), { code: "ENOENT" });
});

test("renaming a flow Memory is refused without leaving a ChangeSet, and the published catalog marks it", async t => {
  const { memory } = await managedProject(t);
  const before = await listMemoryChanges({ project: "project" });
  await assert.rejects(renameMemory({ reference: "procedures/old-flow", newName: "renamed-flow" }),
    retired(join(memory, "procedures", "old.yaml")));
  assert.deepEqual(await listMemoryChanges({ project: "project" }), before);

  // Managed Memory is read from the published revision.
  const config = JSON.parse(await readFile(join(memory, "..", "config.json"), "utf8"));
  const catalog = new DefaultMemoryCatalog(new ProjectMemoryProvider([{ name: "project", memoryRoot: memory,
    managed: { branch: "master", publishedRevision: config.store.published_revision } }]));
  const items = (await catalog.list({ kind: "procedures" })).items;
  assert.deepEqual(items.map(item => [item.reference, item.retiredFlow ?? false]),
    [["procedures/live-graph", false], ["procedures/old-flow", true], ["procedures/other-flow", true]]);
  await assert.rejects(catalog.read("old-flow"), retired(join(memory, "procedures/old.yaml")));
  assert.equal((await catalog.read("live-graph")).names[0], "live-graph");
});

test("flow Memory from an App names the App: an installed one is listed and refused, a package bringing one is refused", async t => {
  const { root, memory } = await memoryRoot(t, { "procedures/app-old.yaml": flowProcedure("app-flow"), "concepts/term.yaml": concept("term") });
  const owner = { id: "org.example.app", version: "1.0.0", assetKey: "old", enabled: true, packageDigest: "digest" };
  const catalog = new DefaultMemoryCatalog(new AppSnapshotMemoryProvider(memory, { "procedures/app-old.yaml": owner }));
  const [item] = (await catalog.list({ kind: "procedures" })).items;
  assert.equal(item!.retiredFlow, true);
  assert.equal(item!.app?.id, "org.example.app");
  await assert.rejects(catalog.read("app-flow"), (error: unknown) => error instanceof RetiredFlowMemoryError
    && error.memory.app === "org.example.app" && error.details.app === "org.example.app" && !("path" in error.details));
  assert.equal((await catalog.read("term")).names[0], "term");

  const app = join(root, "app");
  await mkdir(join(app, "memories"), { recursive: true });
  await writeFile(join(app, "app.json"), JSON.stringify({ schemaVersion: 1, id: "org.example.app", name: "Example", version: "1.0.0",
    description: "Example", assets: { memories: [{ key: "old", path: "memories/old.yaml" }] }, entrypoints: { agent: [] } }));
  await writeFile(join(app, "memories", "old.yaml"), flowProcedure("app-flow"));
  await assert.rejects(readAppPackage(app), (error: unknown) => error instanceof RetiredFlowMemoryError && error.memory.app === "org.example.app");
});
