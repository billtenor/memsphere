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

/**
 * The flow Run migration reads legacy records on its own: neither its modules, its command, nor the neutral modules
 * moved out of the flow runtime for it may load flow code, at runtime or for types. Shared Memory infrastructure
 * (memory/references.ts) is allowed here; it is used by graph code as well.
 */
const runMigrationFiles = [
  "src/migration/legacy-flow-run-source.ts",
  "src/migration/run-flow-graph-procedure.ts",
  "src/migration/run-flow-graph-history.ts",
  "src/migration/run-flow-graph.ts",
  "src/commands/migrate-run-flow-graph.ts"
];
const movedNeutralFiles = ["src/procedure-steps/types.ts", "src/control-plane/review-preflight.ts", "src/context_control/schema-steps.ts"];
const flowRuntimeModules = ["src/run/", "src/archive/store.ts", "src/commands/run.ts", "src/commands/migrate.ts", "src/commands/flow-output.ts", "src/commands/legacy-run-output.ts"];

test("the flow Run migration and the modules moved for it never load the flow runtime", async () => {
  for (const entry of [...runMigrationFiles, ...movedNeutralFiles]) {
    const result = await build({ entryPoints: [entry], bundle: true, write: false, platform: "node", format: "esm", packages: "external", metafile: true, logLevel: "silent" });
    const inputs = Object.keys(result.metafile.inputs);
    assert.deepEqual(inputs.filter(input => flowRuntimeModules.some(module => input.startsWith(module))), [], entry);
  }
});

test("the flow Run migration and the moved modules reach no flow runtime module, not even through type-only imports", async () => {
  // esbuild drops type-only imports, so follow every relative import in the source text, transitively.
  const { existsSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  for (const entry of [...runMigrationFiles, ...movedNeutralFiles]) {
    const seen = new Set<string>(), queue = [entry], from = new Map<string, string>();
    while (queue.length) {
      const file = queue.shift()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const match of (await readFile(file, "utf8")).matchAll(/(?:from\s+|import\s*\(\s*)["'](\.[^"']+)["']/g)) {
        const target = join(dirname(file), match[1]).replace(/\.js$/, ".ts").split("\\").join("/");
        if (existsSync(target) && !seen.has(target)) { from.set(target, file); queue.push(target); }
      }
    }
    const chain = (file: string): string => from.has(file) ? `${chain(from.get(file)!)} -> ${file}` : file;
    assert.deepEqual([...seen].filter(file => flowRuntimeModules.some(module => file.startsWith(module))).map(chain), [], entry);
  }
});
