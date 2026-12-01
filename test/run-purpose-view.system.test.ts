import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createViewServer } from "../src/commands/view.js";
import type { MemsphereConfig } from "../src/config.js";
import { openContextControl } from "../src/project/context-control.js";
import type { Run } from "../src/context_control/types.js";
import { businessFixture } from "./helpers/business-data.js";

async function fixture(t: TestContext) {
  const f = await businessFixture(t, {});
  const service = (await openContextControl(f.root, true))!;
  for (const dir of ["runs", "archives/runs", "reviews"]) await mkdir(join(f.root, dir), { recursive: true });
  const business = await service.start("business", "zh-CN", { purpose: "business" });
  const authoring = await service.start("authoring", "zh-CN", { purpose: "eval-authoring", tags: ["mr-4"] });
  const replayA = await service.start("replay a", "zh-CN", { purpose: "eval-replay", tags: ["mr-4"] });
  const replayB = await service.start("replay b", "zh-CN", { purpose: "eval-replay" });
  const old = await service.start("old");
  await service.finish(replayB.id); await service.archive(replayB.id);
  const config = (host: string): MemsphereConfig => ({ configPath: join(f.root, "config.json"), scopeRoot: f.root, memoryRoot: join(f.root, "memory"),
    reviewsRoot: join(f.root, "reviews"), runsRoot: join(f.root, "runs"), archiveRoot: join(f.root, "archives"), view: { host, port: 0 },
    project: { name: "memsphere", store: { type: "managed", branch: "master", published_revision: "fixture" }, mounted: [] } } as MemsphereConfig);
  return { service, ids: { business: business.id, authoring: authoring.id, replayA: replayA.id, replayB: replayB.id, old: old.id }, config };
}

async function serve(t: TestContext, config: MemsphereConfig, settingsToken?: string) {
  const server = createViewServer(config, settingsToken ? { settingsToken } : {});
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); assert(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

test("the Run list API filters by purpose group before paging and reports the total", async t => {
  const f = await fixture(t);
  const base = await serve(t, f.config("127.0.0.1"));
  const list = async (query: Record<string, string>) => (await (await fetch(`${base}/api/projects/memsphere/runs?${new URLSearchParams({ representation: "summary", ...query })}`)).json()) as { runs: Array<{ id: string; purpose: string }>; total: number; nextCursor?: string };
  assert.deepEqual(await Promise.all(["business", "eval", "uncategorized", "all"].map(async purpose => (await list({ purpose })).total)), [1, 2, 1, 4]);
  assert.deepEqual((await list({ purpose: "eval", archived: "true" })).runs.map(r => r.id), [f.ids.replayB]);
  const page = await list({ purpose: "eval", limit: "1" });
  assert.equal(page.runs.length, 1); assert.equal(page.total, 2); assert.ok(page.nextCursor);
  const next = await list({ purpose: "eval", limit: "1", cursor: page.nextCursor! });
  assert.equal(next.total, 2); assert.notEqual(next.runs[0].id, page.runs[0].id);
  // A cursor is bound to the filter it was issued for, even when the other filter still contains its Run.
  const crossed = await fetch(`${base}/api/projects/memsphere/runs?${new URLSearchParams({ representation: "summary", purpose: "all", limit: "1", cursor: page.nextCursor! })}`);
  assert.equal(crossed.status, 400);
  assert.equal(((await crossed.json()) as { code?: string }).code, "INVALID_ARGUMENT");
  // An evaluation sub-purpose is a filter of its own.
  assert.equal((await list({ purpose: "eval-replay" })).total, 1);
  assert.deepEqual((await list({ tag: "mr-4", q: "replay" })).runs.map(r => r.id), [f.ids.replayA]);
  assert.equal((await list({ purpose: "uncategorized" })).runs[0].purpose, "uncategorized");
  assert.equal((await fetch(`${base}/api/projects/memsphere/runs?representation=summary&purpose=evaluation`)).status, 400);
});

test("purpose backfill through the View uses the Settings write gate and records how it was authorized", async t => {
  const f = await fixture(t);
  const local = await serve(t, f.config("127.0.0.1"));
  const post = (base: string, runId: string, headers: Record<string, string> = {}) => fetch(`${base}/api/projects/memsphere/runs/${runId}/purpose`, {
    method: "POST", headers: { "content-type": "application/json", origin: base, ...headers }, body: JSON.stringify({ purpose: "business", reason: "known business Run" }) });
  const loopback = await post(local, f.ids.old);
  assert.equal(loopback.status, 200, await loopback.clone().text());
  assert.deepEqual(await loopback.json(), { runId: f.ids.old, purpose: "business", changed: true });
  assert.deepEqual(((await f.service.findRun(f.ids.old)) as Run).purposeAudit?.map(({ entry, auth, operator }) => ({ entry, auth, operator })), [{ entry: "view", auth: "loopback", operator: "view-local" }]);

  const remote = await serve(t, f.config("0.0.0.0"), "operator-secret");
  const before = await f.service.findRun(f.ids.replayA);
  assert.equal((await post(remote, f.ids.replayA)).status, 401);
  assert.equal((await post(remote, f.ids.replayA, { authorization: "Bearer wrong" })).status, 401);
  assert.deepEqual(await f.service.findRun(f.ids.replayA), before, "rejected writes change nothing");
  const authorized = await post(remote, f.ids.replayA, { authorization: "Bearer operator-secret" });
  assert.equal(authorized.status, 200);
  assert.deepEqual(((await f.service.findRun(f.ids.replayA)) as Run).purposeAudit?.map(({ auth, operator, from, to }) => ({ auth, operator, from, to })), [{ auth: "operator-token", operator: "view-operator", from: "eval-replay", to: "business" }]);
});
