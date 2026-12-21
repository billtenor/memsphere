import { invokeCliModule } from "./helpers/cli-module.js";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { parseMemoryYaml } from "../src/memory/yaml.js";
import { currentMemorySyntax } from "../src/memory/syntax.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { resolveWorkspaceIdentity } from "../src/project/workspace.js";
import { runGit } from "../src/git.js";
import { validateMemoryChange } from "../src/memory/changeset.js";
import { concept, fixture as embeddedFixture } from "./helpers/embedded-continuation.js";

const projectRoot = resolve(fileURLToPath(new URL("./", import.meta.url)), "..");
const cliPath = join(projectRoot, "dist", "cli.js");

test("validate ambiguity exposes candidate IDs in both formats and keeps internal worktree details private", async () => embeddedFixture(async f => {
  await writeFile(join(f.memory, "concepts/example.yaml"), concept("Candidate")); const first = await validateMemoryChange();
  const originalPath = join(f.changes, first.changeId, "change.json"), original = await readFile(originalPath, "utf8");
  const legacy = JSON.parse(original); legacy.id = "change-legacy-ambiguous"; delete legacy.bindings;
  const legacyRoot = join(f.changes, legacy.id); await mkdir(legacyRoot); const legacyPath = join(legacyRoot, "change.json");
  const legacyBytes = JSON.stringify(legacy); await writeFile(legacyPath, legacyBytes);
  const text = await runNativeCli(f.linked, ["memory", "change", "validate"], f.home);
  assert.equal(text.code, 1);
  assert.match(text.stderr, /EMBEDDED_CHANGE_AMBIGUOUS/);
  assert.match(text.stderr, /change-legacy-ambiguous/);
  assert.ok(!text.stderr.includes(await realpath(f.linked)));
  const json = await runNativeCli(f.linked, ["memory", "change", "validate", "--format", "json"], f.home);
  assert.equal(json.code, 1); assert.equal(json.stdout, "");
  assert.deepEqual(new Set(JSON.parse(json.stderr).error.details.candidateIds), new Set([legacy.id, first.changeId]));
  assert.equal(await readFile(originalPath, "utf8"), original); assert.equal(await readFile(legacyPath, "utf8"), legacyBytes);
}));

type CommandResult = {
  code: number | null;
  stdout: string;
  stderr: string;
};

async function withScope(fn: (scope: { root: string; nested: string; memoryRoot: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "memsphere-cli-test-"));
  const home = join(root, "home");
  const project = join(home, "projects", "test-project");
  const memoryRoot = join(root, "memory");
  const nested = join(root, "work", "nested");
  const previousHome = process.env.MEMSPHERE_HOME;
  try {
    await runGit(["init", "-b", "master"], { cwd: root });
    await mkdir(nested, { recursive: true });
    await mkdir(project, { recursive: true });
    await mkdir(join(project, "reviews"), { recursive: true });
    await mkdir(join(project, "runs"), { recursive: true });
    await mkdir(join(project, "archives"), { recursive: true });
    await mkdir(join(project, "changes"), { recursive: true });
    for (const kind of ["concepts", "statements", "schemas", "procedures"]) {
      await mkdir(join(memoryRoot, kind), { recursive: true });
    }
    await writeFile(join(project, "project.json"), `${JSON.stringify({ format_version: 1, name: "test-project", created_at: new Date().toISOString() })}\n`);
    await writeFile(join(project, "config.json"), `${JSON.stringify({
      store: { type: "embedded", repository_path: root, memory_path: "memory" }
    })}\n`);
    process.env.MEMSPHERE_HOME = home;
    const workspace = await resolveWorkspaceIdentity(nested);
    await writeFile(join(home, "registry.json"), `${JSON.stringify({
      format_version: 1,
      projects: { "test-project": { root: project } },
      workspaces: { [workspace.key]: { primary: "test-project", mounted: [] } }
    })}\n`);
    await fn({ root, nested, memoryRoot });
  } finally {
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
    await rm(root, { recursive: true, force: true });
  }
}

