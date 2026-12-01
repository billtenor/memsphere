import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryEntity } from "../src/memory/ast.js";
import { serializeMemoryYaml } from "../src/memory/serializer.js";
import { readFlowProcedureSource } from "../src/migration/flow-procedure-source.js";
import { convertFlowProcedure } from "../src/migration/flow-graph-conversion.js";
import { convertFlowProcedureToGraph, validateGraphOutput } from "../src/migration/procedure-flow-graph.js";

const source = (names = "[sample-flow]") => `!procedure
syntax: memsphere-20261027-stable
names: ${names}
defines: [A sample]
flow:
  - !action
    action: Draft it
    artifact: !artifact { name: draft, review: [qa] }
  - !if
    condition: !action { action: Good?, artifact: !artifact { name: good, type: boolean } }
    then:
      - !action { action: Publish, artifact: !artifact { name: published } }
`;

function generated() {
  const read = readFlowProcedureSource(source());
  assert.ok(read.status === "flow" && read.procedure);
  const conversion = convertFlowProcedure(read.procedure);
  assert.ok(conversion.procedure);
  return conversion;
}

test("a ready conversion's YAML bytes read back through the graph syntax into the same Procedure", () => {
  const result = convertFlowProcedureToGraph(source());
  assert.equal(result.status, "ready");
  if (result.status !== "ready") return;
  const conversion = generated();
  assert.deepEqual(validateGraphOutput(result.outputText, result.syntax, conversion.procedure!, conversion.origins), []);
  assert.match(result.outputText, /^!procedure\nsyntax: memsphere-20261027-stable\nmode: graph\n/);
});

test("a graph error in a field copied from the source is an input problem located at the source", () => {
  const result = convertFlowProcedureToGraph(source("[Not Kebab Case]"));
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.issues.map(issue => [issue.code, issue.path]), [["invalid_flow_input", "names.0"]]);
});

test("inside the producing-Action union, a source field is attributed to the source and a generated field to the converter", () => {
  const conversion = generated();
  const blankDescription = structuredClone(conversion.procedure!);
  (blankDescription.actions[0] as { description: string }).description = " ";
  const fromSource = validateGraphOutput(serializeMemoryYaml(blankDescription as unknown as MemoryEntity), conversion.syntax, blankDescription, conversion.origins);
  assert.deepEqual(fromSource.map(issue => [issue.code, issue.path]), [["invalid_flow_input", "flow[1].action"]]);

  const brokenPayload = structuredClone(conversion.procedure!);
  (brokenPayload.actions[0].artifact as { payload: unknown }).payload = {};
  const fromConverter = validateGraphOutput(serializeMemoryYaml(brokenPayload as unknown as MemoryEntity), conversion.syntax, brokenPayload, conversion.origins);
  assert.ok(fromConverter.length > 0);
  assert.ok(fromConverter.every(issue => issue.code === "conversion_defect"));
});

test("broken generated dependencies are converter defects and never reach publication", () => {
  const conversion = generated();
  const broken = structuredClone(conversion.procedure!);
  broken.actions[1].dependencies = [{ tag: "!dependency", from: "missing" }];
  const issues = validateGraphOutput(serializeMemoryYaml(broken as unknown as MemoryEntity), conversion.syntax, broken, conversion.origins);
  assert.ok(issues.length > 0 && issues.every(issue => issue.code === "conversion_defect"));
});

test("output that does not round-trip to the generated Procedure is a converter defect", () => {
  const conversion = generated();
  const other = structuredClone(conversion.procedure!);
  other.actions[0] = { ...other.actions[0], description: "Something else" } as typeof other.actions[0];
  const issues = validateGraphOutput(serializeMemoryYaml(other as unknown as MemoryEntity), conversion.syntax, conversion.procedure!, conversion.origins);
  assert.deepEqual(issues.map(issue => issue.code), ["conversion_defect"]);
});

test("a graph Procedure is skipped with a single already_graph notice", () => {
  const result = convertFlowProcedureToGraph(`!procedure
syntax: memsphere-20261027-stable
mode: graph
names: [g]
defines: [G]
actions: []
`);
  assert.equal(result.status, "skipped");
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.notices.map(notice => [notice.code, notice.paths]), [["already_graph", ["$"]]]);
  assert.match(result.notices[0].message, /already a graph Procedure/);
});

test("a blocked conversion says that graph validation has not run yet", () => {
  const result = convertFlowProcedureToGraph(source().replace("defines: [A sample]\n", ""));
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.issues.map(issue => issue.code), ["empty_defines"]);
  assert.ok(result.notices.some(notice => notice.code === "graph_validation_skipped"));
  assert.ok(!result.notices.some(notice => notice.code === "structural_conversion_only"));
});

test("an invalid description does not hide the Action's rule and contract problems", () => {
  const result = convertFlowProcedureToGraph(`!procedure
syntax: memsphere-20261027-stable
names: [sample-flow]
defines: [A sample]
flow:
  - !action
    action: ""
    asserts: [42]
    suggests: []
    artifact: !artifact { name: rows, type: array, format: json }
`);
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.issues.map(issue => `${issue.code} ${issue.path}`), [
    "invalid_flow_input flow[1].action",
    "invalid_flow_input flow[1].asserts[1]",
    "invalid_flow_input flow[1].suggests",
    "contract_unmappable flow[1].artifact"
  ]);
});

test("an invalid Artifact name or loop condition does not hide independent contract problems", () => {
  const codes = (flow: string) => {
    const result = convertFlowProcedureToGraph(`!procedure
syntax: memsphere-20261027-stable
names: [sample-flow]
defines: [A sample]
flow:
${flow}`);
    return result.issues.map(issue => `${issue.code} ${issue.path}`);
  };
  assert.deepEqual(codes("  - !action { action: A, artifact: !artifact { name: null, type: array, format: json } }\n"),
    ["invalid_flow_input flow[1].artifact.name", "contract_unmappable flow[1].artifact"]);
  assert.deepEqual(codes("  - !while\n    condition: not-an-action\n    do:\n      - !action { action: A, artifact: !artifact { name: rows, type: array, format: json } }\n"),
    ["invalid_flow_input flow[1].condition", "contract_unmappable flow[1].do[1].artifact"]);
});
