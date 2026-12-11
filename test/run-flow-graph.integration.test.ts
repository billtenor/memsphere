import assert from "node:assert/strict";
import { access, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { legacyProject, reviewFor, treeDigest } from "./helpers/legacy-flow-runs.js";
import { migratedRunId, migrateRunFlowGraph, type MigrationEnv, type MigrationOptions } from "../src/migration/run-flow-graph.js";
import { projectGraphRound } from "../src/context_control/graph-review.js";
import { readRun } from "../src/run/store.js";
import type { Snapshot } from "../src/context_control/types.js";

/**
 * Finished flow Runs produced by the real flow runtime, converted and then read back through the graph service.
 * Every expectation is written by hand; the flow runtime only prepares the samples.
 */

const exists = (path: string) => access(path).then(() => true, () => false);
type Project = Awaited<ReturnType<typeof legacyProject>>;
const SOURCE = "source-project";
const env = (p: Project, extra: Partial<MigrationEnv> = {}): MigrationEnv => ({ sourceProject: SOURCE, runsRoot: p.runsRoot, archiveRoot: p.archiveRoot, target: p.target,
  procedure: { project: p.project }, probe: () => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); }, ...extra });
const migrate = (p: Project, options: MigrationOptions, extra: Partial<MigrationEnv> = {}) => migrateRunFlowGraph(env(p, extra), options);
/** The converted graph Run of a legacy Run, read from the target. */
const snapshot = (p: Project, legacyRunId: string): Promise<Snapshot> => p.graph.service.withGraph(g => g.snapshot(migratedRunId(SOURCE, legacyRunId)));
const content = (s: Snapshot, id: string) => s.artifacts.find(a => a.id === id)!.content!.payload.content;
/** Accepted Steps in completion order as [Action id, accepted content]. */
const executed = (s: Snapshot) => s.steps.filter(step => step.status === "done").sort((a, b) => a.completionSequence! - b.completionSequence!)
  .map(step => [step.source!.actionId, content(s, (step.artifact as { id: string }).id)]);

const act = (name: string, extra = "") => `!action { action: ${name}, artifact: !artifact { name: ${name}${extra} } }`;
const cond = (name: string) => `!action { action: ${name}, artifact: !artifact { name: ${name}, type: boolean } }`;

async function pathsProject(t: TestContext) {
  const p = await legacyProject(t);
  await p.write("procedures", "paths", `!procedure
name: paths
defines: [Paths through every flow control form]
flow:
  - ${act("draft")}
  - !if
    condition: ${cond("big")}
    then: [${act("split")}]
    elseif: !if
      condition: ${cond("medium")}
      then: [${act("trim")}]
    else: [${act("keep")}]
  - !while
    condition: ${cond("more")}
    do: [${act("work")}]
  - !if
    condition: ${cond("check")}
    then: [${act("fix")}]
  - ${act("result", ", final: true")}
`);
  return p;
}

