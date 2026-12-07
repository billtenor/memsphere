import assert from "node:assert/strict";
import test from "node:test";
import { readFlowProcedureSource } from "../src/migration/flow-procedure-source.js";
import { convertFlowProcedure, type FlowGraphConversion } from "../src/migration/flow-graph-conversion.js";
import { JsonSchemaModelRuntimeFactory } from "../src/data/extensions/json-schema/index.js";
import { schemaRuntime } from "../src/context_control/schema-contract.js";
import { convertFlowProcedureToGraph } from "../src/migration/procedure-flow-graph.js";

const header = `!procedure
syntax: memsphere-20261027-stable
names: [sample-flow]
defines: [A sample]
flow:
`;

function convert(flow: string): FlowGraphConversion {
  const read = readFlowProcedureSource(header + flow);
  assert.equal(read.status, "flow");
  assert.deepEqual(read.status === "flow" ? read.issues : [], []);
  return convertFlowProcedure(read.status === "flow" ? read.procedure! : (undefined as never));
}

/** "<id> <= from[when]" lines, the shape every control-flow expectation is written in. */
function wiring(result: FlowGraphConversion): string[] {
  assert.deepEqual(result.issues, []);
  return result.procedure!.actions.map(action => `${action.id} <= ${action.dependencies.map(dep =>
    `${dep.from}${dep.when ? `[${dep.when.replace("artifacts.", "").replace(" = ", "=")}]` : ""}`).join(", ")}`);
}

const act = (name: string) => `!action { action: ${name}, artifact: !artifact { name: ${name} } }`;
const cond = (name: string) => `!action { action: ${name}, artifact: !artifact { name: ${name}, type: boolean } }`;

test("a sequence chains each Action to the previous one, starting from START", () => {
  assert.deepEqual(wiring(convert(`  - ${act("a")}\n  - ${act("b")}\n`)), ["step_1 <= START", "step_2 <= step_1"]);
});

test("an if/elseif/else chain lets the first true condition win and joins every branch exit", () => {
  const result = convert(`  - !if
    condition: ${cond("c1")}
    then: [${act("t1")}]
    elseif: !if
      condition: ${cond("c2")}
      then: [${act("t2")}]
    else: [${act("e1")}]
  - ${act("after")}
`);
  assert.deepEqual(wiring(result), [
    "step_1 <= START",
    "step_1_then_1 <= step_1[step_1=true]",
    "step_1_elseif_1 <= step_1[step_1=false]",
    "step_1_elseif_1_then_1 <= step_1_elseif_1[step_1_elseif_1=true]",
    "step_1_else_1 <= step_1_elseif_1[step_1_elseif_1=false]",
    "step_2 <= step_1_then_1, step_1_elseif_1_then_1, step_1_else_1"
  ]);
});

for (const otherwise of ["", "    else: []\n"]) test(`an if ${otherwise ? "with an empty else" : "without else"} continues from the false edge exactly once`, () => {
  const result = convert(`  - !if\n    condition: ${cond("c")}\n    then: [${act("t")}]\n${otherwise}  - ${act("after")}\n`);
  assert.deepEqual(wiring(result), ["step_1 <= START", "step_1_then_1 <= step_1[step_1=true]", "step_2 <= step_1_then_1, step_1[step_1=false]"]);
});

test("a while loops back from its body to the condition and exits on false; nesting composes", () => {
  const result = convert(`  - !while
    condition: ${cond("outer")}
    do:
      - ${act("work")}
      - !while
        condition: ${cond("inner")}
        do:
          - !if
            condition: ${cond("check")}
            then: [${act("fix")}]
  - ${act("done")}
`);
  assert.deepEqual(wiring(result), [
    "step_1 <= START, step_1_do_2[step_1_do_2=false]",
    "step_1_do_1 <= step_1[step_1=true]",
    "step_1_do_2 <= step_1_do_1, step_1_do_2_do_1_then_1, step_1_do_2_do_1[step_1_do_2_do_1=false]",
    "step_1_do_2_do_1 <= step_1_do_2[step_1_do_2=true]",
    "step_1_do_2_do_1_then_1 <= step_1_do_2_do_1[step_1_do_2_do_1=true]",
    "step_2 <= step_1[step_1=false]"
  ]);
});

