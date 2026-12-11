import assert from "node:assert/strict";
import { access, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openContextControl } from "../src/project/context-control.js";
import { invokeCliModule } from "./helpers/cli-module.js";
import { legacyFlowProject, PROJECT, TARGET, TARGET_STORE_SET } from "./helpers/legacy-flow-project.js";
import { treeDigest } from "./helpers/legacy-flow-runs.js";

/**
 * The public `memsphere migrate run-flow-graph` command on real Projects: finished flow Runs are prepared with the flow
 * runtime in one Project, the real command tree exports them into another Project, and the ordinary graph commands
 * of that Project read them back. The source Project is never written.
 */

const exists = (path: string) => access(path).then(() => true, () => false);
const PROCEDURE = `!procedure
name: delivery
defines: [A delivery]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
  - !action { action: Finish, artifact: !artifact { name: result } }
`;
type Status = { runId: string; status: string; targetRunId?: string; reused?: boolean; issues: Array<{ code: string }> };

async function project(t: TestContext) {
  const { f, p, config, publishGraph, targetRoot } = await legacyFlowProject(t);
  await p.write("procedures", "delivery", PROCEDURE);
  await publishGraph("delivery", PROCEDURE);
  const finished = async (name: string) => {
    const run = await p.start("delivery", { name });
    await p.report(run.id, `${name} draft`);
    await p.report(run.id, `${name} result`);
    return run.id;
  };
  const env = { ...process.env, MEMSPHERE_HOME: f.home };
  /** The CLI's stdout, stderr and exit code in one Project, whatever the code is. The embedded target is used from its own repository. */
  const cliIn = async (projectName: string, ...args: string[]) => {
    try { return { code: 0, ...await invokeCliModule(["--project", projectName, ...args], projectName === TARGET ? targetRoot : f.cwd, env, "memsphere") }; }
    catch (error) {
      const failed = error as { code?: unknown; stdout?: string; stderr?: string };
      if (typeof failed.code !== "number") throw error;
      return { code: failed.code, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
    }
  };
  const cli = (...args: string[]) => cliIn(PROJECT, ...args);
  const jsonIn = async (projectName: string, ...args: string[]) => {
    const result = await cliIn(projectName, ...args, "--output", "json");
    return { ...result, receipt: result.stdout ? JSON.parse(result.stdout) as Record<string, any> : undefined };
  };
  const migrate = (...args: string[]) => jsonIn(PROJECT, "migrate", "run-flow-graph", ...args);
  const statuses = (receipt: Record<string, any>) => Object.fromEntries((receipt.runs as Status[]).map(r => [r.runId, r.status]));
  const targetIds = (receipt: Record<string, any>) => Object.fromEntries((receipt.runs as Status[]).map(r => [r.runId, r.targetRunId]));
  const language = async (value: "en" | "zh-CN") => {
    const path = join(f.home, "config.json");
    const current = await readFile(path, "utf8").then(text => JSON.parse(text), () => ({}));
    await writeFile(path, JSON.stringify({ ...current, language: value }));
  };
  /** Digests of the source Project's files (legacy Runs, Memory, Stores) and of the target Project's; `.runtime` is left out. */
  const trees = async () => [await treeDigest(f.root, [".runtime"]), await treeDigest(targetRoot, [".runtime"])];
  /** A converted graph Run's Step id and accepted Artifact id for one Action, read from the target's active graph Stores. */
  const stepOf = async (runId: string, actionId: string) => {
    const service = (await openContextControl(targetRoot))!;
    const step = (await service.inspect(runId)).steps.find(item => item.source?.actionId === actionId)!;
    return { stepId: step.id, artifactId: (step.artifact as { id: string }).id };
  };
  return { f, p, config, targetRoot, publishGraph, finished, cli, cliIn, jsonIn, migrate, statuses, targetIds, language, trees, stepOf };
}

test("--check writes nothing; --write exports into the target Project under a new id; its run, artifact and archive commands read it, also after a rerun", async t => {
  const c = await project(t);
  const id = await c.finished("First");
  const [source, target] = await c.trees();
  const check = await c.migrate("--check", "--to-project", TARGET);
  assert.deepEqual([check.code, check.stderr], [0, ""]);
  assert.deepEqual(check.receipt!.summary, { ready: 1, converted: 0, blocked: 0, failed: 0 });
  assert.deepEqual(c.statuses(check.receipt!), { [id]: "ready" });
  const newId = c.targetIds(check.receipt!)[id]!;
  assert.match(newId, /^run-[0-9a-f-]{36}$/);
  assert.notEqual(newId, id);
  assert.deepEqual(check.receipt!.nextAction.args, ["--project", PROJECT, "migrate", "run-flow-graph", "--write", "--to-project", TARGET, "--to-store-set", "context_control-local"]);
  assert.deepEqual(await c.trees(), [source, target], "--check writes neither Project");

  const write = await c.migrate("--write", "--to-project", TARGET);
  assert.deepEqual([write.code, write.stderr], [0, ""]);
  assert.deepEqual(write.receipt!.summary, { converted: 1, blocked: 0, failed: 0 });
  assert.deepEqual(c.targetIds(write.receipt!), { [id]: newId });
  assert.equal((await c.trees())[0], source, "the source Project is never written");

  const inTarget = (...args: string[]) => c.jsonIn(TARGET, ...args);
  const readBack = async () => {
    const status = await inTarget("run", "status", "--run", newId);
    assert.deepEqual([status.code, status.stderr], [0, ""]);
    assert.match(status.stdout, /"done"/);
    const show = await inTarget("run", "show", "--run", newId);
    assert.deepEqual([show.code, show.stderr], [0, ""]);
    assert.match(show.stdout, /First/);
    const { stepId, artifactId } = await c.stepOf(newId, "step_2");
    const listed = await inTarget("run", "artifact", "show", "--run", newId, "--step", stepId);
    assert.deepEqual([listed.code, listed.stderr], [0, ""]);
    assert.deepEqual(listed.receipt!.items.map((item: { artifactId: string; name: string }) => [item.artifactId, item.name]), [[artifactId, "result"]]);
    const artifact = await inTarget("run", "artifact", "show", "--run", newId, "--artifact", artifactId);
    assert.deepEqual([artifact.code, artifact.stderr, artifact.receipt!.content], [0, "", "First result"]);
    return show.receipt;
  };
  const shown = await readBack();
  const again = await c.migrate("--write", "--to-project", TARGET);
  assert.deepEqual([again.code, again.receipt!.runs.map((r: Status) => [r.status, r.targetRunId, r.reused])], [0, [["converted", newId, true]]]);
  assert.deepEqual(await readBack(), shown, "a rerun changes nothing");
  assert.equal((await c.trees())[0], source);
  assert.ok(await exists(join(c.config.runsRoot, id, `${id}.json`)), "the legacy Run stays where it was");

  assert.equal((await c.cliIn(TARGET, "archive", "run", newId)).code, 0);
  const archived = await inTarget("archive", "list", "runs");
  assert.equal(archived.code, 0);
  assert.match(archived.stdout, new RegExp(newId));
  assert.equal((await c.cliIn(TARGET, "archive", "restore", "run", newId)).code, 0);
  assert.doesNotMatch((await inTarget("archive", "list", "runs")).stdout, new RegExp(newId));
  await readBack();
});

test("a mixed batch, by default and with --run, reports each Run, reuses converted ones and exits non-zero while one is blocked", async t => {
  const c = await project(t);
  const ready = await c.finished("Ready"), converted = await c.finished("Converted"), blocked = await c.finished("Blocked");
  assert.equal((await c.migrate("--write", "--to-project", TARGET, "--run", converted)).code, 0);
  const record = join(c.config.runsRoot, blocked, `${blocked}.json`);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), contractVersion: 2 }));

  const check = await c.migrate("--check", "--to-project", TARGET);
  assert.deepEqual([check.code, check.stderr], [1, ""], "a non-zero exit still prints the receipt on stdout");
  assert.deepEqual(c.statuses(check.receipt!), { [ready]: "ready", [converted]: "converted", [blocked]: "blocked" });
  assert.deepEqual(check.receipt!.summary, { ready: 1, converted: 1, blocked: 1, failed: 0 });
  assert.deepEqual((check.receipt!.runs as Status[]).find(r => r.runId === blocked)!.issues.map(i => i.code), ["legacy_run_contract"]);

  const narrowed = await c.migrate("--check", "--to-project", TARGET, "--run", converted, "--run", blocked);
  assert.deepEqual([narrowed.code, narrowed.receipt!.runCount], [1, 2]);
  const selected = await c.migrate("--write", "--to-project", TARGET, "--run", blocked, "--run", ready);
  assert.deepEqual([selected.code, selected.stderr], [1, ""]);
  assert.deepEqual(c.statuses(selected.receipt!), { [ready]: "converted", [blocked]: "blocked" });
  const rest = await c.migrate("--write", "--to-project", TARGET);
  assert.deepEqual(rest.receipt!.summary, { converted: 2, blocked: 1, failed: 0 });
  assert.ok((rest.receipt!.runs as Status[]).filter(r => r.status === "converted").every(r => r.reused === true));
  for (const id of [ready, converted]) assert.equal((await c.cliIn(TARGET, "run", "status", "--run", c.targetIds(rest.receipt!)[id]!)).code, 0);
});

