import assert from "node:assert/strict";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { publishLegacyContextModel } from "./helpers/context-control.js";
import { definitionHash, readContextControlModels } from "../src/context_control/model-assets.js";
import { activateArchive } from "./helpers/run-archive.js";
import { alterDefinition, definitionPath, fixture, managedDrift, memoryPath, registrations, runSteps, systemModel } from "./helpers/project-upgrade.js";

test("project upgrade CLI upgrades both Managed resources through dedicated publication and repeats without writes", async () => {
  const f = await fixture();
  try {
    const project = f.create("managed");
    const user = join(project, "models/json-schema/draft-07/user.json");
    await mkdir(dirname(user), { recursive: true });
    const userBytes = ' {"type":"string","description":"user content"}\n';
    await writeFile(user, userBytes);
    const initialized = f.run(["project", "models", "initialize", "managed"]);
    assert.equal(initialized.status, 0, initialized.stderr);
    const beforeRecords = await registrations(project);
    await managedDrift(f, project);
    await alterDefinition(project);
    const first = f.upgrade("managed");
    assert.equal(first.result.status, 0, JSON.stringify(first.value));
    assert.equal(first.value.overall, "upgraded");
    assert.equal(first.value.models.status, "upgraded");
    assert.equal(first.value.memory.status, "upgraded");
    assert.equal(first.value.memory.changeSet.intent, "system_upgrade");
    assert.equal(first.value.memory.changeSet.status, "completed");
    assert.equal(first.value.memory.changeSet.validation, "passed");
    assert.equal(first.value.validation, "passed");
    assert.equal(await readFile(join(project, definitionPath), "utf8"), systemModel.source);
    assert.equal(await readFile(user, "utf8"), userBytes);
    assert.deepEqual(await registrations(project), beforeRecords, "Definition upgrades preserve unchanged registration bytes and identities");
    assert.equal(first.value.archiveStores, undefined, "a new Project already has archive Stores");
    const revision = JSON.parse(await readFile(join(project, "config.json"), "utf8")).store.published_revision;
    const changeIds = await readdir(join(project, "changes"));
    const repeat = f.upgrade("managed");
    assert.equal(repeat.result.status, 0, JSON.stringify(repeat.value));
    assert.equal(repeat.value.overall, "unchanged");
    assert.equal(repeat.value.models.status, "unchanged");
    assert.equal(repeat.value.memory.status, "unchanged");
    assert.equal(repeat.value.memory.changeSet, undefined);
    assert.equal(JSON.parse(await readFile(join(project, "config.json"), "utf8")).store.published_revision, revision);
    assert.deepEqual(await readdir(join(project, "changes")), changeIds);
    assert.deepEqual(await registrations(project), beforeRecords);
    // Archive Stores are the user's choice: once turned off, every upgrade tells how to enable them and enables nothing.
    await activateArchive(project, "deactivate");
    const config = await readFile(join(project, "config.json"), "utf8");
    for (let round = 0; round < 2; round++) {
      const { archiveStores } = f.upgrade("managed").value;
      assert.equal(archiveStores.status, "inactive");
      assert.deepEqual(archiveStores.steps.map((step: { args: string[] }) => step.args.join(" ")),
        ["--project managed data store-set activate context_control_archive-local --dry-run", "--project managed archive migrate"]);
      assert.equal(await readFile(join(project, "config.json"), "utf8"), config);
    }
  } finally { await f.cleanup(); }
});

test("project upgrade CLI checks both phases when only Memory or only models need updating", async () => {
  const f = await fixture();
  try {
    for (const kind of ["memory", "models"] as const) {
      const project = f.create(kind);
      const revision = JSON.parse(await readFile(join(project, "config.json"), "utf8")).store.published_revision;
      const changesBefore = await readdir(join(project, "changes"));
      if (kind === "memory") await managedDrift(f, project);
      else await alterDefinition(project);
      const { result, value } = f.upgrade(kind);
      assert.equal(result.status, 0, JSON.stringify(value));
      assert.equal(value.overall, "upgraded");
      assert.equal(value.memory.status, kind === "memory" ? "upgraded" : "unchanged");
      assert.equal(value.models.status, kind === "models" ? "upgraded" : "unchanged");
      assert.equal(value.validation, "passed");
      if (kind === "models") {
        assert.equal(value.memory.changeSet, undefined);
        assert.equal(JSON.parse(await readFile(join(project, "config.json"), "utf8")).store.published_revision, revision);
        assert.deepEqual(await readdir(join(project, "changes")), changesBefore);
      }
    }
  } finally { await f.cleanup(); }
});

