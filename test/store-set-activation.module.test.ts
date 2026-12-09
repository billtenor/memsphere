import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeStoreSet, previewStoreSet, type ActivationDeps } from "../src/project/store-sets/activation.js";

const CC = ["runs", "steps", "artifacts", "externals", "reviews"];
const ccSet = (root: string) => ({ template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: `${root}/{{name}}` } },
  members: Object.fromEntries(CC.map(n => [`context_control/${n}`, { entity: n.replace(/s$/, ""), name: n }])) });

function fakeDeps(overrides: Partial<ActivationDeps> = {}): ActivationDeps & { preflights: string[] } {
  const preflights: string[] = [];
  return {
    preflights,
    preflight: async (_c, _r, id) => { preflights.push(id); },
    runtimeImpact: async () => ({ runs: { status: "unknown", ids: [], reason: "fake" }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } }),
    credentialRevision: async () => "r1",
    ...overrides
  };
}

async function project(extra: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "storeset-activation-"));
  await writeFile(join(root, "config.json"), JSON.stringify({ store: { type: "managed", branch: "master", published_revision: "r" }, storeSetsMigration: 1, ...extra }));
  return { root, read: async () => JSON.parse(await readFile(join(root, "config.json"), "utf8")), done: () => rm(root, { recursive: true, force: true }) };
}

test("activation previews without writing, requires the digest, and replays the same request", async () => {
  const p = await project({ storeSets: { a: ccSet("A") } });
  try {
    const deps = fakeDeps();
    const before = await readFile(join(p.root, "config.json"), "utf8");
    const { preview } = await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps);
    assert.equal(await readFile(join(p.root, "config.json"), "utf8"), before);
    assert.equal(preview.needsConfirmation, true);
    assert.equal(preview.changes.length, 5);
    await assert.rejects(executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, undefined, deps), { code: "CONFIRMATION_REQUIRED" });
    await assert.rejects(executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, "wrong", deps), { code: "CONFIRMATION_STALE" });
    const done = await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, preview.digest, deps);
    assert.equal(done.replayed, false);
    const replay = await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, preview.digest, deps);
    assert.equal(replay?.replayed, true);
    assert.deepEqual(Object.keys((await p.read()).activeStoreSets), ["a"]);
    // A different request reusing the digest is not a replay.
    await assert.rejects(executeStoreSet({}, p.root, { kind: "deactivate", storeSetId: "a" }, preview.digest, deps), { code: "CONFIRMATION_STALE" });
  } finally { await p.done(); }
});

test("switching requires --replace and moves all five Stores with new generations", async () => {
  const p = await project({ storeSets: { a: ccSet("A"), b: ccSet("B") } });
  try {
    const deps = fakeDeps();
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    const gens = (await p.read()).storeBindings;
    await assert.rejects(previewStoreSet({}, p.root, { kind: "activate", storeSetId: "b" }, deps), { code: "STORE_SET_CONFLICT" });
    const b = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "b", replace: ["a"] }, deps)).preview;
    assert.deepEqual(b.deactivated, ["a"]);
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "b", replace: ["a"] }, b.digest, deps);
    const after = await p.read();
    assert.deepEqual(Object.keys(after.activeStoreSets), ["b"]);
    for (const n of CC) assert.notEqual(after.storeBindings[`context_control/${n}`].generation, gens[`context_control/${n}`].generation);
  } finally { await p.done(); }
});

test("switching to a new location group uses whatever records are there without inspecting them", async () => {
  const p = await project({ storeSets: { a: ccSet("A"), b: ccSet("B") } });
  try {
    const deps = fakeDeps();
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    // Records already in the new group are neither counted nor a reason to refuse.
    await mkdir(join(p.root, "B", "runs"), { recursive: true });
    await writeFile(join(p.root, "B", "runs", "run-existing.json"), "{}");
    const request = { kind: "activate" as const, storeSetId: "b", replace: ["a"] };
    const b = (await previewStoreSet({}, p.root, request, deps)).preview;
    await executeStoreSet({}, p.root, request, b.digest, deps);
    assert.deepEqual(Object.keys((await p.read()).activeStoreSets), ["b"]);
  } finally { await p.done(); }
});

