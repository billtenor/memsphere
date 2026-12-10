import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { parseControlPlaneConfig } from "../src/control-plane/index.js";
import { reportRun, startRun } from "../src/run/store.js";
import { businessFixture } from "./helpers/business-data.js";
import { invokeCliModule } from "./helpers/cli-module.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

/**
 * The public `memsphere migrate run-flow-graph` command in a real Project: flow Runs are prepared with the flow
 * runtime, then only the CLI is used — to check, convert, and read the converted Runs back through graph commands.
 */

const exists = (path: string) => access(path).then(() => true, () => false);
const PROCEDURE = `!procedure
name: delivery
defines: [A delivery]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
  - !action { action: Finish, artifact: !artifact { name: result } }
`;

async function project(t: TestContext) {
  const f = await businessFixture(t, {});
  const memoryRoot = join(f.root, "memory"), runsRoot = join(f.root, "runs");
  await mkdir(join(memoryRoot, "procedures"), { recursive: true });
  const save = (text: string) => writeFile(join(memoryRoot, "procedures", "delivery.yaml"), withCurrentMemorySyntax(text));
  await save(PROCEDURE);
  const controlPlane = parseControlPlaneConfig({ runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: {} });
  const finished = async (name: string) => {
    const run = await startRun({ name, memoryRoot, runsRoot, procedureName: "delivery", controlPlane, language: "en" });
    await reportRun({ runsRoot, runId: run.id, artifact: { kind: "inline", value: `${name} draft` } });
    await reportRun({ runsRoot, runId: run.id, artifact: { kind: "inline", value: `${name} result` } });
    return run.id;
  };
  const env = { ...process.env, MEMSPHERE_HOME: f.home };
  /** Runs the CLI and returns stdout, stderr and the exit code, whatever the code is. */
  const cli = async (args: string[]) => {
    try { return { code: 0, ...await invokeCliModule(["--project", "test-project", ...args], f.cwd, env, "memsphere") }; }
    catch (error) {
      const failed = error as { code?: unknown; stdout?: string; stderr?: string };
      if (typeof failed.code !== "number") throw error;
      return { code: failed.code, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
    }
  };
  const json = async (args: string[]) => { const result = await cli([...args, "--output", "json"]); return { ...result, receipt: result.stdout ? JSON.parse(result.stdout) : undefined }; };
  const files = async () => (await readdir(f.root, { recursive: true })).filter(path => !path.startsWith(".runtime")).sort();
  return { f, runsRoot, save, finished, cli, json, files };
}

test("--check changes nothing; --write converts, backs up and records a manifest; graph commands read the converted Run", async t => {
  const p = await project(t);
  const id = await p.finished("First");
  const before = await p.files();
  const check = await p.json(["migrate", "run-flow-graph", "--check"]);
  assert.equal(check.code, 0);
  assert.equal(check.stderr, "");
  assert.deepEqual(check.receipt.summary, { ready: 1, resumable: 0, blocked: 0, failed: 0 });
  assert.deepEqual(check.receipt.runs.map((r: { runId: string; status: string }) => [r.runId, r.status]), [[id, "ready"]]);
  assert.deepEqual(check.receipt.nextAction.args, ["--project", "test-project", "migrate", "run-flow-graph", "--write"]);
  assert.deepEqual(await p.files(), before);

  const write = await p.json(["migrate", "run-flow-graph", "--write"]);
  assert.equal(write.code, 0);
  assert.deepEqual(write.receipt.summary, { converted: 1, resumed: 0, blocked: 0, failed: 0 });
  const backup = write.receipt.runs[0].backup as string;
  assert.ok(await exists(join(backup, `${id}.json`)));
  assert.equal(await exists(join(p.runsRoot, id)), false);
  const manifest = (await readFile(write.receipt.manifest, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(manifest.map(row => [row.runId, row.status]), [[id, "converted"]]);

  const show = await p.json(["run", "show", "--run", id]);
  assert.equal(show.code, 0);
  assert.match(show.stdout, /First result/);
  assert.equal((await p.cli(["run", "status", "--run", id])).code, 0);
  const again = await p.json(["migrate", "run-flow-graph", "--write"]);
  assert.deepEqual([again.code, again.receipt.runCount], [0, 0]);
  const text = await p.cli(["migrate", "run-flow-graph", "--check"]);
  assert.equal(text.code, 0);
});

test("a mixed batch reports each Run, exits non-zero while one is blocked, and --run narrows it", async t => {
  const p = await project(t);
  const ready = await p.finished("Ready"), blocked = await p.finished("Blocked");
  const record = join(p.runsRoot, blocked, `${blocked}.json`);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), contractVersion: 2 }));
  const check = await p.json(["migrate", "run-flow-graph", "--check"]);
  assert.equal(check.code, 1);
  assert.deepEqual(Object.fromEntries(check.receipt.runs.map((r: { runId: string; status: string }) => [r.runId, r.status])), { [ready]: "ready", [blocked]: "blocked" });
  const only = await p.json(["migrate", "run-flow-graph", "--check", "--run", ready]);
  assert.deepEqual([only.code, only.receipt.runCount], [0, 1]);
  const write = await p.json(["migrate", "run-flow-graph", "--write"]);
  assert.equal(write.code, 1);
  assert.deepEqual(write.receipt.summary, { converted: 1, resumed: 0, blocked: 1, failed: 0 });
  assert.ok(await exists(record));
  const unknown = await p.json(["migrate", "run-flow-graph", "--check", "--run", "run-missing"]);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.stdout, "");
  assert.match(unknown.stderr, /INVALID_ARGUMENT/);
});

test("argument rules, a Procedure mismatch under --write without side effects, and the Help", async t => {
  const p = await project(t);
  const id = await p.finished("Only");
  for (const args of [[], ["--check", "--write"], ["--check", "--procedure", "graph.yaml"]]) {
    const result = await p.json(["migrate", "run-flow-graph", ...args]);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.stderr, /INVALID_ARGUMENT/);
  }
  await p.save(PROCEDURE.replace("Finish", "Finish differently"));
  const before = await p.files();
  const write = await p.json(["migrate", "run-flow-graph", "--write"]);
  assert.equal(write.code, 1);
  assert.deepEqual(write.receipt.runs[0].issues.map((i: { code: string }) => i.code), ["procedure_mismatch"]);
  assert.deepEqual((await p.files()).filter(path => !path.startsWith("migrations")), before.filter(path => !path.startsWith("migrations")));
  assert.equal((await p.cli(["run", "show", "--run", id, "--output", "json"])).code === 0, true, "the legacy Run is still readable");
  const help = await p.cli(["migrate", "run-flow-graph", "--help"]);
  for (const word of ["resumable", "run_id_conflict", "procedure_mismatch", "backup", "MIGRATION_LOCKED", "--procedure"]) assert.match(help.stdout, new RegExp(word));
});