async function runNativeCli(cwd: string, args: string[], home?: string): Promise<CommandResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(process.execPath, [
      cliPath,
      ...args
    ], {
      cwd,
      env: { ...process.env, ...(home ? { MEMSPHERE_HOME: home } : {}) },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolveResult({ code, stdout, stderr }));
  });
}

// Parameter, formatting and Memory tree variants use the real command module.
// Managed edits and nested-workspace discovery retain native CLI coverage.
async function runCli(cwd: string, args: string[], home?: string): Promise<CommandResult> {
  const env = { ...process.env, ...(home ? { MEMSPHERE_HOME: home } : {}) };
  try { return { ...await invokeCliModule(args, cwd, env, cliPath), code: 0 }; }
  catch (error) {
    const failure = error as Error & CommandResult;
    return { code: failure.code, stdout: failure.stdout, stderr: failure.stderr };
  }
}

test("memory change validate checks the effective Store without expanding a sparse candidate", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-change-cli-test-"));
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const gitConfig = join(root, "gitconfig");
  const previousGitConfig = process.env.GIT_CONFIG_GLOBAL;
  try {
    await mkdir(workspace);
    await writeFile(gitConfig, "[user]\n\tname = Test User\n\temail = test@example.com\n");
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    const createdProject = await runNativeCli(workspace, ["project", "create", "project", "--bind"], home);
    assert.equal(createdProject.code, 0, createdProject.stderr);

    const repairHelp = await runCli(workspace, ["project", "repair", "--help"], home);
    assert.equal(repairHelp.code, 0, repairHelp.stderr);
    assert.match(repairHelp.stdout, /System Memory/);
    assert.match(repairHelp.stdout, /tombstone/);
    assert.match(repairHelp.stdout, /--project/);

    const repaired = await runNativeCli(workspace, ["--project", "project", "project", "repair"], home);
    assert.equal(repaired.code, 0, repaired.stderr);
    assert.match(repaired.stdout, /^project[:：] ?project$/m);
    assert.match(repaired.stdout, /^storeType[:：] ?managed$/m);
    assert.match(repaired.stdout, /^created \/ updated \/ deleted[:：] ?0$/m);
    assert.match(repaired.stdout, /^revision[:：] ?[0-9a-f]{40,64}$/m);
    assert.doesNotMatch(repaired.stdout, /ChangeSet:|Candidate Root:|Validate:|Publish:/);

    const removedAlias = await runCli(workspace, ["project", "reinitialize"], home);
    assert.notEqual(removedAlias.code, 0);
    assert.match(removedAlias.stderr, /INVALID_ARGUMENT/);

    const edited = await runNativeCli(workspace, ["memory", "edit", "concepts/shared"], home);
    assert.equal(edited.code, 0, edited.stderr);
    const changeId = /^changeId[:：] ?(.+)$/m.exec(edited.stdout)?.[1];
    const candidateRoot = /^candidateRoot[:：] ?(.+)$/m.exec(edited.stdout)?.[1];
    assert(changeId && candidateRoot);
    assert.match(edited.stdout, new RegExp(`memsphere memory change validate --change ${changeId}`));
    assert.deepEqual(await readdir(candidateRoot), ["concepts"]);
    const candidate = join(candidateRoot, "concepts", "shared.yaml");
    await writeFile(candidate, (await readFile(candidate, "utf8")).replace("defines: []", "defines: [Shared concept]"));

    const deleted = await runNativeCli(workspace, ["memory", "delete", "concepts/memsphere-memory"], home);
    assert.equal(deleted.code, 0, deleted.stderr);
    const deleteChangeId = /^changeId[:：] ?(.+)$/m.exec(deleted.stdout)?.[1];
    assert(deleteChangeId);
    assert.match(deleted.stdout, new RegExp(`memsphere memory change validate --change ${deleteChangeId}`));

    const renamed = await runNativeCli(workspace, [
      "memory", "rename", "concepts/memsphere-framework", "memsphere-framework-renamed"
    ], home);
    assert.equal(renamed.code, 0, renamed.stderr);
    const renameChangeId = /^changeId[:：] ?(.+)$/m.exec(renamed.stdout)?.[1];
    assert(renameChangeId);
    assert.match(renamed.stdout, new RegExp(`memsphere memory change validate --change ${renameChangeId}`));

    const changeRoot = join(home, "projects", "project", "changes", changeId);
    const recoveryRoot = join(changeRoot, "memory");
    const changeBeforeStoreValidation = await readFile(join(changeRoot, "change.json"), "utf8");
    const changeHelp = await runCli(workspace, ["memory", "change", "validate", "--help"], home);
    assert.equal(changeHelp.code, 0); assert.match(changeHelp.stdout, /--change <id>/); assert.doesNotMatch(changeHelp.stdout, /\[change-id\]/);
    // Rejected selectors use the in-process command tree; the traversal case keeps the native exit path.
    for (const args of [[changeId], ["--change"], ["--change", ""], ["--change", "../outside"]]) {
      const rejected = await (args[1] === "../outside" ? runNativeCli : runCli)(workspace, ["memory", "change", "validate", ...args], home);
      assert.equal(rejected.code, 1); assert.equal(await readFile(join(changeRoot, "change.json"), "utf8"), changeBeforeStoreValidation);
    }
    await assert.rejects(access(recoveryRoot), /ENOENT/);
    const storeValidation = await runNativeCli(workspace, ["validate"], home);
    assert.equal(storeValidation.code, 0, storeValidation.stderr);
    assert.match(storeValidation.stdout, /validationScope[:：] ?project-store/);
    assert.match(storeValidation.stdout, /changeSetEffect[:：] ?none/);
    assert.match(storeValidation.stdout, /memsphere memory change validate/);
    assert.equal(await readFile(join(changeRoot, "change.json"), "utf8"), changeBeforeStoreValidation);
    await assert.rejects(access(recoveryRoot), /ENOENT/);

    const textResult = await runNativeCli(workspace, ["memory", "change", "validate", "--change", changeId], home);
    assert.equal(textResult.code, 0, textResult.stderr);
    assert.match(textResult.stdout, /valid[:：] ?true/);
    assert.match(textResult.stdout, new RegExp(`changeId[:：] ?${changeId}`));
    assert.match(
      textResult.stdout,
      new RegExp(`previewPath[:：] ?/projects/project/changes/${changeId}`)
    );
    await access(recoveryRoot);
    assert.deepEqual(await readdir(candidateRoot), ["concepts"]);

    const jsonResult = await runCli(workspace, ["memory", "change", "validate", "--change", changeId, "--format", "json"], home);
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    const validPayload = JSON.parse(jsonResult.stdout);
    assert.equal(validPayload.valid, true);
    assert.equal(validPayload.changeId, changeId);
    assert.equal(Object.hasOwn(validPayload, "issues"), false);
    assert.equal(Object.hasOwn(validPayload, "issueCount"), false);

    await writeFile(candidate, "!concept\nnames: [Broken\n");
    const invalidResult = await runCli(workspace, ["memory", "change", "validate", "--change", changeId, "--format", "json"], home);
    assert.equal(invalidResult.code, 1);
    assert.equal(invalidResult.stderr, "");
    const invalidPayload = JSON.parse(invalidResult.stdout);
    assert.equal(invalidPayload.valid, false);
    assert(invalidPayload.issues.some((issue: { path: string }) => issue.path === "concepts/shared.yaml"));
  } finally {
    if (previousGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previousGitConfig;
    await rm(root, { recursive: true, force: true });
  }
});

