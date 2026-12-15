import assert from "node:assert/strict";



import { test } from "node:test";

import { ArtifactValidatorRegistry, type ArtifactValidationContext } from "../src/artifact-validation.js";

const context: ArtifactValidationContext = {
  runId: "run-test",
  stepId: "flow[1]",
  artifactPath: "flow[1].artifact",
  attemptId: "attempt-1"
};

test("Registry resolves stage and target without validator traversal", () => {
  const registry = new ArtifactValidatorRegistry();
  const validator = { validate: () => ({ status: "passed" as const, correctable: false, issues: [] }) };
  registry.register({ id: "test.type.string", version: "1", stage: "type", target: "string", validator });
  assert.equal(registry.resolve("type", "string")[0]?.validator, validator);
  assert.deepEqual(registry.resolve("type", "boolean"), []);
  assert.throws(() => registry.register({ id: "test.type.string", version: "1", stage: "type", target: "boolean", validator }), /Duplicate/);
});