test("sequence, if/elseif/else, a loop run several times and an if without else convert to the same path", async t => {
  const p = await pathsProject(t);
  const run = await p.start("paths");
  for (const value of ["d", "no", "是", "t", "true", "w1", "yes", "w2", "false", "false", "r"]) await p.report(run.id, value);
  const legacy = await readRun(p.runsRoot, run.id);
  assert.equal(legacy.status, "done");

  const source = await treeDigest(p.root);
  const targetRunId = migratedRunId(SOURCE, run.id);
  assert.match(targetRunId, /^run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(targetRunId, run.id);
  const check = await migrate(p, { mode: "check" });
  assert.deepEqual(check.runs.map(r => [r.runId, r.status, r.targetRunId, r.issues]), [[run.id, "ready", targetRunId, []]]);
  assert.deepEqual(await p.graph.service.listRuns(), [], "check creates nothing in the target");

  const write = await migrate(p, { mode: "write" });
  assert.deepEqual(write.runs.map(r => [r.runId, r.status, r.targetRunId, r.reused, r.issues]), [[run.id, "converted", targetRunId, undefined, []]]);
  assert.equal(await treeDigest(p.root), source, "the legacy Run stays exactly as it was");

  const s = await snapshot(p, run.id);
  assert.deepEqual(executed(s), [
    ["step_1", "d"], ["step_2", "false"], ["step_2_elseif_1", "true"], ["step_2_elseif_1_then_1", "t"],
    ["step_3", "true"], ["step_3_do_1", "w1"], ["step_3", "true"], ["step_3_do_1", "w2"], ["step_3", "false"],
    ["step_4", "false"], ["step_5", "r"]
  ]);
  assert.deepEqual([s.run.id, s.run.name, s.run.status, s.run.language, s.run.createdAt, s.run.endedAt], [targetRunId, "paths run", "done", "en", legacy.createdAt, legacy.updatedAt]);
  assert.deepEqual(s.steps.filter(step => step.status !== "done"), []);
  // Every Step's times come from the flow record: created when its predecessor was accepted, ended at its own acceptance.
  const first = s.steps.find(step => step.source!.actionId === "step_1")!;
  assert.deepEqual([first.createdAt, first.endedAt], [legacy.createdAt, legacy.events[0].at]);
  // The final Artifact is the Run's output.
  const result = s.steps.find(step => step.source!.actionId === "step_5")!;
  assert.deepEqual(s.outputArtifactIds, [(result.artifact as { id: string }).id]);

  // Running again finds the same export and writes nothing.
  for (const mode of ["check", "write"] as const)
    assert.deepEqual((await migrate(p, { mode })).runs.map(r => [r.status, r.targetRunId, r.reused]), [["converted", targetRunId, true]], mode);
  assert.equal(await treeDigest(p.root), source);
});

test("a reviewed step keeps every Round, the rejected submission, comments, votes and the Runner's delegated vote", async t => {
  const p = await legacyProject(t);
  await p.write("procedures", "reviewed", `!procedure
name: reviewed
defines: [Reviewed delivery]
flow:
  - ${act("brief")}
  - !action
    action: Write the report
    artifact: !artifact
      name: report
      format: markdown
      review: [approver]
`);
  const run = await p.start("reviewed", { review: reviewFor("reviewed", ["flow[2]"], { approver: ["alice"] }) });
  await p.report(run.id, "the brief");
  await p.report(run.id, "# Draft\n");
  await p.vote(run.id, "alice", "request_changes", "Add a summary");
  await p.report(run.id, "# Report\n\nSummary.\n", "Added the summary");
  await p.delegatedVote(run.id, "alice", "approve", "Alice approved in chat");
  await p.runnerVote(run.id, "approve");
  const legacy = await readRun(p.runsRoot, run.id);
  assert.equal(legacy.status, "done", JSON.stringify(legacy.artifactReviews?.[0]?.rounds.map(r => r.status)));

  const write = await migrate(p, { mode: "write" });
  assert.deepEqual(write.runs.map(r => [r.status, r.issues]), [["converted", []]]);
  const s = await snapshot(p, run.id);
  const step = s.steps.find(x => x.source!.actionId === "step_2")!;
  const rounds = step.reviewRounds!;
  assert.equal(rounds.length, 2);
  assert.deepEqual(rounds.map(r => projectGraphRound(s.run, step, r, s.reviews).status), ["changes_requested", "passed"]);
  const [rejected, accepted] = rounds.map(r => s.artifacts.find(a => a.id === r.artifactId)!);
  assert.deepEqual([rejected.content!.payload.content, accepted.content!.payload.content], ["# Draft\n", "# Report\n\nSummary.\n"]);
  assert.deepEqual([accepted.revisedFrom, accepted.revisedSummary], [rejected.id, "Added the summary"]);
  assert.equal((step.artifact as { id: string }).id, accepted.id);
  const first = s.reviews.find(r => r.roundId === rounds[0].id && r.reviewer.actorId === "alice")!;
  assert.deepEqual([first.vote?.value, first.comments.map(c => c.body)], ["request_changes", ["Add a summary"]]);
  const second = s.reviews.find(r => r.roundId === rounds[1].id && r.reviewer.actorId === "alice")!;
  assert.deepEqual(second.vote, { value: "approve", delegationNote: "Alice approved in chat" });
  assert.ok(s.reviews.some(r => r.roundId === rounds[1].id && r.reviewer.role === "runner" && r.vote?.value === "approve"));
  assert.deepEqual(rounds.map(r => r.createdAt), legacy.artifactReviews![0].rounds.map(r => r.createdAt));
});

test("a finished Run whose review Worker may still be running is blocked as run_not_finished and nothing is written", async t => {
  const p = await legacyProject(t);
  await p.write("procedures", "reviewed", `!procedure
name: reviewed
defines: [Reviewed delivery]
flow:
  - ${act("brief")}
  - !action
    action: Write the report
    artifact: !artifact
      name: report
      review: [approver]
`);
  const run = await p.start("reviewed", { review: reviewFor("reviewed", ["flow[2]"], { approver: ["alice"] }) });
  await p.report(run.id, "the brief");
  await p.report(run.id, "the report");
  await p.delegatedVote(run.id, "alice", "approve", "Alice approved in chat");
  await p.runnerVote(run.id, "approve");
  // A review Worker recorded its PID on the Assignment's attempt.
  const { writeFile } = await import("node:fs/promises");
  const path = join(p.runsRoot, run.id, `${run.id}.json`);
  const record = JSON.parse(await readFile(path, "utf8"));
  assert.equal(record.status, "done");
  record.artifactReviews[0].rounds[0].assignments[0].attempts = [{ workerPid: 4242 }];
  await writeFile(path, JSON.stringify(record));
  const probed: number[] = [];
  const alive = { probe: (pid: number) => { probed.push(pid); } };
  for (const mode of ["check", "write"] as const)
    assert.deepEqual((await migrate(p, { mode }, alive)).runs.map(r => [r.status, r.issues.map(i => i.code)]), [["blocked", ["run_not_finished"]]], mode);
  assert.deepEqual(probed, [4242, 4242]);
  assert.deepEqual(await p.graph.service.listRuns(), [], "nothing was published");
});

test("a Run abandoned while awaiting review keeps the submitted votes, the Round has no result and nothing is dispatched", async t => {
  const p = await legacyProject(t);
  await p.write("procedures", "pending", `!procedure
name: pending
defines: [Abandoned while waiting]
flow:
  - !action
    action: Write
    artifact: !artifact
      name: text
      review: [approver, advisor]
  - ${act("next")}
`);
  const run = await p.start("pending", { review: reviewFor("pending", ["flow[1]"], { approver: ["alice"], advisor: ["bob"] }) });
  await p.report(run.id, "candidate");
  await p.vote(run.id, "bob", "approve");
  await p.abandon(run.id, "Not needed");
  const legacy = await readRun(p.runsRoot, run.id);

  const write = await migrate(p, { mode: "write" });
  assert.deepEqual(write.runs.map(r => [r.status, r.issues]), [["converted", []]]);
  const s = await snapshot(p, run.id);
  assert.deepEqual([s.run.status, s.run.endedAt, s.run.abandonment], ["abandoned", legacy.abandonment!.abandonedAt, { source: "cli", reason: "Not needed" }]);
  assert.equal(s.steps.length, 1);
  const step = s.steps[0];
  assert.equal(step.status, "awaiting_review");
  assert.deepEqual(s.completeIds, []);
  const round = step.reviewRounds![0];
  assert.ok(!["passed", "changes_requested"].includes(projectGraphRound(s.run, step, round, s.reviews).status));
  assert.deepEqual(s.reviews.map(r => [r.reviewer.actorId, r.status, r.vote?.value]).sort(), [["alice", "cancelled", undefined], ["bob", "submitted", "approve"]]);
  assert.deepEqual([p.graph.workers.stopped, p.graph.workers.terminated], [[], []]);
});

test("a Run abandoned before its step was submitted keeps that Step open without an Artifact", async t => {
  const p = await pathsProject(t);
  const run = await p.start("paths");
  await p.report(run.id, "d");
  await p.abandon(run.id);
  await migrate(p, { mode: "write" });
  const s = await snapshot(p, run.id);
  assert.deepEqual(s.steps.map(step => [step.source!.actionId, step.status]).sort(), [["step_1", "done"], ["step_2", "running"]]);
  assert.deepEqual(s.run.abandonment, { source: "cli" });
});

async function donePathsRun(t: TestContext) {
  const p = await pathsProject(t);
  const run = await p.start("paths");
  for (const value of ["d", "true", "s", "false", "false", "r"]) await p.report(run.id, value);
  return { p, run };
}

test("an archived Run is exported archived with its terminal status and the legacy Run stays archived where it was", async t => {
  const { p, run } = await donePathsRun(t);
  const { archiveRun } = await import("../src/archive/store.js");
  await archiveRun({ id: run.id, runsRoot: p.runsRoot, archiveRoot: p.archiveRoot });
  const write = await migrate(p, { mode: "write" });
  assert.deepEqual(write.runs.map(r => [r.status, r.archived, r.issues]), [["converted", true, []]]);
  const s = await snapshot(p, run.id);
  assert.deepEqual([s.run.status, s.run.archived], ["done", true]);
  assert.ok(await exists(join(p.archiveRoot, "runs", run.id, ".archive.json")), "the legacy Run stays archived where it was");
});

test("an older v3 Run without a name or a language is named by its id and defaults to zh-CN", async t => {
  const { p, run } = await donePathsRun(t);
  const { writeFile } = await import("node:fs/promises");
  const path = join(p.runsRoot, run.id, `${run.id}.json`);
  const { name: _name, language: _language, ...record } = JSON.parse(await readFile(path, "utf8"));
  await writeFile(path, JSON.stringify(record));
  assert.deepEqual((await migrate(p, { mode: "write" })).runs.map(r => [r.status, r.issues]), [["converted", []]]);
  const s = await snapshot(p, run.id);
  assert.deepEqual([s.run.name, s.run.language], [run.id, "zh-CN"]);
});

test("legacy, running and inconsistent records are blocked with their problem codes and left in place", async t => {
  const p = await pathsProject(t);
  const running = await p.start("paths");
  const v2 = JSON.parse(await readFile(join(p.runsRoot, running.id, `${running.id}.json`), "utf8"));
  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(join(p.runsRoot, "run-v2"), { recursive: true });
  await writeFile(join(p.runsRoot, "run-v2", "run-v2.json"), JSON.stringify({ ...v2, id: "run-v2", contractVersion: 2 }));
  await writeFile(join(p.runsRoot, "run-broken.json"), "{");
  const check = await migrate(p, { mode: "check" });
  assert.deepEqual(check.runs.map(r => [r.runId, r.status, r.issues.map(i => i.code)]).sort(), [
    ["run-broken", "blocked", ["invalid_run_record"]], [running.id, "blocked", ["run_not_finished"]], ["run-v2", "blocked", ["legacy_run_contract"]]
  ].sort());
  const write = await migrate(p, { mode: "write" });
  assert.ok(write.runs.every(r => r.status === "blocked"));
  assert.ok(await exists(join(p.runsRoot, "run-v2", "run-v2.json")));
  assert.deepEqual((await readdir(p.runsRoot)).sort(), ["run-broken.json", running.id, "run-v2"].sort());
});

async function rulesProject(t: TestContext) {
  const p = await legacyProject(t);
  await p.write("statements", "style", `!statement
name: style
defines: [House style]
asserts: [Be concise.]
`);
  await p.write("schemas", "report", `!schema
name: report-contract
defines: [A report]
type: object
format:
  name: markdown
  layout: outline
asserts:
  - !ref
    target: statements/style
fields:
  - Summary
`);
  await p.write("procedures", "rules", `!procedure
name: rules
defines: [Rules and Schemas]
asserts:
  - !ref
    target: statements/style
flow:
  - !action
    action: Write the report
    asserts:
      - Local rule.
      - !ref
        target: statements/style
    artifact: !artifact
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !ref
        target: schemas/report-contract
  - !action
    action: Write the notes
    artifact: !artifact
      name: notes
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        defines: [Notes]
        fields: [Points]
  - !if
    condition: ${cond("extra")}
    then: [${act("appendix")}]
`);
  return p;
}

test("rules and Schemas frozen with the Run must still be what the graph Procedure resolves", async t => {
  const p = await rulesProject(t);
  const run = await p.start("rules");
  for (const value of ["# Summary\n\nShort.\n", "# Points\n\nOne.\n", "false"]) await p.report(run.id, value);
  assert.deepEqual((await migrate(p, { mode: "check" })).runs.map(r => [r.status, r.issues]), [["ready", []]]);

  const { writeFile } = await import("node:fs/promises");
  const original = await readFile(join(p.memoryRoot, "statements", "style.yaml"), "utf8");
  await writeFile(join(p.memoryRoot, "statements", "style.yaml"), original.replace("Be concise.", "Be brief."));
  const changed = await migrate(p, { mode: "check" });
  assert.equal(changed.runs[0].status, "blocked");
  assert.deepEqual([...new Set(changed.runs[0].issues.map(i => i.code))], ["procedure_mismatch"]);
  assert.deepEqual(changed.runs[0].issues.map(i => i.path), ["$.asserts", "flow[1] -> step_1", "flow[1] -> step_1"]);
  assert.match(changed.runs[0].issues[2].detail!, /Schema rules/);
  await writeFile(join(p.memoryRoot, "statements", "style.yaml"), original);

  // A referenced Statement that cannot be read is reported as unreadable, not as a changed definition.
  const failing = { read: async (reference: string, kind: string) => {
    if (kind === "statements") throw new Error("permission denied");
    return p.project.read(reference, kind);
  } };
  const unreadable = await migrate(p, { mode: "check" }, { procedure: { project: failing } });
  assert.deepEqual(unreadable.runs[0].issues.map(i => [i.code, i.path]), [["procedure_unavailable", "statements/style"]]);
  assert.match(unreadable.runs[0].issues[0].detail!, /cannot be read: permission denied/);

  // A step that was never executed is compared as strictly as one that was.
  const procedure = await readFile(join(p.memoryRoot, "procedures", "rules.yaml"), "utf8");
  await writeFile(join(p.memoryRoot, "procedures", "rules.yaml"), procedure.replace("action: appendix", "action: Appendix with tables"));
  assert.deepEqual((await migrate(p, { mode: "check" })).runs[0].issues.map(i => [i.code, i.path]), [["procedure_mismatch", "flow[3].then[1] -> step_3_then_1"]]);
  await writeFile(join(p.memoryRoot, "procedures", "rules.yaml"), procedure.replace("fields: [Points]", "fields: [Points, Risks]"));
  assert.deepEqual((await migrate(p, { mode: "check" })).runs[0].issues.map(i => [i.code, i.path]), [["procedure_mismatch", "flow[2] -> step_2"]]);
  await writeFile(join(p.memoryRoot, "procedures", "rules.yaml"), procedure);

  const write = await migrate(p, { mode: "write" });
  assert.deepEqual(write.runs.map(r => [r.status, r.issues]), [["converted", []]]);
  const s = await snapshot(p, run.id);
  assert.deepEqual(executed(s), [["step_1", "# Summary\n\nShort.\n"], ["step_2", "# Points\n\nOne.\n"], ["step_3", "false"]]);
  assert.deepEqual(Object.keys(s.run.schemaContracts ?? {}).sort(), ["step_1", "step_2"]);
  assert.ok(s.run.memorySnapshot!.memories["statements/style"], "referenced Statements are frozen with the converted Run");
});

test("rule entries an older v3 record stored as ruleId (local:<path> or <source>#<path>) compare like rulePath ones", async t => {
  const p = await rulesProject(t);
  const run = await p.start("rules");
  for (const value of ["# Summary\n\nShort.\n", "# Points\n\nOne.\n", "false"]) await p.report(run.id, value);
  const { writeFile } = await import("node:fs/promises");
  const path = join(p.runsRoot, run.id, `${run.id}.json`);
  let rewritten = 0;
  const older = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(older);
    if (!value || typeof value !== "object") return value;
    const entry = value as Record<string, unknown>;
    if (entry.kind === "rule" && typeof entry.rulePath === "string") {
      rewritten++;
      return { kind: "rule", text: entry.text, ruleId: entry.source ? `${entry.source}#${entry.rulePath}` : `local:${entry.rulePath}` };
    }
    return Object.fromEntries(Object.entries(entry).map(([key, item]) => [key, older(item)]));
  };
  await writeFile(path, JSON.stringify(older(JSON.parse(await readFile(path, "utf8")))));
  assert.ok(rewritten > 0, "the fixture stores rule entries");
  assert.deepEqual((await migrate(p, { mode: "check" })).runs.map(r => [r.status, r.issues]), [["ready", []]]);
  assert.deepEqual((await migrate(p, { mode: "write" })).runs.map(r => [r.status, r.issues]), [["converted", []]]);
});

