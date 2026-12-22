import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ENTITIES } from "../src/context_control/model-assets.js";
import { readStableRun } from "../src/context_control/stable-read.js";
import type { ContextControl } from "../src/context_control/service.js";
import { textContent } from "../src/context_control/types.js";
import { openContextControl, openContextControlArchive } from "../src/project/context-control.js";
import { archiveRunRecords, locateRun, openRunArchive, restoreRunRecords } from "../src/project/run-archive.js";
import { createSnapshot } from "../src/snapshot/service.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { activateArchive, changeStoreSet } from "./helpers/run-archive.js";
import { useTosService } from "./support/tos-sdk-service.js";

const tosParameters = (prefix: string) => ({ region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team", prefix, credentials: { source: "env", accessKeyIdEnv: "ARCHIVE_TOS_AK", accessKeySecretEnv: "ARCHIVE_TOS_SK" } });
async function finishedRun(service: ContextControl, name = "归档对象") {
  const run = await service.start(name);
  const artifact = (await service.report(run.id, { name: "A", content: textContent("正文") })).artifact;
  await service.addExternal(run.id, "source", { content: textContent("资料") });
  await service.review(run.id, artifact.id, "human", ["确认"]);
  await service.finish(run.id);
  return { id: run.id, artifactId: artifact.id };
}
const missing = () => new Error("missing");
const records = async (service: ContextControl, id: string) => { const { run: { archived: _archived, ...run }, ...rest } = await readStableRun(service.stores, id, missing); return { run, ...rest }; };
const archive = async (root: string, id: string) => archiveRunRecords(await openRunArchive(root), id);
const restore = async (root: string, id: string) => restoreRunRecords(await openRunArchive(root), id);

for (const [from, to] of [["local", "tos"], ["tos", "local"]] as const)
  test(`Runs move from ${from} current Stores to a ${to} archive and back unchanged`, { timeout: 60_000 }, async t => {
    process.env.ARCHIVE_TOS_AK = "fake-ak"; process.env.ARCHIVE_TOS_SK = "fake-sk";
    const service = useTosService(t), f = await initializedContextFixture(t);
    if (from === "tos") await changeStoreSet(f.root, { kind: "activate", storeSetId: "context_control-tos", parameters: tosParameters("current/"), replace: ["context_control-local"] } as never);
    await changeStoreSet(f.root, { kind: "activate", storeSetId: `context_control_archive-${to}`, ...(to === "tos" ? { parameters: tosParameters("archive/") } : {}) } as never);
    const current = (await openContextControl(f.root, true))!, { id } = await finishedRun(current), before = await records(current, id);
    for (let round = 0; round < 2; round++) {
      assert.deepEqual(await archive(f.root, id), { moved: true });
      const archived = (await openContextControlArchive(f.root))!;
      assert.deepEqual(await records(archived, id), before);
      for (const entity of ENTITIES) assert.ok(!(await current.stores[entity].list({}, { limit: 1000 })).items.some(item => item.id.startsWith(id)), `${entity} left behind`);
      assert.equal(await locateRun(f.root, id, false), undefined);
      assert.equal((await locateRun(f.root, id, true))!.service.stores.run.id, "context_control_archive/runs");
      assert.deepEqual(await restore(f.root, id), { moved: true });
      assert.deepEqual(await records(current, id), before);
      assert.equal(await locateRun(f.root, id, true), undefined);
    }
    assert.ok([...service.objects.keys()].every(key => key.startsWith(from === "tos" ? "current/" : "archive/")));
  });

test("reading one archived Run in TOS costs the same however many others are archived", { timeout: 60_000 }, async t => {
  process.env.ARCHIVE_TOS_AK = "fake-ak"; process.env.ARCHIVE_TOS_SK = "fake-sk";
  const client = useTosService(t), f = await initializedContextFixture(t);
  await changeStoreSet(f.root, { kind: "activate", storeSetId: "context_control_archive-tos", parameters: tosParameters("archive/") } as never);
  const current = (await openContextControl(f.root, true))!, { id } = await finishedRun(current);
  await archive(f.root, id);
  let requests = 0;
  for (const name of ["head", "read", "list"] as const) { const original = client[name].bind(client) as (...args: unknown[]) => unknown; Object.assign(client, { [name]: (...args: unknown[]) => { requests++; return original(...args); } }); }
  const cost = async () => { requests = 0; await records((await locateRun(f.root, id, true))!.service, id); return requests; };
  const alone = await cost();
  for (let i = 0; i < 4; i++) await archive(f.root, (await finishedRun(current, `其他 ${i}`)).id);
  assert.equal(await cost(), alone);
});

test("archiving and restoring the same Run at once never loses it", { timeout: 60_000 }, async t => {
  const f = await initializedContextFixture(t); await activateArchive(f.root);
  const current = (await openContextControl(f.root, true))!, { id } = await finishedRun(current), before = await records(current, id);
  let busy = 0;
  for (let round = 0; round < 6; round++) {
    const outcomes = await Promise.allSettled([archive(f.root, id), restore(f.root, id), archive(f.root, id)]);
    for (const outcome of outcomes) if (outcome.status === "rejected") { assert.equal(outcome.reason.code, "ARCHIVE_RUN_BUSY"); busy++; }
    const sides = [await locateRun(f.root, id, false), await locateRun(f.root, id, true)].filter(side => side !== undefined);
    assert.equal(sides.length, 1, "on exactly one side");
    assert.deepEqual(await records(sides[0].service, id), before);
  }
  assert.ok(busy > 0, "the operations did compete");
});

async function snapshotFixture(t: TestContext) {
  const f = await initializedContextFixture(t); await activateArchive(f.root);
  const service = (await openContextControl(f.root, true))!, source = await finishedRun(service);
  // The target is another Project: its own archive decides whether an earlier snapshot was archived.
  const other = await initializedContextFixture(t); await activateArchive(other.root);
  await writeFile(join(other.root, "project.json"), JSON.stringify({ format_version: 1, name: "target-project", created_at: "2026-10-05T00:00:00.000Z" }));
  await writeFile(join(f.home, "registry.json"), JSON.stringify({ format_version: 1, projects: { "test-project": { root: f.root }, "target-project": { root: other.root } }, workspaces: {} }));
  const request = { home: f.home, currentProject: "test-project", now: "2026-12-01T00:00:00.000Z", from: { project: "test-project" }, to: { project: "target-project" },
    sourceRunId: source.id, at: [{ artifactId: source.artifactId, stage: "submitted" }], mode: "full", requestId: "req-1" };
  return { root: f.root, target: other.root, source, request };
}

test("a snapshot archived in its own Project is reused, not created again", { timeout: 60_000 }, async t => {
  const s = await snapshotFixture(t), first = await createSnapshot(s.request);
  await (await openContextControl(s.target, true))!.abandon(first.runId, "已核对");
  await archive(s.target, first.runId);
  const again = await createSnapshot(s.request);
  assert.deepEqual([again.runId, again.reused, again.archived], [first.runId, true, true]);
  assert.equal(await locateRun(s.target, first.runId, false), undefined, "no second copy");
  await assert.rejects(createSnapshot({ ...s.request, mode: "direct" }), { code: "SNAPSHOT_REQUEST_CONFLICT" });
  // Unreachable: creating could duplicate the archived one, so nothing is written.
  const directory = join(s.target, "data/context_control_archive/runs");
  await rm(directory, { recursive: true }); await writeFile(directory, "");
  await assert.rejects(createSnapshot(s.request), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  assert.equal(await locateRun(s.target, first.runId, false), undefined);
});

test("an archived source is read only when named, and moving it keeps a retry the same request", { timeout: 60_000 }, async t => {
  const s = await snapshotFixture(t);
  await assert.rejects(createSnapshot({ ...s.request, archived: true }), { code: "SNAPSHOT_SOURCE_NOT_FOUND" });
  await (await openContextControl(s.root, true))!.archive(s.source.id);
  await assert.rejects(createSnapshot(s.request), { code: "SNAPSHOT_SOURCE_NOT_FOUND" });
  await assert.rejects(createSnapshot({ ...s.request, archived: true, from: { project: "test-project", storeSet: "context_control-local" } }), { code: "INVALID_ARGUMENT" });
  const inPlace = await createSnapshot({ ...s.request, archived: true });
  await archive(s.root, s.source.id);
  assert.equal((await createSnapshot({ ...s.request, archived: true })).runId, inPlace.runId);
  const moved = await createSnapshot({ ...s.request, archived: true, requestId: "req-2" });
  const run = (await locateRun(s.target, moved.runId, false))!.run;
  assert.equal(run.origin!.snapshot!.sourceStoreSet, "context_control_archive-local");
  assert.ok(!run.archived);
});