test("the same input always converts to the same Procedure", () => {
  const flow = `  - !while\n    condition: ${cond("more")}\n    do: [${act("work")}]\n`;
  assert.deepEqual(convert(flow), convert(flow));
});

function contract(artifact: string) {
  const result = convert(`  - !action\n    action: Produce\n    artifact: !artifact ${artifact}\n`);
  if (result.issues.length) return { issues: result.issues.map(issue => `${issue.code} ${issue.path}`) };
  const spec = result.procedure!.actions[0].artifact!;
  return { model: spec.model, contentType: spec.payload.contentType, store: spec.store, syntax: result.syntax };
}

test("contracts without schema map to graph draft-07 models with the native content type", () => {
  const draft = (type: string) => ({ definedBy: "json-schema/draft-07.json", definition: JSON.stringify({ type }) });
  assert.deepEqual(contract("{ name: a }"), { model: draft("string"), contentType: "text/plain", store: undefined, syntax: "memsphere-20261027-stable" });
  assert.deepEqual(contract("{ name: a, format: markdown }").contentType, "text/markdown");
  assert.deepEqual(contract("{ name: a, type: number }"), { model: draft("number"), contentType: "application/json", store: undefined, syntax: "memsphere-20261027-stable" });
  assert.deepEqual(contract("{ name: a, type: object, format: json }").contentType, "application/json");
  assert.deepEqual(contract("{ name: a, type: object, format: yaml }").contentType, "application/yaml");
});

test("an array without an element type is blocked, with or without a Store", () => {
  assert.deepEqual(contract("{ name: a, type: array, format: json }"), { issues: ["contract_unmappable flow[1].artifact"] });
  assert.deepEqual(contract("{ name: a, type: array, format: json, store: rows }"), { issues: ["contract_unmappable flow[1].artifact"] });
});

test("Store bindings become upsert bindings under the Store syntax; string plain text stays text/plain", () => {
  const upsert = { store_id: "rows", operation: "upsert" };
  assert.deepEqual(contract("{ name: a, store: rows }"), {
    model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, contentType: "text/plain", store: upsert, syntax: "memsphere-20261118-stable"
  });
  assert.equal(contract("{ name: a, type: number, store: rows }").contentType, "application/json");
  assert.equal(contract("{ name: a, type: boolean, store: rows }").contentType, "application/json");
  assert.equal(contract("{ name: a, type: object, format: yaml, store: rows, model: sales/order.json }").contentType, "application/yaml");
});

test("named Schema references keep the source format as their content type", () => {
  assert.deepEqual(contract("{ name: a, type: object, format: yaml, schema: report }"), {
    model: { definedBy: "memsphere/schema.json", ref: "schemas/report" }, contentType: "application/yaml", store: undefined, syntax: "memsphere-20261027-stable"
  });
  assert.deepEqual(contract("{ name: a, type: object, format: json, schema: !ref { target: schemas/report } }").model, { definedBy: "memsphere/schema.json", ref: "schemas/report" });
});

test("an inline Schema becomes a memsphere/schema.json definition and must agree with the declared root type", () => {
  const ok = contract(`
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        fields:
          - !schema { name: summary }`);
  assert.equal(ok.contentType, "text/markdown");
  assert.equal((ok.model as { definedBy: string }).definedBy, "memsphere/schema.json");
  assert.match((ok.model as { definition: string }).definition, /^!schema\nsyntax: memsphere-20261027-stable\n/);

  assert.deepEqual(contract(`
      name: report
      type: array
      format: json
      schema: !schema
        fields:
          - !schema { name: summary }`), { issues: ["contract_unmappable flow[1].artifact.schema"] });
});

