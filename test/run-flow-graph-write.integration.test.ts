import assert from "node:assert/strict";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { legacyProject, treeDigest } from "./helpers/legacy-flow-runs.js";
import { contextModuleFixture } from "./helpers/module-context.js";
import { ENTITIES } from "../src/context_control/model-assets.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { migratedRunId, migrateRunFlowGraph, migrationClaimId, MigrationCommandError, type MigrationEnv, type MigrationOptions } from "../src/migration/run-flow-graph.js";
import { convertFlowProcedureToGraph } from "../src/migration/procedure-flow-graph.js";
import { exportRun } from "../src/context_control/run-export.js";
import { textContent } from "../src/context_control/types.js";
import type { ImportStores } from "../src/context_control/import-publish.js";

/**
 * Write safety of `migrate run-flow-graph`: the legacy Runs are only read; publication into the target under the
 * derived Run id, reruns, conflicts, plan changes, layout handling and the batch result. Faults are injected only through the
 * use case's optional hooks; the graph Stores are the validating in-memory Stores of the module fixture.
 */

const exists = (path: string) => access(path).then(() => true, () => false);
type Project = Awaited<ReturnType<typeof legacyProject>>;
const SOURCE = "source-project";
const env = (p: Project, extra: Partial<MigrationEnv> = {}): MigrationEnv => ({ sourceProject: SOURCE, runsRoot: p.runsRoot, archiveRoot: p.archiveRoot, target: p.target,
  procedure: { project: p.project }, probe: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); }, ...extra });
const migrate = (p: Project, options: MigrationOptions, extra: Partial<MigrationEnv> = {}) => migrateRunFlowGraph(env(p, extra), options);
const statuses = (result: Awaited<ReturnType<typeof migrate>>) => result.runs.map(r => [r.runId, r.status]);
const target = (legacyRunId: string) => migratedRunId(SOURCE, legacyRunId);
/** The graph Run converted from a legacy Run, if published. */
const graphRun = (p: Project, legacyRunId: string) => p.graph.service.findRun(target(legacyRunId));
const conflicts = (result: Awaited<ReturnType<typeof migrate>>) => result.runs.map(r => [r.status, r.issues.map(i => i.code)]);
const claimOf = async (p: Project, runId: string) => JSON.parse(((await p.graph.stores.external.get({}, `${runId}/${migrationClaimId(runId)}`))!.value as { content: { payload: { content: string } } }).content.payload.content);

/** Every child record under one Run id (a full scan; fine for test Stores). */
async function storedChildRecords(stores: ImportStores, runId: string) {
  const found: Array<{ entity: string; id: string }> = [];
  for (const entity of ["external", "step", "artifact", "review"] as const) {
    let cursor: string | undefined;
    do {
      const page = await stores[entity].list({}, { limit: 1000, cursor });
      for (const item of page.items) if (item.id.startsWith(`${runId}/`)) found.push({ entity, id: item.id.slice(runId.length + 1) });
      cursor = page.nextCursor;
    } while (cursor);
  }
  return found;
}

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
  const ids = (await p.restore("simple-final", { count })).map(run => run.id);
  return { p, ids };
}
const graphText = (defines: string) => {
  const result = convertFlowProcedureToGraph(withCurrentMemorySyntax(FLOW.replace("A simple delivery", defines)));
  assert.equal(result.status, "ready");
  return (result as { outputText: string }).outputText;
};

test("a failure before the publication point leaves no visible Run; a rerun converts it and the legacy Run is never written", async t => {
  const { p, ids: [id] } = await finished(t);
  const source = await treeDigest(p.root);
  const failed = await migrate(p, { mode: "write" }, { hooks: { beforePublish: () => { throw new Error("injected"); } } });
  assert.deepEqual(failed.runs.map(r => [r.status, r.stage, r.effects]), [["failed", "publish", { graphPublished: false }]]);
  assert.equal(await graphRun(p, id), undefined);
  assert.deepEqual(statuses(await migrate(p, { mode: "check" })), [[id, "ready"]]);
  const done = await migrate(p, { mode: "write" });
  assert.deepEqual(done.runs.map(r => [r.status, r.targetRunId]), [["converted", target(id)]]);
  assert.equal((await graphRun(p, id))?.status, "done");
  assert.equal(await treeDigest(p.root), source);
  const claim = await claimOf(p, target(id));
  assert.deepEqual([claim.kind, claim.sourceProject, claim.sourceRunId], ["legacy-flow-run", SOURCE, id]);
});

