import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readProjectConfig } from "../src/config.js";
import { openContextControl } from "../src/project/context-control.js";
import { storeConfigFingerprint } from "../src/snapshot/stores.js";
import { migrateRunFlowGraph } from "../src/migration/run-flow-graph.js";
import { convertFlowProcedureToGraph } from "../src/migration/procedure-flow-graph.js";
import { businessFixture } from "./helpers/business-data.js";
import { invokeCliModule } from "./helpers/cli-module.js";
import { legacyProject } from "./helpers/legacy-flow-runs.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

/**
 * The public `memsphere migrate run-flow-graph` command in a real Project: finished flow Runs are prepared with the
 * flow runtime, then the real command tree converts them and the ordinary graph commands read them back.
 */

const PROJECT = "test-project";
const exists = (path: string) => access(path).then(() => true, () => false);
const PROCEDURE = `!procedure
name: delivery
defines: [A delivery]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
  - !action { action: Finish, artifact: !artifact { name: result } }
`;
type Status = { runId: string; status: string; issues: Array<{ code: string }>; backup?: string };

async function project(t: TestContext) {
  const f = await businessFixture(t, {});
  const config = await readProjectConfig(PROJECT, f.home);
  const roots = { memoryRoot: config.memoryRoot, runsRoot: config.runsRoot, archiveRoot: config.archiveRoot };
  const p = await legacyProject(t, { projectRoot: f.root, roots });
  await p.write("procedures", "delivery", PROCEDURE);
  const finished = async (name: string) => {
    const run = await p.start("delivery", { name });
    await p.report(run.id, `${name} draft`);
    await p.report(run.id, `${name} result`);
    return run.id;
  };
  const env = { ...process.env, MEMSPHERE_HOME: f.home };
  /** The CLI's stdout, stderr and exit code, whatever the code is. */
  const cli = async (...args: string[]) => {
    try { return { code: 0, ...await invokeCliModule(["--project", PROJECT, ...args], f.cwd, env, "memsphere") }; }
    catch (error) {
      const failed = error as { code?: unknown; stdout?: string; stderr?: string };
      if (typeof failed.code !== "number") throw error;
      return { code: failed.code, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
    }
  };
  const json = async (...args: string[]) => {
    const result = await cli(...args, "--output", "json");
    return { ...result, receipt: result.stdout ? JSON.parse(result.stdout) as Record<string, any> : undefined };
  };
  const statuses = (receipt: Record<string, any>) => Object.fromEntries((receipt.runs as Status[]).map(r => [r.runId, r.status]));
  const language = async (value: "en" | "zh-CN") => {
    const path = join(f.home, "config.json");
    const current = await readFile(path, "utf8").then(text => JSON.parse(text), () => ({}));
    await writeFile(path, JSON.stringify({ ...current, language: value }));
  };
  /** Every path under the Project with its content digest; `.runtime` and the given folders are left out. */
  const tree = async (skip = ["migrations", ".runtime"]) => {
    const rows: string[] = [];
    for (const path of (await readdir(f.root, { recursive: true })).sort()) {
      if (skip.some(prefix => path === prefix || path.startsWith(prefix + "/") || path.startsWith(prefix + "\\"))) continue;
      const full = join(f.root, path);
      rows.push((await lstat(full)).isDirectory() ? `${path}/` : `${path} ${createHash("sha256").update(await readFile(full)).digest("hex")}`);
    }
    return rows;
  };
  /** A converted graph Run's Step id for one Action, read from the Project's graph Stores. */
  const stepOf = async (runId: string, actionId: string) => {
    const service = (await openContextControl(f.root))!;
    return (await service.inspect(runId)).steps.find(step => step.source?.actionId === actionId)!.id;
  };
  /** Publish one Run and stop before moving it, which is what an interrupted --write leaves behind. */
  const interrupt = async (runId: string) => {
    const result = await migrateRunFlowGraph({ projectRoot: f.root, ...roots,
      target: { open: async write => (await openContextControl(f.root, write).catch(() => undefined))?.stores, fingerprint: () => storeConfigFingerprint(PROJECT, f.home) },
      procedure: { project: p.project }, now: () => new Date(), hooks: { afterPublish: () => { throw new Error("killed"); } } }, { mode: "write", runIds: [runId] });
    assert.deepEqual(result.runs.map(r => [r.status, r.effects?.graphPublished]), [["failed", true]]);
  };
  return { f, p, config, finished, cli, json, statuses, language, tree, stepOf, interrupt };
}

test("--check changes nothing; --write converts and backs up; status, show, artifact and archive commands read the old Run id, also after a rerun", async t => {
  const c = await project(t);
  const id = await c.finished("First");
  const before = await c.tree([".runtime"]);
  const check = await c.json("migrate", "run-flow-graph", "--check");
  assert.deepEqual([check.code, check.stderr], [0, ""]);
  assert.deepEqual(check.receipt!.summary, { ready: 1, resumable: 0, blocked: 0, failed: 0 });
  assert.deepEqual(c.statuses(check.receipt!), { [id]: "ready" });
  assert.deepEqual(check.receipt!.nextAction.args, ["--project", PROJECT, "migrate", "run-flow-graph", "--write"]);
  assert.deepEqual(await c.tree([".runtime"]), before, "--check writes nothing, not even the migration folder");

  const write = await c.json("migrate", "run-flow-graph", "--write");
  assert.deepEqual([write.code, write.stderr], [0, ""]);
  assert.deepEqual(write.receipt!.summary, { converted: 1, resumed: 0, blocked: 0, failed: 0 });
  const backup = (write.receipt!.runs as Status[])[0].backup!;
  assert.ok(await exists(join(backup, `${id}.json`)));
  assert.equal(await exists(join(c.config.runsRoot, id)), false);
  const manifest = (await readFile(write.receipt!.manifest, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(manifest.map(row => [row.runId, row.status]), [[id, "converted"]]);

  const readBack = async () => {
    const status = await c.json("run", "status", "--run", id);
    assert.deepEqual([status.code, status.stderr], [0, ""]);
    assert.match(status.stdout, /"done"/);
    const show = await c.json("run", "show", "--run", id);
    assert.deepEqual([show.code, show.stderr], [0, ""]);
    assert.match(show.stdout, /First/);
    const artifact = await c.json("run", "artifact", "show", "--run", id, "--step", await c.stepOf(id, "step_2"));
    assert.deepEqual([artifact.code, artifact.stderr], [0, ""]);
    assert.match(artifact.stdout, /First result/);
    return show.receipt;
  };
  const shown = await readBack();
  const again = await c.json("migrate", "run-flow-graph", "--write");
  assert.deepEqual([again.code, again.receipt!.runCount, again.receipt!.manifest], [0, 0, undefined]);
  assert.deepEqual(await readBack(), shown, "a rerun changes nothing");

  assert.equal((await c.cli("archive", "run", id)).code, 0);
  const archived = await c.json("archive", "list", "runs");
  assert.equal(archived.code, 0);
  assert.match(archived.stdout, new RegExp(id));
  assert.equal((await c.cli("archive", "restore", "run", id)).code, 0);
  assert.doesNotMatch((await c.json("archive", "list", "runs")).stdout, new RegExp(id));
  await readBack();
});

test("a mixed batch of ready, resumable and blocked Runs, by default and with --run, reports each Run and exits non-zero while one is blocked", async t => {
  const c = await project(t);
  const ready = await c.finished("Ready"), resumable = await c.finished("Resumable"), blocked = await c.finished("Blocked");
  await c.interrupt(resumable);
  const record = join(c.config.runsRoot, blocked, `${blocked}.json`);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), contractVersion: 2 }));

  const check = await c.json("migrate", "run-flow-graph", "--check");
  assert.deepEqual([check.code, check.stderr], [1, ""], "a non-zero exit still prints the receipt on stdout");
  assert.deepEqual(c.statuses(check.receipt!), { [ready]: "ready", [resumable]: "resumable", [blocked]: "blocked" });
  assert.deepEqual(check.receipt!.summary, { ready: 1, resumable: 1, blocked: 1, failed: 0 });
  assert.deepEqual((check.receipt!.runs as Status[]).find(r => r.runId === blocked)!.issues.map(i => i.code), ["legacy_run_contract"]);

  const narrowed = await c.json("migrate", "run-flow-graph", "--check", "--run", resumable, "--run", blocked);
  assert.deepEqual([narrowed.code, narrowed.receipt!.runCount], [1, 2]);
  assert.deepEqual(c.statuses(narrowed.receipt!), { [resumable]: "resumable", [blocked]: "blocked" });
  const selected = await c.json("migrate", "run-flow-graph", "--write", "--run", blocked, "--run", resumable);
  assert.deepEqual([selected.code, selected.stderr], [1, ""]);
  assert.deepEqual(c.statuses(selected.receipt!), { [resumable]: "resumed", [blocked]: "blocked" });

  const rest = await c.json("migrate", "run-flow-graph", "--write");
  assert.deepEqual([rest.code, rest.stderr], [1, ""]);
  assert.deepEqual(c.statuses(rest.receipt!), { [ready]: "converted", [blocked]: "blocked" });
  assert.deepEqual(rest.receipt!.summary, { converted: 1, resumed: 0, blocked: 1, failed: 0 });
  assert.ok(await exists(record), "a blocked Run stays where it is");
  for (const id of [ready, resumable]) assert.equal((await c.cli("run", "status", "--run", id)).code, 0);
});

