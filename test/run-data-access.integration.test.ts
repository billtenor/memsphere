import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentActivityRecorder, agentActivityIds, readAgentActivitySnapshot } from "../src/acp/activity.js";
import { prepareRunData, readRunContent, runDataModels, runDataStoreIds, runDataStore, saveRunContent } from "../src/project/run-data.js";
import { opaqueRunData } from "./helpers/run-data.js";

test("Project host caches eight isolated model/area Stores and preserves raw filesystem bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-run-host-"));
  try {
    const first = { runsRoot: join(root, "a", "runs"), archiveRoot: join(root, "a", "archives") };
    const second = { runsRoot: join(root, "b", "runs"), archiveRoot: join(root, "b", "archives") };
    const manager = prepareRunData(first);
    assert.equal(prepareRunData(first), manager);
    assert.notEqual(prepareRunData(second), manager);
    const stores = await Promise.all(Object.values(runDataStoreIds).flatMap((storeId) => ["current", "archive"].map((area) => manager.getStore({}, `${storeId}/${area}`))));
    assert.equal(new Set(stores).size, 8);
    assert.equal(await runDataStore(first.runsRoot, "artifact"), stores[0]);
    assert.equal(await runDataStore(join(first.archiveRoot, "runs"), "artifact"), stores[1]);
    const id = "run-access/agent-activity/review/round/assignment/attempt.acp.jsonl";
    await saveRunContent(first.runsRoot, "activityLog", id, "application/x-ndjson", Buffer.from("{\"raw\":true}\n"));
    assert.equal((await readFile(join(first.runsRoot, id))).toString(), "{\"raw\":true}\n");
    assert.equal((await readRunContent(first.runsRoot, "activityLog", id))?.toString(), "{\"raw\":true}\n");
    assert.equal(await readRunContent(second.runsRoot, "activityLog", id), undefined);
    assert.equal(await readRunContent(join(first.archiveRoot, "runs"), "activityLog", id), undefined);
    assert.equal((await manager.getRuntime({}, runDataModels.artifact)).descriptor.id, runDataModels.artifact);
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const persisted of ["zero", "complete", "partial", "malformed"] as const) test(`Activity failure rebuilds only saved records (${persisted}) without replaying failed batches`, async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-run-log-failure-"));
  try {
    const data = opaqueRunData();
    prepareRunData({ runsRoot: root, archiveRoot: join(root, "archive"), manager: data.manager });
    const location = { runsRoot: root, runId: "run-access", reviewId: "review", roundId: "round", assignmentId: "assignment", attemptId: "attempt" };
    const ids = agentActivityIds(location);
    const errors: unknown[] = [];
    const recorder = new AgentActivityRecorder({ ...location, workspaceRoot: root, onError: (error) => errors.push(error) });
    recorder.recordLifecycle("running", "saved first");
    await recorder.flush();
    let failed = false;
    data.setHook((operation, store, id) => {
      if (failed || operation !== "append") return;
      failed = true;
      const record = data.records.get(data.key(store, id))!;
      const saved = `${JSON.stringify({ version: 1, recordedAt: "2026-01-01", lifecycle: { status: "running", title: "persisted subset" } })}\n`;
      if (persisted === "complete") record.bytes = Buffer.concat([record.bytes, Buffer.from(saved)]);
      if (persisted === "partial") record.bytes = Buffer.concat([record.bytes, Buffer.from("{\"version\":")]);
      if (persisted === "malformed") record.bytes = Buffer.concat([record.bytes, Buffer.from("not JSON\n")]);
      throw new Error("partial transport failure");
    });
    recorder.recordLifecycle("running", "must not become a ghost");
    await recorder.flush();
    data.setHook(undefined);
    // A flush with no new raw events must publish only what the actual source contains.
    await recorder.close();
    assert.equal(errors.length, 1);
    const raw = await readRunContent(root, "activityLog", ids.log);
    assert(!raw?.toString().includes("must not become a ghost"));
    if (persisted === "malformed") await assert.rejects(readAgentActivitySnapshot(location), /invalid Agent Activity JSONL/);
    else {
      const snapshot = await readAgentActivitySnapshot(location);
      assert(!snapshot.events.some((event) => event.title === "must not become a ghost"));
      assert.equal(snapshot.events.some((event) => event.title === "persisted subset"), persisted === "complete");
      assert.equal(snapshot.events[0]?.title, "saved first");
    }
    assert.equal(data.calls.filter((call) => call.startsWith("append:")).length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
