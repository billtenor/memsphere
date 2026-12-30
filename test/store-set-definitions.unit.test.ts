import assert from "node:assert/strict";
import test from "node:test";
import { BUILTIN_STORE_SETS, kindOf, renderStoreSet, validateStoreSetDefinition } from "../src/project/store-sets/definitions.js";
import { bindingEditViolation } from "../src/project/store-sets/edit-rule.js";
import { contextControlCoverage, resolveEffectiveBindings } from "../src/project/store-sets/effective.js";
import type { ProjectConfigFile } from "../src/project/model.js";

const base = (extra: Partial<ProjectConfigFile> = {}): ProjectConfigFile => ({ store: { type: "managed", branch: "master", published_revision: "r" }, ...extra }) as ProjectConfigFile;
const fsTemplate = { factory: "memsphere/filesystem-json", model: "m/{{name}}.json", config: { directory: "data/{{name}}" } };

test("golden: builtin context_control-local renders the historical five directories", () => {
  const rendered = renderStoreSet(BUILTIN_STORE_SETS["context_control-local"]);
  assert.deepEqual(Object.fromEntries(Object.entries(rendered.members).map(([id, r]) => [id, r.ok ? r.binding : r])), {
    "context_control/runs": { model: "memsphere/context_control/run.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/context_control/runs" } },
    "context_control/steps": { model: "memsphere/context_control/step.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/context_control/steps" } },
    "context_control/artifacts": { model: "memsphere/context_control/artifact.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/context_control/artifacts" } },
    "context_control/externals": { model: "memsphere/context_control/external.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/context_control/externals" } },
    "context_control/reviews": { model: "memsphere/context_control/review.json", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "data/context_control/reviews" } }
  });
});

test("golden: builtin context_control-tos needs every location parameter and renders per-member prefixes", () => {
  const missing = renderStoreSet(BUILTIN_STORE_SETS["context_control-tos"]);
  assert.deepEqual(missing.members["context_control/runs"], { ok: false, missing: ["region", "endpoint", "bucket", "prefix", "credentials"] });
  const ok = renderStoreSet(BUILTIN_STORE_SETS["context_control-tos"], {
    region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "b1", prefix: "cc/", credentials: { source: "settings", id: "main" }
  });
  const runs = ok.members["context_control/runs"];
  assert.ok(runs.ok);
  assert.deepEqual(runs.binding, { model: "memsphere/context_control/run.json", kind: "value", factory: "memsphere/tos-json",
    config: { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "b1", prefix: "cc/runs/", credentials: { source: "settings", id: "main" } } });
  assert.deepEqual(ok.unusedParameters, []);
});

test("golden: the archive StoreSets mirror context_control under their own Store IDs and directories", () => {
  const entities = { runs: "run", steps: "step", artifacts: "artifact", externals: "external", reviews: "review" };
  assert.deepEqual(renderStoreSet(BUILTIN_STORE_SETS["context_control_archive-local"]).members, Object.fromEntries(Object.entries(entities).map(([name, model]) => [`context_control_archive/${name}`, {
    ok: true, binding: { model: `memsphere/context_control/${model}.json`, kind: "value", factory: "memsphere/filesystem-json", config: { directory: `data/context_control_archive/${name}` } }
  }])));
  const location = { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "b1", credentials: { source: "settings", id: "main" } };
  assert.deepEqual(renderStoreSet(BUILTIN_STORE_SETS["context_control_archive-tos"], { ...location, prefix: "archive/" }).members, Object.fromEntries(Object.entries(entities).map(([name, model]) => [`context_control_archive/${name}`, {
    ok: true, binding: { model: `memsphere/context_control/${model}.json`, kind: "value", factory: "memsphere/tos-json", config: { ...location, prefix: `archive/${name}/` } }
  }])));
});

test("kind is derived from the factory and may not appear in templates", () => {
  assert.equal(kindOf("memsphere/filesystem"), "data");
  assert.equal(kindOf("memsphere/tos-json"), "value");
  assert.throws(() => kindOf("custom/x"), /Unsupported Store factory/);
  assert.throws(() => validateStoreSetDefinition("s", { template: { ...fsTemplate, kind: "value" }, members: {} }), /Invalid StoreSet definition/);
});

test("definitions reject wildcard members and builtin IDs", () => {
  assert.throws(() => validateStoreSetDefinition("s", { template: fsTemplate, members: { "sales/*": {} } }), /explicit Store IDs/);
  assert.throws(() => validateStoreSetDefinition("context_control-local", { template: fsTemplate, members: {} }), /Builtin StoreSet/);
});