test("command-level errors go to stderr without a receipt; a procedure_mismatch under --write changes neither the source nor the Stores", async t => {
  const c = await project(t);
  const id = await c.finished("Only"), other = await c.finished("Other");
  for (const args of [[], ["--check", "--write"], ["--check", "--procedure", "graph.yaml"], ["--check", "--procedure", "graph.yaml", "--run", id, "--run", other], ["--check", "--run", "run-missing"]]) {
    const result = await c.json("migrate", "run-flow-graph", ...args);
    assert.deepEqual([result.code, result.stdout], [1, ""], args.join(" "));
    assert.match(result.stderr, /INVALID_ARGUMENT/);
  }
  const unreadable = await c.json("migrate", "run-flow-graph", "--check", "--procedure", join(c.f.directory, "missing.yaml"), "--run", id);
  assert.deepEqual([unreadable.code, unreadable.stdout], [1, ""]);
  assert.match(unreadable.stderr, /INPUT_UNREADABLE/);

  const lock = join(c.f.root, "migrations", "run-flow-graph.lock");
  await mkdir(join(c.f.root, "migrations"), { recursive: true });
  await writeFile(lock, JSON.stringify({ pid: 1, hostname: "elsewhere", startedAt: "2026-12-10T00:00:00.000Z" }));
  const locked = await c.json("migrate", "run-flow-graph", "--write");
  assert.deepEqual([locked.code, locked.stdout], [1, ""]);
  assert.match(locked.stderr, /MIGRATION_LOCKED/);
  assert.match(locked.stderr, /run-flow-graph\.lock/);
  assert.equal((await c.json("migrate", "run-flow-graph", "--check")).code, 0, "--check does not take the lock");
  assert.ok(await exists(lock));
  await rm(lock);

  // The Project's Procedure now differs from what the Runs froze, and so does a --procedure file.
  await c.p.write("procedures", "delivery", PROCEDURE.replace("Finish", "Finish differently"));
  const graphFile = join(c.f.directory, "graph.yaml");
  const converted = convertFlowProcedureToGraph(withCurrentMemorySyntax(PROCEDURE.replace("Draft", "Draft differently")));
  assert.equal(converted.status, "ready");
  await writeFile(graphFile, (converted as { outputText: string }).outputText);
  const before = await c.tree();
  for (const args of [["--write"], ["--write", "--run", id, "--procedure", graphFile]]) {
    const write = await c.json("migrate", "run-flow-graph", ...args);
    assert.deepEqual([write.code, write.stderr], [1, ""], args.join(" "));
    assert.ok((write.receipt!.runs as Status[]).every(r => r.status === "blocked" && r.issues.length > 0 && r.issues.every(i => i.code === "procedure_mismatch")));
    assert.equal(write.receipt!.manifest, undefined);
    assert.deepEqual(await c.tree(), before, "no source file moved and no Store record created");
  }
});