test("re-activating with the same parameters changes nothing; deactivate then activate mints new generations", async () => {
  const p = await project({ storeSets: { a: ccSet("A") } });
  try {
    const deps = fakeDeps();
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    const gens = (await p.read()).storeBindings;
    const again = await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, undefined, deps);
    assert.equal((again as { noChange?: boolean }).noChange, true);
    const off = (await previewStoreSet({}, p.root, { kind: "deactivate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "deactivate", storeSetId: "a" }, off.digest, deps);
    const on = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, on.digest, deps);
    assert.notEqual((await p.read()).storeBindings["context_control/runs"].generation, gens["context_control/runs"].generation);
  } finally { await p.done(); }
});

test("parameters: missing per member, unused rejected", async () => {
  const p = await project();
  try {
    const deps = fakeDeps();
    await assert.rejects(previewStoreSet({}, p.root, { kind: "activate", storeSetId: "context_control-tos" }, deps), (error: { code: string; details: { byMember: Record<string, string[]> } }) => error.code === "STORE_SET_PARAMETERS_MISSING" && error.details.byMember["context_control/runs"].includes("bucket"));
    await assert.rejects(previewStoreSet({}, p.root, { kind: "activate", storeSetId: "context_control-local", parameters: { typo: 1 } }, deps), { code: "UNUSED_PARAMETER" });
  } finally { await p.done(); }
});

test("builtins are read-only, active sets cannot be removed, unmigrated projects are refused", async () => {
  const p = await project({ storeSets: { a: ccSet("A") }, activeStoreSets: {} });
  try {
    const deps = fakeDeps();
    await assert.rejects(executeStoreSet({}, p.root, { kind: "update", storeSetId: "context_control-local", definition: ccSet("X") }, undefined, deps), { code: "STORE_SET_READ_ONLY" });
    await assert.rejects(executeStoreSet({}, p.root, { kind: "remove", storeSetId: "context_control-local" }, undefined, deps), { code: "STORE_SET_READ_ONLY" });
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    await assert.rejects(executeStoreSet({}, p.root, { kind: "remove", storeSetId: "a" }, undefined, deps), { code: "STORE_SET_ACTIVE" });
  } finally { await p.done(); }
  const legacy = await project({ storeSetsMigration: undefined });
  try { await assert.rejects(previewStoreSet({}, legacy.root, { kind: "activate", storeSetId: "context_control-local" }, fakeDeps()), { code: "STORE_SET_MIGRATION_REQUIRED" }); }
  finally { await legacy.done(); }
});

test("a directory swapped after its identity was taken is refused under the lock and nothing is written", async () => {
  const two = { template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "D/{{name}}" } }, members: { "biz/a": { name: "a" }, "biz/b": { name: "b" } } };
  const p = await project({ storeSets: { two } });
  try {
    const request = { kind: "activate" as const, storeSetId: "two" };
    const { preview } = await previewStoreSet({}, p.root, request, fakeDeps());
    const before = await readFile(join(p.root, "config.json"), "utf8");
    // biz/a is created and its identity recorded first; preflighting biz/b then replaces biz/a's directory.
    const swapping = fakeDeps({ preflight: async (_c, root, id) => {
      if (id === "biz/b") { await rename(join(root, "D", "a"), join(root, "D", "a-old")); await mkdir(join(root, "D", "a"), { recursive: true }); }
    } });
    await assert.rejects(executeStoreSet({}, p.root, request, preview.digest, swapping), { code: "STORE_LOCATION_CHANGED" });
    assert.equal(await readFile(join(p.root, "config.json"), "utf8"), before);
  } finally { await p.done(); }
});

