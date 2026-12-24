import assert from "node:assert/strict";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createViewServer } from "../src/commands/view.js";
import { readProjectConfig } from "../src/config.js";
import { textContent } from "../src/context_control/types.js";
import { graphReviewHandle } from "../src/context_control/review-repository.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { openContextControl } from "../src/project/context-control.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { migrateArchivedRuns, openRunArchive } from "../src/project/run-archive.js";
import { activateArchive } from "./helpers/run-archive.js";

const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["archive-view"], defines: ["g"], actions: [{
  tag: "!action", id: "A", description: "Produce A", dependencies: [{ tag: "!dependency", from: "START" }],
  artifact: { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["reviewer"] } }] }) as GraphProcedureMemory;

async function fixture(t: TestContext) {
  const f = await initializedContextFixture(t), service = (await openContextControl(f.root, true))!;
  const id = (await service.start("归档对象")).id;
  const artifact = (await service.report(id, { name: "A", content: textContent("正文") })).artifact.id;
  const external = (await service.addExternal(id, "source", { content: textContent("资料") })).id;
  await service.finish(id);
  const graph = await service.withGraph(async g => {
    const started = await g.start({ name: "流程", procedure,
      controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } }, acpProviders: {} },
      reviewConfiguration: { reviews: { "archive-view#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "archive-view::reviewer": { actorIds: ["human"] } } } } as never), step = started.steps[0].id;
    await g.enter(started.run.id, step); await g.report(started.run.id, step, { text: "# 结果" });
    return { id: started.run.id, step };
  });
  const server = createViewServer(await readProjectConfig("test-project", f.home));
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  f.beforeCleanup(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`, api = `${origin}/api/projects/test-project`;
  const call = async (path: string, init?: RequestInit) => { const response = await fetch(`${api}${path}`, init); return { status: response.status, body: await response.json() as Record<string, any> }; };
  const post = (path: string, body: unknown = {}) => call(path, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
  return { ...f, service, id, artifact, external, graph, call, post };
}
const onArchive = (path: string) => `${path}${path.includes("?") ? "&" : "?"}archived=true`;

test("Run endpoints read a Run only on the side the request names, in place and moved", { timeout: 60_000 }, async t => {
  const f = await fixture(t), run = `/runs/${f.id}`;
  const reads = ["", "?representation=overview", "?representation=artifacts", `/artifacts/${f.artifact}/content`, `/externals/${f.external}/content`, "/export"].map(suffix => `${run}${suffix}`);
  const expectSide = async (archived: boolean) => {
    for (const path of reads) {
      assert.equal((await f.call(archived ? onArchive(path) : path)).status, 200, `${path} archived=${archived}`);
      assert.equal((await f.call(archived ? path : onArchive(path))).status, 404, `${path} on the other side`);
    }
    const tags = `${run}/tags`;
    assert.equal((await f.post(archived ? onArchive(tags) : tags, { add: ["kept"] })).status, 200);
    assert.ok((await f.post(archived ? tags : onArchive(tags), { add: ["lost"] })).status >= 400);
  };
  await expectSide(false);
  assert.deepEqual((await f.post(`/archive/runs/${f.id}`)).body, { archived: { kind: "runs", id: f.id, archived: true }, moved: false });
  await expectSide(true);
  await activateArchive(f.root);
  for (const path of [run, onArchive(run)]) assert.equal((await f.call(path)).status, 404, `${path} archived earlier and not moved yet`);
  assert.deepEqual(await migrateArchivedRuns(await openRunArchive(f.root)), { movedCount: 1, remainingCount: 0 });
  await expectSide(true);
  const exported = (await f.call(onArchive(`${run}/export`))).body.bodies as Array<{ url: string }>;
  assert.ok(exported.length && exported.every(body => body.url.endsWith("&archived=true")), "material links stay on the archived side");
  const restored = (await f.post(`/archive/runs/${f.id}/restore`)).body;
  assert.deepEqual([restored.moved, restored.run.archived, restored.run.tags], [true, false, ["kept"]]);
  await expectSide(false);
});

test("Reviews of an archived Run are read only when the request names the archived side", { timeout: 60_000 }, async t => {
  const f = await fixture(t), handle = graphReviewHandle(f.graph.id, f.graph.step);
  const roundId = (await f.service.withGraph(g => g.snapshot(f.graph.id))).steps[0].reviewRounds![0].id;
  const reads = [`/runs/${f.graph.id}/artifact-reviews/${handle}/rounds/current?view=compact`, `/artifact-reviews/${handle}/rounds/${roundId}`];
  for (const path of reads) assert.deepEqual([(await f.call(path)).status, (await f.call(onArchive(path))).status], [200, 404], path);
  await f.service.abandon(f.graph.id, "不再需要"); await activateArchive(f.root);
  assert.equal((await f.post(`/archive/runs/${f.graph.id}`)).body.moved, true);
  for (const path of reads) assert.deepEqual([(await f.call(path)).status, (await f.call(onArchive(path))).status], [404, 200], path);
});

test("archived Runs are listed by page without a total, only from the archive Stores once they are active", { timeout: 60_000 }, async t => {
  const f = await fixture(t), list = (query = "") => f.call(`/runs?representation=summary&archived=true${query}`);
  const second = (await f.service.start("另一个")).id; await f.service.finish(second);
  for (const id of [f.id, second]) await f.service.archive(id);
  assert.deepEqual(Object.keys((await list()).body), ["runs"]);
  await activateArchive(f.root);
  assert.deepEqual((await list()).body, { runs: [] });
  await migrateArchivedRuns(await openRunArchive(f.root));
  const first = (await list("&limit=1")).body, next = (await list(`&limit=1&cursor=${encodeURIComponent(first.nextCursor)}`)).body;
  assert.deepEqual([...first.runs, ...next.runs].map((run: { id: string }) => run.id).sort(), [f.id, second].sort());
  assert.equal(next.nextCursor, undefined);
  assert.equal((await list(`&q=x&cursor=${encodeURIComponent(first.nextCursor)}`)).status, 400, "a cursor belongs to its filter");
  assert.equal((await list(`&q=${encodeURIComponent("另一")}`)).body.searchScope, "page");
  const exact = (await list(`&q=${f.id}&limit=1`)).body;
  assert.deepEqual([exact.runs.map((run: { id: string }) => run.id), exact.searchScope], [[f.id], undefined]);
  assert.deepEqual((await f.call("/runs?representation=summary&status=done")).body, { runs: [], total: 0 });
});

test("an unreachable archive fails archived requests only", { timeout: 60_000 }, async t => {
  const f = await fixture(t); await activateArchive(f.root);
  const directory = join(f.root, "data/context_control_archive/runs");
  await rm(directory, { recursive: true }); await writeFile(directory, "");
  for (const path of ["/runs?representation=summary&archived=true", `/runs/${f.id}?archived=true`]) {
    const result = await f.call(path);
    assert.deepEqual([result.status, result.body.code], [503, "ARCHIVE_STORE_UNAVAILABLE"], path);
  }
  assert.equal((await f.post(`/archive/runs/${f.id}`)).body.code, "ARCHIVE_STORE_UNAVAILABLE");
  assert.equal((await f.call(`/runs/${f.id}`)).body.run.archived, false, "it was not archived");
  assert.equal((await f.call("/runs?representation=summary&status=done")).body.total, 1);
  assert.equal((await f.call(`/runs/${f.graph.id}`)).status, 200);
});
