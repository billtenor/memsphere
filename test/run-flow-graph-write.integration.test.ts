import assert from "node:assert/strict";
import { access, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { legacyProject } from "./helpers/legacy-flow-runs.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { lockPath, migrateRunFlowGraph, migrationClaimId, MigrationCommandError, type MigrationEnv, type MigrationOptions } from "../src/migration/run-flow-graph.js";
import { convertFlowProcedureToGraph } from "../src/migration/procedure-flow-graph.js";
import { exportRun } from "../src/context_control/run-export.js";
import { storedChildRecords } from "../src/context_control/import-publish.js";
import { textContent } from "../src/context_control/types.js";
import type { ImportStores } from "../src/context_control/import-publish.js";

/**
 * Write safety of `migrate run-flow-graph` on a real filesystem: publication, the backup move, interruption and
 * resumption, conflicts, plan changes, layout handling and the batch result. Faults are injected only through the
 * use case's optional hooks; the graph Stores are the validating in-memory Stores of the module fixture.
 */

const exists = (path: string) => access(path).then(() => true, () => false);
type Project = Awaited<ReturnType<typeof legacyProject>>;
const env = (p: Project, extra: Partial<MigrationEnv> = {}): MigrationEnv => ({ projectRoot: p.root, runsRoot: p.runsRoot, archiveRoot: p.archiveRoot, target: p.target,
  procedure: { project: p.project }, now: () => new Date("2026-12-10T08:00:00.000Z"), probe: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); }, ...extra });
const migrate = (p: Project, options: MigrationOptions, extra: Partial<MigrationEnv> = {}) => migrateRunFlowGraph(env(p, extra), options);
const statuses = (result: Awaited<ReturnType<typeof migrate>>) => result.runs.map(r => [r.runId, r.status]);
const graphRun = (p: Project, runId: string) => p.graph.service.findRun(runId);

const FLOW = `!procedure
name: simple
defines: [A simple delivery]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
  - !action { action: Finish, artifact: !artifact { name: result, final: true } }
`;

async function finished(t: TestContext, count = 1) {
  const p = await legacyProject(t);
  await p.write("procedures", "simple", FLOW);
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const run = await p.start("simple", { name: `run ${i}` });
    await p.report(run.id, `draft ${i}`);
    await p.report(run.id, `result ${i}`);
    ids.push(run.id);
  }
  return { p, ids };
}
const graphText = (defines: string) => {
  const result = convertFlowProcedureToGraph(withCurrentMemorySyntax(FLOW.replace("A simple delivery", defines)));
  assert.equal(result.status, "ready");
  return (result as { outputText: string }).outputText;
};

test("a failure before the publication point leaves no visible Run and the legacy Run in place; a rerun converts it", async t => {
  const { p, ids: [id] } = await finished(t);
  const failed = await migrate(p, { mode: "write" }, { hooks: { beforePublish: () => { throw new Error("injected"); } } });
  assert.deepEqual(failed.runs.map(r => [r.status, r.stage, r.effects]), [["failed", "publish", { graphPublished: false, sourceLocation: "original" }]]);
  assert.equal(await graphRun(p, id), undefined);
  assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)));
  assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "ready"]]);
  assert.deepEqual(statuses(await migrate(p, { mode: "write" })), [[id, "converted"]]);
});

test("an interruption after publication is resumable and the rerun only moves the legacy Run", async t => {
  const { p, ids: [id] } = await finished(t);
  const interrupted = await migrate(p, { mode: "write" }, { hooks: { afterPublish: () => { throw new Error("killed"); } } });
  assert.deepEqual(interrupted.runs.map(r => [r.status, r.stage, r.effects]), [["failed", "move", { graphPublished: true, sourceLocation: "original" }]]);
  assert.equal((await graphRun(p, id))?.status, "done");
  assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "resumable"]]);
  const resumed = await migrate(p, { mode: "write" });
  assert.deepEqual(statuses(resumed), [[id, "resumed"]]);
  assert.ok(await exists(join(resumed.runs[0].backup!, `${id}.json`)));
  assert.equal(await exists(join(p.runsRoot, id)), false);
  assert.deepEqual((await p.graph.service.listRuns()).map(r => r.id), [id]);
});