const tosParameters = { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team-bucket", prefix: "cc/", credentials: { source: "env", accessKeyIdEnv: "CC_AK", accessKeySecretEnv: "CC_SK" } };

test("builtin context_control-tos replaces local and renders every member under the given prefix", async () => {
  const p = await project();
  try {
    const deps = fakeDeps();
    const local = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "context_control-local" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "context_control-local" }, local.digest, deps);
    const request = { kind: "activate" as const, storeSetId: "context_control-tos", parameters: tosParameters, replace: ["context_control-local"] };
    const tos = (await previewStoreSet({}, p.root, request, deps)).preview;
    assert.deepEqual(tos.deactivated, ["context_control-local"]);
    await executeStoreSet({}, p.root, request, tos.digest, deps);
    const config = await p.read();
    assert.deepEqual(Object.keys(config.activeStoreSets), ["context_control-tos"]);
    assert.deepEqual(config.activeStoreSets["context_control-tos"].vars, tosParameters, "parameters are kept with the activation");
    const { resolveEffectiveBindings } = await import("../src/project/store-sets/effective.js");
    const bindings = resolveEffectiveBindings(config).bindings;
    for (const name of CC) {
      const item = bindings.get(`context_control/${name}`)!;
      assert.equal(item.source, "storeSet:context_control-tos");
      assert.deepEqual(item.binding.config, { region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team-bucket", prefix: `cc/${name}/`, credentials: tosParameters.credentials });
    }
    assert.deepEqual(deps.preflights, [], "context_control members are configuration only; their existing data is never scanned");
  } finally { await p.done(); }
});

test("an active StoreSet may change TOS credentials in place but location edits are rejected for every offending member", async () => {
  const tosSet = (prefix: string, accessKeyIdEnv: string) => ({
    template: { factory: "memsphere/tos-json", model: "memsphere/context_control/{{entity}}.json", config: { region: "r", endpoint: "e", bucket: "b", prefix: `${prefix}{{name}}/`, credentials: { source: "env", accessKeyIdEnv, accessKeySecretEnv: "SK" } } },
    members: Object.fromEntries(CC.map(n => [`context_control/${n}`, { entity: n.replace(/s$/, ""), name: n }]))
  });
  const p = await project({ storeSets: { t: tosSet("p/", "AK1") } });
  try {
    const deps = fakeDeps();
    const on = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "t" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "t" }, on.digest, deps);
    const generations = (await p.read()).storeBindings;
    const affected: Array<[string[], string[] | undefined]> = [];
    const watching = fakeDeps({ runtimeImpact: async (_c, _r, _p, ids, frozen) => { affected.push([ids, frozen]); return { runs: { status: "known", ids: [] }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } }; } });
    const inPlace = (await previewStoreSet({}, p.root, { kind: "update", storeSetId: "t", definition: tosSet("p/", "AK2") }, watching)).preview;
    assert.equal(inPlace.changes.length, 5, "the in-place edit is still listed as a change");
    assert.deepEqual(affected, [[[], CC.map(n => `context_control/${n}`).sort()]],
      "a credential reference keeps location and generation (no Run/App impact) but is part of frozen-target fingerprints");
    // TOS JSON timeouts are outside the fingerprint: neither list is affected.
    affected.length = 0;
    const tuned = tosSet("p/", "AK1"); (tuned.template.config as Record<string, unknown>).dataTimeoutMs = 9000;
    await previewStoreSet({}, p.root, { kind: "update", storeSetId: "t", definition: tuned }, watching);
    assert.deepEqual(affected, [[[], []]]);
    await executeStoreSet({}, p.root, { kind: "update", storeSetId: "t", definition: tosSet("p/", "AK2") }, undefined, deps);
    const after = await p.read();
    assert.deepEqual(after.storeBindings, generations, "credential references keep every generation");
    assert.equal(after.storeSets.t.template.config.credentials.accessKeyIdEnv, "AK2");
    const before = JSON.stringify(after);
    await assert.rejects(executeStoreSet({}, p.root, { kind: "update", storeSetId: "t", definition: tosSet("moved/", "AK2") }, undefined, deps), (error: { code: string; details?: { storeIds?: string[] }; message: string }) => {
      assert.equal(error.code, "STORE_BINDING_EDIT_FORBIDDEN");
      for (const name of CC) assert.match(error.message, new RegExp(`context_control/${name}`));
      return true;
    });
    assert.equal(JSON.stringify(await p.read()), before, "a rejected edit writes nothing");
  } finally { await p.done(); }
});

