// The five context_control models are read-only system models; project upgrade takes over the
// layout of earlier releases, where they were Project models.
import assert from "node:assert/strict";
import test from "node:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { businessFixture, snapshotTree } from "./helpers/business-data.js";
import { openNewContextControl, publishLegacyContextModel, upgradeContextModels } from "./helpers/context-control.js";
import { openContextControl } from "../src/project/context-control.js";
import { readContextControlModels } from "../src/context_control/model-assets.js";
import { listModels, mutateModel } from "../src/project/model-service.js";

const ids = readContextControlModels().map(asset => asset.id);
const originOf = async (root: string, origin: "project" | "system") =>
  (await listModels({}, root, { origin })).items.map(item => item.id).filter(id => ids.includes(id)).sort();

/** The layout an earlier release left: all five context models are Project models with the current definitions. */
async function legacyLayout(t: test.TestContext) {
  const f = await businessFixture(t, {}), service = await openNewContextControl(f.root);
  const run = await service.start("before takeover");
  const current = readContextControlModels().find(asset => asset.entity === "run")!;
  await publishLegacyContextModel(f.root, current.id, current.source);
  return { ...f, run, recordPath: join(f.root, "data/context_control/runs", `${run.id}.json`) };
}

test("project upgrade takes over current Project context models as read-only system models without rewriting records", async t => {
  const f = await legacyLayout(t);
  assert.deepEqual(await originOf(f.root, "project"), [...ids].sort());
  const bytes = await readFile(f.recordPath, "utf8");
  assert.deepEqual(await upgradeContextModels(f.root), { changed: true, records: 0 });
  assert.deepEqual(await originOf(f.root, "project"), []);
  assert.deepEqual(await originOf(f.root, "system"), [...ids].sort());
  for (const id of ids) await assert.rejects(readFile(join(f.root, "models/json-schema/draft-07", id)), { code: "ENOENT" });
  assert.equal(await readFile(f.recordPath, "utf8"), bytes);
  const service = (await openContextControl(f.root))!;
  assert.equal((await service.findRun(f.run.id))?.name, "before takeover");
  await service.start("after takeover");
  for (const operation of ["update", "delete"] as const)
    await assert.rejects(mutateModel({}, f.root, operation, ids[0]!, { source: '{"type":"object"}' }), { code: "SYSTEM_MODEL_READ_ONLY" });
});

test("a repeated project upgrade after the takeover changes nothing", async t => {
  const f = await legacyLayout(t);
  assert.deepEqual(await upgradeContextModels(f.root), { changed: true, records: 0 });
  const models = await snapshotTree(join(f.root, "models"));
  const records = await snapshotTree(join(f.root, "data/context_control"));
  assert.deepEqual(await upgradeContextModels(f.root), { changed: false, records: 0 });
  assert.deepEqual(await snapshotTree(join(f.root, "models")), models, "definitions and registrations keep their bytes");
  assert.deepEqual(await snapshotTree(join(f.root, "data/context_control")), records, "records keep their bytes");
});

test("before project upgrade, current definitions in the earlier layout keep Runs working", async t => {
  const f = await legacyLayout(t);
  const service = (await openContextControl(f.root))!;
  assert.equal((await service.start("still works")).status, "running");
});

test("a context model changed in the Project blocks the upgrade as a conflict and keeps every file", async t => {
  const f = await legacyLayout(t);
  const review = readContextControlModels().find(asset => asset.entity === "review")!;
  await publishLegacyContextModel(f.root, review.id, JSON.stringify({ ...review.definition as object, description: "locally changed" }));
  const before = await snapshotTree(join(f.root, "models"));
  await assert.rejects(upgradeContextModels(f.root), (error: { code?: string; message?: string; details?: unknown }) => {
    assert.equal(error.code, "MODEL_INCOMPATIBLE");
    assert.match(error.message ?? "", /read-only system model/);
    // The receipt names the conflicting model and its file relative to the Project root.
    assert.deepEqual(error.details, { contextModelConflict: { model: review.id, file: join("models/json-schema/draft-07", review.id) } });
    return true;
  });
  assert.deepEqual(await snapshotTree(join(f.root, "models")), before);
});

test("records outside filesystem-json are not converted; the definitions are still taken over", async t => {
  const f = await legacyLayout(t);
  const run = readContextControlModels().find(asset => asset.entity === "run")!;
  const previous = structuredClone(run.definition) as { definitions: { ReviewConfig: { properties: Record<string, unknown> } } };
  delete previous.definitions.ReviewConfig.properties.participants;
  await publishLegacyContextModel(f.root, run.id, JSON.stringify(previous));
  const configPath = join(f.root, "config.json"), config = JSON.parse(await readFile(configPath, "utf8"));
  config.activeStoreSets = { "context_control-tos": { vars: { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "fixture", prefix: "p/",
    credentials: { source: "env", accessKeyIdEnv: "FIXTURE_TOS_AK", accessKeySecretEnv: "FIXTURE_TOS_SK" } } } };
  await writeFile(configPath, JSON.stringify(config, null, 2));
  assert.deepEqual(await upgradeContextModels(f.root), { changed: true, records: 0, recordConversion: "not_applicable" });
  assert.deepEqual(await originOf(f.root, "system"), [...ids].sort());
});

test("a known previous version is taken over when no Run has created the record directories yet", async t => {
  const f = await legacyLayout(t);
  const run = readContextControlModels().find(asset => asset.entity === "run")!;
  const previous = structuredClone(run.definition) as { definitions: { ReviewConfig: { properties: Record<string, unknown> } } };
  delete previous.definitions.ReviewConfig.properties.participants;
  await publishLegacyContextModel(f.root, run.id, JSON.stringify(previous));
  await rm(join(f.root, "data/context_control"), { recursive: true, force: true });
  assert.deepEqual(await upgradeContextModels(f.root), { changed: true, records: 0 });
  assert.deepEqual(await originOf(f.root, "system"), [...ids].sort());
});