test("memory edit uses the current Embedded worktree without a ChangeSet", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    const created = await runCli(nested, ["memory", "edit", "concepts/new-memory"]);
    assert.equal(created.code, 0, created.stderr);
    assert.match(created.stdout, /storeType[:：] ?embedded/);
    assert.match(created.stdout, /memsphere memory change validate/);
    assert(!created.stdout.includes("ChangeSet:"));
    assert.match(await readFile(join(memoryRoot, "concepts", "new-memory.yaml"), "utf8"), /new-memory/);

    const existing = await runCli(nested, ["memory", "edit", "concepts/new-memory"]);
    assert.equal(existing.code, 0, existing.stderr);
    assert.match(existing.stdout, /"operation":"update"/);

    const references = Array.from({ length: 95 }, (_, index) => "concepts/batch-" + index);
    const oversized = await runNativeCli(nested, ["memory", "edit", ...references, "--output", "json"]);
    assert.equal(oversized.code, 1);
    assert.equal(oversized.stdout, "");
    const failure = JSON.parse(oversized.stderr).error;
    const savedRoot = failure.details.savedId;
    assert.equal(await realpath(savedRoot), await realpath(memoryRoot));
    assert.deepEqual(failure, { code: "OUTPUT_RENDER_FAILED", details: { savedId: savedRoot },
      nextAction: { kind: "command", launcher: "memsphere", args: ["validate", "--memory-root", savedRoot] } });
    const inspect = await runNativeCli(nested, [...failure.nextAction.args, "--output", "json"]);
    assert.equal(inspect.code, 0, inspect.stderr);
    assert.equal(JSON.parse(inspect.stdout).valid, true);
    for (const reference of references) {
      const bytes = await readFile(join(memoryRoot, reference + ".yaml"), "utf8");
      assert.deepEqual((parseMemoryYaml(bytes) as { names: string[] }).names, [reference.slice("concepts/".length)]);
    }
    const rejected = await runCli(nested, ["memory", "edit", "concepts/new-memory", "--change", "change-demo"]);
    assert.equal(rejected.code, 1);
    assert.match(rejected.stderr, /INVALID_ARGUMENT/);
  });
});

