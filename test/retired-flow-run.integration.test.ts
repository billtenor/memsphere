import assert from "node:assert/strict";
import { cp, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { assertNotRetiredFlowRun, findRetiredFlowRun, listRetiredFlowRuns, RetiredFlowRunError } from "../src/run/retired-flow-run.js";
import { legacyProject } from "./helpers/legacy-flow-runs.js";

test("flow Runs are listed from both runs roots with the state that decides their next step", async t => {
  const p = await legacyProject(t);
  const [running] = await p.restore("paths-running");
  const [done, abandoned] = await p.restore("project-reviewed");
  const [archived] = await p.restore("simple-final", { count: 1 });
  await mkdir(join(p.archiveRoot, "runs"), { recursive: true });
  await rename(join(p.runsRoot, archived.id), join(p.archiveRoot, "runs", archived.id));
  const roots = { runsRoot: p.runsRoot, archiveRoot: p.archiveRoot };

  const listed = await listRetiredFlowRuns(roots);
  const byId = new Map(listed.map(run => [run.id, run]));
  assert.deepEqual(listed.map(run => run.id), [running.id, done.id, abandoned.id, archived.id].sort());
  assert.equal(byId.get(running.id)!.state, "running");
  assert.equal(byId.get(done.id)!.state, "finished");
  assert.equal(byId.get(done.id)!.status, "done");
  assert.equal(byId.get(done.id)!.name, "Reviewed in flow");
  assert.equal(byId.get(abandoned.id)!.state, "finished");
  assert.equal(byId.get(abandoned.id)!.status, "abandoned");
  assert.equal(byId.get(archived.id)!.state, "archived");
  assert.ok(byId.get(done.id)!.procedureName);
  assert.deepEqual((await listRetiredFlowRuns(roots, "archived")).map(run => run.id), [archived.id]);

  assert.equal((await findRetiredFlowRun(roots, running.id))?.state, "running");
  assert.equal(await findRetiredFlowRun(roots, "run-20990101-000000z-missing0"), undefined);
  await assert.rejects(assertNotRetiredFlowRun(roots, done.id),
    (error: unknown) => error instanceof RetiredFlowRunError && error.code === "FLOW_RUN_RETIRED"
      && error.details.runId === done.id && error.details.state === "finished");
  await assertNotRetiredFlowRun(roots, "run-20990101-000000z-missing0");
});

test("a damaged record is still recognized, and a Run under both roots keeps the discovery conflict", async t => {
  const p = await legacyProject(t);
  const [done] = await p.restore("simple-done");
  const roots = { runsRoot: p.runsRoot, archiveRoot: p.archiveRoot };
  await writeFile(join(p.runsRoot, done.id, `${done.id}.json`), "{ not json");
  const damaged = await findRetiredFlowRun(roots, done.id);
  assert.equal(damaged?.state, "running");
  assert.equal(damaged?.status, undefined);

  await mkdir(join(p.archiveRoot, "runs"), { recursive: true });
  await cp(join(p.runsRoot, done.id), join(p.archiveRoot, "runs", done.id), { recursive: true });
  const [both] = await listRetiredFlowRuns(roots);
  assert.equal(both.entry.location, "active");
  assert.deepEqual(both.entry.issues.map(issue => issue.code), ["invalid_run_record"]);
});
