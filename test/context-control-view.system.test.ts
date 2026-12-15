import assert from "node:assert/strict";
import test from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { businessFixture } from "./helpers/business-data.js";
import { legacyProject } from "./helpers/legacy-flow-runs.js";
import { openContextControl } from "../src/project/context-control.js";
import { textContent } from "../src/context_control/types.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";
import { archiveRun } from "../src/archive/store.js";
import { openNewContextControl } from "./helpers/context-control.js";

/** Restore a recorded flow Run into the Project's runs folder; the flow runtime that wrote it is retired. */
async function restoreLegacyRun(t: test.TestContext, f: Awaited<ReturnType<typeof businessFixture>>, config: Awaited<ReturnType<typeof readProjectConfig>>, scenario: string) {
  const p = await legacyProject(t, { projectRoot: f.root, roots: { memoryRoot: join(f.directory, "flow-memory"), runsRoot: config.runsRoot, archiveRoot: config.archiveRoot } });
  const [run] = await p.restore(scenario);
  return run;
}

const legacyRecord = async (root: string, id: string) => JSON.parse(await readFile(join(root, id, `${id}.json`), "utf8")) as { status?: string };

for (const archived of [false, true]) {
  test(`View rejects shared Run IDs for content and download when the legacy source is ${archived ? "archived" : "active"}`, async t => {
    const f = await businessFixture(t, {}); const config = await readProjectConfig("test-project", f.home);
    // An active flow Run is still running; only a finished one can be archived.
    const legacy = await restoreLegacyRun(t, f, config, archived ? "simple-done" : "paths-running");
    if (archived) await archiveRun({ archiveRoot: config.archiveRoot, runsRoot: config.runsRoot, id: legacy.id });
    const service = (await openNewContextControl(f.root));
    await service.stores.run.create({}, legacy.id, { id: legacy.id, name: "同ID新来源", status: "running", language: "zh-CN", createdAt: new Date().toISOString() });
    const artifact = (await service.report(legacy.id, { name: "产物", content: textContent("禁止泄露的新来源正文") })).artifact;
    const server = createViewServer(config);
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/test-project/runs/${legacy.id}`;
    try {
      for (const suffix of ["", `/artifacts/${artifact.id}/content`, `/artifacts/${artifact.id}/content?download=1`]) {
        const response = await fetch(`${base}${suffix}`);
        assert.equal(response.status, 500);
        const body = await response.text(); assert.match(body, /Run ID exists in both/);
        assert.doesNotMatch(body, /禁止泄露的新来源正文/);
        assert.equal(response.headers.get("content-disposition"), null);
      }
      const summary = await fetch(`${base.slice(0, base.lastIndexOf("/"))}?representation=summary&archived=true`);
      assert.equal(summary.status, 500);
      const archiveBase = base.replace("/runs/", "/archive/runs/");
      for (const suffix of ["", "/restore"]) assert.equal((await fetch(`${archiveBase}${suffix}`, {method:"POST"})).status, 500);
      if (!archived) {
        const response = await fetch(`${base}/abandon`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
        assert.ok(response.status >= 400, String(response.status));
        assert.equal((await legacyRecord(config.runsRoot, legacy.id)).status, "running");
      }
      // An unambiguous model source still previews and downloads its original bytes.
      const model = await service.start("无冲突新来源");
      const valid = (await service.report(model.id, { name: "正常正文", content: textContent("正常正文") })).artifact;
      const content = `${base.replace(legacy.id, model.id)}/artifacts/${valid.id}/content`;
      assert.equal((await (await fetch(content)).json()).content, "正常正文");
      const download = await fetch(`${content}?download=1`); assert.equal(download.status, 200);
      assert.equal(await download.text(), "正常正文"); assert.equal(download.headers.get("content-disposition"), "attachment");
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  });
}


test("the Run endpoints list an archived flow Run for migration, refuse its detail, and restore it", async t => {
  const f = await businessFixture(t, {}), config = await readProjectConfig("test-project", f.home);
  const run = await restoreLegacyRun(t, f, config, "simple-done");
  const server=createViewServer(config); await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});
  const api=`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/test-project`;
  try {
    assert.equal((await fetch(`${api}/archive/runs/${run.id}`,{method:"POST"})).status,200);
    const list=await (await fetch(`${api}/runs?representation=summary&archived=true`)).json();
    assert.equal(list.runs[0].id,run.id); assert.equal(list.runs[0].archived,true); assert.equal(list.runs[0].retiredFlow,true); assert.equal(list.runs[0].readOnly,true);
    const response=await fetch(`${api}/runs/${run.id}`); const detail=await response.json();
    assert.equal(response.status,409,JSON.stringify(detail)); assert.equal(detail.code,"FLOW_RUN_RETIRED"); assert.equal(detail.details.runId,run.id);
    assert.equal((await fetch(`${api}/archive/runs/${run.id}/restore`,{method:"POST"})).status,200);
    assert.equal((await legacyRecord(config.runsRoot,run.id)).status,"done");
    assert.equal((await (await fetch(`${api}/runs?representation=summary&archived=true`)).json()).runs.length,0);
  } finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
});

test("summary API lists all Run states without reading a broken Artifact, while detail reports the failure", async t => {
  const f = await businessFixture(t, {}), config = await readProjectConfig("test-project", f.home);
  const service = (await openNewContextControl(f.root));
  const running = await service.start("running"), done = await service.start("done"), abandoned = await service.start("abandoned"), archived = await service.start("archived");
  await service.finish(done.id); await service.abandon(abandoned.id); await service.finish(archived.id); await service.archive(archived.id);
  const artifact = (await service.report(running.id, { name: "broken child", content: textContent("body") })).artifact;
  await writeFile(join(f.root, "data/context_control/artifacts", running.id, `${artifact.id}.json`), "broken JSON");
  const before = await service.stores.run.get({}, running.id);
  const server = createViewServer(config);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/test-project/runs`;
  try {
    for (const [query, id] of [["status=running", running.id], ["status=done", done.id], ["status=abandoned", abandoned.id], ["archived=true", archived.id]]) {
      const response = await fetch(`${base}?representation=summary&${query}`);
      assert.equal(response.status, 200);
      const rows = (await response.json()).runs;
      assert.deepEqual(rows.map((r: any) => r.id), [id]);
      assert.equal(Object.hasOwn(rows[0], "eventCount"), false);
      assert.equal(Object.hasOwn(rows[0], "contextRevision"), false);
    }
    assert.equal((await fetch(`${base}/${running.id}`)).status, 500);
    assert.deepEqual(await service.stores.run.get({}, running.id), before);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
