import assert from "node:assert/strict";
import test from "node:test";
import { readFlowProcedureSource, type FlowSourceReadResult } from "../src/migration/flow-procedure-source.js";

const header = `!procedure
syntax: memsphere-20261027-stable
names: [sample-flow]
defines: [A sample]
`;

function read(body: string, prefix = header): FlowSourceReadResult {
  return readFlowProcedureSource(prefix + body);
}

function issues(result: FlowSourceReadResult) {
  assert.equal(result.status, "flow");
  return result.issues.map(issue => `${issue.code} ${issue.path}`);
}

test("a graph Procedure, including its !dependency tags, is recognised before any flow check and reported as skipped", () => {
  const result = readFlowProcedureSource(`!procedure
syntax: memsphere-20261027-stable
mode: graph
names: [g]
defines: [G]
actions:
  - !action
    id: a
    description: A
    dependencies:
      - !dependency
        from: START
    artifact: { name: A, model: { definedBy: raw.json, definition: "{}" }, payload: { contentType: text/plain } }
`);
  assert.deepEqual(result, { status: "graph" });
});

test("an Artifact that only names itself gets the flow defaults string and plain", () => {
  const result = read(`flow:
  - !action
    action: Write it
    artifact: !artifact
      name: Note
`);
  assert.equal(result.status, "flow");
  assert.deepEqual(result.issues, []);
  const step = result.procedure!.steps[0];
  assert.equal(step.kind, "action");
  if (step.kind === "action") assert.deepEqual({ type: step.artifact.type, format: step.artifact.format }, { type: "string", format: { name: "plain" } });
});

test("format accepts the string form and the mapping form with a markdown layout", () => {
  const result = read(`flow:
  - !action
    action: A
    artifact: !artifact { name: A, type: string, format: markdown }
  - !action
    action: B
    artifact: !artifact
      name: B
      type: object
      format: { name: markdown, layout: outline }
      schema: report-schema
`);
  assert.equal(result.status, "flow");
  assert.deepEqual(result.issues, []);
  const [a, b] = result.procedure!.steps;
  if (a.kind === "action") assert.deepEqual(a.artifact.format, { name: "markdown" });
  if (b.kind === "action") {
    assert.deepEqual(b.artifact.format, { name: "markdown", layout: "outline" });
    assert.deepEqual(b.artifact.schema, { kind: "named", path: "flow[2].artifact.schema", reference: "schemas/report-schema" });
  }
});

test("the root must be a single !procedure document", () => {
  assert.deepEqual(issues(readFlowProcedureSource("names: [x]\n")), ["invalid_flow_input $"]);
  assert.deepEqual(issues(readFlowProcedureSource("!concept\nnames: [x]\n")), ["invalid_flow_input line 1, column 1"]);
  assert.deepEqual(issues(readFlowProcedureSource(`${header}flow: []\n---\n${header}`)), ["invalid_flow_input $"]);
});

test("an unknown mode and a malformed syntax are input errors", () => {
  assert.deepEqual(issues(read("flow: []\n", header.replace("names", "mode: tree\nnames"))), ["invalid_flow_input mode"]);
  const malformed = read(`flow:
  - !action { action: A, artifact: !artifact { name: A } }
`, header.replace("memsphere-20261027-stable", "v2"));
  assert.deepEqual(issues(malformed), ["invalid_flow_input syntax"]);
});

test("a Procedure without syntax is a legacy input that needs the old migrations first", () => {
  const result = read(`flow:
  - !action { action: A, artifact: !artifact { name: A } }
`, header.replace("syntax: memsphere-20261027-stable\n", ""));
  assert.deepEqual(issues(result), ["legacy_syntax syntax"]);
});

test("YAML syntax errors and duplicate keys are input errors located by line and column", () => {
  const broken = readFlowProcedureSource(`${header}flow:\n  - !action\n    action: [unclosed\n`);
  assert.equal(broken.status, "flow");
  assert.ok(broken.status === "flow" && broken.issues.every(issue => issue.code === "invalid_flow_input" && /^line \d+, column \d+$/.test(issue.path)));
  const duplicate = readFlowProcedureSource(`${header}defines: [again]\nflow: []\n`);
  assert.ok(duplicate.status === "flow" && duplicate.issues.some(issue => issue.code === "invalid_flow_input" && /^line/.test(issue.path)));
});