test("a markdown layout moves onto the Schema root, where graph keeps it", () => {
  const moved = contract(`
      name: report
      type: array
      format: { name: markdown, layout: table }
      schema: !schema
        type: array
        item: !schema { type: object, fields: [name, score] }`);
  assert.equal(moved.contentType, "text/markdown");
  const definition = (moved.model as { definition: string }).definition;
  assert.match(definition, /^!schema\nsyntax: memsphere-20261027-stable\nformat:\n  name: markdown\n  layout: table\n/);
  assert.equal(schemaRuntime(definition).contract("text/markdown").format.options.layout, "table");

  const merged = (contract(`
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        type: object
        format: { name: markdown }
        fields: [summary]`).model as { definition: string }).definition;
  assert.equal(schemaRuntime(merged).contract("text/markdown").format.options.layout, "outline");

  assert.deepEqual(contract(`
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        type: object
        format: { name: markdown, layout: table }
        fields: [summary]`), { issues: ["contract_unmappable flow[1].artifact.schema"] });
  // graph's own layout rules still apply: an object cannot use a table.
  assert.deepEqual(contract(`
      name: report
      type: object
      format: { name: markdown, layout: table }
      schema: !schema { type: object, fields: [summary] }`), { issues: ["contract_unmappable flow[1].artifact.schema"] });
});

test("a markdown layout without a schema has no draft-07 form and is blocked", () => {
  assert.deepEqual(contract("{ name: a, type: string, format: { name: markdown, layout: outline } }"), { issues: ["contract_unmappable flow[1].artifact"] });
  assert.deepEqual(contract("{ name: a, type: object, format: { name: markdown, layout: table } }"), { issues: ["contract_unmappable flow[1].artifact"] });
});

test("a boolean Artifact outside a condition becomes a strict JSON boolean", () => {
  assert.deepEqual(contract("{ name: a, type: boolean }"), {
    model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"boolean"}' }, contentType: "application/json", store: undefined, syntax: "memsphere-20261027-stable"
  });
});

test("an inline Schema with references still checks its root type and format", () => {
  assert.deepEqual(contract(`
      name: report
      type: object
      format: json
      schema: !schema
        format: yaml
        fields:
          - !ref { target: schemas/part }`), { issues: ["contract_unmappable flow[1].artifact.schema"] });
});

test("every generated draft-07 definition compiles in the graph JSON Schema runtime", async () => {
  const factory = new JsonSchemaModelRuntimeFactory();
  for (const type of ["string", "number", "boolean", "object"]) {
    await factory.createRuntime({} as never, { data: { id: "x.json", model: "json-schema/draft-07.json" }, definition: { type } } as never, {} as never);
  }
});

test("notices are grouped by code and cover every Action, condition, final, review scope and Store binding", () => {
  const read = readFlowProcedureSource(`!procedure
syntax: memsphere-20261027-stable
names: [sample-flow]
defines: [A sample]
flow:
  - !while
    condition: ${cond("more")}
    do:
      - !action
        action: 根据上一步结果执行 run report
        artifact: !artifact { name: work, type: number, final: true, review: [qa], store: counts, model: sales/count.json }
`);
  assert.ok(read.status === "flow" && read.procedure);
  const result = convertFlowProcedure(read.procedure);
  const notices = Object.fromEntries(result.notices.map(notice => [notice.code, notice.paths]));
  assert.deepEqual(Object.keys(notices), [
    "structural_conversion_only", "upstream_reference", "condition_boolean_strict", "json_number_strict",
    "final_removed", "flow_command_reference", "store_binding_unchecked", "review_scope_changed"
  ]);
  assert.match(notices.upstream_reference[0], /^step_1 <- flow\[1\]\.condition: depends on START; START provides no upstream Artifact$/);
  assert.match(notices.upstream_reference.find(path => path.startsWith("step_1_do_1"))!, /mentions 上一步, 根据/);
  assert.match(notices.upstream_reference.find(path => path.includes("loop back-edges"))!, /step_1_do_1/);
  assert.match(notices.final_removed[0], /run outputs list.*run outputs update --add/);
  assert.match(notices.store_binding_unchecked[0], /removed model assertion sales\/count\.json; default record ID becomes <runId>--<stepId>/);
  assert.deepEqual(notices.review_scope_changed, ["step_1_do_1 <- flow[1].do[1]: sample-flow#flow[1].do[1] -> sample-flow#actions[step_1_do_1]"]);
});