test("the same legacy Run exported again is reused; once it changed, or with another Procedure, it is a run_id_conflict and the target is kept", async t => {
  for (const change of ["artifact", "unlisted", "archive", "procedure"] as const) {
    const { p, ids: [id] } = await finished(t);
    assert.deepEqual(statuses(await migrate(p, { mode: "write" })), [[id, "converted"]]);
    const again = await migrate(p, { mode: "write" });
    assert.deepEqual(again.runs.map(r => [r.status, r.reused, r.targetRunId]), [["converted", true, target(id)]]);
    const exported = join(p.root, `export-${change}-before`);
    await exportRun(p.graph.stores, target(id), exported);
    const directory = join(p.runsRoot, id);
    let options: MigrationOptions = { mode: "write" };
    if (change === "artifact") {
      const path = join(directory, `${id}.json`);
      const record = JSON.parse(await readFile(path, "utf8"));
      record.events[0].artifact.value = "changed";
      await writeFile(path, JSON.stringify(record));
    } else if (change === "unlisted") await writeFile(join(directory, "note.txt"), "added later");
    else if (change === "archive") { await mkdir(join(p.archiveRoot, "runs"), { recursive: true }); await rename(directory, join(p.archiveRoot, "runs", id)); }
    else options = { mode: "write", runIds: [id], procedureFile: { path: "other.yaml", text: graphText("Another delivery") } };
    for (const mode of ["check", "write"] as const)
      assert.deepEqual(conflicts(await migrate(p, { ...options, mode })), [["blocked", ["run_id_conflict"]]], `${change} ${mode}`);
    const after = join(p.root, `export-${change}-after`);
    await exportRun(p.graph.stores, target(id), after);
    assert.equal(await readFile(join(after, "manifest.json"), "utf8"), await readFile(join(exported, "manifest.json"), "utf8"), `${change}: the target is kept`);
  }
});

test("a target Run under the derived id that this source did not export, or unpublished records another source left, are a run_id_conflict", async t => {
  const { p, ids: [a, b] } = await finished(t, 2);
  await p.graph.stores.run.create({}, target(a), { id: target(a), name: "other", status: "running", createdAt: "2026-01-01T00:00:00.000Z", language: "en" });
  const foreign = { id: migrationClaimId(target(b)), runId: target(b), source: "elsewhere", capturedAt: "2026-01-01T00:00:00.000Z",
    content: textContent(JSON.stringify({ kind: "legacy-flow-run", sourceProject: "another-project", sourceRunId: b, sourceFingerprint: "x", planDigest: "x", plan: [] }), "application/json") };
  await p.graph.stores.external.create({}, `${target(b)}/${foreign.id}`, foreign);
  for (const mode of ["check", "write"] as const)
    assert.deepEqual(conflicts(await migrate(p, { mode, runIds: [a, b] })), [["blocked", ["run_id_conflict"]], ["blocked", ["run_id_conflict"]]], mode);
  assert.equal(((await p.graph.stores.run.get({}, target(a)))?.value as { name: string }).name, "other");
  assert.ok(await p.graph.stores.external.get({}, `${target(b)}/${foreign.id}`));
  assert.equal(await graphRun(p, b), undefined);
});

test("a lost response to the Run record write is reported as unknown; --check then finds the export and a rerun reuses it", async t => {
  const { p, ids: [id] } = await finished(t);
  // The Run record is written, but both the write's response and the read-back are lost once.
  let phase: "before" | "written" | "done" = "before";
  const losing = (stores: ImportStores): ImportStores => ({ ...stores, run: Object.assign(Object.create(stores.run), {
    create: async (context: object, key: string, value: unknown) => { const row = await stores.run.create(context, key, value); if (phase === "before") { phase = "written"; throw new Error("connection reset"); } return row; },
    get: async (context: object, key: string) => { if (phase === "written") { phase = "done"; throw new Error("connection reset"); } return stores.run.get(context, key); }
  }) });
  const result = await migrate(p, { mode: "write" }, { hooks: { stores: losing } });
  assert.deepEqual(result.runs.map(r => [r.status, r.stage, r.effects]), [["failed", "publish", { graphPublished: "unknown" }]]);
  assert.deepEqual((await migrate(p, { mode: "check" })).runs.map(r => [r.status, r.reused]), [["converted", true]]);
  assert.deepEqual((await migrate(p, { mode: "write" })).runs.map(r => [r.status, r.reused]), [["converted", true]]);
});

