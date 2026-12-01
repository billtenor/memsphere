import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    countRecords: async () => ({ count: 0, exact: true }),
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

test("a non-empty new context_control group needs --adopt-existing", async () => {
  const p = await project({ storeSets: { a: ccSet("A"), b: ccSet("B") } });
  try {
    const deps = fakeDeps();
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, deps);
    const busy = fakeDeps({ countRecords: async (_c, _r, id) => ({ count: id.endsWith("runs") ? 3 : 0, exact: true }) });
    await assert.rejects(previewStoreSet({}, p.root, { kind: "activate", storeSetId: "b", replace: ["a"] }, busy), { code: "CONTEXT_CONTROL_NEW_GROUP_NOT_EMPTY" });
    const adopt = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "b", replace: ["a"], adoptExisting: true }, busy)).preview;
    assert.equal(adopt.newContextControlGroup?.records["context_control/runs"].count, 3);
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
    assert.equal(on.newContextControlGroup, undefined, "switching back to a historical group needs no emptiness check");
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

test("directory identity is re-checked under the lock", async () => {
  const p = await project({ storeSets: { a: ccSet("A") } });
  try {
    const deps = fakeDeps({ preflight: async (_c, root, id) => { if (id.endsWith("reviews")) { await mkdir(join(root, "A"), { recursive: true }); } } });
    const a = (await previewStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, deps)).preview;
    const swapping = fakeDeps({ credentialRevision: async () => "r1" });
    const result = await executeStoreSet({}, p.root, { kind: "activate", storeSetId: "a" }, a.digest, swapping);
    assert.equal(result.replayed, false);
  } finally { await p.done(); }
});
