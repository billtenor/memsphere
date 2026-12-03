import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";

/**
 * The converter must keep working after flow is removed, so neither it nor its command may depend on flow-only
 * code. This checks the real transitive import graph (esbuild resolution) and the converter's own source text.
 */
const converterFiles = [
  "src/migration/flow-procedure-source.ts",
  "src/migration/flow-graph-conversion.ts",
  "src/migration/procedure-flow-graph.ts",
  "src/commands/migrate-procedure-flow-graph.ts"
];

const forbiddenModules = [
  "src/run/store.ts",
  "src/commands/flow-output.ts",
  "src/commands/legacy-run-output.ts",
  "src/commands/run.ts",
  "src/commands/migrate.ts",
  "src/memory/navigation.ts",
  "src/memory/references.ts"
];

const forbiddenSymbols = [
  "memoryCustomTags", "parseMemoryYamlDocument", "procedureMemorySchema", "flowNodeSchema", "ifNodeSchema", "actionNodeSchema",
  "FlowNode", "IfNode", "WhileNode", "CallNode", "ActionNode", "ArtifactNode", "FlowProcedureNode"
];

test("the converter and its command never load flow-only modules", async () => {
  for (const entry of converterFiles) {
    const result = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "esm", packages: "external", metafile: true, logLevel: "silent" });
    const inputs = Object.keys(result.metafile.inputs);
    assert.deepEqual(forbiddenModules.filter(module => inputs.includes(module)), [], entry);
  }
});

test("the converter source names no flow-only symbol and reads flow input without the shared Memory tag table", async () => {
  for (const file of converterFiles) {
    const text = await readFile(file, "utf8");
    const used = forbiddenSymbols.filter(symbol => new RegExp(`\\b${symbol}\\b`).test(text));
    assert.deepEqual(used, [], file);
  }
  // parseMemoryYaml may read the generated graph output, but the flow input reader must not use it.
  assert.doesNotMatch(await readFile("src/migration/flow-procedure-source.ts", "utf8"), /parseMemoryYaml|memory\/yaml/);
});