test("a change in the running Runs after the preview makes its digest stale", async () => {
  const p = await project({ storeSets: { a: ccSet("A") } });
  try {
    let runs: string[] = [];
    const deps = fakeDeps({ runtimeImpact: async () => ({ runs: { status: "known", ids: runs }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } }) });
    const request = { kind: "activate" as const, storeSetId: "a" };
    const first = (await previewStoreSet({}, p.root, request, deps)).preview;
    runs = ["run-started-meanwhile"];
    await assert.rejects(executeStoreSet({}, p.root, request, first.digest, deps), { code: "CONFIRMATION_STALE" });
    assert.equal((await p.read()).activeStoreSets, undefined, "nothing was written");
    const second = (await previewStoreSet({}, p.root, request, deps)).preview;
    assert.deepEqual(second.runtime.runs.ids, ["run-started-meanwhile"], "the new preview shows the Run");
    await executeStoreSet({}, p.root, request, second.digest, deps);
    assert.deepEqual(Object.keys((await p.read()).activeStoreSets), ["a"]);
  } finally { await p.done(); }
});

test("one StoreSet can mix local and TOS members and activates both in a single write", async () => {
  const mixed = {
    template: { factory: "{{factory}}", model: "record.json", config: "{{config}}" },
    members: {
      "biz/local": { factory: "memsphere/filesystem-json", config: { directory: "data/biz/local" } },
      "biz/remote": { factory: "memsphere/tos-json", config: { region: "r", endpoint: "e", bucket: "team-bucket", prefix: "biz/remote/", credentials: { source: "env", accessKeyIdEnv: "AK", accessKeySecretEnv: "SK" } } }
    }
  };
  const p = await project({ storeSets: { mixed } });
  try {
    const deps = fakeDeps();
    const request = { kind: "activate" as const, storeSetId: "mixed" };
    const { preview } = await previewStoreSet({}, p.root, request, deps);
    await executeStoreSet({}, p.root, request, preview.digest, deps);
    const config = await p.read();
    assert.deepEqual(Object.keys(config.activeStoreSets), ["mixed"]);
    const bindings = Object.fromEntries((preview.changes as Array<{ storeId: string; after: { location: string } }>).map(c => [c.storeId, c.after.location]));
    assert.match(bindings["biz/local"], /^fs:/);
    assert.match(bindings["biz/remote"], /^tos:r\/team-bucket\/biz\/remote\//);
    assert.equal(config.storeBindings["biz/local"].source, "storeSet:mixed");
    assert.equal(config.storeBindings["biz/remote"].source, "storeSet:mixed");
    assert.deepEqual(deps.preflights.sort(), ["biz/local", "biz/remote"], "business members keep their compatibility preflight");
  } finally { await p.done(); }
});

test("a config write that lands while an activation is being admitted is never overwritten", async () => {
  const p = await project({ storeSets: { a: ccSet("A") } });
  try {
    const request = { kind: "activate" as const, storeSetId: "a" };
    const { preview } = await previewStoreSet({}, p.root, request, fakeDeps());
    let raced = false;
    const deps = fakeDeps({ runtimeImpact: async (_c, root) => {
      if (!raced) {
        raced = true;
        const config = JSON.parse(await readFile(join(root, "config.json"), "utf8"));
        config.storeSets.other = ccSet("O");
        await writeFile(join(root, "config.json"), JSON.stringify(config));
      }
      return { runs: { status: "unknown", ids: [], reason: "fake" }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } };
    } });
    await assert.rejects(executeStoreSet({}, p.root, request, preview.digest, deps), { code: "CONFIRMATION_STALE" });
    const config = await p.read();
    assert.ok(config.storeSets.other, "the concurrent write survives");
    assert.equal(config.activeStoreSets, undefined, "the stale activation did not take effect");
  } finally { await p.done(); }
});

test("the same confirmed --replace switch submitted twice at once succeeds for both", async () => {
  const p = await project({ storeSets: { a: ccSet("A"), b: ccSet("B") } });
  try {
    const deps = fakeDeps();
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    const request = { kind: "activate" as const, storeSetId: "b", replace: ["a"] };
    const b = (await previewStoreSet({}, p.root, request, deps)).preview;
    const results = await Promise.all([executeStoreSet({}, p.root, request, b.digest, deps), executeStoreSet({}, p.root, request, b.digest, deps)]);
    assert.deepEqual(results.map(r => r.replayed).sort(), [false, true]);
    assert.deepEqual(Object.keys((await p.read()).activeStoreSets), ["b"]);
  } finally { await p.done(); }
});