test("project upgrade CLI reports failed models, preserves Memory and succeeds after repair", async () => {
  const f = await fixture();
  try {
    const project = f.create("failure");
    const changesBefore = await readdir(join(project, "changes"));
    await managedDrift(f, project);
    const memoryBefore = await readFile(join(project, "memory", memoryPath), "utf8");
    const modelPath = join(project, definitionPath);
    const original = await readFile(modelPath, "utf8");
    await writeFile(modelPath, "{invalid");
    const failed = f.upgrade("failure");
    assert.notEqual(failed.result.status, 0);
    assert.equal(failed.value.overall, "failed");
    assert.equal(failed.value.failure.stage, "models");
    assert.equal(failed.value.models.status, "failed");
    assert.equal(failed.value.memory.status, "not_run");
    assert.equal(await readFile(join(project, "memory", memoryPath), "utf8"), memoryBefore);
    assert.equal(await readFile(modelPath, "utf8"), "{invalid");
    assert.deepEqual(await readdir(join(project, "changes")), changesBefore);
    await writeFile(modelPath, original);
    const retry = f.upgrade("failure");
    assert.equal(retry.result.status, 0, JSON.stringify(retry.value));
    assert.equal(retry.value.memory.status, "upgraded");
  } finally { await f.cleanup(); }
});

test("project upgrade CLI preserves a failed Memory publication after models succeeded and retries the dedicated ID", async () => {
  const f = await fixture();
  try {
    const project = f.create("partial");
    await managedDrift(f, project);
    await alterDefinition(project);
    const configPath = join(project, "config.json");
    const beforeRevision = JSON.parse(await readFile(configPath, "utf8")).store.published_revision;
    const beforeMemory = await readFile(join(project, "memory", memoryPath), "utf8");
    const hook = join(project, "memory/.git/hooks/pre-commit");
    await writeFile(hook, "#!/bin/sh\necho 'Temporary upgrade publication rejection' >&2\nexit 1\n");
    await chmod(hook, 0o755);
    const failed = f.upgrade("partial");
    assert.notEqual(failed.result.status, 0, JSON.stringify(failed.value));
    assert.equal(failed.value.overall, "failed");
    assert.equal(failed.value.models.status, "upgraded", "Already completed model work must be reported");
    assert.equal(failed.value.memory.status, "failed");
    assert.equal(failed.value.failure.stage, "memory");
    assert.equal(Object.hasOwn(failed.value.failure, "message"), false);
    assert.equal(await readFile(join(project, definitionPath), "utf8"), systemModel.source);
    assert.equal(JSON.parse(await readFile(configPath, "utf8")).store.published_revision, beforeRevision);
    assert.equal(f.git(["rev-parse", "HEAD"], join(project, "memory")), beforeRevision);
    assert.equal(await readFile(join(project, "memory", memoryPath), "utf8"), beforeMemory);
    const id = failed.value.memory.changeSet.id;
    assert.equal(failed.value.memory.changeSet.intent, "system_upgrade");
    const changePath = join(project, "changes", id, "change.json");
    const failedChange = JSON.parse(await readFile(changePath, "utf8"));
    assert.equal(failedChange.status, "active", "Failure must retain the dedicated candidate");
    assert.equal(failedChange.checkpoint.valid, true, "Publication failure must retain validated candidate evidence");
    const ids = await readdir(join(project, "changes"));
    const registrationsBeforeRetry = await registrations(project);
    await rm(hook);
    const retry = f.upgrade("partial", ["--change", id]);
    assert.equal(retry.result.status, 0, JSON.stringify(retry.value));
    assert.equal(retry.value.overall, "upgraded");
    assert.equal(retry.value.models.status, "unchanged");
    assert.equal(retry.value.memory.status, "upgraded");
    assert.equal(retry.value.memory.changeSet.id, id);
    assert.equal(retry.value.memory.changeSet.status, "completed");
    assert.equal(retry.value.validation, "passed");
    assert.notEqual(JSON.parse(await readFile(configPath, "utf8")).store.published_revision, beforeRevision);
    assert.deepEqual(await readdir(join(project, "changes")), ids, "Retry reuses the dedicated record");
    assert.deepEqual(await registrations(project), registrationsBeforeRetry, "Retry does not rewrite completed model work");
  } finally { await f.cleanup(); }
});

