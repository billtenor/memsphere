import assert from "node:assert/strict";
import test from "node:test";
import { isRetiredFlowProcedure, RetiredFlowMemoryError, retiredFlowTargetIssues } from "../src/memory/retired-flow.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { controlPlaneMemorySyntax, firstStableMemorySyntax, graphMemorySyntax } from "../src/memory/syntax.js";
import { parseMemoryYaml } from "../src/memory/yaml.js";

const flow = (header: string) => parseMemoryYaml(`!procedure
${header}names: [old-flow, Old flow]
defines: [A flow Procedure]
flow:
  - !action
    action: Work
`);

test("a Procedure without mode: graph, or of the 0719/0721 syntaxes, is a retired flow Memory", () => {
  for (const header of [`syntax: ${graphMemorySyntax}\n`, `syntax: ${graphMemorySyntax}\nmode: flow\n`,
    `syntax: ${controlPlaneMemorySyntax}\n`, `syntax: ${firstStableMemorySyntax}\n`]) {
    assert.equal(isRetiredFlowProcedure("procedures", flow(header)), true, header);
    assert.throws(() => parseMemoryEntity("procedures", flow(header)), (error: unknown) => error instanceof RetiredFlowMemoryError
      && error.code === "FLOW_MEMORY_RETIRED" && error.memory.names.join() === "old-flow,Old flow", header);
  }
  // Only Procedures can be flow.
  assert.equal(isRetiredFlowProcedure("concepts", { syntax: graphMemorySyntax }), false);
});

test("an invalid graph Procedure keeps its graph error and undeclared syntax reports the syntax first", () => {
  const graph = parseMemoryYaml(`!procedure
syntax: ${graphMemorySyntax}
mode: graph
names: [broken-graph]
defines: [Broken]
actions: []
`);
  assert.equal(isRetiredFlowProcedure("procedures", graph), false);
  assert.throws(() => parseMemoryEntity("procedures", graph), (error: unknown) => !(error instanceof RetiredFlowMemoryError));
  const start = flow("");
  assert.equal(isRetiredFlowProcedure("procedures", start), false);
  assert.throws(() => parseMemoryEntity("procedures", start), /without a declared syntax is no longer supported.*0\.1\.5/);
});

test("the error names one next step by source: the file and converter for Project Memory, the App otherwise", () => {
  const project = new RetiredFlowMemoryError({ kind: "procedures", names: ["old-flow"], path: "/p/memory/procedures/old.yaml" });
  assert.match(project.message, /\/p\/memory\/procedures\/old\.yaml.*migrate procedure-flow-graph \/p\/memory\/procedures\/old\.yaml --out/);
  assert.match(project.message, /0\.1\.5/);
  assert.deepEqual(project.details, { reference: "procedures/old-flow", path: "/p/memory/procedures/old.yaml" });

  const app = project.at({ app: "org.example.app" });
  assert.doesNotMatch(app.message, /procedure-flow-graph/);
  assert.match(app.message, /App org\.example\.app.*graph version.*0\.1\.5/);
  assert.deepEqual(app.details, { reference: "procedures/old-flow", app: "org.example.app" });
});

test("only retired flow Memory on a write's own targets becomes a blocking issue", () => {
  const retired = [
    { kind: "procedures" as const, names: ["kept"], path: "/root/procedures/kept.yaml" },
    { kind: "procedures" as const, names: ["other"], path: "/root/procedures/other.yaml" }
  ];
  const issues = retiredFlowTargetIssues(retired, memory => memory.path === "/root/procedures/kept.yaml");
  assert.deepEqual(issues.map(issue => [issue.code, issue.path]), [["FLOW_MEMORY_RETIRED", "/root/procedures/kept.yaml"]]);
});
