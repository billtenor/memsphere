// Real filesystem and config locks: one-time conversion of pre-StoreSet Projects.
import assert from "node:assert/strict";
import { installSystemModels } from "./helpers/context-control.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { upgradeStoreBindings } from "../src/compat/context-control-store-set/index.js";
import { openContextControl } from "../src/project/context-control.js";
import { createBusinessStore } from "../src/project/business-stores.js";
import { inspectModelArtifactTarget } from "../src/project/model-artifact.js";
import { businessFixture } from "./helpers/business-data.js";
import { textContent } from "../src/context_control/types.js";

const CC = ["runs", "steps", "artifacts", "externals", "reviews"];
const readConfig = async (root: string) => JSON.parse(await readFile(join(root, "config.json"), "utf8"));
const writeConfig = (root: string, value: unknown) => writeFile(join(root, "config.json"), JSON.stringify(value, null, 2));
const legacyEntry = (name: string, i: number, directory = `data/context_control/${name}`) => ({
  model: `memsphere/context_control/${name.replace(/s$/, "")}.json`, kind: "value", factory: "memsphere/filesystem-json",
  registrationId: `0000000${i}-0000-4000-8000-000000000000`, config: { directory }
});

async function legacyProject(t: Parameters<typeof businessFixture>[0], entries: (name: string, i: number) => object | undefined) {
  const f = await businessFixture(t);
  await installSystemModels(f.root);
  const config = await readConfig(f.root);
  config.dataStores = { ...config.dataStores };
  CC.forEach((name, i) => { const entry = entries(name, i); if (entry) config.dataStores[`context_control/${name}`] = entry; });
  for (const name of CC) await mkdir(join(f.root, "data", "context_control", name), { recursive: true });
  await writeConfig(f.root, config);
  return f;
}

test("unmigrated legacy context_control is refused until upgrade", async t => {
  const f = await legacyProject(t, legacyEntry);
  await assert.rejects(openContextControl(f.root), { code: "STORE_SET_MIGRATION_REQUIRED" });
});

test("five default legacy entries convert to context_control-local and keep their identities", async t => {
  const f = await legacyProject(t, legacyEntry);
  const result = await upgradeStoreBindings(f.root);
  assert.deepEqual(result, { status: "upgraded", case: "legacy-default" });
  const config = await readConfig(f.root);
  assert.equal(config.storeSetsMigration, 1);
  assert.deepEqual(Object.keys(config.activeStoreSets), ["context_control-local"]);
  assert.equal(Object.keys(config.dataStores ?? {}).some((id: string) => id.startsWith("context_control/")), false);
  CC.forEach((name, i) => assert.equal(config.storeBindings[`context_control/${name}`].generation, `0000000${i}-0000-4000-8000-000000000000`));
  assert.equal(config.contextControlLocationHistory.length, 1);
  assert.ok(await openContextControl(f.root));
  assert.deepEqual(await upgradeStoreBindings(f.root), { status: "unchanged" });
});

test("blocked legacy layouts are classified by recovery: configuration fixes versus data elsewhere", async t => {
  const others = CC.filter(name => name !== "runs").map(name => `context_control/${name}`);
  for (const [variant, blocked] of [
    [(name: string, i: number) => name === "reviews" ? undefined : legacyEntry(name, i), { missing: ["context_control/reviews"] }],
    [(name: string, i: number) => legacyEntry(name, i, `custom/${name}`), { locationNotDefault: CC.map(name => `context_control/${name}`) }],
    [(name: string, i: number) => ({ ...legacyEntry(name, i), model: "memsphere/context_control/run.json" }), { modelMismatch: others }],
    [(name: string, i: number) => ({ ...legacyEntry(name, i), factory: "memsphere/tos-json", config: { region: "r", endpoint: "e", bucket: "b", prefix: `cc/${name}/`, credentials: { source: "env", accessKeyIdEnv: "AK", accessKeySecretEnv: "SK" } } }), { otherFactory: CC.map(name => `context_control/${name}`) }]
  ] as const) {
    const f = await legacyProject(t, variant);
    const before = await readFile(join(f.root, "config.json"), "utf8");
    await assert.rejects(upgradeStoreBindings(f.root), (error: { code: string; details: { blocked: unknown } }) => {
      assert.equal(error.code, "STORE_BINDINGS_UPGRADE_BLOCKED");
      assert.deepEqual(error.details.blocked, blocked);
      return true;
    });
    assert.equal(await readFile(join(f.root, "config.json"), "utf8"), before, "configuration stays unchanged");
  }
});