test("a target read that fails for one Run of a batch fails only that Run; Runs already published keep their results", async t => {
  const { p, ids: [first, second] } = await finished(t, 2);
  const failing = (stores: ImportStores): ImportStores => ({ ...stores, run: Object.assign(Object.create(stores.run), {
    get: async (context: object, key: string) => { if (key === target(second)) throw new Error("store unreachable"); return stores.run.get(context, key); }
  }) });
  const result = await migrate(p, { mode: "write", runIds: [first, second] }, { hooks: { stores: failing } });
  assert.deepEqual(result.runs.map(r => [r.runId, r.status, r.stage, r.issues.map(i => i.code), r.effects?.graphPublished]),
    [[first, "converted", undefined, [], undefined], [second, "failed", "check", ["check_failed"], false]]);
  assert.ok(await graphRun(p, first));
  assert.deepEqual((await migrate(p, { mode: "write", runIds: [second] })).runs.map(r => r.status), ["converted"]);
});

test("before publication a rerun with another plan cleans the earlier attempt from its own claim, even when the cleanup was interrupted", async t => {
  const { p, ids: [id] } = await finished(t);
  const runId = target(id);
  const fileA = { path: "a.yaml", text: graphText("Plan A") }, fileB = { path: "b.yaml", text: graphText("Plan B") };
  const failA = await migrate(p, { mode: "write", runIds: [id], procedureFile: fileA }, { hooks: { beforePublish: () => { throw new Error("stop"); } } });
  assert.equal(failA.runs[0].status, "failed");
  const leftover = await storedChildRecords(p.graph.stores, runId);
  assert.ok(leftover.length > 1);
  let interruptOnce = true;
  const interrupting = (stores: ImportStores): ImportStores => ({ ...stores, step: Object.assign(Object.create(stores.step), {
    delete: async (context: object, key: string) => { if (interruptOnce) { interruptOnce = false; throw new Error("interrupted"); } return stores.step.delete(context, key); }
  }) });
  assert.equal((await migrate(p, { mode: "write", runIds: [id], procedureFile: fileB }, { hooks: { stores: interrupting } })).runs[0].status, "failed");
  assert.deepEqual(statuses(await migrate(p, { mode: "write", runIds: [id], procedureFile: fileB })), [[id, "converted"]]);
  const out = join(p.root, "export");
  await exportRun(p.graph.stores, runId, out);
  const manifest = await readFile(join(out, "manifest.json"), "utf8");
  assert.match(manifest, /Plan B/);
  assert.doesNotMatch(manifest, /Plan A/);
  const records = await storedChildRecords(p.graph.stores, runId);
  assert.equal(records.length, (await claimOf(p, runId)).plan.length); // the plan's children plus the claim itself (the Run record is not a child)
});

test("an export archived since is still the export of its legacy Run; an unreachable archive stops before writing", async t => {
  const { p, ids: [id] } = await finished(t);
  const archive = (await contextModuleFixture(t)).stores;
  const withArchive = { target: { ...p.target, archive: async () => archive } };
  assert.deepEqual(statuses(await migrate(p, { mode: "write" }, withArchive)), [[id, "converted"]]);
  for (const entity of ENTITIES) for (const { id: key } of (await p.graph.stores[entity].list({}, { limit: 1000 })).items) {
    await archive[entity].create({}, key, (await p.graph.stores[entity].get({}, key))!.value);
    await p.graph.stores[entity].delete({}, key);
  }
  for (const mode of ["check", "write"] as const) assert.deepEqual((await migrate(p, { mode }, withArchive)).runs.map(r => [r.status, r.reused]), [["converted", true]]);
  assert.equal(await graphRun(p, id), undefined, "not exported a second time");
  archive.run.get = async () => { throw Object.assign(new Error("offline"), { code: "ARCHIVE_STORE_UNAVAILABLE" }); };
  await assert.rejects(migrate(p, { mode: "write" }, withArchive), { code: "ARCHIVE_STORE_UNAVAILABLE" });
  assert.equal(await graphRun(p, id), undefined);
});

