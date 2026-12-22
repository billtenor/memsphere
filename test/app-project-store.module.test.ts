import assert from "node:assert/strict";
import test from "node:test";
import { appManifestSchema } from "../src/app/contracts.js";
import { createProjectStoreBindingResolver, updateProjectStoreGenerations } from "../src/app/project-stores.js";
import type { AppInstallation, AppProject } from "../src/app/state.js";
import { appStoreModuleFixture } from "./helpers/app-project-store-module.js";

test("binding forwards existing records and changes identity when re-registered", async () => {
  const fixture = appStoreModuleFixture();
  const projectStoreBinding = createProjectStoreBindingResolver(fixture.adapters);
  await fixture.createStore();
  const manifest = appManifestSchema.parse({ schemaVersion: 1, id: "example.app", name: "Example", version: "1.0.0", description: "Example", projectStores: [{ key: "expenses", model: "record.json", kind: "ValueStore", configKey: "store" }] });
  const app = { manifest, config: { store: "records" } } as AppInstallation;
  const project = { paths: { root: fixture.root }, memoryRoot: `${fixture.root}/memory` } as AppProject;
  updateProjectStoreGenerations(app);
  const first = await projectStoreBinding(project, app, "expenses");
  assert.equal(first.store.kind, "ValueStore");
  if (first.store.kind !== "ValueStore") throw new Error("wrong kind");
  await first.store.create({}, "one", { name: "first", count: 1 });
  fixture.remove("records");
  await fixture.createStore();
  const second = await projectStoreBinding(project, app, "expenses");
  assert.notEqual(second.token, first.token);
  assert.equal(second.store.kind, "ValueStore");
  if (second.store.kind !== "ValueStore") throw new Error("wrong kind");
  assert.deepEqual((await second.store.get({}, "one"))?.value, { name: "first", count: 1 });
});

test("Project Store binding rejects an incompatible Store instead of creating another", async () => {
  const fixture = appStoreModuleFixture();
  const projectStoreBinding = createProjectStoreBindingResolver(fixture.adapters);
  await fixture.createStore();
  const manifest = appManifestSchema.parse({ schemaVersion: 1, id: "example.app", name: "Example", version: "1.0.0", description: "Example", projectStores: [{ key: "expenses", model: "record.json", kind: "DataStore", configKey: "store" }] });
  const app = { manifest, config: { store: "records" } } as AppInstallation;
  const project = { paths: { root: fixture.root }, memoryRoot: `${fixture.root}/memory` } as AppProject;
  await assert.rejects(projectStoreBinding(project, app, "expenses"), { code: "APP_STORE_MISMATCH" });
});

test("Project Store binding rejects a different model of the same kind", async () => {
  const fixture=appStoreModuleFixture();const projectStoreBinding=createProjectStoreBindingResolver(fixture.adapters);await fixture.createStore();
  const manifest=appManifestSchema.parse({schemaVersion:1,id:"example.app",name:"Example",version:"1.0.0",description:"Example",projectStores:[{key:"expenses",model:"other.json",kind:"ValueStore",configKey:"store"}]});
  const project={paths:{root:fixture.root},memoryRoot:`${fixture.root}/memory`} as AppProject;
  await assert.rejects(projectStoreBinding(project,{manifest,config:{store:"records"}} as AppInstallation,"expenses"),{code:"APP_STORE_MISMATCH"});
});

test("Project Store binding rejects undeclared keys",async()=>{
  const fixture=appStoreModuleFixture();const projectStoreBinding=createProjectStoreBindingResolver(fixture.adapters);const project={paths:{root:fixture.root},memoryRoot:`${fixture.root}/memory`} as AppProject;
  const manifest=appManifestSchema.parse({schemaVersion:1,id:"example.app",name:"Example",version:"1.0.0",description:"Example"});
  await assert.rejects(projectStoreBinding(project,{manifest,config:{}} as AppInstallation,"missing"),{code:"APP_STORE_NOT_FOUND"});
});