test("after the upgrade, a context_control layout outside every registered group is refused on open", async t => {
  const f = await legacyProject(t, (name, i) => legacyEntry(name, i));
  await upgradeStoreBindings(f.root);
  assert.ok(await openContextControl(f.root));
  const config = await readConfig(f.root);
  // Simulate a hand edit: same ledger and source, but the registered group no longer matches the current locations.
  config.contextControlLocationHistory = [{ locations: Object.fromEntries(CC.map(name => [`context_control/${name}`, `fs:rel:elsewhere/${name}`])) }];
  await writeConfig(f.root, config);
  await assert.rejects(openContextControl(f.root), { code: "STORE_BINDING_LEDGER_INVALID" });
});

test("concurrent upgrades convert once and the later one leaves the result alone", async t => {
  const f = await legacyProject(t, (name, i) => legacyEntry(name, i));
  const results = await Promise.all([upgradeStoreBindings(f.root), upgradeStoreBindings(f.root)]);
  assert.deepEqual(results.map(r => r.status).sort(), ["unchanged", "upgraded"]);
  const config = await readConfig(f.root);
  assert.deepEqual(Object.keys(config.activeStoreSets), ["context_control-local"]);
  CC.forEach((name, i) => assert.equal(config.storeBindings[`context_control/${name}`].generation, `0000000${i}-0000-4000-8000-000000000000`));
});

test("restoring a missing legacy entry is enough for the upgrade to succeed", async t => {
  const f = await legacyProject(t, (name, i) => name === "reviews" ? undefined : legacyEntry(name, i));
  await assert.rejects(upgradeStoreBindings(f.root), { code: "STORE_BINDINGS_UPGRADE_BLOCKED" });
  const config = await readConfig(f.root);
  config.dataStores["context_control/reviews"] = legacyEntry("reviews", 4);
  await writeConfig(f.root, config);
  assert.deepEqual(await upgradeStoreBindings(f.root), { status: "upgraded", case: "legacy-default" });
});

test("zero-binding projects activate local", async t => {
  const f = await businessFixture(t);
  await installSystemModels(f.root); // the models stage of project upgrade runs first
  assert.deepEqual(await upgradeStoreBindings(f.root), { status: "upgraded", case: "zero-binding" });
  assert.ok(await openContextControl(f.root));
});

