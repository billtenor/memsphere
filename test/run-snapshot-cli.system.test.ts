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

const builtCliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const artifact = (name: string) => `    artifact:
      name: ${name}
      model:
        definedBy: json-schema/draft-07.json
        definition: '{"type":"string"}'
      payload:
        contentType: application/json`;

/** Two embedded Projects in one Home, each with the default context_control StoreSet active. */
async function projects(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-snapshot-cli-"));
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
  const cli = (project: string, args: string[]) => {
    const result = spawnSync(process.execPath, [builtCliPath, ...args], { cwd: dirs[project], env: { ...process.env, MEMSPHERE_HOME: home, MEMSPHERE_PROJECT: project }, encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: () => JSON.parse(result.stdout) };
  };
  return { root, dirs, cli };
}

test("a snapshot of another Project's Run becomes an ordinary Run of this Project, shown, continued and exported by its run_id", async t => {
  const { root, dirs, cli } = await projects(t);
  const source = (args: string[]) => cli("source", args), consumer = (args: string[]) => cli("consumer", args);
  const started = source(["run", "start", "snapshot-chain", "--name", "business run", "--tag", "business", "--output", "json"]);
  assert.equal(started.status, 0, started.stderr);
  const runId = started.json().runId as string;
  const steps = (project: (args: string[]) => ReturnType<typeof cli>, id: string) => project(["run", "show", "--run", id, "--output", "json"]).json().steps as Array<{ id: string; actionId: string; status: string }>;
  const stepA = steps(source, runId).find(s => s.actionId === "A")!.id;
  assert.equal(source(["run", "step", "enter", "--run", runId, "--step", stepA]).status, 0);
  const reportedA = source(["run", "report", "--run", runId, "--step", stepA, "--artifact", '"a"', "--output", "json"]);
  assert.equal(reportedA.status, 0, reportedA.stderr);
  const artifactA = reportedA.json().artifactId as string;
  const stepB = steps(source, runId).find(s => s.actionId === "B")!.id;

  const cuts = [{ artifactId: artifactA, stage: "reviewed" }];
  const createArgs = ["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", JSON.stringify(cuts), "--mode", "full", "--request-id", "req-1",
    "--tag", "eval", "--output", "json"];
  const created = consumer(createArgs);
  assert.equal(created.status, 0, created.stderr);
  const facts = created.json();
  assert.deepEqual({ project: facts.project, storeSet: facts.storeSet, reused: facts.reused, mode: facts.mode },
    { project: "consumer", storeSet: "context_control-local", reused: false, mode: "full" });
  assert.ok(!created.stdout.includes(dirs.source) && !created.stdout.includes(root), "the receipt exposes no host paths");
  const snapshotRun = facts.runId as string;
  assert.notEqual(snapshotRun, runId);

  // Retry and conflict.
  const retried = consumer(createArgs);
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual([retried.json().runId, retried.json().reused], [snapshotRun, true]);
  const conflict = consumer(createArgs.map(arg => arg === "full" ? "direct" : arg));
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr + conflict.stdout, /SNAPSHOT_REQUEST_CONFLICT/);
  const badAt = consumer(["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", "{not json", "--mode", "full", "--request-id", "req-x", "--output", "json"]);
  assert.notEqual(badAt.status, 0);
  const noMode = consumer(["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", JSON.stringify(cuts), "--request-id", "req-y", "--output", "json"]);
  assert.notEqual(noMode.status, 0, "--mode is required");
  const tier = consumer([...createArgs.map(arg => arg === "req-1" ? "req-z" : arg), "--tier", "full"]);
  assert.notEqual(tier.status, 0, "--tier no longer exists");
  const badCut = consumer(["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", JSON.stringify([{ artifactId: artifactA }]), "--mode", "full", "--request-id", "req-w", "--output", "json"]);
  assert.match(badCut.stderr + badCut.stdout, /SNAPSHOT_CUT_INVALID/);

  // run show displays the snapshot source; the snapshot is listed by its tag; the source keeps its own tags.
  const shown = consumer(["run", "show", "--run", snapshotRun, "--output", "json"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(shown.json().run.snapshot, { sourceProject: "source", sourceStoreSet: "context_control-local", sourceRunId: runId, at: cuts, mode: "full" });
  assert.equal(source(["run", "show", "--run", runId, "--output", "json"]).json().run.snapshot, undefined, "an ordinary Run has no snapshot source");
  assert.deepEqual(consumer(["run", "status", "--tag", "eval", "--output", "json"]).json().runs.map((r: { runId: string }) => r.runId), [snapshotRun]);
  assert.equal(source(["run", "status", "--tag", "business", "--output", "json"]).json().total, 1);

  // Continue through the normal entry: B, which the cut does not carry, is a new task; the source Run is untouched.
  const newB = steps(consumer, snapshotRun).find(s => s.actionId === "B")!;
  assert.deepEqual([newB.status, newB.id === stepB], ["pending", false]);
  assert.equal(consumer(["run", "step", "enter", "--run", snapshotRun, "--step", newB.id]).status, 0);
  const reported = consumer(["run", "report", "--run", snapshotRun, "--step", newB.id, "--artifact", '"b from replay"', "--output", "json"]);
  assert.equal(reported.status, 0, reported.stderr);
  assert.equal(steps(consumer, snapshotRun).find(s => s.id === newB.id)!.status, "done");
  assert.notEqual(steps(source, runId).find(s => s.id === stepB)!.status, "done");

  // Export by run_id and verify offline; the export holds the continued result and the snapshot source.
  const out = join(root, "export");
  const exported = consumer(["run", "export", "--run", snapshotRun, "--out", out, "--output", "json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const verified = consumer(["run", "export", "verify", "--dir", out, "--output", "json"]);
  assert.equal(verified.status, 0, verified.stderr);
  assert.equal(verified.json().digest, exported.json().digest);
  const manifest = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
  assert.ok(manifest.records.artifacts.some((a: { stepId: string }) => a.stepId === newB.id));
  assert.deepEqual({ sourceRunId: manifest.records.run.origin.snapshot.sourceRunId, keys: Object.keys(manifest.records.run.origin) }, { sourceRunId: runId, keys: ["snapshot"] });
  const sourceExport = source(["run", "export", "--run", runId, "--out", join(root, "source-export"), "--output", "json"]);
  assert.equal(sourceExport.status, 0, sourceExport.stderr);

  // Tags change at any time, on the source and on the snapshot alike.
  const tagged = source(["run", "tag", "add", "--run", runId, "--tag", "reviewed", "--output", "json"]);
  assert.equal(tagged.status, 0, tagged.stderr);
  assert.deepEqual(tagged.json(), { runId, tags: ["business", "reviewed"], changed: true });
  const untagged = consumer(["run", "tag", "remove", "--run", snapshotRun, "--tag", "eval", "--output", "json"]);
  assert.deepEqual(untagged.json(), { runId: snapshotRun, tags: ["business"], changed: true }, "the source tag came along with the snapshot");
  assert.equal(consumer(["run", "status", "--tag", "eval", "--output", "json"]).json().total, 0);
  assert.notEqual(source(["run", "tag", "add", "--run", runId, "--tag", " bad", "--output", "json"]).status, 0);
});

test("a snapshot into a Project without review configuration is created; its review opens only under that Project's own configuration", async t => {
  const { root, dirs, cli } = await projects(t);
  const source = (args: string[]) => cli("source", args), consumer = (args: string[]) => cli("consumer", args);
  // Only the source Project defines a reviewer; the Review Slot binding is part of the source Run.
  const controlPlane = { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { reviewer: { kind: "human", name: "Reviewer", permissions: ["artifact.read", "decision.decide"] } } };
  const withControlPlane = async (project: string) => {
    const path = join(dirs[project], "config.json");
    await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, "utf8")), control_plane: controlPlane }));
  };
  await withControlPlane("source");
  await writeFile(join(dirs.source, "memory", "procedures", "reviewed.yaml"), withCurrentMemorySyntax(`!procedure
names: [snapshot-reviewed]
defines: [A reviewed graph for snapshot CLI checks.]
mode: graph
actions:
  - !action
    id: A
    description: Produce A.
    dependencies:
      - !dependency
        from: START
    actor: agent
${artifact("A result").replace("      payload:", "      review: [approval]\n      payload:")}
`));
  const binding = join(root, "review.json");
  await writeFile(binding, JSON.stringify({ reviews: { "snapshot-reviewed#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "snapshot-reviewed::approval": { actors: ["reviewer"] } } }));
  const started = source(["run", "start", "snapshot-reviewed", "--name", "reviewed run", "--review-config", binding, "--output", "json"]);
  assert.equal(started.status, 0, started.stderr);
  const runId = started.json().runId as string;
  const stepA = source(["run", "show", "--run", runId, "--output", "json"]).json().steps.find((s: { actionId: string }) => s.actionId === "A").id as string;
  assert.equal(source(["run", "step", "enter", "--run", runId, "--step", stepA]).status, 0);
  const reported = source(["run", "report", "--run", runId, "--step", stepA, "--artifact", '"a"', "--output", "json"]);
  assert.equal(reported.status, 0, reported.stderr);
  const artifactA = reported.json().artifactId as string;

  assert.equal(JSON.parse(await readFile(join(dirs.consumer, "config.json"), "utf8")).control_plane, undefined, "the consumer Project has no review configuration");
  const created = consumer(["run", "snapshot", "create", "--from-project", "source", "--source-run", runId, "--snapshot-at", JSON.stringify([{ artifactId: artifactA, stage: "submitted" }]),
    "--mode", "direct", "--request-id", "req-review", "--output", "json"]);
  assert.equal(created.status, 0, created.stderr);
  const snapshotRun = created.json().runId as string;

  // The candidate is carried, but no Round is opened and no permissions come from the source Run.
  const stepOf = (id: string) => consumer(["run", "show", "--run", id, "--output", "json"]).json().steps.find((s: { actionId: string }) => s.actionId === "A") as { id: string; status: string };
  const copied = stepOf(snapshotRun);
  assert.equal(copied.status, "running");
  const out = join(root, "review-export");
  const exported = consumer(["run", "export", "--run", snapshotRun, "--out", out, "--output", "json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const manifest = JSON.parse(await readFile(join(out, "manifest.json"), "utf8"));
  const record = manifest.records.steps.find((s: { id: string }) => s.id === copied.id);
  assert.deepEqual([record.artifact, record.reviewRounds, record.frames], [{ mode: "produce", id: artifactA }, undefined, undefined]);
  assert.equal(manifest.records.run.permissionConfig, undefined);

  // Continuing into the review fails at the ordinary entry while the consumer has no reviewer.
  const refused = consumer(["run", "step", "enter", "--run", snapshotRun, "--step", copied.id, "--output", "json"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /PERMISSION_DENIED/);
  assert.equal(stepOf(snapshotRun).status, "running");

  // Once the consumer configures the reviewer, the same entry opens the Round under the consumer's configuration.
  await withControlPlane("consumer");
  const entered = consumer(["run", "step", "enter", "--run", snapshotRun, "--step", copied.id, "--output", "json"]);
  assert.equal(entered.status, 0, entered.stderr);
  assert.equal(stepOf(snapshotRun).status, "awaiting_review");
});