const SIMPLE = `!procedure
name: simple
defines: [A simple delivery]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
  - !action { action: Finish, actor: human, artifact: !artifact { name: result } }
`;
async function simpleRun(t: TestContext, frozenMemory = false) {
  const p = await legacyProject(t);
  await p.write("procedures", "simple", SIMPLE);
  const run = await p.start("simple", { frozenMemory });
  await p.report(run.id, "a draft");
  await p.report(run.id, "the result");
  return { p, run };
}
const issues = (result: Awaited<ReturnType<typeof migrate>>) => result.runs.flatMap(r => r.issues.map(i => [i.code, i.path]));

test("a Run that froze its Memory is converted from that snapshot even after the Project Procedure changed or disappeared", async t => {
  const { p, run } = await simpleRun(t, true);
  const { rm } = await import("node:fs/promises");
  await rm(join(p.memoryRoot, "procedures", "simple.yaml"));
  assert.deepEqual((await migrate(p, { mode: "write" })).runs.map(r => r.status), ["converted"]);
  const s = await snapshot(p, run.id);
  assert.deepEqual(executed(s), [["step_1", "a draft"], ["step_2", "the result"]]);
  assert.deepEqual(s.outputArtifactIds, [], "no step was final in flow, so the converted Run has no final outputs either");
  assert.match(s.run.memorySnapshot!.memories["procedures/simple"].payload.content, /mode: graph[\s\S]*actor: human/, "the graph form of the frozen flow Procedure is frozen with the Run");
});

