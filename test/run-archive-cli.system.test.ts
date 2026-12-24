import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ContextControl } from "../src/context_control/service.js";
import { textContent, type Run } from "../src/context_control/types.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import { openContextControl } from "../src/project/context-control.js";
import { openRunArchive } from "../src/project/run-archive.js";
import { invokeCliModule } from "./helpers/cli-module.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { activateArchive } from "./helpers/run-archive.js";
import { ownedSetup } from "./support/owned-setup.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const procedure = parseMemoryEntity("procedures", { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["archive-flow"], defines: ["g"], actions: [{
  tag: "!action", id: "A", description: "Produce A", dependencies: [{ tag: "!dependency", from: "START" }],
  artifact: { name: "Result", model: { definedBy: "json-schema/draft-07.json", definition: '{"type":"string"}' }, payload: { contentType: "application/json" } } }] }) as GraphProcedureMemory;

async function fixture(t: TestContext) {
  const f = await initializedContextFixture(t);
  await writeFile(join(f.home, "config.json"), "{}");
  const env = { ...process.env, MEMSPHERE_HOME: f.home, CODEX_THREAD_ID: "", TRAECLI_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
  // A command runs in this process and ignores a timeout, so the directory is removed only after it has returned.
  const owner = ownedSetup(t.signal, async () => {}); f.beforeCleanup(owner.stop);
  const call = async (...args: string[]) => JSON.parse((await owner.acquire(() => invokeCliModule(["--project", "test-project", ...args, "--output", "json"], f.cwd, env, cli, t.signal))).stdout);
  const fails = async (code: string, ...args: string[]) => {
    const error = await call(...args).then(value => assert.fail(`${args.join(" ")} returned ${JSON.stringify(value)}`), error => error as { stderr: string; message: string });
    const result = JSON.parse(error.stderr).error;
    assert.equal(result.code, code, args.join(" ")); return result;
  };
  const service = (await openContextControl(f.root, true))!;
  const exploration = (await service.start("自由探索")).id;
  const artifact = (await service.report(exploration, { name: "A", content: textContent("正文") })).artifact;
  const external = await service.addExternal(exploration, "https://example.invalid", { content: textContent("资料") });
  const review = await service.review(exploration, artifact.id, "human", ["确认"]);
  await service.finish(exploration);
  const graph = await service.withGraph(async g => {
    const started = await g.start({ name: "流程", procedure }), step = started.steps[0].id;
    await g.enter(started.run.id, step);
    await g.report(started.run.id, step, { text: '"结果"' });
    await g.finish(started.run.id).catch(() => undefined);
    return { runId: started.run.id, step, artifactId: ((await g.snapshot(started.run.id)).steps[0].artifact as { id: string }).id };
  });
  return { ...f, call, fails, exploration, artifact: artifact.id, step: artifact.stepId, external: external.id, review: review.id, graph };
}

test("every command that reads a finished Run finds it only on the side the caller names", { timeout: 120_000 }, async t => {
  const f = await fixture(t), { exploration: run, graph } = f;
  let files = 0;
  const reads: Array<() => string[]> = [
    () => ["run", "status", "--run", run], () => ["run", "status", "--run", graph.runId], () => ["run", "show", "--run", run], () => ["run", "show", "--run", graph.runId],
    () => ["run", "step", "show", "--run", run, "--step", f.step], () => ["run", "step", "show", "--run", graph.runId, "--step", graph.step],
    () => ["run", "artifact", "show", "--run", run, "--artifact", f.artifact], () => ["run", "artifact", "show", "--run", graph.runId, "--step", graph.step],
    () => ["run", "artifact", "contract", "show", "--run", graph.runId, "--step", graph.step],
    () => ["run", "artifact", "export", "--run", graph.runId, "--step", graph.step, "--file", join(f.cwd, `file-${files++}`)],
    () => ["run", "artifact", "impact", "--run", run, "--artifact", f.artifact], () => ["run", "external", "show", "--run", run, "--external", f.external],
    () => ["run", "review", "list", "--run", run, "--artifact", f.artifact], () => ["run", "review", "show", "--run", run, "--review", f.review],
    () => ["run", "export", "--run", run, "--out", join(f.cwd, `export-${files++}`)],
    () => ["memory", "list", "--run", graph.runId], () => ["memory", "read", "archive-flow", "--run", graph.runId],
    () => ["run", "tag", "add", "--run", run, "--tag", "kept"]
  ];
  // Side by side: archived in place (no archive Stores yet), then moved to the archive Stores.
  for (const side of ["in place", "moved"]) {
    if (side === "moved") {
      await activateArchive(f.root);
      // Runs archived earlier are found only once they are moved; nothing looks in the current Stores for them.
      assert.deepEqual([await f.call("run", "status", "--archived"), await f.call("archive", "list", "runs")], [{ runs: [] }, { items: [] }]);
      await f.fails("NOT_FOUND", "run", "show", "--run", run, "--archived"); await f.fails("NOT_FOUND", "run", "show", "--run", run);
      assert.deepEqual(await f.call("archive", "migrate"), { movedCount: 2, remainingCount: 0 });
      assert.deepEqual(await f.call("archive", "migrate"), { movedCount: 0, remainingCount: 0 });
    } else {
      for (const args of reads) { await f.call(...args()); await f.fails("NOT_FOUND", ...args(), "--archived"); }
      for (const id of [run, graph.runId]) assert.deepEqual(await f.call("archive", "run", id), { runId: id, archived: true, moved: false });
    }
    for (const args of reads) { await f.call(...args(), "--archived"); await f.fails("NOT_FOUND", ...args()); }
  }
  assert.deepEqual((await f.call("run", "status", "--run", run, "--archived")).details.args.slice(-4), ["show", "--run", run, "--archived"], "follow-ups name the same side");
  const tagged = await f.call("run", "tag", "remove", "--run", run, "--tag", "kept", "--archived");
  assert.deepEqual([tagged.tags, tagged.changed], [[], true]);

  const snapshot = (request: string, ...extra: string[]) => ["run", "snapshot", "create", "--from-project", "test-project", "--source-run", graph.runId,
    "--snapshot-at", JSON.stringify([{ artifactId: graph.artifactId, stage: "submitted" }]), "--mode", "full", "--request-id", request, ...extra];
  await f.fails("INVALID_ARGUMENT", ...snapshot("s", "--archived", "--from-store-set", "context_control-local"));
  await f.fails("INVALID_ARGUMENT", "memory", "list", "--archived");

  for (const id of [run, graph.runId]) assert.deepEqual(await f.call("archive", "restore", "run", id), { runId: id, archived: false, moved: true });
  for (const args of reads) await f.call(...args());
  await f.fails("NOT_FOUND", "archive", "run", "run-missing");
});

test("archived lists page through every Run and say when a search covers only the page", { timeout: 60_000 }, async t => {
  const f = await fixture(t), { exploration: run, graph } = f; await activateArchive(f.root);
  for (const id of [run, graph.runId]) await f.call("archive", "run", id);
  for (const command of [["run", "status", "--archived"], ["archive", "list", "runs"]]) {
    const first = await f.call(...command, "--limit", "1"), field = first.runs ? "runs" : "items", idOf = (row: { runId?: string; id?: string }) => row.runId ?? row.id;
    const second = await f.call(...command, "--limit", "1", "--cursor", first.nextCursor);
    assert.deepEqual([first[field], second[field]].flat().map(idOf).sort(), [run, graph.runId].sort());
    assert.deepEqual([first.total, second.nextCursor], [undefined, undefined]);
    await f.fails("INVALID_CURSOR", ...command, "--cursor", "other");
  }
  const searched = await f.call("run", "status", "--archived", "--search", "自由");
  assert.deepEqual([searched.runs.map((row: { runId: string }) => row.runId), searched.searchScope], [[run], "page"]);
  assert.deepEqual(await f.call("run", "status", "--archived", "--search", run), { runs: [{ runId: run, name: "自由探索", status: "done" }] });
});

test("an interrupted move names the command that finishes it", { timeout: 60_000 }, async t => {
  const f = await fixture(t), run = f.exploration; await activateArchive(f.root);
  // A leftover at the target that is not part of the Run stops the move after it began.
  const { current, archive } = await openRunArchive(f.root), id = `${run}/external-old`;
  const leftover = { id: "external-old", runId: run, source: "old", capturedAt: "2026-01-01T00:00:00.000Z" };
  for (const [target, ...args] of [[archive!, "archive", "run", run], [current!, "archive", "restore", "run", run]] as Array<[ContextControl, ...string[]]>) {
    await target.stores.external.create({}, id, leftover);
    const error = await f.fails("ARCHIVE_MOVE_INCOMPLETE", ...args);
    assert.deepEqual([error.details.runId, error.nextAction.args], [run, ["--project", "test-project", ...args]]);
    await target.stores.external.delete({}, id);
    assert.equal((await f.call(...args)).moved, true);
  }
});

test("archive migrate exits with 1 while a Run is left, and names it and the command to run again", { timeout: 60_000 }, async t => {
  const f = await fixture(t), { exploration: run, graph } = f;
  for (const id of [run, graph.runId]) await f.call("archive", "run", id);
  await activateArchive(f.root);
  // The archive already holds a different Run under this ID.
  const { current, archive } = await openRunArchive(f.root), row = (await current!.stores.run.get({}, run))!.value as Run;
  await archive!.stores.run.create({}, run, { ...row, name: "另一个" });
  const partial = await f.call("archive", "migrate").then(() => assert.fail("exits with 1"), error => JSON.parse(error.stdout));
  assert.deepEqual([partial.movedCount, partial.remainingCount, partial.failures.map((item: { runId: string }) => item.runId)], [1, 1, [run]]);
  assert.doesNotMatch(partial.failures[0].reason, /memsphere/, "the reason carries no command of its own");
  assert.deepEqual(partial.nextAction.args, ["--project", "test-project", "archive", "migrate"]);
});

test("store-set migrate exits with 1 on records that differ and names them", { timeout: 60_000 }, async t => {
  const f = await fixture(t), { exploration: run, graph } = f; await activateArchive(f.root);
  for (const id of [run, graph.runId]) await f.call("archive", "run", id);
  const members = Object.fromEntries(["run", "step", "artifact", "external", "review"].map(entity => [`context_control_archive/${entity}s`, { entity }])), file = join(f.cwd, "copy.json");
  await writeFile(file, JSON.stringify({ template: { factory: "memsphere/filesystem-json", model: "memsphere/context_control/{{entity}}.json", config: { directory: "data/copy/{{entity}}" } }, members }));
  await f.call("data", "store-set", "create", "copy", "--file", file);
  const copy = ["data", "store-set", "migrate", "--from-store-set", "context_control_archive-local", "--to-store-set", "copy"];
  await f.call(...copy); await f.call("run", "tag", "add", "--run", graph.runId, "--tag", "later", "--archived");
  const { details } = await f.fails("STORE_SET_MIGRATE_INCOMPLETE", ...copy);
  assert.deepEqual(details.stores.find((item: { storeId: string }) => item.storeId === "context_control_archive/runs"), { storeId: "context_control_archive/runs", copied: 0, existing: 1, conflicts: 1, conflictIds: [graph.runId] });
});
