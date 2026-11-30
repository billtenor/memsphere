import { test } from "node:test";
import assert from "node:assert/strict";
import { applyPurposeBackfill, parseRunClassification, runPurposeView } from "../src/context_control/purpose.js";
import { filterRuns, parseRunListFilter, runListFilterScope, type RunListRow } from "../src/context_control/run-query.js";
import type { Run } from "../src/context_control/types.js";

const run = (patch: Partial<Run> = {}): Run => ({ id: "run-1", name: "Example", status: "running", createdAt: "2026-11-30T00:00:00.000Z", language: "zh-CN", ...patch });

test("Run creation accepts supported purposes, omits uncategorized and rejects unknown values", () => {
  assert.deepEqual(parseRunClassification({}), {});
  assert.deepEqual(parseRunClassification({ purpose: "eval-judging" }), { purpose: "eval-judging" });
  assert.throws(() => parseRunClassification({ purpose: "eval" }), /Unsupported Run purpose/);
  assert.throws(() => parseRunClassification({ purpose: "" }), /Unsupported Run purpose/);
});

test("Run tags must be distinct, trimmed, bounded strings", () => {
  assert.deepEqual(parseRunClassification({ tags: ["mr-4", "batch-1"] }).tags, ["mr-4", "batch-1"]);
  assert.deepEqual(parseRunClassification({ tags: [] }), {});
  for (const tags of [["a", "a"], [" a"], [""], ["x".repeat(65)], Array.from({ length: 17 }, (_, i) => `t${i}`)])
    assert.throws(() => parseRunClassification({ tags }), /tags/, JSON.stringify(tags));
});

test("Run origin keeps only nonblank caller relations", () => {
  assert.deepEqual(parseRunClassification({ origin: { batchId: "b1", taskId: undefined } }).origin, { batchId: "b1" });
  assert.throws(() => parseRunClassification({ origin: { parentRunId: " " } }), /origin parentRunId/);
});

test("stored purposes outside the supported set read as uncategorized", () => {
  assert.equal(runPurposeView(run()), "uncategorized");
  assert.equal(runPurposeView(run({ purpose: "eval-replay" })), "eval-replay");
  assert.equal(runPurposeView(run({ purpose: "legacy-experiment" })), "uncategorized");
});

test("purpose backfill writes the value and one audit entry together", () => {
  const next = applyPurposeBackfill(run({ purpose: "business" }), { purpose: "eval-replay", reason: "replay of MR4", at: "2026-11-30T01:00:00.000Z", entry: "cli", auth: "local", operator: "dev", note: "batch fix" })!;
  assert.equal(next.purpose, "eval-replay");
  assert.deepEqual(next.purposeAudit, [{ at: "2026-11-30T01:00:00.000Z", entry: "cli", auth: "local", operator: "dev", note: "batch fix", from: "business", to: "eval-replay", reason: "replay of MR4" }]);
});

test("purpose backfill from uncategorized omits the previous value", () => {
  const next = applyPurposeBackfill(run(), { purpose: "business", reason: "r", at: "t", entry: "view", auth: "loopback", operator: "view-local" })!;
  assert.deepEqual(next.purposeAudit?.[0], { at: "t", entry: "view", auth: "loopback", operator: "view-local", to: "business", reason: "r" });
});

test("purpose backfill to the same value writes nothing", () => {
  assert.equal(applyPurposeBackfill(run({ purpose: "business" }), { purpose: "business", reason: "r", at: "t", entry: "cli", auth: "local", operator: "dev" }), undefined);
});

test("purpose backfill rejects unknown purposes, blank reasons and blank notes without changing the Run", () => {
  const original = run({ purpose: "business" });
  const base = { reason: "r", at: "t", entry: "cli" as const, auth: "local" as const, operator: "dev" };
  assert.throws(() => applyPurposeBackfill(original, { ...base, purpose: "eval" }), /Unsupported Run purpose/);
  assert.throws(() => applyPurposeBackfill(original, { ...base, purpose: "eval-replay", reason: " " }), /reason/);
  assert.throws(() => applyPurposeBackfill(original, { ...base, purpose: "eval-replay", note: "" }), /note/);
  assert.deepEqual(original, run({ purpose: "business" }));
});

const sample: RunListRow[] = [
  { id: "run-business", name: "Business", status: "done", createdAt: "1", purpose: "business" },
  { id: "run-authoring", name: "Authoring", status: "done", createdAt: "2", purpose: "eval-authoring", tags: ["mr-4"] },
  { id: "run-replay-a", name: "Replay A", status: "running", createdAt: "3", purpose: "eval-replay", tags: ["mr-4"] },
  { id: "run-replay-b", name: "Replay B", status: "done", createdAt: "4", purpose: "eval-replay", archived: true },
  { id: "run-old", name: "Old", status: "done", createdAt: "5" }
];

test("purpose groups count business, evaluation, uncategorized and all Runs", () => {
  const count = (purpose: string) => filterRuns(sample, parseRunListFilter({ purpose })).length;
  assert.deepEqual(["business", "eval", "uncategorized", "all"].map(count), [1, 3, 1, 5]);
  assert.equal(count("eval-replay"), 2);
});

test("purpose combines with archive, status, tag and search filters", () => {
  assert.deepEqual(filterRuns(sample, parseRunListFilter({ purpose: "eval", archived: true })).map(r => r.id), ["run-replay-b"]);
  assert.deepEqual(filterRuns(sample, parseRunListFilter({ purpose: "eval", status: "running" })).map(r => r.id), ["run-replay-a"]);
  assert.deepEqual(filterRuns(sample, parseRunListFilter({ tags: ["mr-4"], search: "replay" })).map(r => r.id), ["run-replay-a"]);
  assert.deepEqual(filterRuns(sample, parseRunListFilter({})).map(r => r.id), sample.map(r => r.id));
});

test("list filters reject unknown purposes and statuses", () => {
  assert.throws(() => parseRunListFilter({ purpose: "evaluation" }), /purpose filter/);
  assert.throws(() => parseRunListFilter({ status: "paused" }), /status filter/);
});

test("cursor scope changes whenever a filter changes", () => {
  const scope = (input: Parameters<typeof parseRunListFilter>[0]) => JSON.stringify(runListFilterScope(parseRunListFilter(input)));
  assert.equal(scope({ tags: ["b", "a"] }), scope({ tags: ["a", "b"] }));
  assert.notEqual(scope({ purpose: "eval" }), scope({ purpose: "business" }));
  assert.notEqual(scope({}), scope({ archived: true }));
});