test("an emptied active StoreSet still needs a confirmed deactivation or replacement, and can then be removed", async () => {
  const biz = { template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "data/{{name}}" } }, members: { "biz/one": { name: "one" } } };
  const other = { template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "data/{{name}}" } }, members: { "biz/two": { name: "two" } } };
  const p = await project({ storeSets: { biz, other } });
  try {
    const deps = fakeDeps();
    const confirmed = async (request: Parameters<typeof executeStoreSet>[2]) => {
      const { preview } = await previewStoreSet({}, p.root, request, deps);
      return { preview, result: await executeStoreSet({}, p.root, request, preview.digest, deps) };
    };
    await confirmed({ kind: "activate", storeSetId: "biz" });
    await confirmed({ kind: "activate", storeSetId: "other" });
    await confirmed({ kind: "update", storeSetId: "biz", definition: { ...biz, members: {} } });
    // Deactivating the emptied StoreSet is a real change: no digest, no write.
    await assert.rejects(executeStoreSet({}, p.root, { kind: "deactivate", storeSetId: "biz" }, undefined, deps), { code: "CONFIRMATION_REQUIRED" });
    assert.ok(Object.hasOwn((await p.read()).activeStoreSets, "biz"));
    // Re-activating the other StoreSet with --replace of the emptied one is not "no change".
    const replace = { kind: "activate" as const, storeSetId: "other", replace: ["biz"] };
    const { preview, result } = await confirmed(replace);
    assert.equal(preview.noChange, false);
    assert.equal(preview.needsConfirmation, true);
    assert.equal(result.replayed, false);
    assert.deepEqual(Object.keys((await p.read()).activeStoreSets), ["other"]);
    assert.equal((await executeStoreSet({}, p.root, replace, preview.digest, deps)).replayed, true, "the confirmed replacement replays");
    await confirmed({ kind: "remove", storeSetId: "biz" });
    assert.equal(Object.hasOwn((await p.read()).storeSets ?? {}, "biz"), false);
  } finally { await p.done(); }
});

test("a StoreSet whose context_control members have the wrong kind or model is refused before anything is written", async () => {
  const wrong = { template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "W/{{name}}" } }, members: Object.fromEntries(CC.map(n => [`context_control/${n}`, { name: n }])) };
  const p = await project({ storeSets: { a: ccSet("A"), wrong } });
  try {
    const deps = fakeDeps();
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    const before = await readFile(join(p.root, "config.json"), "utf8");
    await assert.rejects(previewStoreSet({}, p.root, { kind: "activate", storeSetId: "wrong", replace: ["a"] }, deps), (error: { code: string; details?: { problems?: Array<{ problem: string }> } }) => {
      assert.equal(error.code, "CONTEXT_CONTROL_INCOMPLETE");
      assert.ok(error.details?.problems?.every(problem => problem.problem === "wrong_shape"));
      return true;
    });
    assert.equal(await readFile(join(p.root, "config.json"), "utf8"), before, "the current StoreSet stays active");
  } finally { await p.done(); }
});

test("re-activating with differently typed parameters that render the same bindings keeps the new parameters", async () => {
  const biz = { template: { factory: "memsphere/filesystem-json", model: "record.json", config: { directory: "data/{{name}}" } }, members: { "biz/one": {} } };
  const p = await project({ storeSets: { biz } });
  try {
    const deps = fakeDeps();
    const first = { kind: "activate" as const, storeSetId: "biz", parameters: { name: "123" } };
    await executeStoreSet({}, p.root, first, (await previewStoreSet({}, p.root, first, deps)).preview.digest, deps);
    const generation = (await p.read()).storeBindings["biz/one"].generation;
    const typed = { kind: "activate" as const, storeSetId: "biz", parameters: { name: 123 } };
    const { preview } = await previewStoreSet({}, p.root, typed, deps);
    assert.equal(preview.changes.length, 0, "the rendered binding is the same");
    assert.equal(preview.noChange, false);
    await executeStoreSet({}, p.root, typed, preview.digest, deps);
    const config = await p.read();
    assert.deepEqual(config.activeStoreSets.biz.vars, { name: 123 });
    assert.equal(config.storeBindings["biz/one"].generation, generation, "same binding keeps its generation");
    const again = await previewStoreSet({}, p.root, typed, deps);
    assert.equal(again.preview.noChange, true);
  } finally { await p.done(); }
});