test("a condition cannot keep a Schema and is blocked at the schema", () => {
  const read = readFlowProcedureSource(`${header}  - !if
    condition: !action { action: Ok?, artifact: !artifact { name: ok, type: boolean, schema: !schema { type: boolean, asserts: [Explain why] } } }
    then: [${act("t")}]
`);
  assert.ok(read.status === "flow" && read.procedure);
  const result = convertFlowProcedure(read.procedure);
  assert.deepEqual(result.issues.map(issue => `${issue.code} ${issue.path}`), ["contract_unmappable flow[1].condition.artifact.schema"]);
});

// Design decision (technical acceptance round 3): a reference-free projection of an inline Schema kept producing
// structures that never exist (empty suggests, items or Repeat bodies), so Schemas with references are checked only
// at their root here; the graph Run freeze resolves the references and compiles the whole contract.
for (const [label, schema] of [
  ["a Statement reference as the only suggestion", "type: object\n        fields: [value]\n        suggests: [!ref { target: statements/example-rules }]"],
  ["items mixing a local Schema and a reference", "type: object\n        fields:\n          - !schema { name: values, type: array, items: [!schema { type: string }, !ref { target: schemas/age }] }"],
  ["items made only of references", "type: object\n        fields:\n          - !schema { name: values, type: array, items: [!ref { target: schemas/a }, !ref { target: schemas/b }] }"]
] as const) test(`an inline Schema with ${label} converts and is left to the Run freeze`, () => {
  const result = contract(`
      name: report
      type: object
      format: json
      schema: !schema
        ${schema}`);
  assert.equal((result as { contentType?: string }).contentType, "application/json", JSON.stringify(result));
});

test("an inline Schema with references is still checked at its root type and format", () => {
  assert.deepEqual(contract(`
      name: report
      type: object
      format: json
      schema: !schema
        type: array
        item: !ref { target: schemas/row }`), { issues: ["contract_unmappable flow[1].artifact.schema"] });
});

test("a !ref schema accepts only its target", () => {
  const read = readFlowProcedureSource(`${header}  - !action { action: A, artifact: !artifact { name: a, type: object, format: json, schema: !ref { target: schemas/report, extra: ignored } } }\n`);
  assert.ok(read.status === "flow");
  assert.deepEqual(read.issues.map(issue => `${issue.code} ${issue.path}`), ["invalid_flow_input flow[1].artifact.schema.extra"]);
});

test("every !ref - in Procedure rules, Action rules, Artifact schemas and inline Schemas - accepts exactly a target", () => {
  const issues = (body: string) => {
    const read = readFlowProcedureSource(`!procedure\nsyntax: memsphere-20261027-stable\nnames: [p]\ndefines: [P]\n${body}`);
    return read.status === "flow" ? read.issues.map(issue => `${issue.code} ${issue.path}`) : [];
  };
  assert.deepEqual(issues("asserts: [!ref { target: statements/example, unknown: ignored }]\nflow:\n  - !action { action: A, artifact: !artifact { name: a } }\n"), ["invalid_flow_input asserts[1].unknown"]);
  assert.deepEqual(issues("flow:\n  - !action { action: A, asserts: [!ref { target: statements/a, x: 1 }], suggests: [!ref { target: statements/b, y: 2 }], artifact: !artifact { name: a } }\n"),
    ["invalid_flow_input flow[1].asserts[1].x", "invalid_flow_input flow[1].suggests[1].y"]);
  assert.deepEqual(issues("flow:\n  - !action { action: A, artifact: !artifact { name: a, type: object, format: json, schema: !schema { type: object, fields: [!ref { target: schemas/part, extra: 1 }] } } }\n"),
    ["invalid_flow_input flow[1].artifact.schema.fields[1].extra"]);
  // Only a real YAML tag makes a reference; a mapping that merely spells one out is not a rule.
  assert.deepEqual(issues("asserts: [{ tag: '!ref', target: statements/example }]\nflow:\n  - !action { action: A, artifact: !artifact { name: a } }\n"), ["invalid_flow_input asserts[1]"]);
  const read = readFlowProcedureSource("!procedure\nsyntax: memsphere-20261027-stable\nnames: [p]\ndefines: [P]\nasserts: [!ref { target: statements/example }, keep it]\nflow:\n  - !action { action: A, artifact: !artifact { name: a } }\n");
  assert.ok(read.status === "flow" && read.procedure);
  assert.deepEqual(read.procedure.asserts, [{ tag: "!ref", target: "statements/example" }, "keep it"]);
});