test("the frozen Memory is what the Run's manifest lists: an unlisted file is ignored and a listed one that cannot be parsed blocks the Run", async t => {
  const { writeFile } = await import("node:fs/promises");
  const { p, run } = await simpleRun(t, true);
  // Sorted before the listed file, with the same name but another actor: it must not stand in for the frozen Procedure.
  await writeFile(join(p.runsRoot, run.id, "memory", "procedures", "aaa-stray.yaml"), SIMPLE.replace("actor: human, ", ""));
  assert.deepEqual((await migrate(p, { mode: "check" })).runs.map(r => [r.status, r.issues]), [["ready", []]]);

  const rules = await rulesProject(t);
  const frozen = await rules.start("rules", { frozenMemory: true });
  for (const value of ["# Summary\n\nShort.\n", "# Points\n\nOne.\n", "false"]) await rules.report(frozen.id, value);
  await writeFile(join(rules.runsRoot, frozen.id, "memory", "statements", "style.yaml"), "!statement\nname: [unclosed\n");
  const blocked = await migrate(rules, { mode: "check" });
  assert.deepEqual(blocked.runs[0].issues.map(i => [i.code, i.path]), [["invalid_run_record", `${frozen.id}/memory/statements/style.yaml`]]);
  assert.match(blocked.runs[0].issues[0].detail!, /cannot be parsed/);
});