test("validate distinguishes Project Store checks from stateless Memory root checks", async () => {
  await withScope(async ({ root, nested, memoryRoot }) => {
    const help = await runCli(nested, ["validate", "--help"]);
    assert.equal(help.code, 0, help.stderr);
    assert.match(help.stdout, /--memory-root/);
    assert.match(help.stdout, /memsphere memory change validate/);
    assert.match(help.stdout, /--format/);

    const textResult = await runCli(nested, ["validate"]);
    assert.equal(textResult.code, 0, textResult.stderr);
    assert.match(textResult.stdout, /validationScope[:：] ?project-store/);
    assert.match(textResult.stdout, /changeSetEffect[:：] ?none/);
    assert.match(textResult.stdout, /memsphere memory change validate/);

    const jsonResult = await runCli(nested, ["validate", "--format", "json"]);
    assert.equal(jsonResult.code, 0, jsonResult.stderr);
    assert.deepEqual(
      (({ valid, validationScope, changeSetEffect, nextAction }) => ({
        valid, validationScope, changeSetEffect, nextAction
      }))(JSON.parse(jsonResult.stdout)),
      {
        valid: true,
        validationScope: "project-store",
        changeSetEffect: "none",
        nextAction: { kind: "command", launcher: "memsphere", args: ["memory", "change", "validate"] }
      }
    );

    const statelessHome = join(root, "missing-home");
    const statelessText = await runCli(nested, ["validate", "--memory-root", memoryRoot], statelessHome);
    assert.equal(statelessText.code, 0, statelessText.stderr);
    assert.match(statelessText.stdout, /validationScope[:：] ?memory-root/);
    assert.match(statelessText.stdout, /changeSetEffect[:：] ?none/);
    assert.doesNotMatch(statelessText.stdout, /For unpublished Memory changes/);

    const statelessJson = await runCli(
      nested,
      ["validate", "--memory-root", memoryRoot, "--format", "json"],
      statelessHome
    );
    assert.equal(statelessJson.code, 0, statelessJson.stderr);
    const payload = JSON.parse(statelessJson.stdout);
    assert.equal(payload.valid, true);
    assert.equal(payload.validationScope, "memory-root");
    assert.equal(payload.changeSetEffect, "none");
    assert.equal(Object.hasOwn(payload, "nextAction"), false);
  });
});

