import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { executeStoreSet, previewStoreSet, type ActivationDeps } from "../src/project/store-sets/activation.js";
import { resolveReviewStorageDirectories } from "../src/project/review-storage-paths.js";

const CC = ["runs", "steps", "artifacts", "externals", "reviews"];
const deps: ActivationDeps = {
  preflight: async () => undefined,
  runtimeImpact: async () => ({ runs: { status: "unknown", ids: [], reason: "fake" }, apps: { status: "known", ids: [] }, procedures: { status: "known", ids: [] } }),
  credentialRevision: async () => "r1"
};

async function withProject(extra: Record<string, unknown>, action: (root: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "review-storage-paths-")));
  try {
    await writeFile(join(root, "config.json"), JSON.stringify({ store: { type: "managed", branch: "master", published_revision: "r" }, storeSetsMigration: 1, ...extra }));
    await action(root);
  } finally { await rm(root, { recursive: true, force: true }); }
}

async function activate(root: string, request: Parameters<typeof previewStoreSet>[2]) {
  const { preview } = await previewStoreSet({}, root, request, deps);
  await executeStoreSet({}, root, request, preview.digest, deps);
}

const reviewStorage = (root: string) => resolveReviewStorageDirectories({ scopeRoot: root, runsRoot: join(root, "runs") });

test("Review storage is the runs root and lock directory when no context_control Store is bound, and nothing is created", async () => {
  await withProject({}, async (root) => {
    assert.deepEqual(await reviewStorage(root), [join(root, "runs"), join(root, ".runtime")]);
    await assert.rejects(stat(join(root, ".runtime")), { code: "ENOENT" });
  });
});

test("Review storage follows a custom local context_control StoreSet, inside or outside the Project", async () => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "review-storage-outside-")));
  try {
    for (const base of ["records/cc", outside]) {
      await withProject({ storeSets: { custom: {
        template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: `${base}/{{name}}` } },
        members: Object.fromEntries(CC.map(name => [`context_control/${name}`, { entity: name.replace(/s$/, ""), name }]))
      } } }, async (root) => {
        await activate(root, { kind: "activate", storeSetId: "custom" });
        const storeRoot = base === outside ? outside : join(root, base);
        assert.deepEqual(await reviewStorage(root), [join(root, "runs"), join(root, ".runtime"), ...CC.map(name => join(storeRoot, name))]);
        assert.equal(JSON.parse(await readFile(join(root, "config.json"), "utf8")).activeStoreSets.custom !== undefined, true);
      });
    }
  } finally { await rm(outside, { recursive: true, force: true }); }
});

test("Review storage adds no local directory for remote context_control Stores", async () => {
  await withProject({}, async (root) => {
    await activate(root, { kind: "activate", storeSetId: "context_control-tos", parameters: {
      region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team-bucket", prefix: "cc/",
      credentials: { source: "env", accessKeyIdEnv: "CC_AK", accessKeySecretEnv: "CC_SK" }
    } });
    assert.deepEqual(await reviewStorage(root), [join(root, "runs"), join(root, ".runtime")]);
  });
});
