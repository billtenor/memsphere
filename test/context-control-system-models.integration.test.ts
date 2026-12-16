// The five context_control models are read-only system models. In the layout of earlier releases they are
// Project models; project upgrade reports them as same-ID conflicts, the user deletes them, then upgrades.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { businessFixture, publishFixtureDefinition, snapshotTree } from "./helpers/business-data.js";
import { convertContextRecords, openNewContextControl, publishLegacyContextModel, upgradeContextModels, upgradeSystemModels } from "./helpers/context-control.js";
import { openContextControl } from "../src/project/context-control.js";
import { readContextControlModels } from "../src/context_control/model-assets.js";
import { listModels, mutateModel } from "../src/project/model-service.js";

const ids = readContextControlModels().map(asset => asset.id);
const originOf = async (root: string, origin: "project" | "system") =>
  (await listModels({}, root, { origin })).items.map(item => item.id).filter(id => ids.includes(id)).sort();
const conflictsOf = (refs: string[]) => refs.map(model => ({ model, file: join("models/json-schema/draft-07", model) }));

/** The layout an earlier release left: all five context models are Project models with the current definitions. */
async function legacyLayout(t: test.TestContext) {
  const f = await businessFixture(t, {}), service = await openNewContextControl(f.root);
  const run = await service.start("before upgrade");
  const current = readContextControlModels().find(asset => asset.entity === "run")!;
  await publishLegacyContextModel(f.root, current.id, current.source);
  return { ...f, run, recordPath: join(f.root, "data/context_control/runs", `${run.id}.json`) };
}

const rejectsWithConflicts = (promise: Promise<unknown>, refs: string[]) => assert.rejects(promise, (error: { code?: string; message?: string; details?: unknown }) => {
  assert.equal(error.code, "SYSTEM_MODEL_CONFLICT");
  assert.match(error.message ?? "", /memsphere model delete/);
  assert.deepEqual(error.details, { systemModelConflicts: conflictsOf(refs) });
  return true;
});

test("project upgrade names every Project model that uses a system model ID and keeps every file", async t => {
  const f = await legacyLayout(t);
  const models = await snapshotTree(join(f.root, "models")), records = await snapshotTree(join(f.root, "data/context_control"));
  await rejectsWithConflicts(upgradeSystemModels(f.root), ids);
  assert.deepEqual(await snapshotTree(join(f.root, "models")), models);
  assert.deepEqual(await snapshotTree(join(f.root, "data/context_control")), records);
});

test("deleting the conflicting Project models keeps the records; project upgrade then installs read-only system models", async t => {
  const f = await legacyLayout(t);
  const bytes = await readFile(f.recordPath, "utf8");
  // Business Stores use these models; the delete is allowed because the system model serves them after the upgrade.
  for (const id of ids) await mutateModel({}, f.root, "delete", id);
  assert.deepEqual(await originOf(f.root, "project"), []);
  for (const id of ids) await assert.rejects(readFile(join(f.root, "models/json-schema/draft-07", id)), { code: "ENOENT" });
  assert.equal(await readFile(f.recordPath, "utf8"), bytes);
  await upgradeSystemModels(f.root);
  assert.deepEqual(await originOf(f.root, "system"), [...ids].sort());
  assert.equal(await readFile(f.recordPath, "utf8"), bytes);
  const service = (await openContextControl(f.root))!;
  assert.equal((await service.findRun(f.run.id))?.name, "before upgrade");
  await service.start("after upgrade");
  for (const operation of ["update", "delete"] as const)
    await assert.rejects(mutateModel({}, f.root, operation, ids[0]!, { source: '{"type":"object"}' }), { code: "SYSTEM_MODEL_READ_ONLY" });
});

test("a repeated project upgrade after the system install changes nothing", async t => {
  const f = await legacyLayout(t);
  assert.deepEqual(await upgradeContextModels(f.root), { changed: false, records: 0 });
  const models = await snapshotTree(join(f.root, "models"));
  const records = await snapshotTree(join(f.root, "data/context_control"));
  assert.deepEqual(await upgradeContextModels(f.root), { changed: false, records: 0 });
  assert.deepEqual(await snapshotTree(join(f.root, "models")), models, "definitions and registrations keep their bytes");
  assert.deepEqual(await snapshotTree(join(f.root, "data/context_control")), records, "records keep their bytes");
});

test("a Project model whose ID the system does not install is not a conflict", async t => {
  const f = await legacyLayout(t);
  await publishFixtureDefinition(f.root, "kept.json", JSON.stringify({ type: "object" }));
  await upgradeContextModels(f.root);
  assert.deepEqual((await listModels({}, f.root, { origin: "project" })).items.map(item => item.id), ["kept.json"]);
});

test("a context model changed in the Project gets no conversion and is reported like any other conflict", async t => {
  const f = await legacyLayout(t);
  const review = readContextControlModels().find(asset => asset.entity === "review")!;
  await publishLegacyContextModel(f.root, review.id, JSON.stringify({ ...review.definition as object, description: "locally changed" }));
  const before = await snapshotTree(join(f.root, "models"));
  assert.deepEqual(await convertContextRecords(f.root), { changed: false, records: 0 });
  await rejectsWithConflicts(upgradeSystemModels(f.root), ids);
  assert.deepEqual(await snapshotTree(join(f.root, "models")), before);
});

test("records outside filesystem-json are not converted", async t => {
  const f = await legacyLayout(t);
  const run = readContextControlModels().find(asset => asset.entity === "run")!;
  const previous = structuredClone(run.definition) as { definitions: { ReviewConfig: { properties: Record<string, unknown> } } };
  delete previous.definitions.ReviewConfig.properties.participants;
  await publishLegacyContextModel(f.root, run.id, JSON.stringify(previous));
  const configPath = join(f.root, "config.json"), config = JSON.parse(await readFile(configPath, "utf8"));
  config.activeStoreSets = { "context_control-tos": { vars: { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "fixture", prefix: "p/",
    credentials: { source: "env", accessKeyIdEnv: "FIXTURE_TOS_AK", accessKeySecretEnv: "FIXTURE_TOS_SK" } } } };
  await writeFile(configPath, JSON.stringify(config, null, 2));
  const before = await snapshotTree(join(f.root, "models"));
  assert.equal(await convertContextRecords(f.root), undefined);
  assert.deepEqual(await snapshotTree(join(f.root, "models")), before);
});

test("a known previous version converts when no Run has created the record directories yet", async t => {
  const f = await legacyLayout(t);
  const run = readContextControlModels().find(asset => asset.entity === "run")!;
  const previous = structuredClone(run.definition) as { definitions: { ReviewConfig: { properties: Record<string, unknown> } } };
  delete previous.definitions.ReviewConfig.properties.participants;
  await publishLegacyContextModel(f.root, run.id, JSON.stringify(previous));
  await rm(join(f.root, "data/context_control"), { recursive: true, force: true });
  assert.deepEqual(await upgradeContextModels(f.root), { changed: true, records: 0 });
  assert.deepEqual(await originOf(f.root, "system"), [...ids].sort());
});