test("validate suggests syntax migration only for outdated Memory YAML", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(
      join(memoryRoot, "schemas", "legacy.yaml"),
      "!schema\nnames: [legacy]\nelement_types: [string]\n"
    );

    const retired = await runCli(nested, ["validate"]);
    assert.equal(retired.code, 1);
    assert.match(retired.stdout, /START_SYNTAX_RETIRED/);
    assert.doesNotMatch(retired.stdout, /MIGRATION_REQUIRED/);
    // Memory without a declared syntax cannot be upgraded by this version: it is sent to the last supporting release, not to this version's migration check.
    assert.doesNotMatch(retired.stdout, /memsphere migrate syntax --check/);
    assert.match(retired.stdout, /0\.1\.5/);

    await writeFile(
      join(memoryRoot, "schemas", "legacy.yaml"),
      "!schema\nsyntax: memsphere-20260719-stable\nnames: [legacy]\nunknown_key: true\n"
    );

    const legacy = await runCli(nested, ["validate"]);
    assert.equal(legacy.code, 1);
    assert.match(legacy.stdout, /MIGRATION_REQUIRED/);
    assert.match(legacy.stdout, /memsphere migrate syntax --check/);

    await writeFile(
      join(memoryRoot, "schemas", "legacy.yaml"),
      `!schema\nsyntax: ${currentMemorySyntax}\nnames: [current]\nunknown_key: true\n`
    );

    const current = await runCli(nested, ["validate"]);
    assert.equal(current.code, 1);
    assert.doesNotMatch(current.stdout, /memsphere migrate syntax/);

    await writeFile(
      join(memoryRoot, "schemas", "legacy.yaml"),
      "!schema\nsyntax: memsphere-20990101-stable\nnames: [future]\n"
    );

    const future = await runCli(nested, ["validate"]);
    assert.equal(future.code, 1);
    assert.match(future.stdout, /INVALID_MEMORY/);
    assert.doesNotMatch(future.stdout, /memsphere migrate syntax/);

    await writeFile(join(memoryRoot, "schemas", "legacy.yaml"), "!schema\nnames: [Broken\n");
    const malformed = await runCli(nested, ["validate"]);
    assert.equal(malformed.code, 1);
    assert.doesNotMatch(malformed.stdout, /memsphere migrate syntax/);
  });
});