test("business Store fingerprints are byte-identical before and after upgrade, with or without registrationId", async t => {
  const f = await legacyProject(t, legacyEntry);
  await createBusinessStore({}, f.root, "biz/new", { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/biz-new" } });
  const config = await readConfig(f.root);
  config.dataStores["biz/with-id"] = { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", registrationId: "11111111-1111-4111-8111-111111111111", config: { directory: "data/biz-with" } };
  config.dataStores["biz/legacy"] = { model: "record.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/biz-legacy" } };
  await writeConfig(f.root, config);
  for (const directory of ["biz-with", "biz-legacy"]) await mkdir(join(f.root, "data", directory), { recursive: true });
  const before = Object.fromEntries(await Promise.all(["biz/new", "biz/with-id", "biz/legacy"].map(async id => [id, (await inspectModelArtifactTarget(f.root, id)).target.fingerprint])));
  await upgradeStoreBindings(f.root);
  for (const [id, fingerprint] of Object.entries(before)) assert.equal((await inspectModelArtifactTarget(f.root, id)).target.fingerprint, fingerprint, id);
  assert.equal((await readConfig(f.root)).dataStores["biz/new"].registrationId, undefined, "new writes no longer produce registrationId");
});

test("an unfinished Run from before the upgrade continues with its existing Artifacts after the upgrade", async t => {
  const f = await businessFixture(t);
  const { activateDefaultContextControl } = await import("../src/project/store-sets/bootstrap.js");
  await installSystemModels(f.root); await activateDefaultContextControl(f.root, { writer: "project-create" });
  const old = (await openContextControl(f.root))!;
  const before = await old.start("before upgrade");
  const requirement = await old.report(before.id, { name: "要求", content: textContent("离线可用") });
  const draft = await old.createArtifact(before.id, { name: "方案" });
  // Rewrite the configuration into its pre-StoreSet shape: five legacy entries carrying the same identities.
  const migrated = await readConfig(f.root);
  const legacy = { ...migrated, dataStores: { ...migrated.dataStores } };
  for (const key of ["storeSets", "activeStoreSets", "storeBindings", "lastBindingOperation", "contextControlLocationHistory", "storeSetsMigration"]) delete legacy[key];
  CC.forEach(name => { legacy.dataStores[`context_control/${name}`] = { ...legacyEntry(name, 0), registrationId: migrated.storeBindings[`context_control/${name}`].generation }; });
  await writeConfig(f.root, legacy);
  await assert.rejects(openContextControl(f.root), { code: "STORE_SET_MIGRATION_REQUIRED" });
  assert.deepEqual(await upgradeStoreBindings(f.root), { status: "upgraded", case: "legacy-default" });
  const upgraded = await readConfig(f.root);
  CC.forEach(name => assert.equal(upgraded.storeBindings[`context_control/${name}`].generation, migrated.storeBindings[`context_control/${name}`].generation, name));
  const service = (await openContextControl(f.root))!;
  // The same Run continues: earlier Artifacts are readable, the draft is completed, reviewed and the Run finished.
  assert.equal(Buffer.from((await service.readArtifact(before.id, requirement.artifact.id)).bytes).toString(), "离线可用");
  const completed = await service.report(before.id, { target: draft.id, content: textContent("本地快照"), dependsOn: [`artifact:${requirement.artifact.id}`] });
  assert.equal(completed.artifact.id, draft.id); assert.equal(completed.step.status, "done");
  assert.equal((await service.review(before.id, draft.id, "human", ["通过"])).comments.length, 1);
  assert.equal((await service.finish(before.id, [draft.id])).status, "done");
  assert.ok(await service.start("after upgrade"), "new Runs start in the same location");
});

test("zero-binding Projects with Runs in the default directories upgrade directly and keep their Runs", async t => {
  const f = await businessFixture(t);
  const { activateDefaultContextControl } = await import("../src/project/store-sets/bootstrap.js");
  await installSystemModels(f.root); await activateDefaultContextControl(f.root, { writer: "project-create" });
  const run = await (await openContextControl(f.root))!.start("kept");
  // A pre-StoreSet Project whose Runs sit in the default directories without any configuration entries.
  const config = await readConfig(f.root);
  for (const key of ["storeSets", "activeStoreSets", "storeBindings", "lastBindingOperation", "contextControlLocationHistory", "storeSetsMigration"]) delete config[key];
  await writeConfig(f.root, config);
  assert.deepEqual(await upgradeStoreBindings(f.root), { status: "upgraded", case: "zero-binding" });
  assert.equal((await (await openContextControl(f.root))!.inspect(run.id)).run.name, "kept");
});

test("an earlier completed model operation does not block the upgrade", async t => {
  const f = await legacyProject(t, legacyEntry);
  const { commitModelOperation, readModelOperationStamp, withModelMaintenance } = await import("../src/project/model-operation.js");
  const extra = join(f.root, "models/json-schema/draft-07/extra.json");
  await withModelMaintenance(f.root, () => commitModelOperation(f.root, "model.create", [{ path: extra, before: undefined, after: Buffer.from("{}") }]));
  assert.notEqual(await readModelOperationStamp(f.root), "absent", "the Project carries a committed model operation stamp");
  assert.deepEqual(await upgradeStoreBindings(f.root), { status: "upgraded", case: "legacy-default" });
});
