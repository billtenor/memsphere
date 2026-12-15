import assert from "node:assert/strict";
import { installSystemModels } from "./helpers/context-control.js";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runGit } from "../src/git.js";
import { activateDefaultContextControl } from "../src/project/store-sets/bootstrap.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

// Journey scope: the built CLI in an isolated Home shared by a source and a consumer Project, each with its default
// context_control StoreSet active; the consumer snapshots the source Project's Run into its own StoreSet and continues
// it, then snapshots into a StoreSet it has not activated, switches to it, and shows, continues and exports there.
const builtCliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const artifact = (name: string) => `    artifact:
      name: ${name}
      model:
        definedBy: json-schema/draft-07.json
        definition: '{"type":"string"}'
      payload:
        contentType: application/json`;

test("both modes of one cut point become ordinary Runs of another Project, continue through the normal entry and export by run_id", { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-snapshot-journey-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"); await mkdir(home, { recursive: true });
  const dirs: Record<string, string> = {};
  for (const name of ["source", "consumer"]) {
    const dir = join(root, name); dirs[name] = dir;
    await mkdir(join(dir, "memory", "procedures"), { recursive: true });
    await runGit(["init", "-b", "master"], { cwd: dir });
    await writeFile(join(dir, "project.json"), JSON.stringify({ format_version: 1, name, created_at: new Date().toISOString() }) + "\n");
    await writeFile(join(dir, "config.json"), JSON.stringify({ store: { type: "embedded", repository_path: dir, memory_path: "memory" } }) + "\n");
    await installSystemModels(dir); await activateDefaultContextControl(dir, { writer: "project-create" });
  }
  await writeFile(join(home, "registry.json"), JSON.stringify({ format_version: 1, projects: { source: { root: dirs.source }, consumer: { root: dirs.consumer } }, workspaces: {} }) + "\n");
  await writeFile(join(dirs.source, "memory", "procedures", "chain.yaml"), withCurrentMemorySyntax(`!procedure
names: [journey-chain]
defines: [A three-step graph for the snapshot journey.]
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
  - !action
    id: C
    description: Produce C.
    dependencies:
      - !dependency
        from: B
    actor: agent
${artifact("C result")}
`));
  const cli = (project: string, args: string[]) => {
    const result = spawnSync(process.execPath, [builtCliPath, ...args], { cwd: dirs[project], env: { ...process.env, MEMSPHERE_HOME: home, MEMSPHERE_PROJECT: project }, encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: () => JSON.parse(result.stdout) };
  };
  const ok = (project: string, args: string[]) => { const r = cli(project, args); assert.equal(r.status, 0, `${args.join(" ")}\n${r.stderr}`); return r; };

  // Source: A and B done, C not started.
  const runId = ok("source", ["run", "start", "journey-chain", "--name", "business run", "--tag", "business", "--output", "json"]).json().runId as string;
  const steps = (project: string, id: string) => ok(project, ["run", "show", "--run", id, "--output", "json"]).json().steps as Array<{ id: string; actionId: string; status: string }>;
  let artifactB = "";
  for (const action of ["A", "B"]) {
    const step = steps("source", runId).find(s => s.actionId === action && s.status !== "done")!;
    ok("source", ["run", "step", "enter", "--run", runId, "--step", step.id]);
    artifactB = ok("source", ["run", "report", "--run", runId, "--step", step.id, "--artifact", JSON.stringify(`${action}-body`), "--output", "json"]).json().artifactId;
  }
  const stepC = steps("source", runId).find(s => s.actionId === "C")!.id;

  // Consumer: snapshot from the source Project's active StoreSet into its own, one request per mode.
  const cuts = [{ artifactId: artifactB, stage: "reviewed" }];
  const create = (mode: string) => ok("consumer", ["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", JSON.stringify(cuts),
    "--mode", mode, "--request-id", `journey-${mode}`, "--tag", "eval", "--output", "json"]).json() as { runId: string; mode: string };
  const full = create("full"), direct = create("direct");
  assert.deepEqual([full.mode, direct.mode], ["full", "direct"]);

  // run show names each snapshot's source, cut points and mode; source tags come along.
  const show = (id: string) => ok("consumer", ["run", "show", "--run", id, "--output", "json"]).json();
  assert.deepEqual(show(full.runId).run.snapshot, { sourceProject: "source", sourceStoreSet: "context_control-local", sourceRunId: runId, at: cuts, mode: "full" });
  assert.equal(show(direct.runId).run.snapshot.mode, "direct");
  assert.deepEqual(steps("consumer", full.runId).filter(s => s.status === "done").map(s => s.actionId).sort(), ["A", "B"]);
  assert.equal(ok("consumer", ["run", "status", "--tag", "eval", "--output", "json"]).json().total, 2);

  // Export, continue the full snapshot, export again: each export is the Run's state at that moment.
  const exportRun = (id: string, name: string) => {
    const out = join(root, name);
    ok("consumer", ["run", "export", "--run", id, "--out", out, "--output", "json"]);
    ok("consumer", ["run", "export", "verify", "--dir", out]);
    return readFile(join(out, "manifest.json"), "utf8").then(text => JSON.parse(text));
  };
  const before = await exportRun(full.runId, "before");
  const newC = steps("consumer", full.runId).find(s => s.actionId === "C")!;
  assert.deepEqual([newC.status, newC.id === stepC], ["pending", false], "C is scheduled again as a new task");
  assert.ok(!before.records.artifacts.some((a: { stepId: string }) => a.stepId === newC.id));
  ok("consumer", ["run", "step", "enter", "--run", full.runId, "--step", newC.id]);
  ok("consumer", ["run", "report", "--run", full.runId, "--step", newC.id, "--artifact", '"C from replay"']);
  assert.equal(steps("consumer", full.runId).find(s => s.id === newC.id)!.status, "done");
  const after = await exportRun(full.runId, "after");
  assert.ok(after.records.artifacts.some((a: { stepId: string }) => a.stepId === newC.id), "the export after continuing holds the new result");

  // A StoreSet the consumer has not activated receives a snapshot; after switching to it, the Run is shown,
  // continued and exported through the normal entries.
  const members = Object.fromEntries(["run", "step", "artifact", "external", "review"].map(entity => [`context_control/${entity}s`, { entity, name: `${entity}s` }]));
  const definition = join(root, "eval-runs.json");
  await writeFile(definition, JSON.stringify({ template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: "data/eval-runs/{{name}}" } }, members }));
  ok("consumer", ["data", "store-set", "create", "eval-runs", "--file", definition, "--output", "json"]);
  const switched = ok("consumer", ["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", JSON.stringify(cuts),
    "--mode", "direct", "--to-store-set", "eval-runs", "--request-id", "journey-switch", "--output", "json"]).json() as { runId: string; storeSet: string };
  assert.equal(switched.storeSet, "eval-runs");
  assert.notEqual(cli("consumer", ["run", "show", "--run", switched.runId, "--output", "json"]).status, 0, "not visible before the switch");
  const activate = ["data", "store-set", "activate", "eval-runs", "--replace", "context_control-local", "--output", "json"];
  const digest = ok("consumer", [...activate, "--dry-run"]).json().digest as string;
  ok("consumer", [...activate, "--confirm", digest]);
  assert.deepEqual(show(switched.runId).run.snapshot, { sourceProject: "source", sourceStoreSet: "context_control-local", sourceRunId: runId, at: cuts, mode: "direct" });
  const switchedC = steps("consumer", switched.runId).find(s => s.actionId === "C" && s.status !== "done")!;
  ok("consumer", ["run", "step", "enter", "--run", switched.runId, "--step", switchedC.id]);
  ok("consumer", ["run", "report", "--run", switched.runId, "--step", switchedC.id, "--artifact", '"C after the switch"']);
  const switchedExport = await exportRun(switched.runId, "switched");
  assert.ok(switchedExport.records.artifacts.some((a: { stepId: string }) => a.stepId === switchedC.id));

  // The source Run is untouched and keeps its tags.
  assert.notEqual(steps("source", runId).find(s => s.id === stepC)!.status, "done");
  assert.equal(ok("source", ["run", "status", "--tag", "business", "--output", "json"]).json().total, 1);
});