test("memory CLI lists and reads from a nested scope without exposing file paths", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(
      join(memoryRoot, "concepts", "random-95f2.yaml"),
      withCurrentMemorySyntax("!concept\nnames: [memory, 记忆]\ndefines:\n  - A managed memory.\n")
    );
    await writeFile(
      join(memoryRoot, "schemas", "another-random-name.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [record]\ndefines: []\n")
    );

    const list = await runNativeCli(nested, ["memory", "list", "--output", "yaml"]);
    assert.equal(list.code, 0);
    assert.equal(list.stderr, "");
    const page = parse(list.stdout);
    assert.deepEqual(page.items.map((item: { reference: string }) => item.reference), ["concepts/memory", "schemas/record"]);
    const memorySummary = page.items.find((item: { reference: string }) => item.reference === "concepts/memory");
    assert.equal(memorySummary.summary, "A managed memory.");
    assert.equal(memorySummary.structured_defines, undefined);
    assert.equal(Object.hasOwn(page, "nextCursor"), false);
    assert(!list.stdout.includes("random-95f2"));
    assert(!list.stdout.includes(memoryRoot));

    const filtered = await runNativeCli(nested, ["memory", "list", "--kind", "concepts", "--query", "记忆", "--output", "json"]);
    assert.equal(filtered.code, 0);
    const filteredPage = JSON.parse(filtered.stdout);
    assert.deepEqual(filteredPage.items.map((item: { reference: string }) => item.reference), ["concepts/memory"]);
    assert.equal(filteredPage.items[0].summary, "A managed memory.");
    assert.equal(filteredPage.items[0].structured_defines, undefined);

    const args = ["memory", "list", "--kind", "concepts", "--query", "记忆"];
    const prompt = await runCli(nested, args);
    const explicitText = await runCli(nested, [...args, "--output", "text"]);
    assert.equal(prompt.code, 0, prompt.stderr);
    assert.equal(explicitText.code, 0, explicitText.stderr);
    assert.equal(explicitText.stdout, prompt.stdout);
    assert.match(prompt.stdout, /^memory list\n/);
    assert.match(prompt.stdout, /reference=concepts\/memory/);
    assert.match(prompt.stdout, /names=\["memory","记忆"\]/);
    assert.match(prompt.stdout, /summary="A managed memory\."/);
    assert.doesNotMatch(prompt.stdout, /schemas\/record|random-95f2/);

    for (const reference of ["concepts/memory", "memory", "记忆"]) {
      const read = await runNativeCli(nested, ["memory", "read", reference]);
      assert.equal(read.code, 0, read.stderr);
      assert.equal(read.stderr, "");
      assert.deepEqual(parseMemoryYaml(read.stdout), {
        tag: "!concept",
        syntax: currentMemorySyntax,
        names: ["memory", "记忆"],
        defines: ["A managed memory."]
      });
    }
  });
});

test("validate checks Memory references by target kind and dependency cycles", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(
      join(memoryRoot, "schemas", "schema-b.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [schema-b]\nfields:\n  - !ref\n    target: schemas/schema-a\n")
    );
    await writeFile(
      join(memoryRoot, "schemas", "schema.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [schema-a, Schema Alias]\nfields:\n  - !ref\n    target: schemas/schema-b\n")
    );

    const cycle = await runCli(nested, ["validate"]);
    assert.equal(cycle.code, 1);
    assert.match(cycle.stdout, /REFERENCE_CYCLE/);

    await writeFile(
      join(memoryRoot, "schemas", "schema-b.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [schema-b]\nfields: [value]\n")
    );
    await writeFile(
      join(memoryRoot, "schemas", "schema.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [schema-a]\nfields:\n  - !ref\n    target: concepts/concept-a\n")
    );

    const wrongKind = await runCli(nested, ["validate"]);
    assert.equal(wrongKind.code, 1);
    assert.match(wrongKind.stdout, /REFERENCE_KIND_MISMATCH/);

    await writeFile(
      join(memoryRoot, "schemas", "schema.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [schema-a]\nfields:\n  - !ref\n    target: schemas/missing\n")
    );

    const missing = await runCli(nested, ["validate"]);
    assert.equal(missing.code, 1);
    assert.match(missing.stdout, /REFERENCE_NOT_FOUND/);

    await writeFile(
      join(memoryRoot, "schemas", "schema.yaml"),
      withCurrentMemorySyntax("!schema\nnames: [schema-a]\noptional: true\nfields: [summary]\n")
    );

    const invalidOptional = await runCli(nested, ["validate"]);
    assert.equal(invalidOptional.code, 1);
    assert.match(invalidOptional.stdout, /SCHEMA_OPTIONAL_INVALID/);
  });
});