test("App binding rejects the internal context-control Stores", async () => {
  const fixture = appStoreModuleFixture();
  const projectStoreBinding = createProjectStoreBindingResolver(fixture.adapters);
  const manifest = appManifestSchema.parse({ schemaVersion: 1, id: "example.app", name: "Example", version: "1.0.0", description: "Example", projectStores: [{ key: "runs", model: "record.json", kind: "ValueStore", configKey: "store" }] });
  const project = { paths: { root: fixture.root }, memoryRoot: `${fixture.root}/memory` } as AppProject;
  // Bound directly, bypassing the candidate list: archived Runs are as internal as current ones.
  for (const store of ["context_control/runs", "context_control_archive/runs", "context_control_archive/reviews"])
    await assert.rejects(projectStoreBinding(project, { manifest, config: { store } } as AppInstallation, "runs"), { code: "APP_STORE_FORBIDDEN" });
});

test("a declared DataStore resolves the Project's existing DataStore", async () => {
  const fixture = appStoreModuleFixture();
  const projectStoreBinding = createProjectStoreBindingResolver(fixture.adapters);
  await fixture.createStore("files", "record.json", "data");
  const manifest = appManifestSchema.parse({ schemaVersion: 1, id: "example.app", name: "Example", version: "1.0.0", description: "Example", projectStores: [{ key: "files", model: "record.json", kind: "DataStore", configKey: "store" }] });
  const app = { manifest, config: { store: "files" } } as AppInstallation;
  const project = { paths: { root: fixture.root }, memoryRoot: `${fixture.root}/memory` } as AppProject;
  const binding = await projectStoreBinding(project, app, "files");
  assert.equal(binding.store.kind, "DataStore");
  assert.equal(binding.store.id, "files");
});

function valueBinding(fixture: ReturnType<typeof appStoreModuleFixture>, appId = "example.app", store = "records") {
  const manifest = appManifestSchema.parse({ schemaVersion: 1, id: appId, name: "Example", version: "1.0.0", description: "Example", projectStores: [{ key: "expenses", model: "record.json", kind: "ValueStore", configKey: "store" }] });
  const app = { manifest, config: { store } } as AppInstallation;
  const project = { paths: { root: fixture.root }, memoryRoot: `${fixture.root}/memory` } as AppProject;
  updateProjectStoreGenerations(app);
  return { app, project, resolve: createProjectStoreBindingResolver(fixture.adapters) };
}

test("a binding token identifies the App that resolved it", async () => {
  const fixture = appStoreModuleFixture();
  fixture.createStore();
  const first = valueBinding(fixture, "example.app");
  const other = valueBinding(fixture, "example.other");
  // Same Store and generation: only the App identity differs.
  other.app.projectStoreGenerations = { ...first.app.projectStoreGenerations };
  const token = (await first.resolve(first.project, first.app, "expenses")).token;
  assert.notEqual((await other.resolve(other.project, other.app, "expenses")).token, token);
  assert.equal((await first.resolve(first.project, first.app, "expenses")).token, token);
});

test("a binding token identifies the Project that resolved it", async () => {
  const first = appStoreModuleFixture("/first-project"), second = appStoreModuleFixture("/second-project");
  first.createStore(); second.createStore();
  const a = valueBinding(first), b = valueBinding(second);
  b.app.projectStoreGenerations = { ...a.app.projectStoreGenerations };
  assert.notEqual((await b.resolve(b.project, b.app, "expenses")).token, (await a.resolve(a.project, a.app, "expenses")).token);
});

test("rebinding A to B and back to A issues a token that differs from the original A token", async () => {
  const fixture = appStoreModuleFixture();
  fixture.createStore("first"); fixture.createStore("second");
  const { app, project, resolve } = valueBinding(fixture, "example.app", "first");
  const original = (await resolve(project, app, "expenses")).token;
  for (const store of ["second", "first"]) {
    const prior = app.config;
    app.config = { store };
    updateProjectStoreGenerations(app, prior);
  }
  const returned = await resolve(project, app, "expenses");
  assert.equal(returned.storeId, "first");
  assert.notEqual(returned.token, original);
  // An unchanged configuration keeps its generation and therefore its token.
  updateProjectStoreGenerations(app, app.config);
  assert.equal((await resolve(project, app, "expenses")).token, returned.token);
});