test("a legacy Run changed after its export conflicts on rerun: the export is kept and the command exits non-zero", async t => {
  const c = await project(t);
  const ready = await c.finished("Ready");
  assert.equal((await c.migrate("--write", "--to-project", TARGET, "--run", ready)).code, 0);
  await writeFile(join(c.config.runsRoot, ready, "note.txt"), "added later");
  const conflict = await c.migrate("--write", "--to-project", TARGET, "--run", ready);
  assert.deepEqual([conflict.code, (conflict.receipt!.runs as Status[]).map(r => [r.status, r.issues.map(i => i.code)])], [1, [["blocked", ["run_id_conflict"]]]]);
});

test("--to-store-set exports into that StoreSet of the target", async t => {
  const c = await project(t);
  const id = await c.finished("Elsewhere");
  const write = await c.migrate("--write", "--to-project", TARGET, "--to-store-set", TARGET_STORE_SET);
  assert.deepEqual([write.code, write.stderr, write.receipt!.target], [0, "", { project: TARGET, storeSet: TARGET_STORE_SET }]);
  assert.deepEqual(c.statuses(write.receipt!), { [id]: "converted" });
  assert.ok(await exists(join(c.targetRoot, "data", TARGET_STORE_SET)));
  const again = await c.migrate("--check", "--to-project", TARGET, "--to-store-set", TARGET_STORE_SET);
  assert.deepEqual(again.receipt!.runs.map((r: Status) => [r.status, r.reused]), [["converted", true]]);
  const active = await c.migrate("--check", "--to-project", TARGET);
  assert.deepEqual(c.statuses(active.receipt!), { [id]: "ready" }, "the active StoreSet of the target was not written");
});