test("after an interruption a changed legacy record, an added file or an archive is a run_id_conflict and nothing moves", async t => {
  for (const change of ["artifact", "unlisted", "archive"] as const) {
    const { p, ids: [id] } = await finished(t);
    await migrate(p, { mode: "write" }, { hooks: { afterPublish: () => { throw new Error("killed"); } } });
    const directory = join(p.runsRoot, id);
    if (change === "artifact") {
      const path = join(directory, `${id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      record.events[0].artifact.value = "changed";
      await writeFile(path, JSON.stringify(record));
    } else if (change === "unlisted") await writeFile(join(directory, "note.txt"), "added later");
    else { await mkdir(join(p.archiveRoot, "runs"), { recursive: true }); await rename(directory, join(p.archiveRoot, "runs", id)); }
    for (const mode of ["check", "write"] as const) {
      const result = await migrate(p, { mode });
      assert.deepEqual(result.runs.map(r => [r.status, r.issues.map(i => i.code)]), [["blocked", ["run_id_conflict"]]], `${change} ${mode}`);
    }
    assert.ok(await exists(change === "archive" ? join(p.archiveRoot, "runs", id, `${id}.json`) : join(directory, `${id}.json`)));
    assert.equal(await exists(join(p.root, "migrations", "run-flow-graph", "20261210T080000Z", "backup", id)), false);
  }
});

test("a graph Run with the same id that this migration did not write is a run_id_conflict", async t => {
  const { p, ids: [id] } = await finished(t);
  await p.graph.stores.run.create({}, id, { id, name: "other", status: "running", createdAt: "2026-01-01T00:00:00.000Z", language: "en" });
  assert.deepEqual((await migrate(p, { mode: "write" })).runs.map(r => [r.status, r.issues.map(i => i.code)]), [["blocked", ["run_id_conflict"]]]);
  assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)));
});

test("a lost response to the Run record write is reported as unknown, nothing moves, and check then write recover", async t => {
  const { p, ids: [id] } = await finished(t);
  // The Run record is written, but both the write's response and the read-back are lost once.
  let phase: "before" | "written" | "done" = "before";
  const losing = (stores: ImportStores): ImportStores => ({ ...stores, run: Object.assign(Object.create(stores.run), {
    create: async (context: object, key: string, value: unknown) => { const row = await stores.run.create(context, key, value); if (phase === "before") { phase = "written"; throw new Error("connection reset"); } return row; },
    get: async (context: object, key: string) => { if (phase === "written") { phase = "done"; throw new Error("connection reset"); } return stores.run.get(context, key); }
  }) });
  const result = await migrate(p, { mode: "write" }, { hooks: { stores: losing } });
  assert.deepEqual(result.runs.map(r => [r.status, r.stage, r.effects]), [["failed", "publish", { graphPublished: "unknown", sourceLocation: "original" }]]);
  assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)));
  assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "resumable"]]);
  assert.deepEqual(statuses(await migrate(p, { mode: "write" })), [[id, "resumed"]]);
});

test("a rerun with another plan cleans the earlier attempt from its own claim, even when the cleanup was interrupted", async t => {
  const { p, ids: [id] } = await finished(t);
  const fileA = { path: "a.yaml", text: graphText("Plan A") }, fileB = { path: "b.yaml", text: graphText("Plan B") };
  const failA = await migrate(p, { mode: "write", runIds: [id], procedureFile: fileA }, { hooks: { beforePublish: () => { throw new Error("stop"); } } });
  assert.equal(failA.runs[0].status, "failed");
  const leftover = await storedChildRecords(p.graph.stores, id);
  assert.ok(leftover.length > 1);
  let interruptOnce = true;
  const interrupting = (stores: ImportStores): ImportStores => ({ ...stores, step: Object.assign(Object.create(stores.step), {
    delete: async (context: object, key: string) => { if (interruptOnce) { interruptOnce = false; throw new Error("interrupted"); } return stores.step.delete(context, key); }
  }) });
  assert.equal((await migrate(p, { mode: "write", runIds: [id], procedureFile: fileB }, { hooks: { stores: interrupting } })).runs[0].status, "failed");
  assert.deepEqual(statuses(await migrate(p, { mode: "write", runIds: [id], procedureFile: fileB })), [[id, "converted"]]);
  const out = join(p.root, "export");
  await exportRun(p.graph.stores, id, out);
  const manifest = await readFile(join(out, "manifest.json"), "utf8");
  assert.match(manifest, /Plan B/);
  assert.doesNotMatch(manifest, /Plan A/);
  const records = await storedChildRecords(p.graph.stores, id);
  const claim = JSON.parse(((await p.graph.stores.external.get({}, `${id}/${migrationClaimId(id)}`))!.value as { content: { payload: { content: string } } }).content.payload.content);
  assert.equal(records.length, claim.plan.length); // the plan's children plus the claim itself (the Run record is not a child)
});

test("records outside the claimed plan or left by another source are never deleted and fail the Run", async t => {
  const { p, ids: [id] } = await finished(t);
  await migrate(p, { mode: "write" }, { hooks: { beforePublish: () => { throw new Error("stop"); } } });
  const stray = { id: "external-stray", runId: id, source: "someone", capturedAt: "2026-01-01T00:00:00.000Z", content: textContent("{}", "application/json") };
  await p.graph.stores.external.create({}, `${id}/external-stray`, stray);
  const outside = await migrate(p, { mode: "write" });
  assert.deepEqual(outside.runs.map(r => [r.status, r.stage]), [["failed", "publish"]]);
  assert.match(outside.runs[0].issues[0].detail!, /outside its publication plan/);
  assert.ok(await p.graph.stores.external.get({}, `${id}/external-stray`));
  assert.equal(await graphRun(p, id), undefined);

  await p.graph.stores.external.delete({}, `${id}/external-stray`);
  await writeFile(join(p.runsRoot, id, "extra.txt"), "another source");
  const other = await migrate(p, { mode: "write" });
  assert.deepEqual(other.runs.map(r => [r.status, r.stage]), [["failed", "publish"]]);
  assert.match(other.runs[0].issues[0].detail!, /different source/);
  assert.ok(await p.graph.stores.external.get({}, `${id}/${migrationClaimId(id)}`));
});

test("a StoreSet switch during the migration stops it; the current and later Runs fail and stay in place", async t => {
  const { p, ids } = await finished(t, 2);
  let calls = 0;
  const result = await migrate(p, { mode: "write" }, { target: { open: p.target.open, fingerprint: async () => (calls++ === 0 ? "a" : "b") } });
  assert.deepEqual(result.runs.map(r => r.status), ["failed", "failed"]);
  assert.deepEqual(result.runs.map(r => r.issues[0].code), ["write_failed", "store_set_changed"]);
  for (const id of ids) assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)));
  assert.deepEqual(await p.graph.service.listRuns(), []);
});

test("the legacy-file layout converts, and an interruption between its two moves is resumable", async t => {
  for (const interrupt of [false, true]) {
    const { p, ids: [id] } = await finished(t);
    await rename(join(p.runsRoot, id, `${id}.json`), join(p.runsRoot, `${id}.json`));
    const contentDir = await readdir(join(p.runsRoot, id)).catch(() => []);
    const first = await migrate(p, { mode: "write" }, interrupt ? { hooks: { betweenMoves: () => { throw new Error("killed"); } } } : {});
    if (interrupt) {
      assert.deepEqual(first.runs.map(r => [r.status, r.effects?.sourceLocation]), [["failed", "original"]]);
      assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)), "converted in place to the directory layout");
      assert.equal(await exists(join(p.runsRoot, `${id}.json`)), false);
      assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "resumable"]]);
    }
    const done = interrupt ? await migrate(p, { mode: "write" }) : first;
    assert.deepEqual(done.runs.map(r => r.status), [interrupt ? "resumed" : "converted"]);
    assert.deepEqual((await readdir(done.runs[0].backup!)).sort(), [`${id}.json`, ...contentDir].sort());
    assert.deepEqual((await readdir(p.runsRoot)).filter(name => !name.startsWith(".")), []);
  }
});

test("conflicting layouts and an unfinished archive are blocked as invalid records and never moved", async t => {
  const { p, ids: [a, b] } = await finished(t, 2);
  await writeFile(join(p.runsRoot, `${a}.json`), "{}");
  await mkdir(join(p.archiveRoot, "runs", b), { recursive: true });
  await writeFile(join(p.archiveRoot, "runs", b, `${b}.json`), await readFile(join(p.runsRoot, b, `${b}.json`)));
  const result = await migrate(p, { mode: "write" });
  assert.deepEqual(result.runs.map(r => [r.runId, r.status, r.issues.map(i => i.code)]), [[a, "blocked", ["invalid_run_record"]], [b, "blocked", ["invalid_run_record"]]].sort());
  assert.match(result.runs.find(r => r.runId === b)!.issues[0].detail!, /archive or restore did not finish/);
  assert.ok(await exists(join(p.runsRoot, a, `${a}.json`)) && await exists(join(p.runsRoot, b, `${b}.json`)));
});

test("a batch converts ready Runs, resumes resumable ones and leaves blocked ones; --run selects, unknown ids are rejected", async t => {
  const { p, ids: [ready, resumable, blocked] } = await finished(t, 3);
  await migrate(p, { mode: "write", runIds: [resumable] }, { hooks: { afterPublish: () => { throw new Error("killed"); } } });
  const record = join(p.runsRoot, blocked, `${blocked}.json`);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), contractVersion: 2 }));
  const sorted = (rows: string[][]) => rows.sort((x, y) => x[0].localeCompare(y[0]));
  assert.deepEqual(sorted(statuses(await migrate(p, { mode: "check" })) as string[][]), sorted([[ready, "ready"], [resumable, "resumable"], [blocked, "blocked"]]));
  await assert.rejects(migrate(p, { mode: "check", runIds: ["run-missing"] }), (error: unknown) => error instanceof MigrationCommandError && error.code === "INVALID_ARGUMENT");
  const selected = await migrate(p, { mode: "write", runIds: [blocked, ready] });
  assert.deepEqual(sorted(statuses(selected) as string[][]), sorted([[blocked, "blocked"], [ready, "converted"]]));
  const rest = await migrate(p, { mode: "write" });
  assert.deepEqual(sorted(statuses(rest) as string[][]), sorted([[blocked, "blocked"], [resumable, "resumed"]]));
  assert.ok(await exists(record));
});

test("a held lock refuses --write without touching anything, and --check still reads", async t => {
  const { p, ids: [id] } = await finished(t);
  await mkdir(join(p.root, "migrations"), { recursive: true });
  await writeFile(lockPath(p.root), JSON.stringify({ pid: 1, hostname: "elsewhere", startedAt: "2026-12-10T07:00:00.000Z" }));
  await assert.rejects(migrate(p, { mode: "write" }), (error: unknown) => error instanceof MigrationCommandError && error.code === "MIGRATION_LOCKED" && (error.details as { holder: { hostname: string } }).holder.hostname === "elsewhere");
  assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "ready"]]);
  assert.ok(await exists(lockPath(p.root)));
});

test("--check without any graph Store writes nothing, and a converted Run can be tagged and exported", async t => {
  const { p, ids: [id] } = await finished(t);
  // A --write that publishes nothing never asks for the Stores to be created.
  const record = join(p.runsRoot, id, `${id}.json`), original = await readFile(record, "utf8");
  await writeFile(record, JSON.stringify({ ...JSON.parse(original), contractVersion: 2 }));
  const opened: boolean[] = [];
  const blocked = await migrate(p, { mode: "write" }, { target: { open: async write => { opened.push(write); return undefined; }, fingerprint: async () => "x" } });
  assert.deepEqual([statuses(blocked), opened], [[[id, "blocked"]], [false]]);
  await writeFile(record, original);
  const before = await readdir(p.root, { recursive: true });
  assert.deepEqual(statuses(await migrate(p, { mode: "check" }, { target: { open: async () => undefined, fingerprint: async () => "x" } })), [[id, "ready"]]);
  assert.deepEqual(await readdir(p.root, { recursive: true }), before);
  await migrate(p, { mode: "write" });
  assert.equal((await p.graph.service.setTags(id, { add: ["migrated"] })).changed, true);
  const exported = await exportRun(p.graph.stores, id, join(p.root, "export"));
  assert.equal(exported.runId, id);
});

test("an existing backup path is never overwritten: the Run fails at the move and stays resumable", async t => {
  const { p, ids: [id] } = await finished(t);
  const backup = join(p.root, "migrations", "run-flow-graph", "20261210T080000Z", "backup", id);
  await mkdir(backup, { recursive: true });
  await writeFile(join(backup, "keep.txt"), "someone else's");
  const result = await migrate(p, { mode: "write" });
  assert.deepEqual(result.runs.map(r => [r.status, r.stage, r.effects]), [["failed", "move", { graphPublished: true, sourceLocation: "original" }]]);
  assert.deepEqual(await readdir(backup), ["keep.txt"]);
  assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)));
  assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "resumable"]]);
  const later = await migrate(p, { mode: "write" }, { now: () => new Date("2026-12-10T09:00:00.000Z") });
  assert.deepEqual(statuses(later), [[id, "resumed"]]);
  assert.match(later.runs[0].backup!, /20261210T090000Z/);
});
