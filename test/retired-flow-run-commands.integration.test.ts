import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createCliProgram } from "../src/cli-program.js";
import { parseCli } from "../src/commands/cli-errors.js";
import { legacyFlowProject, PROJECT } from "./helpers/legacy-flow-project.js";
import { treeDigest } from "./helpers/legacy-flow-runs.js";
import { findRetiredFlowRun } from "../src/run/retired-flow-run.js";

/**
 * Retired flow Runs in a current Project, as the CLI meets them: every Run command refuses them with
 * FLOW_RUN_RETIRED and writes nothing, Run lists mark them for migration, and archive/restore still move
 * finished records (golden fixtures from the retired runtime).
 */

async function project(t: TestContext) {
  const fixture = await legacyFlowProject(t);
  const previous = { home: process.env.MEMSPHERE_HOME, project: process.env.MEMSPHERE_PROJECT, exitCode: process.exitCode };
  process.env.MEMSPHERE_HOME = fixture.f.home; process.env.MEMSPHERE_PROJECT = PROJECT;
  t.after(() => {
    for (const [key, value] of Object.entries({ MEMSPHERE_HOME: previous.home, MEMSPHERE_PROJECT: previous.project })) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    process.exitCode = previous.exitCode;
  });
  /** Run one CLI command in process and return its JSON receipt; failures are rethrown as they are. */
  const cli = async (t: TestContext, ...args: string[]): Promise<Record<string, any>> => {
    let stdout = "";
    const mock = t.mock.method(process.stdout, "write", (text: string | Uint8Array, ...rest: unknown[]) => {
      stdout += typeof text === "string" ? text : Buffer.from(text).toString("utf8");
      const callback = rest.at(-1);
      if (typeof callback === "function") callback();
      return true;
    });
    try {
      await parseCli(createCliProgram(), [process.execPath, "memsphere", ...args, "--output", "json"], { rethrow: true });
    } finally {
      mock.mock.restore();
    }
    return JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1)!);
  };
  const refused = (runId: string, state: string) => (error: any) => {
    assert.equal(error.code, "FLOW_RUN_RETIRED", String(error.message));
    assert.deepEqual(error.details, { runId, state });
    return true;
  };
  return { ...fixture, cli, refused };
}

test("Run commands refuse a flow Run with FLOW_RUN_RETIRED and leave its record untouched", async t => {
  const { p, cli, refused } = await project(t);
  const [running] = await p.restore("paths-running");
  const [done] = await p.restore("project-reviewed");
  const before = await treeDigest(p.runsRoot);
  for (const [run, state] of [[running, "running"], [done, "finished"]] as const) {
    for (const args of [
      ["run", "status", "--run", run.id],
      ["run", "show", "--run", run.id],
      ["run", "abandon", "--run", run.id],
      ["run", "report", "--run", run.id, "--artifact", "x"],
      ["run", "tag", "add", "--run", run.id, "--tag", "eval"],
      ["run", "binding", "show", "--run", run.id]
    ]) await assert.rejects(cli(t, ...args), refused(run.id, state), args.join(" "));
  }
  // A flow Review handle names its Run; review commands refuse it the same way.
  const [reviewId] = (await findRetiredFlowRun({ runsRoot: p.runsRoot, archiveRoot: p.archiveRoot }, done.id))!.reviewIds;
  assert.ok(reviewId);
  await assert.rejects(cli(t, "run", "review", "show", "--review", reviewId), refused(done.id, "finished"));
  await assert.rejects(cli(t, "memory", "read", "simple", "--run", done.id), refused(done.id, "finished"));
  assert.equal(await treeDigest(p.runsRoot), before, "a refused command writes nothing");
});

test("Run and archive lists mark flow Runs for migration", async t => {
  const { p, cli } = await project(t);
  const [running] = await p.restore("paths-running");
  const [done] = await p.restore("simple-done");
  const listed = await cli(t, "run", "status");
  const rows = new Map((listed.runs as Array<Record<string, unknown>>).map(row => [row.runId, row]));
  for (const run of [running, done]) assert.equal(rows.get(run.id)?.retiredFlow, true, run.id);

  await cli(t, "archive", "run", done.id);
  const archived = await cli(t, "run", "status", "--archived");
  assert.deepEqual((archived.runs as Array<Record<string, unknown>>).filter(row => row.runId === done.id).map(row => row.retiredFlow), [true]);
  const entries = (await cli(t, "archive", "list", "runs")).items as Array<Record<string, unknown>>;
  assert.deepEqual(entries.filter(entry => entry.id === done.id).map(entry => entry.retiredFlow), [true]);
});

test("archive moves finished flow Runs both ways and refuses a running one without side effects", async t => {
  const { p, cli, refused } = await project(t);
  const [running] = await p.restore("paths-running");
  const [done, abandoned] = await p.restore("project-reviewed");
  const record = (id: string) => readFile(join(p.runsRoot, id, `${id}.json`));
  for (const run of [done, abandoned]) {
    const before = await record(run.id);
    await cli(t, "archive", "run", run.id);
    await assert.rejects(record(run.id), { code: "ENOENT" });
    await assert.rejects(cli(t, "run", "status", "--run", run.id), refused(run.id, "archived"));
    await cli(t, "archive", "restore", "run", run.id);
    assert.deepEqual(await record(run.id), before, `${run.id} round-trips its record unchanged`);
  }
  const before = { runs: await treeDigest(p.runsRoot), archive: await treeDigest(p.archiveRoot) };
  await assert.rejects(cli(t, "archive", "run", running.id), refused(running.id, "running"));
  assert.deepEqual({ runs: await treeDigest(p.runsRoot), archive: await treeDigest(p.archiveRoot) }, before);
});