test("aliases and merge keys are rejected, while an unreferenced anchor is ignored", () => {
  const anchored = read(`flow:
  - !action
    action: &label Write it
    artifact: !artifact { name: Note }
`);
  assert.equal(anchored.status, "flow");
  assert.deepEqual(anchored.issues, []);
  if (anchored.procedure!.steps[0].kind === "action") assert.equal(anchored.procedure!.steps[0].description, "Write it");

  const aliased = read(`flow:
  - !action
    action: &label Write it
    artifact: !artifact { name: *label }
`);
  assert.ok(issues(aliased).some(issue => issue.startsWith("invalid_flow_input line")));
  const merged = read(`flow:
  - !action
    <<: { action: Merged }
    artifact: !artifact { name: Note }
`);
  assert.ok(issues(merged).some(issue => issue.startsWith("invalid_flow_input line")));
});

test("unknown fields are reported instead of being silently dropped", () => {
  const result = read(`flow:
  - !action
    action: A
    timeout: 5
    artifact: !artifact { name: A, legacy: true }
`);
  assert.deepEqual(issues(result), ["invalid_flow_input flow[1].timeout", "invalid_flow_input flow[1].artifact.legacy"]);
});

test("an else under a non-root elseif is rejected", () => {
  const result = read(`flow:
  - !if
    condition: !action { action: C1, artifact: !artifact { name: c1, type: boolean } }
    then:
      - !action { action: A, artifact: !artifact { name: a } }
    elseif: !if
      condition: !action { action: C2, artifact: !artifact { name: c2, type: boolean } }
      then:
        - !action { action: B, artifact: !artifact { name: b } }
      else:
        - !action { action: D, artifact: !artifact { name: d } }
`);
  assert.deepEqual(issues(result), ["invalid_flow_input flow[1].elseif.else"]);
});

test("a condition must produce a boolean that does not write business data", () => {
  const result = read(`flow:
  - !while
    condition: !action { action: More?, artifact: !artifact { name: more, type: boolean, store: flags } }
    do:
      - !action { action: A, artifact: !artifact { name: a } }
  - !if
    condition: !action { action: Ok?, artifact: !artifact { name: ok } }
    then:
      - !action { action: B, artifact: !artifact { name: b } }
`);
  assert.deepEqual(issues(result), ["invalid_flow_input flow[1].condition.artifact.store", "invalid_flow_input flow[2].condition.artifact.type"]);
});

test("empty flow, missing or empty defines and !call are blocking issues, all collected together", () => {
  const empty = read("flow: []\n", header.replace("defines: [A sample]\n", "defines: []\n"));
  assert.deepEqual(issues(empty), ["empty_defines defines", "empty_flow flow"]);
  const missing = read(`flow:
  - !action { action: A, artifact: !artifact { name: a } }
  - !call { target: other-procedure }
`, header.replace("defines: [A sample]\n", ""));
  assert.deepEqual(issues(missing), ["empty_defines defines", "call_unsupported flow[2]"]);
});

test("rules keep plain text and !ref entries in order", () => {
  const result = read(`asserts:
  - Stay in scope.
  - !ref { target: statements/house-rules }
flow:
  - !action { action: A, artifact: !artifact { name: a } }
`);
  assert.equal(result.status, "flow");
  assert.deepEqual(result.procedure!.asserts, ["Stay in scope.", { tag: "!ref", target: "statements/house-rules" }]);
});

test("explicit but invalid values are reported instead of being treated as omitted", () => {
  for (const mode of ["null", "false", '""']) {
    assert.deepEqual(issues(read("flow: []\n", header.replace("names", `mode: ${mode}\nnames`))), ["invalid_flow_input mode"], `mode: ${mode}`);
  }
  for (const actor of ["null", "7", '"  "']) {
    assert.deepEqual(issues(read(`flow:\n  - !action { action: A, actor: ${actor}, artifact: !artifact { name: a } }\n`)), ["invalid_flow_input flow[1].actor"], `actor: ${actor}`);
  }
  assert.deepEqual(issues(read(`flow:\n  - !action { action: A, artifact: !artifact { name: a, store: rows, model: 42 } }\n`)), ["invalid_flow_input flow[1].artifact.model"]);
});

test("independent Artifact problems are all reported in one pass", () => {
  const result = read(`flow:
  - !action
    action: A
    artifact: !artifact { name: "", type: impossible, format: impossible, final: "yes" }
`);
  assert.deepEqual(issues(result), [
    "invalid_flow_input flow[1].artifact.name",
    "invalid_flow_input flow[1].artifact.type",
    "invalid_flow_input flow[1].artifact.format",
    "invalid_flow_input flow[1].artifact.final"
  ]);
});