test("before publication a changed legacy Run cleans its own earlier attempt; records outside the claimed plan are never deleted", async t => {
  const { p, ids: [id] } = await finished(t);
  const runId = target(id);
  await migrate(p, { mode: "write" }, { hooks: { beforePublish: () => { throw new Error("stop"); } } });
  const stray = { id: "external-stray", runId, source: "someone", capturedAt: "2026-01-01T00:00:00.000Z", content: textContent("{}", "application/json") };
  await p.graph.stores.external.create({}, `${runId}/external-stray`, stray);
  await writeFile(join(p.runsRoot, id, "extra.txt"), "changed since the attempt");
  assert.deepEqual(statuses(await migrate(p, { mode: "write" })), [[id, "converted"]]);
  assert.deepEqual((await migrate(p, { mode: "check" })).runs.map(r => [r.status, r.reused]), [["converted", true]]);
  // The earlier attempt's records were cleaned from its claim; a record no claim lists is left alone.
  assert.ok(await p.graph.stores.external.get({}, `${runId}/external-stray`));
  const claim = await claimOf(p, runId);
  assert.deepEqual((await storedChildRecords(p.graph.stores, runId)).filter(r => r.id !== "external-stray").length, claim.plan.filter((r: { entity: string }) => r.entity !== "run").length + 1);
});

test("a StoreSet switch during the migration stops it; the current and later Runs fail and nothing is published", async t => {
  const { p, ids } = await finished(t, 2);
  let calls = 0;
  const result = await migrate(p, { mode: "write" }, { target: { baseline: "a", open: p.target.open, fingerprint: async () => (calls++ === 0 ? "a" : "b") } });
  assert.deepEqual(result.runs.map(r => r.status), ["failed", "failed"]);
  assert.deepEqual(result.runs.map(r => r.issues[0].code), ["write_failed", "store_set_changed"]);
  for (const id of ids) assert.ok(await exists(join(p.runsRoot, id, `${id}.json`)));
  assert.deepEqual(await p.graph.service.listRuns(), []);
});

test("a StoreSet switched after the target was resolved stops the batch before anything is written", async t => {
  const { p } = await finished(t, 2);
  // The configuration already differs from the one seen before resolving when the target is opened.
  const opened: boolean[] = [];
  const result = await migrate(p, { mode: "write" }, { target: { baseline: "a", open: async (write: boolean) => { opened.push(write); return write ? p.target.open(write) : undefined; }, fingerprint: async () => "b" } });
  assert.deepEqual(result.runs.map(r => [r.status, r.issues[0].code]), [["failed", "write_failed"], ["failed", "store_set_changed"]]);
  assert.deepEqual(opened, [false], "the target is never opened for writing, so no Store location is created");
  assert.deepEqual(await p.graph.service.listRuns(), []);
  for (const entity of ["external", "step", "artifact", "review"] as const) assert.deepEqual((await p.graph.stores[entity].list({}, { limit: 10 })).items, [], entity);
});

test("writing into a target that already exists still goes through a write open", async t => {
  const { p } = await finished(t);
  const opened: boolean[] = [];
  const result = await migrate(p, { mode: "write" }, { target: { baseline: "store-set", fingerprint: async () => "store-set",
    open: async (write: boolean) => { opened.push(write); return p.target.open(write); } } });
  assert.deepEqual(result.runs.map(r => r.status), ["converted"]);
  assert.deepEqual(opened, [false, true], "the read handle finds no earlier export; the publish uses a write open with its checks");
});

test("the legacy-file layout converts and stays as it is", async t => {
  const { p, ids: [id] } = await finished(t);
  await rename(join(p.runsRoot, id, `${id}.json`), join(p.runsRoot, `${id}.json`));
  const source = await treeDigest(p.root);
  assert.deepEqual(statuses(await migrate(p, { mode: "write" })), [[id, "converted"]]);
  assert.equal((await graphRun(p, id))?.status, "done");
  assert.equal(await treeDigest(p.root), source);
});

