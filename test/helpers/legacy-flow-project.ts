import { execFile } from "node:child_process";
import { installSystemModels } from "./context-control.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { readProjectConfig } from "../../src/config.js";
import { convertFlowProcedureToGraph } from "../../src/migration/procedure-flow-graph.js";
import { activateDefaultContextControl } from "../../src/project/store-sets/bootstrap.js";
import { businessFixture } from "./business-data.js";
import { legacyProject } from "./legacy-flow-runs.js";
import { withCurrentMemorySyntax } from "./memory.js";

const exec = promisify(execFile);
export const PROJECT = "test-project";
/** The Project the legacy Runs are exported to, and its second, inactive StoreSet. */
export const TARGET = "target-project";
export const TARGET_STORE_SET = "legacy";

/**
 * A created Project as a user meets the migration: its default StoreSet is active, finished flow Runs sit in its
 * runs folder, and its Managed Memory already publishes the graph version of their Procedures (what
 * `migrate procedure-flow-graph` plus a Memory publish leave). The recorded flow Runs refer to a separate folder holding
 * the original flow Procedures, so the Project Memory only ever contains graph Procedures.
 * A second Project (TARGET) in the same Home receives the export: its default StoreSet is active and it also defines
 * an inactive StoreSet (TARGET_STORE_SET) with its own folders.
 */
export async function legacyFlowProject(t: TestContext) {
  const f = await businessFixture(t, {});
  await installSystemModels(f.root); await activateDefaultContextControl(f.root, { writer: "project-create" });
  const config = await readProjectConfig(PROJECT, f.home);
  const p = await legacyProject(t, { projectRoot: f.root, roots: { memoryRoot: join(f.directory, "flow-memory"), runsRoot: config.runsRoot, archiveRoot: config.archiveRoot } });
  const memory = config.memoryRoot;
  await mkdir(join(memory, "procedures"), { recursive: true });
  await exec("git", ["init", "-q", "-b", "master"], { cwd: memory });
  /** Convert a flow Procedure and publish the result as the Project's Procedure of that name. */
  const publishGraph = async (name: string, flow: string) => {
    const converted = convertFlowProcedureToGraph(withCurrentMemorySyntax(flow));
    if (converted.status !== "ready") throw new Error(`fixture Procedure ${name} does not convert: ${JSON.stringify(converted.issues)}`);
    await writeFile(join(memory, "procedures", `${name}.yaml`), converted.outputText);
    await exec("git", ["add", "-A"], { cwd: memory });
    await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-q", "--allow-empty", "-m", `publish ${name}`], { cwd: memory });
    const revision = (await exec("git", ["rev-parse", "HEAD"], { cwd: memory })).stdout.trim();
    const path = join(f.root, "config.json");
    const project = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...project, store: { type: "managed", branch: "master", published_revision: revision } }));
    return converted.outputText;
  };
  const targetRoot = join(f.directory, TARGET);
  await mkdir(join(targetRoot, "memory", "procedures"), { recursive: true });
  await exec("git", ["init", "-q", "-b", "master"], { cwd: targetRoot });
  await writeFile(join(targetRoot, "project.json"), JSON.stringify({ format_version: 1, name: TARGET, created_at: "2026-10-05T00:00:00.000Z" }));
  await writeFile(join(targetRoot, "config.json"), JSON.stringify({ store: { type: "embedded", repository_path: targetRoot, memory_path: "memory" } }));
  await installSystemModels(targetRoot); await activateDefaultContextControl(targetRoot, { writer: "project-create" });
  const targetConfigPath = join(targetRoot, "config.json"), targetConfig = JSON.parse(await readFile(targetConfigPath, "utf8"));
  targetConfig.storeSets = { ...(targetConfig.storeSets ?? {}), [TARGET_STORE_SET]: {
    template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: `data/${TARGET_STORE_SET}/{{name}}` } },
    members: Object.fromEntries(["runs", "steps", "artifacts", "externals", "reviews"].map(name => [`context_control/${name}`, { entity: name.replace(/s$/, ""), name }])) } };
  await writeFile(targetConfigPath, JSON.stringify(targetConfig));
  const registryPath = join(f.home, "registry.json"), registry = JSON.parse(await readFile(registryPath, "utf8"));
  registry.projects[TARGET] = { root: targetRoot };
  await writeFile(registryPath, JSON.stringify(registry));
  return { f, p, config, publishGraph, targetRoot };
}
