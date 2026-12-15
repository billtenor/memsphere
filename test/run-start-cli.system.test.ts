import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runGit } from "../src/git.js";
import { openContextControl } from "../src/project/context-control.js";
import { activateDefaultContextControl } from "../src/project/store-sets/bootstrap.js";
import { installSystemModels } from "./helpers/context-control.js";
import { businessFixture } from "./helpers/business-data.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

const builtCliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const projectName = "test-project";

async function runStartFixture(t: test.TestContext) {
  const f = await businessFixture(t, {});
  await installSystemModels(f.root);
  await activateDefaultContextControl(f.root, { writer: "project-create" });
  await runGit(["init", "-b", "master"], { cwd: f.root });
  const configPath = join(f.root, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  // No control_plane: only skipped Review Slots can start.
  delete config.control_plane;
  await writeFile(configPath, JSON.stringify({ ...config, store: { type: "embedded", repository_path: f.root, memory_path: "memory" } }));
  const proceduresRoot = join(f.root, "memory", "procedures");
  await mkdir(proceduresRoot, { recursive: true });
  await writeFile(join(proceduresRoot, "reviewed.yaml"), withCurrentMemorySyntax(`!procedure
mode: graph
name: reviewed-cli
defines: [A reviewed graph Procedure.]
actions:
  - !action
    id: produce
    description: Produce a reviewed Artifact.
    dependencies: [!dependency {from: START}]
    artifact:
      name: reviewed result
      model: {definedBy: raw.json, definition: '{}'}
      payload: {contentType: text/plain}
      review: [reviewer]
`));
  const runIds = async () => {
    const service = await openContextControl(f.root);
    return service ? (await service.listRuns()).map(run => run.id).sort() : [];
  };
  return { ...f, proceduresRoot, runIds, cli: (args: string[]) => runBuiltCli(f.root, f.home, args) };
}

test("run start CLI accepts all skipped Review Slots without a control plane", async t => {
  const f = await runStartFixture(t);
  const preflight = f.cli(["run", "start", "reviewed-cli", "--name", "preflight"]);
  assert.equal(preflight.status, 0, preflight.stderr);
  assert.match(preflight.stdout, /artifact_acceptance\.unanimous/);
  assert.match(preflight.stdout, /"skip":true/);
  assert.deepEqual(await f.runIds(), []);

  const skippedConfigPath = join(f.directory, "skipped-review.json");
  await writeFile(skippedConfigPath, JSON.stringify({
    reviews: { "reviewed-cli#actions[produce]": { policy: "artifact_acceptance.unanimous" } },
    slots: { "reviewed-cli::reviewer": { skip: true } }
  }));
  const started = f.cli(["run", "start", "reviewed-cli", "--name", "all skipped", "--review-config", skippedConfigPath, "--output", "json"]);
  assert.equal(started.status, 0, started.stderr);
  const runId = JSON.parse(started.stdout).runId;
  assert(runId, started.stdout);
  assert.deepEqual(await f.runIds(), [runId]);

  const actorConfigPath = join(f.directory, "actor-review.json");
  await writeFile(actorConfigPath, JSON.stringify({
    reviews: { "reviewed-cli#actions[produce]": { policy: "artifact_acceptance.unanimous" } },
    slots: { "reviewed-cli::reviewer": { actors: ["human"] } }
  }));
  const rejected = f.cli(["run", "start", "reviewed-cli", "--name", "actor bound", "--review-config", actorConfigPath]);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /CONTROL_PLANE_REQUIRED/);
  assert.doesNotMatch(rejected.stderr, /Review configuration is required/);
  assert.deepEqual(await f.runIds(), [runId]);
});

test("run start CLI refuses a flow Procedure as retired flow Memory without creating a Run", async t => {
  const f = await runStartFixture(t);
  await writeFile(join(f.proceduresRoot, "old-flow.yaml"), withCurrentMemorySyntax(`!procedure
name: old-flow
flow:
  - !action
    action: Produce a result.
    artifact: !artifact
      name: result
`));
  const refused = f.cli(["run", "start", "old-flow", "--name", "flow"]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /FLOW_MEMORY_RETIRED/);
  assert.deepEqual(await f.runIds(), []);
});

function runBuiltCli(
  cwd: string,
  home: string,
  args: string[]
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [builtCliPath, ...args], {
    cwd,
    env: { ...process.env, MEMSPHERE_HOME: home, MEMSPHERE_PROJECT: projectName },
    encoding: "utf8"
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}