test("memory CLI reads recursive Statement sections without flattening them", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(join(memoryRoot, "statements", "repository-rules.yaml"), withCurrentMemorySyntax(`!statement
names: [repository-rules, Repository rules]
asserts: [All changes require review.]
sections:
  - !statement
    names: [Testing]
    suggests: [Prefer focused tests.]
    sections:
      - !statement
        names: [Core logic]
        asserts: [Core logic changes require tests.]
`));

    const read = await runCli(nested, ["memory", "read", "Repository rules"]);
    assert.equal(read.code, 0, read.stderr);
    assert.equal(read.stderr, "");
    const statement = parseMemoryYaml(read.stdout);
    assert.equal(statement.tag, "!statement");
    assert.deepEqual(statement.asserts, ["All changes require review."]);
    assert.equal(statement.sections[0].tag, "!statement");
    assert.equal(statement.sections[0].names[0], "Testing");
    assert.equal(statement.sections[0].sections[0].names[0], "Core logic");
    assert.deepEqual(statement.sections[0].sections[0].asserts, ["Core logic changes require tests."]);
  });
});

test("memory CLI lists and reads internal nodes across Memory kinds", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(join(memoryRoot, "concepts", "memory.yaml"), withCurrentMemorySyntax("!concept\nnames: [memory, Memory]\ndefines: [A memory.]\n"));
    await writeFile(join(memoryRoot, "statements", "rules.yaml"), withCurrentMemorySyntax(`!statement
names: [rules, Rules]
asserts: [All sections apply.]
sections:
  - !statement
    names: [Testing]
    asserts: [Run tests.]
`));
    await writeFile(join(memoryRoot, "schemas", "report.yaml"), withCurrentMemorySyntax(`!schema
names: [report, Report]
fields:
  - Title
  - !repeat
    limit: { min: 1, max: 2 }
    body:
      - !schema
        names: [Item]
        fields: [Value]
`));
    await writeFile(join(memoryRoot, "procedures", "workflow.yaml"), withCurrentMemorySyntax(`!procedure
mode: graph
name: workflow
defines: [A two-step Procedure.]
actions:
  - !action
    id: decide
    description: Decide whether to continue.
    dependencies: [!dependency {from: START}]
    artifact:
      name: Continue
      model: {definedBy: raw.json, definition: '{}'}
      payload: {contentType: application/json}
  - !action
    id: produce
    description: Produce the result.
    dependencies: [!dependency {from: decide}]
    artifact:
      name: Result
      model: {definedBy: raw.json, definition: '{}'}
      payload: {contentType: text/markdown}
`));

    const concept = await runCli(nested, ["memory", "list", "Memory", "--output", "json"]);
    assert.equal(concept.code, 0, concept.stderr);
    assert.deepEqual(JSON.parse(concept.stdout).items, []);

    const statement = await runCli(nested, ["memory", "list", "Rules", "--output", "json"]);
    assert.equal(statement.code, 0, statement.stderr);
    assert.equal(JSON.parse(statement.stdout).items[0].node_ref, "statement:Testing");

    const statementRead = await runCli(nested, [
      "memory", "read", "Rules", "--node", "statement:Testing", "--output", "json"
    ]);
    assert.equal(statementRead.code, 0, statementRead.stderr);
    assert.deepEqual(JSON.parse(statementRead.stdout).context.root.asserts, ["All sections apply."]);

    const schema = await runCli(nested, ["memory", "list", "Report", "--output", "json"]);
    assert.equal(schema.code, 0, schema.stderr);
    assert.deepEqual(JSON.parse(schema.stdout).items.map((node: { node_ref: string }) => node.node_ref), [
      "string:Title",
      "repeat[1]/schema:Item"
    ]);

    const schemaRead = await runCli(nested, [
      "memory", "read", "Report", "--node", "repeat[1]/schema:Item/string:Value", "--output", "json"
    ]);
    assert.equal(schemaRead.code, 0, schemaRead.stderr);
    assert.equal(JSON.parse(schemaRead.stdout).context.ancestors[0].type, "Repeat");

    const procedure = await runCli(nested, ["memory", "list", "workflow", "--output", "text"]);
    assert.equal(procedure.code, 0, procedure.stderr);
    assert.match(procedure.stdout, /node_ref=action:decide/);

    const action = await runCli(nested, [
      "memory", "list", "workflow", "--node", "action:produce", "--output", "json"
    ]);
    assert.equal(action.code, 0, action.stderr);
    assert.deepEqual(JSON.parse(action.stdout).items.map((node: { node_ref: string }) => node.node_ref), [
      "action:produce/dependency:1",
      "action:produce/artifact"
    ]);

    const procedureRead = await runCli(nested, [
      "memory", "read", "workflow", "--node", "action:produce/artifact", "--output", "json"
    ]);
    assert.equal(procedureRead.code, 0, procedureRead.stderr);
    const procedureResult = JSON.parse(procedureRead.stdout);
    assert.equal(procedureResult.context.ancestors[0].relation, "actions");
    assert.equal(procedureResult.fragment.name, "Result");

    const missing = await runCli(nested, ["memory", "read", "workflow", "--node", "action:Missing"]);
    assert.notEqual(missing.code, 0);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /NOT_FOUND/);

    const invalidCombination = await runCli(nested, ["memory", "list", "workflow", "--query", "workflow"]);
    assert.notEqual(invalidCombination.code, 0);
    assert.equal(invalidCombination.stdout, "");
    assert.match(invalidCombination.stderr, /INVALID_ARGUMENT/);
  });
});

