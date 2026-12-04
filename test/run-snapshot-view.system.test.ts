import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createViewServer } from "../src/commands/view.js";
import type { MemsphereConfig } from "../src/config.js";
import { openContextControl } from "../src/project/context-control.js";
import { createBusinessStore } from "../src/project/business-stores.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { ENTITIES, modelId, storeId } from "../src/context_control/model-assets.js";
import { businessFixture } from "./helpers/business-data.js";

const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["snap"], defines: ["g"], actions: ["A", "B"].map((id, i) => ({
  tag: "!action", id, description: `Produce ${id}`, dependencies: [{ tag: "!dependency", from: i ? "A" : "START" }],
  artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } } })) }) as GraphProcedureMemory;

async function fixture(t: TestContext) {
  const f = await businessFixture(t, {});
  const service = (await openContextControl(f.root, true))!;
  const { runId, target } = await service.withGraph(async g => {
    const snap = await g.start({ name: "source", procedure });
    const a = snap.steps.find(s => s.source?.actionId === "A")!;
    await g.enter(snap.run.id, a.id);
    const done = await g.report(snap.run.id, a.id, { text: JSON.stringify("A-body") });
    return { runId: snap.run.id, target: done.snapshot.steps.find(s => s.source?.actionId === "B")!.id };
  });
  for (const entity of ENTITIES) await createBusinessStore({}, f.root, `snap/${entity}`, { kind: "value", factory: "memsphere/filesystem-json", model: modelId(entity), config: { directory: `data/snap/${entity}` } });
  const config = { configPath: join(f.root, "config.json"), scopeRoot: f.root, memoryRoot: join(f.root, "memory"), reviewsRoot: join(f.root, "reviews"), runsRoot: join(f.root, "runs"),
    archiveRoot: join(f.root, "archives"), view: { host: "127.0.0.1", port: 0 }, project: { name: "memsphere", store: { type: "managed", branch: "master", published_revision: "fixture" }, mounted: [] } } as MemsphereConfig;
  const server = createViewServer(config);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert(address && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${base}/api/projects/memsphere/run-snapshots${path}`, { method: "POST", headers: { "content-type": "application/json", origin: base }, body: JSON.stringify(body) });
    return { status: response.status, json: await response.json() as Record<string, any> };
  };
  const request = {
    sourceStores: Object.fromEntries(ENTITIES.map(e => [e, storeId(e)])), targetStores: Object.fromEntries(ENTITIES.map(e => [e, `snap/${e}`])),
    sourceRunId: runId, locator: { kind: "step", stepId: target, attempt: "first" }, tier: "full", requestId: "view-1", purpose: "eval-replay"
  };
  return { base, post, request, runId };
}

test("the View snapshot API shares the CLI request contract and serves every material at its listed address", async t => {
  const f = await fixture(t);
  const created = await f.post("", { ...f.request, origin: { batchId: "batch-7", parentRunId: f.runId } });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  f.request = { ...f.request, origin: { batchId: "batch-7", parentRunId: f.runId } } as typeof f.request;
  assert.equal(created.json.reused, false);
  assert.equal((await f.post("", f.request)).json.runId, created.json.runId, "the same request is reused");

  const shown = await f.post("/show", { ref: created.json.ref });
  assert.equal(shown.status, 200);
  assert.deepEqual({ sourceRunId: shown.json.sourceRunId, start: shown.json.start, tier: shown.json.tier }, { sourceRunId: f.runId, start: "first", tier: "full" });

  const exported = await f.post("/export", { ref: created.json.ref });
  assert.equal(exported.status, 200);
  assert.equal(exported.json.format, "memsphere-run-snapshot-package");
  assert.equal(exported.json.initialDigest, created.json.initialDigest);
  assert.ok(exported.json.bodies.length > 0);
  for (const body of exported.json.bodies) {
    const response = await fetch(new URL(body.url, f.base));
    assert.equal(response.status, 200, body.url);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, body.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), body.sha256);
    assert.equal(response.headers.get("content-type"), body.contentType);
  }
  const missing = await fetch(new URL(exported.json.bodies[0].url.replace(/materials\/[0-9a-f]{64}/, `materials/${"0".repeat(64)}`), f.base));
  assert.equal(missing.status, 404);
});

test("the View snapshot API rejects mistyped fields and unknown states without creating anything", async t => {
  const f = await fixture(t);
  for (const bad of [{ ...f.request, purpose: 7 }, { ...f.request, tags: "mr-4" }, { ...f.request, requestId: 12 }, { ...f.request, extra: true }]) {
    const response = await f.post("", bad);
    assert.equal(response.status, 400, JSON.stringify(bad));
    assert.equal(response.json.code, "INVALID_ARGUMENT");
  }
  // Nothing was published for the rejected requests: the first valid create is new.
  const created = await f.post("", f.request);
  assert.equal(created.json.reused, false);
  const unknownState = await f.post("/export", { ref: created.json.ref, state: "latest" });
  assert.equal(unknownState.status, 400);
  assert.equal(unknownState.json.code, "INVALID_ARGUMENT");
});