test("project upgrade CLI converts a previous context control release, names the same-ID Project models, and installs the system models after they are deleted", async () => {
  const f = await fixture();
  try {
    const project = f.create("context-models");
    // The run model of the release before context continuity, in that release's layout (five Project models).
    const previous = await readFile(new URL("./fixtures/context-control-run-before-participants.json", import.meta.url), "utf8");
    assert.equal(definitionHash(JSON.parse(previous)), "cdcf23d320468ae8bfd327b7314493c67d5393bb9d900d1cd168ea0c42ec5026");
    await publishLegacyContextModel(project, "memsphere/context_control/run.json", previous);
    const stale = f.run(["--project", "context-models", "run", "start", "--name", "before upgrade", "--output", "json"]);
    assert.notEqual(stale.status, 0, "precondition: a previous context model blocks Runs");
    assert.match(stale.stderr, /MODEL_INCOMPATIBLE/);
    const first = f.upgrade("context-models");
    assert.notEqual(first.result.status, 0, JSON.stringify(first.value));
    assert.deepEqual(first.value.failure, { stage: "models", code: "SYSTEM_MODEL_CONFLICT" });
    assert.deepEqual(first.value.models.contextControl, { status: "upgraded", records: 0 });
    const ids = readContextControlModels().map(asset => asset.id);
    // A new Project keeps current and archived Runs in two StoreSets, so each model is bound twice.
    const names = ids.map(id => `${id.slice(id.lastIndexOf("/") + 1, -".json".length)}s`);
    assert.deepEqual(first.value.models.conflicts.map((item: { model: string; file: string; storeIds?: string[] }) => [item.model, item.file, item.storeIds]),
      ids.map((model, index) => [model, `models/json-schema/draft-07/${model}`, [`context_control/${names[index]}`, `context_control_archive/${names[index]}`]]));
    // A bound model cannot be deleted directly; the listed steps release its StoreSets first.
    const direct = f.run(["--project", "context-models", "model", "delete", ids[0]!, "--output", "json"]);
    assert.deepEqual(JSON.parse(direct.stderr).error, { code: "MODEL_IN_USE", details: { storeIds: ["context_control/runs", "context_control_archive/runs"] } });
    const steps = first.value.models.steps as Array<{ args: string[] }>, storeSets = ["context_control-local", "context_control_archive-local"];
    assert.deepEqual(steps.map(step => step.args.slice(2).filter(arg => arg !== "--dry-run").join(" ")), [
      ...storeSets.map(id => `data store-set deactivate ${id}`), ...ids.map(id => `model delete ${id}`),
      "project upgrade context-models", ...storeSets.map(id => `data store-set activate ${id}`)]);
    runSteps(f, steps);
    assert.deepEqual(f.upgrade("context-models").value.overall, "unchanged");
    const started = f.run(["--project", "context-models", "run", "start", "--name", "after upgrade", "--output", "json"]);
    assert.equal(started.status, 0, started.stderr);
    assert.equal(JSON.parse(started.stdout).status, "running");
  } finally { await f.cleanup(); }
});

