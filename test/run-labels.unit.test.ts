import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTagChange, parseRunClassification } from "../src/context_control/labels.js";
import { filterRuns, parseRunListFilter, runListFilterScope, type RunListRow } from "../src/context_control/run-query.js";
import type { Run } from "../src/context_control/types.js";

const run = (patch: Partial<Run> = {}): Run => ({ id: "run-1", name: "Example", status: "running", createdAt: "2026-11-30T00:00:00.000Z", language: "zh-CN", ...patch });

test("Run tags must be distinct, trimmed, bounded strings; none is fine", () => {
  assert.deepEqual(parseRunClassification({}), {});
  assert.deepEqual(parseRunClassification({ tags: ["mr-4", "batch-1"] }).tags, ["mr-4", "batch-1"]);
  assert.deepEqual(parseRunClassification({ tags: [] }), {});
  for (const tags of [["a", "a"], [" a"], [""], ["x".repeat(65)], Array.from({ length: 17 }, (_, i) => `t${i}`)])
    assert.throws(() => parseRunClassification({ tags }), /tags/, JSON.stringify(tags));
});

test("Run origin keeps only nonblank caller relations", () => {
  assert.deepEqual(parseRunClassification({ origin: { batchId: "b1", taskId: undefined } }).origin, { batchId: "b1" });
  assert.throws(() => parseRunClassification({ origin: { parentRunId: " " } }), /origin parentRunId/);
});

test("tags can be added and removed after creation; an unchanged set writes nothing", () => {
  assert.deepEqual(applyTagChange(run(), { add: ["eval", "mr-4"] })?.tags, ["eval", "mr-4"]);
  assert.deepEqual(applyTagChange(run({ tags: ["eval", "mr-4"] }), { add: ["mr-4", "batch-1"] })?.tags, ["eval", "mr-4", "batch-1"]);
  assert.deepEqual(applyTagChange(run({ tags: ["eval", "mr-4"] }), { remove: ["eval"] })?.tags, ["mr-4"]);
  assert.equal(applyTagChange(run({ tags: ["eval"] }), { remove: ["eval"] })?.tags, undefined, "removing the last tag removes the field");
  assert.equal(applyTagChange(run({ tags: ["eval"] }), { add: ["eval"] }), undefined);
  assert.equal(applyTagChange(run(), { remove: ["missing"] }), undefined);
});

test("tag changes reject empty requests, invalid tags and more than the limit", () => {
  assert.throws(() => applyTagChange(run(), {}), /at least one tag/);
  assert.throws(() => applyTagChange(run(), { add: [" bad"] }), /tags/);
  const full = run({ tags: Array.from({ length: 16 }, (_, i) => `t${i}`) });
  assert.throws(() => applyTagChange(full, { add: ["one-more"] }), /at most 16/);
});

const sample: RunListRow[] = [
  { id: "run-business", name: "Business", status: "done", createdAt: "1", tags: ["business"] },
  { id: "run-authoring", name: "Authoring", status: "done", createdAt: "2", tags: ["eval", "mr-4"] },
  { id: "run-replay-a", name: "Replay A", status: "running", createdAt: "3", tags: ["eval", "mr-4"] },
  { id: "run-replay-b", name: "Replay B", status: "done", createdAt: "4", tags: ["eval"], archived: true },
  { id: "run-old", name: "Old", status: "done", createdAt: "5" }
];

test("tag filters combine with archive, status and search filters; no filter keeps every Run", () => {
  const ids = (input: Parameters<typeof parseRunListFilter>[0]) => filterRuns(sample, parseRunListFilter(input)).map(r => r.id);
  assert.deepEqual(ids({ tags: ["eval"] }), ["run-authoring", "run-replay-a", "run-replay-b"]);
  assert.deepEqual(ids({ tags: ["eval", "mr-4"] }), ["run-authoring", "run-replay-a"], "every given tag must match");
  assert.deepEqual(ids({ tags: ["eval"], archived: true }), ["run-replay-b"]);
  assert.deepEqual(ids({ tags: ["eval"], status: "running" }), ["run-replay-a"]);
  assert.deepEqual(ids({ tags: ["mr-4"], search: "replay" }), ["run-replay-a"]);
  assert.deepEqual(ids({}), sample.map(r => r.id));
  assert.throws(() => parseRunListFilter({ status: "paused" }), /status filter/);
});

test("cursor scope changes whenever a filter changes", () => {
  const scope = (input: Parameters<typeof parseRunListFilter>[0]) => JSON.stringify(runListFilterScope(parseRunListFilter(input)));
  assert.equal(scope({ tags: ["b", "a"] }), scope({ tags: ["a", "b"] }));
  assert.notEqual(scope({ tags: ["eval"] }), scope({ tags: ["business"] }));
  assert.notEqual(scope({}), scope({ archived: true }));
});
