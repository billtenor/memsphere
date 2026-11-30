import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runGit } from "../src/git.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

const builtCliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const entities = ["run", "step", "artifact", "external", "review"] as const;
const sourceIds = { run: "context_control/runs", step: "context_control/steps", artifact: "context_control/artifacts", external: "context_control/externals", review: "context_control/reviews" };

function cli(cwd: string, home: string, project: string, args: string[]) {
  const result = spawnSync(process.execPath, [builtCliPath, ...args], { cwd, env: { ...process.env, MEMSPHERE_HOME: home, MEMSPHERE_PROJECT: project }, encoding: "utf8" });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: () => JSON.parse(result.stdout) };
}

const artifact = (name: string) => `    artifact:
      name: ${name}
      model:
        definedBy: json-schema/draft-07.json
        definition: '{"type":"string"}'
      payload:
        contentType: application/json`;

test("run snapshot CLI creates, shows, exports and verifies a snapshot, and purpose filters count it", async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-snapshot-cli-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"), projectRoot = join(root, "project"), project = "snapshot-cli";
  await mkdir(join(projectRoot, "memory", "procedures"), { recursive: true }); await mkdir(home, { recursive: true });
  await runGit(["init", "-b", "master"], { cwd: projectRoot });
  await writeFile(join(projectRoot, "memory", "procedures", "chain.yaml"), withCurrentMemorySyntax(`!procedure
names: [snapshot-chain]
defines: [A two-step graph for snapshot CLI checks.]
mode: graph
actions:
  - !action
    id: A
    description: Produce A.
    dependencies:
      - !dependency
        from: START
    actor: agent
${artifact("A result")}
  - !action
    id: B
    description: Produce B.
    dependencies:
      - !dependency
        from: A
    actor: agent
${artifact("B result")}
`));
  await writeFile(join(projectRoot, "project.json"), JSON.stringify({ format_version: 1, name: project, created_at: new Date().toISOString() }) + "\n");
  await writeFile(join(projectRoot, "config.json"), JSON.stringify({ store: { type: "embedded", repository_path: projectRoot, memory_path: "memory" } }) + "\n");
  await writeFile(join(home, "registry.json"), JSON.stringify({ format_version: 1, projects: { [project]: { root: projectRoot } }, workspaces: {} }) + "\n");
  const run = (args: string[]) => cli(projectRoot, home, project, args);

  const started = run(["run", "start", "snapshot-chain", "--name", "business run", "--purpose", "business", "--output", "json"]);
  assert.equal(started.status, 0, started.stderr);
  const runId = started.json().runId as string;
  const show = () => run(["run", "show", "--run", runId, "--output", "json"]).json();
  const stepA = show().steps.find((s: { actionId: string }) => s.actionId === "A").id;
  assert.equal(run(["run", "step", "enter", "--run", runId, "--step", stepA]).status, 0);
  assert.equal(run(["run", "report", "--run", runId, "--step", stepA, "--artifact", '"a"']).status, 0);
  const stepB = show().steps.find((s: { actionId: string }) => s.actionId === "B").id;

  for (const entity of entities) {
    const config = join(root, `${entity}.json`);
    await writeFile(config, JSON.stringify({ directory: `data/snap/${entity}` }));
    const created = run(["data", "store", "create", `snap/${entity}`, "--model", `memsphere/context_control/${entity}.json`, "--kind", "value", "--factory", "memsphere/filesystem-json", "--config-file", config, "--output", "json"]);
    assert.equal(created.status, 0, created.stderr);
  }
  const locator = join(root, "at.json"), ref = join(root, "ref.json");
  await writeFile(locator, JSON.stringify({ kind: "step", stepId: stepB, attempt: "first" }));
  const createArgs = ["run", "snapshot", "create", ...entities.flatMap(e => ["--source-store", `${e}=${sourceIds[e]}`]), ...entities.flatMap(e => ["--target-store", `${e}=snap/${e}`]),
    "--source-run", runId, "--at-file", locator, "--request-id", "req-1", "--purpose", "eval-replay", "--output", "json"];
  const created = run([...createArgs, "--ref-out", ref]);
  assert.equal(created.status, 0, created.stderr);
  const facts = created.json();
  assert.equal(facts.reused, false); assert.equal(facts.completeness, "complete");
  assert.deepEqual(JSON.parse(await readFile(ref, "utf8")), facts.ref);
  assert.ok(!created.stdout.includes(projectRoot), "the receipt exposes no host paths");

  const retried = run(createArgs);
  assert.equal(retried.status, 0, retried.stderr);
  assert.equal(retried.json().runId, facts.runId); assert.equal(retried.json().reused, true);
  const conflict = run([...createArgs.filter(a => a !== "eval-replay" && a !== "--purpose"), "--tier", "structure"]);
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /SNAPSHOT_REQUEST_CONFLICT/);

  const shown = run(["run", "snapshot", "show", "--ref-file", ref, "--output", "json"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual({ sourceRunId: shown.json().sourceRunId, start: shown.json().start, tier: shown.json().tier }, { sourceRunId: runId, start: "first", tier: "full" });

  const out = join(root, "package");
  const exported = run(["run", "snapshot", "export", "--ref-file", ref, "--out", out, "--output", "json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const verified = run(["run", "snapshot", "verify", "--dir", out, "--output", "json"]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.json().initialDigest, facts.initialDigest);

  // The source Run keeps its own purpose; the snapshot lives in other Stores and is not in this Project's list.
  const business = run(["run", "status", "--purpose", "business", "--output", "json"]).json();
  assert.deepEqual(business.runs.map((r: { runId: string }) => r.runId), [runId]); assert.equal(business.total, 1);
  assert.equal(run(["run", "status", "--purpose", "eval", "--output", "json"]).json().total, 0);

  const backfill = run(["run", "purpose", "set", "--run", runId, "--purpose", "eval-authoring", "--reason", "fixture correction", "--output", "json"]);
  assert.equal(backfill.status, 0, backfill.stderr);
  assert.deepEqual(backfill.json(), { runId, purpose: "eval-authoring", previousPurpose: "business", changed: true });
  assert.equal(run(["run", "status", "--purpose", "eval", "--output", "json"]).json().total, 1);
  const unknown = run(["run", "purpose", "set", "--run", runId, "--purpose", "evaluation", "--reason", "x", "--output", "json"]);
  assert.notEqual(unknown.status, 0);
});