test("project upgrade CLI converts pre-StoreSet context_control entries before listing same-ID Project models, so the steps release StoreSets", async () => {
  const f = await fixture();
  try {
    const project = f.create("legacy-context");
    const previous = await readFile(new URL("./fixtures/context-control-run-before-participants.json", import.meta.url), "utf8");
    await publishLegacyContextModel(project, "memsphere/context_control/run.json", previous);
    // A pre-StoreSet Project: the five context_control Stores configured directly in dataStores at the default directories.
    const configPath = join(project, "config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    const names = ["runs", "steps", "artifacts", "externals", "reviews"];
    config.dataStores = { ...config.dataStores, ...Object.fromEntries(names.map(name => [`context_control/${name}`, {
      model: `memsphere/context_control/${name.replace(/s$/, "")}.json`, kind: "value", factory: "memsphere/filesystem-json",
      registrationId: config.storeBindings[`context_control/${name}`].generation, config: { directory: `data/context_control/${name}` } }])) };
    for (const key of ["storeSets", "activeStoreSets", "storeBindings", "lastBindingOperation", "contextControlLocationHistory", "storeSetsMigration"]) delete config[key];
    await writeFile(configPath, JSON.stringify(config));
    const first = f.upgrade("legacy-context");
    assert.deepEqual(first.value.failure, { stage: "models", code: "SYSTEM_MODEL_CONFLICT" }, JSON.stringify(first.value));
    assert.deepEqual(first.value.storeBindings, { status: "upgraded", case: "legacy-default" });
    const steps = first.value.models.steps as Array<{ args: string[] }>;
    assert.deepEqual(steps.map(step => step.args.slice(2, 6).join(" ")).filter(step => step.startsWith("data")), [
      "data store-set deactivate context_control-local", "data store-set activate context_control-local"]);
    runSteps(f, steps);
    const repeat = f.upgrade("legacy-context");
    assert.equal(repeat.value.overall, "unchanged", JSON.stringify(repeat.value));
    assert.deepEqual(repeat.value.storeBindings, { status: "unchanged" });
    const started = f.run(["--project", "legacy-context", "run", "start", "--name", "after upgrade", "--output", "json"]);
    assert.equal(started.status, 0, started.stderr);
  } finally { await f.cleanup(); }
});

test("project upgrade CLI steps reactivate a StoreSet bound to a same-ID model with its activation parameters", async () => {
  const f = await fixture();
  try {
    const project = f.create("context-vars");
    const previous = await readFile(new URL("./fixtures/context-control-run-before-participants.json", import.meta.url), "utf8");
    await publishLegacyContextModel(project, "memsphere/context_control/run.json", previous);
    // A custom StoreSet with a parameter whose member binds the conflicting run model.
    const definition = join(project, "..", "notes-set.json");
    await writeFile(definition, JSON.stringify({ template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/run.json",
      config: { directory: "data/{{area}}/{{name}}" } }, members: { "biz/notes": { name: "notes" } } }));
    const created = f.run(["--project", "context-vars", "data", "store-set", "create", "notes", "--file", definition, "--output", "json"]);
    assert.equal(created.status, 0, created.stderr);
    runSteps(f, [{ args: ["--project", "context-vars", "data", "store-set", "activate", "notes", "--var-json", 'area="biz"', "--dry-run"] }]);
    const first = f.upgrade("context-vars");
    assert.deepEqual(first.value.failure, { stage: "models", code: "SYSTEM_MODEL_CONFLICT" }, JSON.stringify(first.value));
    const steps = first.value.models.steps as Array<{ args: string[] }>;
    assert.deepEqual(steps.at(-1)!.args.slice(2), ["data", "store-set", "activate", "notes", "--var-json", 'area="biz"', "--dry-run"]);
    runSteps(f, steps);
    const config = JSON.parse(await readFile(join(project, "config.json"), "utf8"));
    assert.deepEqual(config.activeStoreSets.notes, { vars: { area: "biz" } });
    assert.equal(f.upgrade("context-vars").value.overall, "unchanged");
  } finally { await f.cleanup(); }
});

test("project upgrade CLI names a context model changed in this Project as a same-ID conflict and keeps its file", async () => {
  const f = await fixture();
  try {
    const project = f.create("context-conflict");
    const review = readContextControlModels().find(asset => asset.entity === "review")!;
    await publishLegacyContextModel(project, review.id, JSON.stringify({ ...review.definition as object, description: "locally changed" }));
    const file = `models/json-schema/draft-07/${review.id}`;
    const before = await readFile(join(project, file), "utf8");
    const { result, value } = f.upgrade("context-conflict");
    assert.notEqual(result.status, 0, JSON.stringify(value));
    assert.equal(value.overall, "failed");
    assert.deepEqual(value.failure, { stage: "models", code: "SYSTEM_MODEL_CONFLICT" });
    assert.equal(value.models.status, "failed");
    assert.ok(value.models.conflicts.some((item: { model: string; file: string }) => item.model === review.id && item.file === file), JSON.stringify(value.models));
    assert.equal(await readFile(join(project, file), "utf8"), before, "the changed definition is kept");
  } finally { await f.cleanup(); }
});