test("without a frozen snapshot the current graph Procedure must match; --procedure replaces it and is checked the same way", async t => {
  const { p, run } = await simpleRun(t);
  const { rm } = await import("node:fs/promises");
  const { convertFlowProcedureToGraph } = await import("../src/migration/procedure-flow-graph.js");
  const { withCurrentMemorySyntax } = await import("./helpers/memory.js");
  const graphOf = (flow: string) => (convertFlowProcedureToGraph(withCurrentMemorySyntax(flow)) as { outputText: string }).outputText;

  await p.write("procedures", "simple", SIMPLE.replace("actor: human, ", ""));
  const changed = await migrate(p, { mode: "check" });
  assert.deepEqual(issues(changed), [["procedure_mismatch", "flow[2] -> step_2"]]);
  assert.match(changed.runs[0].issues[0].detail!, /actor differs: agent vs human/);

  const file = { path: "simple.graph.yaml", text: graphOf(SIMPLE.replace("Finish", "Finish it")) };
  assert.deepEqual(issues(await migrate(p, { mode: "check", runIds: [run.id], procedureFile: file })), [["procedure_mismatch", "flow[2] -> step_2"]]);
  assert.deepEqual(issues(await migrate(p, { mode: "check", runIds: [run.id], procedureFile: { path: "flow.yaml", text: withCurrentMemorySyntax(SIMPLE) } })),
    [["procedure_unavailable", "flow.yaml"]]);
  assert.deepEqual((await migrate(p, { mode: "write", runIds: [run.id], procedureFile: { path: "ok.yaml", text: graphOf(SIMPLE) } })).runs.map(r => r.status), ["converted"]);

  const other = await simpleRun(t);
  await rm(join(other.p.memoryRoot, "procedures", "simple.yaml"));
  assert.deepEqual(issues(await migrate(other.p, { mode: "check" })), [["procedure_unavailable", "procedures/simple"]]);
  assert.match((await migrate(other.p, { mode: "check" })).runs[0].issues[0].detail!, /No graph Procedure simple was found/);

  // An unreadable Project Memory is reported as such, not as a Procedure that still needs converting.
  const unreadable = { read: async () => { throw new Error("standard memory store could not be loaded"); } };
  const blocked = await migrate(other.p, { mode: "check" }, { procedure: { project: unreadable } });
  assert.deepEqual(issues(blocked), [["procedure_unavailable", "procedures/simple"]]);
  assert.match(blocked.runs[0].issues[0].detail!, /cannot be read: standard memory store could not be loaded/);
});

