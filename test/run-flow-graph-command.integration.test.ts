import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { legacyFlowProject, PROJECT, TARGET, TARGET_STORE_SET } from "./helpers/legacy-flow-project.js";
import { treeDigest } from "./helpers/legacy-flow-runs.js";
import { migrateRunFlowGraphCommand, type RunFlowGraphOptions } from "../src/commands/migrate-run-flow-graph.js";
import { migratedRunId } from "../src/migration/run-flow-graph.js";
import { openResolvedGroup, resolveStoreSetGroup } from "../src/snapshot/stores.js";

/**
 * The command on real Projects: the legacy Runs of the current Project are exported into another registered Project,
 * resolved and opened as run snapshot does, and the current Project is never written.
 */

const FLOW = `!procedure
name: simple
defines: [A simple delivery]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
  - !action { action: Finish, artifact: !artifact { name: result, final: true } }
`;
const exists = (path: string) => access(path).then(() => true, () => false);

async function exportable(t: TestContext) {
  const fixture = await legacyFlowProject(t);
  await fixture.p.write("procedures", "simple", FLOW);
  await fixture.publishGraph("simple", FLOW);
  const run = await fixture.p.start("simple", { name: "legacy run" });
  await fixture.p.report(run.id, "a draft");
  await fixture.p.report(run.id, "the result");
  const previous = { home: process.env.MEMSPHERE_HOME, project: process.env.MEMSPHERE_PROJECT, exitCode: process.exitCode };
  process.env.MEMSPHERE_HOME = fixture.f.home; process.env.MEMSPHERE_PROJECT = PROJECT;
  t.after(() => {
    for (const [key, value] of Object.entries({ MEMSPHERE_HOME: previous.home, MEMSPHERE_PROJECT: previous.project })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    process.exitCode = previous.exitCode;
  });
  const migrate = async (options: RunFlowGraphOptions) => (await migrateRunFlowGraphCommand(options)).facts() as Record<string, any>;
  /** The converted Run as the target StoreSet holds it. */
  const targetRun = async (runId: string, storeSet?: string) => {
    const group = await resolveStoreSetGroup({ project: TARGET, ...(storeSet ? { storeSet } : {}) }, { home: fixture.f.home, label: "Target" });
    return (await (await openResolvedGroup(group, false)).stores.run.get({}, runId))?.value as { id: string; name: string; status: string } | undefined;
  };
  return { ...fixture, run, migrate, targetRun, runId: migratedRunId(PROJECT, run.id) };
}

test("--check writes nothing anywhere; --write exports into the target Project under a new id and the source stays as it is; a rerun reuses it", async t => {
  const { f, targetRoot, run, runId, migrate, targetRun } = await exportable(t);
  const source = await treeDigest(f.root), target = await treeDigest(targetRoot);
  const check = await migrate({ check: true, toProject: TARGET });
  assert.deepEqual([check.mode, check.target, check.summary], ["check", { project: TARGET, storeSet: "context_control-local" }, { ready: 1, converted: 0, blocked: 0, failed: 0 }]);
  assert.deepEqual(check.runs.map((r: any) => [r.runId, r.status, r.targetRunId]), [[run.id, "ready", runId]]);
  assert.deepEqual(check.nextAction.args, ["--project", PROJECT, "migrate", "run-flow-graph", "--write", "--to-project", TARGET, "--to-store-set", "context_control-local"]);
  assert.deepEqual([await treeDigest(f.root), await treeDigest(targetRoot)], [source, target], "--check writes neither Project");

  const write = await migrate({ write: true, toProject: TARGET });
  assert.deepEqual(write.runs.map((r: any) => [r.runId, r.status, r.targetRunId, r.reused]), [[run.id, "converted", runId, undefined]]);
  assert.equal(process.exitCode ?? 0, 0);
  assert.equal(await treeDigest(f.root), source, "the source Project is never written");
  assert.deepEqual(await targetRun(runId), { ...(await targetRun(runId)), id: runId, name: "legacy run", status: "done" });

  const again = await migrate({ write: true, toProject: TARGET });
  assert.deepEqual(again.runs.map((r: any) => [r.status, r.targetRunId, r.reused]), [["converted", runId, true]]);
  assert.equal(await treeDigest(f.root), source);
});

test("--to-store-set exports into that StoreSet of the target; its folders are created only by --write", async t => {
  const { f, targetRoot, run, runId, migrate, targetRun } = await exportable(t);
  const folder = join(targetRoot, "data", TARGET_STORE_SET);
  const check = await migrate({ check: true, toProject: TARGET, toStoreSet: TARGET_STORE_SET, run: [run.id] });
  assert.deepEqual([check.target, check.runs.map((r: any) => r.status)], [{ project: TARGET, storeSet: TARGET_STORE_SET }, ["ready"]]);
  assert.deepEqual(check.nextAction.args, ["--project", PROJECT, "migrate", "run-flow-graph", "--write", "--to-project", TARGET, "--to-store-set", TARGET_STORE_SET, "--run", run.id]);
  assert.equal(await exists(folder), false);
  const source = await treeDigest(f.root);
  const write = await migrate({ write: true, toProject: TARGET, toStoreSet: TARGET_STORE_SET });
  assert.deepEqual(write.runs.map((r: any) => [r.status, r.targetRunId]), [["converted", runId]]);
  assert.equal((await targetRun(runId, TARGET_STORE_SET))?.status, "done");
  assert.equal(await targetRun(runId), undefined, "the active StoreSet of the target is not written");
  assert.equal(await treeDigest(f.root), source);
});

test("an unreadable --procedure file is reported before the Project is read", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "run-flow-graph-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, toProject: "q", procedure: join(dir, "missing.yaml"), run: ["a"] }), (error: any) => error.code === "INPUT_UNREADABLE");
});

test("the target must be another Project", async t => {
  const { f, migrate } = await exportable(t);
  const source = await treeDigest(f.root);
  for (const options of [{ check: true }, { write: true }])
    await assert.rejects(migrate({ ...options, toProject: PROJECT }), (error: any) => error.code === "INVALID_ARGUMENT" && error.issues[0].path[0] === "--to-project");
  await assert.rejects(migrate({ check: true, toProject: "no-such-project" }), (error: any) => error.code === "SNAPSHOT_PROJECT_NOT_FOUND");
  assert.equal(await treeDigest(f.root), source);
});