test("conflicting layouts and an unfinished archive are blocked as invalid records", async t => {
  const { p, ids: [a, b] } = await finished(t, 2);
  await writeFile(join(p.runsRoot, `${a}.json`), "{}");
  await mkdir(join(p.archiveRoot, "runs", b), { recursive: true });
  await writeFile(join(p.archiveRoot, "runs", b, `${b}.json`), await readFile(join(p.runsRoot, b, `${b}.json`)));
  const source = await treeDigest(p.root);
  const result = await migrate(p, { mode: "write" });
  assert.deepEqual(result.runs.map(r => [r.runId, r.status, r.issues.map(i => i.code)]), [[a, "blocked", ["invalid_run_record"]], [b, "blocked", ["invalid_run_record"]]].sort());
  assert.match(result.runs.find(r => r.runId === b)!.issues[0].detail!, /archive or restore did not finish/);
  assert.equal(await treeDigest(p.root), source);
  assert.deepEqual(await p.graph.service.listRuns(), []);
});

test("a batch converts ready Runs, reuses converted ones and leaves blocked ones; --run limits it to the selected Runs", async t => {
  const { p, ids: [ready, converted, blocked] } = await finished(t, 3);
  await migrate(p, { mode: "write", runIds: [converted] });
  const record = join(p.runsRoot, blocked, `${blocked}.json`);
  await writeFile(record, JSON.stringify({ ...JSON.parse(await readFile(record, "utf8")), contractVersion: 2 }));
  const sorted = (rows: string[][]) => rows.sort((x, y) => x[0].localeCompare(y[0]));
  assert.deepEqual(sorted(statuses(await migrate(p, { mode: "check" })) as string[][]), sorted([[ready, "ready"], [converted, "converted"], [blocked, "blocked"]]));
  const selected = await migrate(p, { mode: "write", runIds: [blocked, ready] });
  assert.deepEqual(sorted(statuses(selected) as string[][]), sorted([[blocked, "blocked"], [ready, "converted"]]));
  const rest = await migrate(p, { mode: "write" });
  assert.deepEqual(sorted(rest.runs.map(r => [r.runId, r.status, String(r.reused ?? false)])), sorted([[blocked, "blocked", "false"], [converted, "converted", "true"], [ready, "converted", "true"]]));
  assert.deepEqual((await p.graph.service.listRuns()).map(r => r.id).sort(), [target(ready), target(converted)].sort());
});

test("a --run that names no legacy Run of the Project is rejected before any Run is processed", async t => {
  const { p, ids: [id] } = await finished(t);
  for (const mode of ["check", "write"] as const)
    await assert.rejects(migrate(p, { mode, runIds: [id, "run-missing"] }), (error: unknown) => error instanceof MigrationCommandError && error.code === "INVALID_ARGUMENT", mode);
  assert.deepEqual(await p.graph.service.listRuns(), [], "the selected known Run was not exported either");
});

test("--check and a --write that publishes nothing never create target Stores", async t => {
  const { p, ids: [id] } = await finished(t);
  const record = join(p.runsRoot, id, `${id}.json`), original = await readFile(record, "utf8");
  await writeFile(record, JSON.stringify({ ...JSON.parse(original), contractVersion: 2 }));
  const opened: boolean[] = [];
  const recording = { baseline: "x", open: async (write: boolean) => { opened.push(write); return undefined; }, fingerprint: async () => "x" };
  assert.deepEqual(statuses(await migrate(p, { mode: "write" }, { target: recording })), [[id, "blocked"]]);
  await writeFile(record, original);
  assert.deepEqual(statuses(await migrate(p, { mode: "check" }, { target: recording })), [[id, "ready"]]);
  assert.deepEqual(opened, [false, false]);
});

test("a converted Run is an ordinary graph Run: it can be tagged and exported", async t => {
  const { p, ids: [id] } = await finished(t);
  await migrate(p, { mode: "write" });
  assert.equal((await p.graph.service.setTags(target(id), { add: ["migrated"] })).changed, true);
  const exported = await exportRun(p.graph.stores, target(id), join(p.root, "export"));
  assert.equal(exported.runId, target(id));
});