test("command-level errors go to stderr without a receipt; a procedure_mismatch under --write changes neither Project", async t => {
  const c = await project(t);
  const id = await c.finished("Only"), other = await c.finished("Other");
  for (const args of [["--check"], ["--to-project", TARGET], ["--check", "--write", "--to-project", TARGET], ["--check", "--to-project", PROJECT], ["--write", "--to-project", PROJECT],
    ["--check", "--to-project", TARGET, "--procedure", "graph.yaml"], ["--check", "--to-project", TARGET, "--procedure", "graph.yaml", "--run", id, "--run", other],
    ["--check", "--to-project", TARGET, "--run", "run-missing"]]) {
    const result = await c.migrate(...args);
    assert.deepEqual([result.code, result.stdout], [1, ""], args.join(" "));
    assert.match(result.stderr, /INVALID_ARGUMENT/, args.join(" "));
  }
  const unreadable = await c.migrate("--check", "--to-project", TARGET, "--procedure", join(c.f.directory, "missing.yaml"), "--run", id);
  assert.deepEqual([unreadable.code, unreadable.stdout], [1, ""]);
  assert.match(unreadable.stderr, /INPUT_UNREADABLE/);

  // The Project's Procedure now differs from what the Runs froze, and so does a --procedure file.
  const graphFile = join(c.f.directory, "graph.yaml");
  await writeFile(graphFile, await c.publishGraph("delivery", PROCEDURE.replace("Draft", "Draft differently")));
  await c.publishGraph("delivery", PROCEDURE.replace("Finish", "Finish differently"));
  const before = await c.trees();
  for (const args of [["--write"], ["--write", "--run", id, "--procedure", graphFile]]) {
    const write = await c.migrate(...args, "--to-project", TARGET);
    assert.deepEqual([write.code, write.stderr], [1, ""], args.join(" "));
    assert.ok((write.receipt!.runs as Status[]).every(r => r.status === "blocked" && r.issues.length > 0 && r.issues.every(i => i.code === "procedure_mismatch")));
    assert.deepEqual(await c.trees(), before, "nothing written in either Project");
  }
});

test("receipts render as text and JSON in en and zh-CN, errors follow the language, and the Help renders", async t => {
  const c = await project(t);
  const id = await c.finished("Bilingual");
  const errors: Record<string, string> = {};
  for (const language of ["en", "zh-CN"] as const) {
    await c.language(language);
    const text = await c.cli("migrate", "run-flow-graph", "--check", "--to-project", TARGET);
    assert.deepEqual([text.code, text.stderr], [0, ""], language);
    assert.match(text.stdout, new RegExp(id));
    assert.match(text.stdout, /ready/);
    assert.throws(() => JSON.parse(text.stdout), "text output is not JSON");
    const json = await c.migrate("--check", "--to-project", TARGET);
    assert.deepEqual([json.code, json.stderr, json.receipt!.mode, json.receipt!.runCount], [0, "", "check", 1], language);
    const error = await c.cli("migrate", "run-flow-graph", "--check");
    assert.deepEqual([error.code, error.stdout], [1, ""], language);
    assert.match(error.stderr, /INVALID_ARGUMENT/);
    errors[language] = error.stderr;
  }
  assert.match(errors["zh-CN"], /错误/);
  assert.doesNotMatch(errors.en, /错误/);

  await c.language("en");
  const written = await c.cli("migrate", "run-flow-graph", "--write", "--to-project", TARGET);
  assert.deepEqual([written.code, written.stderr], [0, ""]);
  assert.match(written.stdout, /converted/);

  const help = await c.cli("migrate", "run-flow-graph", "--help");
  assert.equal(help.code, 0);
  for (const word of ["--check", "--write", "--to-project <project>", "--to-store-set <id>", "--run <id>", "--procedure <file>", "targetRunId", "reused",
    "run_id_conflict", "procedure_mismatch", "procedure_unavailable", "legacy_run_contract", "graphPublished"]) assert.ok(help.stdout.includes(word), word);
  for (const word of ["backup", "manifest", "MIGRATION_LOCKED", "resumable"]) assert.ok(!help.stdout.includes(word), word);
});
