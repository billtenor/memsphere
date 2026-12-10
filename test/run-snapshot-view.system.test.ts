import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createViewServer } from "../src/commands/view.js";
import type { MemsphereConfig } from "../src/config.js";
import { openNewContextControl } from "./helpers/context-control.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { businessFixture } from "./helpers/business-data.js";

const PROJECT = "test-project";
const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["snap"], defines: ["g"], actions: ["A", "B"].map((id, i) => ({
  tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from: i ? "A" : "START" }],
  artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } } })) }) as GraphProcedureMemory;

async function fixture(t: TestContext) {
  const f = await businessFixture(t, {});
  const service = await openNewContextControl(f.root);
  const { runId, target } = await service.withGraph(async g => {
    const snap = await g.start({ name: "source", procedure });
    const a = snap.steps.find(s => s.source?.actionId === "A")!;
    await g.enter(snap.run.id, a.id);
    const done = await g.report(snap.run.id, a.id, { text: JSON.stringify("A-body") });
    return { runId: snap.run.id, target: done.artifact.id };
  });
  // A second, inactive StoreSet of the same Project receives the snapshot.
  const path = join(f.root, "config.json"), project = JSON.parse(await readFile(path, "utf8"));
  project.storeSets = { ...(project.storeSets ?? {}), snap: { template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: "data/snap/{{name}}" } },
    members: Object.fromEntries(["runs", "steps", "artifacts", "externals", "reviews"].map(name => [`context_control/${name}`, { entity: name.replace(/s$/, ""), name }])) } };
  await writeFile(path, JSON.stringify(project));
  const config = { configPath: path, scopeRoot: f.root, homeRoot: f.home, memoryRoot: join(f.root, "memory"), reviewsRoot: join(f.root, "reviews"), runsRoot: join(f.root, "runs"),
    archiveRoot: join(f.root, "archives"), view: { host: "127.0.0.1", port: 0 }, project: { name: PROJECT, store: { type: "managed", branch: "master", published_revision: "fixture" }, mounted: [] } } as MemsphereConfig;
  const server = createViewServer(config);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const post = async (body: unknown) => {
    const response = await fetch(`${base}/api/projects/${PROJECT}/run-snapshots`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() as Record<string, any> };
  };
  const request = { from: { project: PROJECT }, to: { storeSet: "snap" }, sourceRunId: runId, at: [{ artifactId: target, stage: "reviewed" }], mode: "full", requestId: "view-1", tags: ["eval"] };
  return { base, post, request, runId, service };
}

test("the View snapshot API shares the CLI request contract and returns the new Run's location", async t => {
  const f = await fixture(t);
  const created = await f.post(f.request);
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.deepEqual({ project: created.json.project, storeSet: created.json.storeSet, reused: created.json.reused, mode: created.json.mode },
    { project: PROJECT, storeSet: "snap", reused: false, mode: "full" });
  const again = await f.post(f.request);
  assert.deepEqual([again.json.runId, again.json.reused], [created.json.runId, true], "the same request is reused");
  const conflict = await f.post({ ...f.request, mode: "direct" });
  assert.equal(conflict.status, 400); assert.equal(conflict.json.code, "SNAPSHOT_REQUEST_CONFLICT");
  // A Project's View writes only into its own Project.
  const elsewhere = await f.post({ ...f.request, requestId: "view-2", to: { project: "another-project", storeSet: "snap" } });
  assert.equal(elsewhere.status, 403); assert.equal(elsewhere.json.code, "PERMISSION_DENIED");
});

test("the View snapshot API rejects mistyped fields without creating anything", async t => {
  const f = await fixture(t);
  for (const bad of [{ ...f.request, purpose: "eval-replay" }, { ...f.request, origin: { batchId: "b1" } }, { ...f.request, tier: "full" }, { ...f.request, mode: "structure" }, (({ mode: _mode, ...rest }) => rest)(f.request), { ...f.request, tags: "mr-4" }, { ...f.request, tags: [7] }, { ...f.request, requestId: 12 }, { ...f.request, extra: true }, { ...f.request, from: {} }, { ...f.request, to: { storeSet: 3 } }]) {
    const response = await f.post(bad);
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.equal(response.json.code, "INVALID_ARGUMENT");
  }
  // A malformed cut list gets the same error code as on the CLI.
  for (const at of [[], [{ artifactId: "artifact-x" }], { artifactId: "artifact-x", stage: "reviewed" }]) {
    const response = await f.post({ ...f.request, at });
    assert.deepEqual([response.status, response.json.code], [400, "SNAPSHOT_LOCATOR_INVALID"], JSON.stringify(at));
  }
  // Nothing was published for the rejected requests: the first valid create is new.
  assert.equal((await f.post(f.request)).json.reused, false);
});

test("any Run exports through the View with each material read from the Run's content endpoint", async t => {
  const f = await fixture(t);
  const response = await fetch(`${f.base}/api/projects/${PROJECT}/runs/${f.runId}/export`);
  assert.equal(response.status, 200);
  const manifest = await response.json() as { format: string; runId: string; bodies: Array<{ url: string; bytes: number; sha256: string }> };
  assert.deepEqual([manifest.format, manifest.runId], ["memsphere-run-export", f.runId]);
  assert.ok(manifest.bodies.length > 0);
  for (const body of manifest.bodies) {
    const material = await fetch(new URL(body.url, f.base));
    assert.equal(material.status, 200, body.url);
    const bytes = Buffer.from(await material.arrayBuffer());
    assert.equal(bytes.length, body.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), body.sha256);
  }
  assert.equal((await fetch(`${f.base}/api/projects/${PROJECT}/runs/run-missing/export`)).status, 404);
  // A body kept outside the Store is refused here exactly as by run export.
  await f.service.stores.external.create({}, `${f.runId}/external-ref`, { id: "external-ref", runId: f.runId, source: "user", capturedAt: "2026-11-30T00:00:00.000Z", contentRef: { storeId: "elsewhere", dataId: "x", sha256: "0".repeat(64) } });
  const refused = await fetch(`${f.base}/api/projects/${PROJECT}/runs/${f.runId}/export`);
  const body = await refused.json() as { code?: string; bodies?: unknown };
  assert.deepEqual([refused.status, body.code, body.bodies], [400, "RUN_EXPORT_INVALID", undefined]);
});
