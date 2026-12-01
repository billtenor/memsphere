import assert from "node:assert/strict";
import test from "node:test";
import { blockedReceipt } from "../src/commands/migrate-procedure-flow-graph.js";

test("a blocked receipt lists every issue and offers a rerun only when fixing the input can help", () => {
  const issues = [{ code: "invalid_flow_input" as const, path: "names.0", detail: "bad name" }];
  const fixable = blockedReceipt({ issues, notices: [] }, "flow.yaml", "graph.yaml");
  assert.deepEqual(fixable.nextAction?.args, ["migrate", "procedure-flow-graph", "flow.yaml", "--out", "graph.yaml"]);
  const defect = blockedReceipt({ issues: [...issues, { code: "conversion_defect", path: "actions.0.dependencies", detail: "generated" }], notices: [] }, "flow.yaml", "graph.yaml");
  assert.equal(defect.nextAction, undefined);
  assert.equal(defect.issueCount, 2);
  assert.deepEqual(defect.issues.map(issue => issue.code), ["invalid_flow_input", "conversion_defect"]);
});

test("dash-prefixed paths are offered back in option-safe form", () => {
  const receipt = blockedReceipt({ issues: [{ code: "empty_defines", path: "defines" }], notices: [] }, "-flow.yaml", "-out.yaml");
  assert.deepEqual(receipt.nextAction?.args, ["migrate", "procedure-flow-graph", "./-flow.yaml", "--out", "./-out.yaml"]);
});