test("a Run whose frozen Procedure calls another Procedure is blocked as call_unsupported", async t => {
  const p = await legacyProject(t);
  await p.write("procedures", "child", `!procedure\nname: child\ndefines: [Child]\nflow:\n  - !action { action: Work, artifact: !artifact { name: work } }\n`);
  await p.write("procedures", "parent", `!procedure\nname: parent\ndefines: [Parent]\nflow:\n  - !action { action: Plan, artifact: !artifact { name: plan } }\n  - !call { target: child }\n`);
  const run = await p.start("parent");
  await p.abandon(run.id, "stop");
  const result = await migrate(p, { mode: "check" });
  assert.deepEqual(result.runs.map(r => r.status), ["blocked"]);
  assert.ok(result.runs[0].issues.some(i => i.code === "call_unsupported"), JSON.stringify(result.runs[0].issues));
});

test("a Store-bound Artifact keeps its write target and receipt and the business record is not written again", async t => {
  const { initializedModelFixture } = await import("./helpers/initialized-context.js");
  const { objectSchema } = await import("./helpers/business-data.js");
  const { readData } = await import("../src/project/data-service.js");
  const f = await initializedModelFixture(t, { "record.json": objectSchema });
  await f.createStore();
  const p = await legacyProject(t, { projectRoot: f.root });
  await p.write("procedures", "stored", `!procedure
name: stored
defines: [A Store-bound delivery]
flow:
  - !action
    action: Produce a record.
    artifact: !artifact
      name: result
      type: object
      format: json
      store: records
`);
  const run = await p.start("stored");
  const done = await p.report(run.id, '{"name":"original","count":1}');
  const receipt = done.events[0].artifact.modelData!;
  const before = await readData({}, f.root, "records", receipt.dataId);

  const result = await migrate(p, { mode: "write" });
  assert.deepEqual(result.runs.map(r => [r.status, r.issues]), [["converted", []]]);
  const s = await snapshot(p, run.id);
  const step = s.steps.find(item => item.source!.actionId === "step_1")!;
  const artifact = s.artifacts.find(item => item.id === (step.artifact as { id: string }).id)!;
  assert.deepEqual(JSON.parse(artifact.content!.payload.content), { name: "original", count: 1 });
  assert.equal(artifact.business?.destination.dataId, receipt.dataId);
  assert.equal(artifact.business?.destination.storeId, "records");
  assert.equal(artifact.business?.destination.operation, "upsert");
  assert.deepEqual([step.businessReceipt?.artifactId, step.businessReceipt?.revision, step.businessReceipt?.committedAt],
    [artifact.id, String(receipt.revision), receipt.committedAt]);
  assert.deepEqual(await readData({}, f.root, "records", receipt.dataId), before, "the business record keeps its value and revision");
});
