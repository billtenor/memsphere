import assert from "node:assert/strict";
import test from "node:test";
import { parseCuts } from "../src/snapshot/select.js";

const code = (expected: string) => (e: { code?: string }) => e.code === expected;

test("the cut list is a non-empty list of {artifactId, stage} without repeats or other fields", () => {
  assert.deepEqual(parseCuts([{ artifactId: "artifact-1", stage: "reviewed" }]), [{ artifactId: "artifact-1", stage: "reviewed" }]);
  for (const bad of [[], {}, "x", [{ artifactId: "a" }], [{ artifactId: "a", stage: "accepted" }], [{ artifactId: "a", stage: "reviewed", extra: 1 }],
    [{ artifactId: "a", stage: "reviewed" }, { artifactId: "a", stage: "submitted" }]])
    assert.throws(() => parseCuts(bad), code("SNAPSHOT_CUT_INVALID"), JSON.stringify(bad));
});