test("memory CLI reports ambiguity and other failures only on stderr", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(join(memoryRoot, "concepts", "one.yaml"), withCurrentMemorySyntax("!concept\nnames: [shared, Shared]\ndefines: []\n"));
    await writeFile(join(memoryRoot, "statements", "two.yaml"), withCurrentMemorySyntax("!statement\nnames: [shared, Shared]\nasserts: [valid]\n"));

    const ambiguous = await runCli(nested, ["memory", "read", "Shared"]);
    assert.notEqual(ambiguous.code, 0);
    assert.equal(ambiguous.stdout, "");
    assert.match(ambiguous.stderr, /test-project:concepts\/shared.*test-project:statements\/shared/);

    const resolved = await runCli(nested, ["memory", "read", "Shared", "--kind", "concepts", "--output", "json"]);
    assert.equal(resolved.code, 0, resolved.stderr);
    assert.equal(JSON.parse(resolved.stdout).tag, "!concept");

    const missing = await runCli(nested, ["memory", "read", "Missing"]);
    assert.notEqual(missing.code, 0);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /NOT_FOUND/);

    const invalidOutput = await runCli(nested, ["memory", "read", "Shared", "--output", "text"]);
    assert.notEqual(invalidOutput.code, 0);
    assert.equal(invalidOutput.stdout, "");
    assert.match(invalidOutput.stderr, /INVALID_ARGUMENT/);
  });
});

test("memory CLI rejects malformed stores, uninitialized scopes, and the removed top-level list", async () => {
  await withScope(async ({ nested, memoryRoot }) => {
    await writeFile(join(memoryRoot, "schemas", "broken.yaml"), withCurrentMemorySyntax("!schema\nnames: [Broken\n"));

    const broken = await runCli(nested, ["memory", "list"]);
    assert.notEqual(broken.code, 0);
    assert.equal(broken.stdout, "");
    assert.match(broken.stderr, /INVALID_DATA/);
    assert(!broken.stderr.includes("broken.yaml"));

    const removed = await runCli(nested, ["list"]);
    assert.notEqual(removed.code, 0);
    assert.equal(removed.stdout, "");

    const isolatedRoot = await mkdtemp(join(tmpdir(), "memsphere-uninitialized-test-"));
    try {
      const isolatedHome = join(isolatedRoot, "home");
      const outside = join(isolatedRoot, "outside");
      await mkdir(isolatedHome);
      await mkdir(outside);
      const uninitialized = await runCli(outside, ["memory", "list"], isolatedHome);
      assert.notEqual(uninitialized.code, 0);
      assert.equal(uninitialized.stdout, "");
      // No Primary Project is bound here: the caller binds one or passes --project.
      assert.match(uninitialized.stderr, /INVALID_STATE/);
    } finally {
      await rm(isolatedRoot, { recursive: true, force: true });
    }
  });
});