test("mixed value and data members derive their own kinds; schema errors carry a path", () => {
  const rendered = renderStoreSet({
    template: { factory: "{{factory}}", model: "m.json", config: { directory: "d/{{name}}" } },
    members: { a: { factory: "memsphere/filesystem-json", name: "a" }, b: { factory: "memsphere/filesystem", name: "b" }, c: { factory: "memsphere/tos", name: "c" } }
  });
  assert.ok(rendered.members.a.ok && rendered.members.a.binding.kind === "value");
  assert.ok(rendered.members.b.ok && rendered.members.b.binding.kind === "data");
  assert.ok(!rendered.members.c.ok && rendered.members.c.error?.path?.startsWith("$.config"));
});

test("activation parameters fill per member and unused parameters are reported", () => {
  const def = { template: { factory: "memsphere/filesystem-json", model: "m.json", config: { directory: "{{root}}/{{name}}" } }, members: { a: { name: "a", root: "own" }, b: { name: "b" } } };
  const rendered = renderStoreSet(def, { root: "shared", typo: 1 });
  assert.ok(rendered.members.a.ok && rendered.members.a.binding.config.directory === "own/a");
  assert.ok(rendered.members.b.ok && rendered.members.b.binding.config.directory === "shared/b");
  assert.deepEqual(rendered.unusedParameters, ["typo"]);
});

test("edit rule allows only TOS credentials and timeouts to change", () => {
  const tos = { model: "m", kind: "value", factory: "memsphere/tos-json", config: { region: "r", endpoint: "e", bucket: "b", prefix: "p/", credentials: { source: "settings", id: "a" } } } as const;
  assert.equal(bindingEditViolation(tos as never, { ...tos, config: { ...tos.config, credentials: { source: "settings", id: "b" }, dataTimeoutMs: 5 } } as never), undefined);
  assert.ok(bindingEditViolation(tos as never, { ...tos, config: { ...tos.config, prefix: "q/" } } as never));
  const fs = { model: "m", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "a" } } as const;
  assert.ok(bindingEditViolation(fs as never, { ...fs, config: { directory: "b" } } as never));
});

test("effective bindings: legacy mapping before migration, strict ledger after", () => {
  const dataStores = { "biz/a": { model: "m", kind: "value", factory: "memsphere/filesystem-json", registrationId: "11111111-1111-4111-8111-111111111111", config: { directory: "a" } }, "biz/b": { model: "m", kind: "value", factory: "memsphere/filesystem-json", config: { directory: "b" } } } as never;
  const legacy = resolveEffectiveBindings(base({ dataStores }));
  assert.equal(legacy.bindings.get("biz/a")?.generation, "11111111-1111-4111-8111-111111111111");
  assert.equal(legacy.bindings.get("biz/b")?.generation, "legacy");
  assert.equal("registrationId" in legacy.bindings.get("biz/a")!.binding, false);
  assert.throws(() => resolveEffectiveBindings(base({ dataStores, storeSetsMigration: 1 })), /no entry/);
  assert.throws(() => resolveEffectiveBindings(base({ dataStores, storeSetsMigration: 1, storeBindings: { "biz/a": { source: "dataStores", generation: "g" }, "biz/b": { source: "dataStores", generation: "h" }, "biz/c": { source: "dataStores", generation: "i" } } })), /dangling/);
  assert.throws(() => resolveEffectiveBindings(base({ dataStores, storeBindings: { "biz/a": { source: "storeSet:x", generation: "g" } } })), /disagrees/);
});

test("context_control coverage is none, complete from one set, or invalid", () => {
  const local = resolveEffectiveBindings(base({ activeStoreSets: { "context_control-local": { vars: {} } }, storeBindings: Object.fromEntries(["runs", "steps", "artifacts", "externals", "reviews"].map(n => [`context_control/${n}`, { source: "storeSet:context_control-local", generation: n }])) }));
  assert.deepEqual(contextControlCoverage(local), { state: "complete", source: "storeSet:context_control-local" });
  assert.deepEqual(contextControlCoverage(resolveEffectiveBindings(base())), { state: "none" });
  const partial = resolveEffectiveBindings(base({
    storeSets: { mine: { template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/run.json", config: { directory: "x" } }, members: { "context_control/runs": {} } } },
    activeStoreSets: { mine: { vars: {} } }, storeBindings: { "context_control/runs": { source: "storeSet:mine", generation: "g" } }
  }));
  const coverage = contextControlCoverage(partial);
  assert.equal(coverage.state, "invalid");
  assert.equal(coverage.state === "invalid" && coverage.problems.filter(p => p.problem === "missing").length, 4);
});