test("receipts render as text and JSON in en and zh-CN, errors follow the language, and the Help renders", async t => {
  const c = await project(t);
  const id = await c.finished("Bilingual");
  const errors: Record<string, string> = {};
  for (const language of ["en", "zh-CN"] as const) {
    await c.language(language);
    const text = await c.cli("migrate", "run-flow-graph", "--check");
    assert.deepEqual([text.code, text.stderr], [0, ""], language);
    assert.match(text.stdout, new RegExp(id));
    assert.match(text.stdout, /ready/);
    assert.throws(() => JSON.parse(text.stdout), "text output is not JSON");
    const json = await c.json("migrate", "run-flow-graph", "--check");
    assert.deepEqual([json.code, json.stderr, json.receipt!.mode, json.receipt!.runCount], [0, "", "check", 1], language);
    const error = await c.cli("migrate", "run-flow-graph");
    assert.deepEqual([error.code, error.stdout], [1, ""], language);
    assert.match(error.stderr, /INVALID_ARGUMENT/);
    errors[language] = error.stderr;
  }
  assert.match(errors["zh-CN"], /错误/);
  assert.doesNotMatch(errors.en, /错误/);

  await c.language("en");
  const written = await c.cli("migrate", "run-flow-graph", "--write");
  assert.deepEqual([written.code, written.stderr], [0, ""]);
  assert.match(written.stdout, /converted/);

  const help = await c.cli("migrate", "run-flow-graph", "--help");
  assert.equal(help.code, 0);
  for (const word of ["--check", "--write", "--run <id>", "--procedure <file>", "resumable", "resumed", "run_id_conflict", "procedure_mismatch",
    "procedure_unavailable", "legacy_run_contract", "backup", "manifest.jsonl", "MIGRATION_LOCKED"]) assert.ok(help.stdout.includes(word), word);
});