test("a Statement reference in Schema rules does not hide a locally decidable Schema error", () => {
  const schema = (extra: string) => contract(`
      name: report
      type: object
      format: json
      schema: !schema
        type: object
        ${extra}fields:
          - !schema { name: score, type: impossible-type }`);
  assert.deepEqual(schema(""), { issues: ["contract_unmappable flow[1].artifact.schema"] });
  assert.deepEqual(schema("suggests: [!ref { target: statements/example-rules }]\n        "), { issues: ["contract_unmappable flow[1].artifact.schema"] });
});

test("reading a Statement reference as text is only for the local check: the output keeps the !ref and reads no Memory", () => {
  const ok = contract(`
      name: report
      type: object
      format: json
      schema: !schema
        type: object
        fields: [value]
        suggests: [!ref { target: statements/example-rules }]`);
  const definition = (ok.model as { definition: string }).definition;
  assert.match(definition, /suggests: \[ !ref \{ target: statements\/example-rules \} \]/);
  assert.doesNotMatch(definition, /- statements\/example-rules/);
});

test("a structural Schema reference does not hide a locally written Schema node with an unsupported type", () => {
  const schema = (fields: string) => convert(`  - !action
    action: Produce
    artifact: !artifact
      name: report
      type: object
      format: json
      schema: !schema
        type: object
        fields:
${fields}`);
  const blocked = schema("          - !ref { target: schemas/part }\n          - !schema { name: score, type: impossible-type }\n          - !repeat { limit: { min: 1, max: 2 }, body: [!schema { name: row, type: also-wrong }] }\n");
  assert.deepEqual(blocked.issues.map(issue => `${issue.code} ${issue.path}`), [
    "contract_unmappable flow[1].artifact.schema.fields[2].type",
    "contract_unmappable flow[1].artifact.schema.fields[3].body[1].type"
  ]);
  const ready = schema("          - !ref { target: schemas/part }\n          - !schema { name: score, type: number }\n");
  assert.deepEqual(ready.issues, []);
  const notice = ready.notices.find(item => item.code === "schema_reference_unchecked");
  assert.deepEqual(notice?.paths, ["step_1 <- flow[1].artifact: inline Schema with Schema references; the root and local Schema node types were checked"]);
  assert.match(notice!.message, /A named Schema \(schema: <name> or !ref\) is not read here, and the declared type is not carried into the graph file/);
  assert.match(notice!.message, /what the referenced Schemas contribute, required fields and layouts are checked by run start/);
  assert.match(notice!.message, /compare the declared type and markdown layout listed here with the referenced Schema's root type and format\.layout yourself; a successful run start does not show that the original layout was kept/);
});

test("inside an inline Schema only real YAML tags declare references; a spelled-out tag field is rejected", () => {
  const schema = (fields: string) => {
    const read = readFlowProcedureSource(`${header}  - !action
    action: Produce
    artifact: !artifact
      name: report
      type: object
      format: json
      schema: !schema
        type: object
        fields:
${fields}`);
    assert.ok(read.status === "flow");
    return read.issues.map(issue => `${issue.code} ${issue.path}`);
  };
  assert.deepEqual(schema("          - !ref { target: schemas/real-field }\n"), []);
  assert.deepEqual(schema("          - !ref { target: schemas/real-field }\n          - { tag: '!ref', target: schemas/fake-field }\n"),
    ["invalid_flow_input flow[1].artifact.schema.fields[2].tag"]);
  assert.deepEqual(schema("          - { tag: '!schema', name: fake, type: string }\n"), ["invalid_flow_input flow[1].artifact.schema.fields[1].tag"]);
  const result = convertFlowProcedureToGraph(`${header}  - !action\n    action: Produce\n    artifact: !artifact\n      name: report\n      type: object\n      format: json\n      schema: !schema\n        type: object\n        fields:\n          - !ref { target: schemas/real-field }\n          - { tag: '!ref', target: schemas/fake-field }\n`);
  assert.equal(result.status, "blocked");
});

test("a source Procedure cannot carry two identities", () => {
  const issues = (head: string, flow = "  - !action { action: A, artifact: !artifact { name: a } }\n") => {
    const read = readFlowProcedureSource(`${head}syntax: memsphere-20261027-stable\ndefines: [P]\nflow:\n${flow}`);
    return read.status === "flow" ? read.issues.map(issue => `${issue.code} ${issue.path}`) : [read.status];
  };
  assert.deepEqual(issues("!procedure\nnames: [primary]\nname: contradictory\n"), ["invalid_flow_input name"]);
  assert.deepEqual(issues("!procedure\ntag: '!statement'\nnames: [p]\n"), ["invalid_flow_input tag"]);
  assert.deepEqual(issues("!procedure\ntag: '!procedure'\nnames: [p]\n"), []);
  assert.deepEqual(issues("!procedure\nnames: [p]\n", "  - !action { tag: '!if', action: A, artifact: !artifact { name: a, tag: '!schema' } }\n"),
    ["invalid_flow_input flow[1].tag", "invalid_flow_input flow[1].artifact.tag"]);
});


test("type and format must form a flow combination; scalars cannot declare a schema", () => {
  const issues = (artifact: string) => {
    const read = readFlowProcedureSource(`${header}  - !action { action: A, artifact: !artifact ${artifact} }\n`);
    return read.status === "flow" ? read.issues.map(issue => `${issue.code} ${issue.path}`) : [];
  };
  assert.deepEqual(issues("{ name: a, type: array, format: plain, schema: !schema { type: array, item: !schema { type: string } } }"), ["invalid_flow_input flow[1].artifact.format"]);
  assert.deepEqual(issues("{ name: a, type: number, format: json }"), ["invalid_flow_input flow[1].artifact.format"]);
  assert.deepEqual(issues("{ name: a, type: string, schema: !schema { type: string } }"), ["invalid_flow_input flow[1].artifact.schema"]);
});

test("every notice carries its meaning and handling, and the Store array guidance includes the syntax change", () => {
  const result = convert(`  - ${act("a")}\n`);
  for (const notice of result.notices) assert.ok(notice.message.length > 20, notice.code);
  const read = readFlowProcedureSource(`${header}  - !action { action: Rows, artifact: !artifact { name: rows, type: array, format: json, store: rows } }\n`);
  assert.ok(read.status === "flow" && read.procedure);
  const guidance = convertFlowProcedure(read.procedure).issues[0].detail!;
  for (const step of ["Remove store", "schema with item", "store: {store_id, operation: upsert}", "syntax: memsphere-20261118-stable"]) assert.ok(guidance.includes(step), step);
});

test("a Repeat made only of references is kept for the Run to resolve, not judged locally as empty", () => {
  const ok = contract(`
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        type: object
        fields:
          - summary
          - !repeat { limit: { min: 1, max: 3 }, body: [!ref { target: schemas/evidence }] }`);
  assert.equal((ok as { contentType?: string }).contentType, "text/markdown", JSON.stringify(ok));
  assert.match((ok.model as { definition: string }).definition, /target: schemas\/evidence/);
});
