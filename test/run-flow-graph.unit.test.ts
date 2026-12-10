import assert from "node:assert/strict";
import test from "node:test";
import { fingerprintFiles, flowBoolean, type LegacyRunSource, type LegacyStep } from "../src/migration/legacy-flow-run-source.js";
import { adaptFrozenTree, firstDifference } from "../src/migration/run-flow-graph-procedure.js";
import { convertArtifactContent } from "../src/migration/run-flow-graph-history.js";
import { exitCode, summarize, type MigrationResult } from "../src/migration/run-flow-graph.js";
import { migrateRunFlowGraphCommand, runFlowGraphReceipt } from "../src/commands/migrate-run-flow-graph.js";
import { publicCommandError } from "../src/commands/cli-errors.js";
import { acceptsPublicError } from "../src/prompts/contracts/errors.js";
import { migrateContracts } from "../src/prompts/contracts/migrate.js";
import { z } from "zod";

const bytes = (text: string) => Buffer.from(text, "utf8");

test("flow reads true, yes, y, 1, 继续 and 是 as true and every other value as false", () => {
  for (const value of [true, "true", " Yes ", "y", "1", "继续", "是"]) assert.equal(flowBoolean(value), true, String(value));
  for (const value of [false, "false", "no", "0", "停止", "", "maybe", 1, null, undefined]) assert.equal(flowBoolean(value), false, String(value));
});

test("the source fingerprint covers every file by path and content, independent of read order", () => {
  const base = new Map([["run-1.json", bytes("{}")], ["artifacts/a.md", bytes("# A")], ["reviews/note.txt", bytes("n")]]);
  const reordered = new Map([...base.entries()].reverse());
  assert.equal(fingerprintFiles(base), fingerprintFiles(reordered));
  const changed = new Map(base).set("artifacts/a.md", bytes("# B"));
  const added = new Map(base).set("unlisted.bin", bytes(""));
  const removed = new Map(base); removed.delete("reviews/note.txt");
  const renamed = new Map(removed).set("reviews/other.txt", bytes("n"));
  const all = [base, changed, added, removed, renamed].map(fingerprintFiles);
  assert.equal(new Set(all).size, all.length);
  assert.match(all[0], /^sha256:[0-9a-f]{64}$/);
});

const step = (id: string, extra: Partial<LegacyStep> = {}): LegacyStep => ({ id, kind: "action", instruction: `do ${id}`, artifact: id.replace(/\W/g, "_"), type: "string", format: { name: "plain" }, ...extra } as LegacyStep);

test("the frozen step tree maps if/elseif/else and loops to the flow source paths the converter names Actions by", () => {
  const tree = [
    step("flow[1]"),
    step("flow[2]", { kind: "branch", type: "boolean", branches: {
      truthy: [step("flow[2].then[1]")],
      falsy: [step("flow[2].elseif", { kind: "branch", type: "boolean", branches: { truthy: [step("flow[2].elseif.then[1]")], falsy: [step("flow[2].else[1]")] } })]
    } } as Partial<LegacyStep>),
    step("flow[3]", { kind: "loop", type: "boolean", loop: { body: [step("flow[3].do[1]")] } } as Partial<LegacyStep>)
  ];
  const adapted = adaptFrozenTree("paths", tree);
  assert.deepEqual(adapted.issues, []);
  assert.deepEqual([...adapted.steps.keys()], ["flow[1]", "flow[2].condition", "flow[2].then[1]", "flow[2].elseif.condition", "flow[2].elseif.then[1]", "flow[2].else[1]", "flow[3].condition", "flow[3].do[1]"]);
  const [, branch, loop] = adapted.procedure.steps as Array<{ kind: string; branches?: unknown[]; otherwise?: unknown[]; body?: unknown[] }>;
  assert.equal(branch.kind, "if");
  assert.equal(branch.branches!.length, 2);
  assert.equal(branch.otherwise!.length, 1);
  assert.equal(loop.kind, "while");
  assert.equal(loop.body!.length, 1);
});

test("a call step and a stray Schema Repeat step are reported instead of mapped", () => {
  const adapted = adaptFrozenTree("calls", [step("flow[1]"), { id: "flow[2]", kind: "call", target: "child" } as LegacyStep, step("flow[3]", { kind: "repeat" } as Partial<LegacyStep>)]);
  assert.deepEqual(adapted.issues.map(issue => [issue.code, issue.path]), [["call_unsupported", "flow[2]"], ["invalid_run_record", "flow[3]"]]);
});

test("Artifact content follows the Action contract: conditions and plain JSON values are decoded the way flow read them", () => {
  const source = { files: new Map() } as unknown as LegacyRunSource;
  const json = { contentType: "application/json", model: { definedBy: "json-schema/draft-07.json", definition: "{}" } };
  const text = { contentType: "text/plain", model: { definedBy: "json-schema/draft-07.json", definition: "{\"type\":\"string\"}" } };
  const inline = (value: unknown, type = "string", format = "plain") => ({ storage: "inline", value, type, format: { name: format } }) as never;
  const convert = (artifact: never, spec: typeof json, condition = false) => convertArtifactContent(source, artifact, spec, condition).text;
  assert.equal(convert(inline("继续", "boolean"), json, true), "true");
  assert.equal(convert(inline("whatever", "boolean"), json, true), "false");
  assert.equal(convert(inline(" 42 ", "number"), json), "42");
  assert.equal(convert(inline("否", "boolean"), json), "false");
  assert.equal(convert(inline(7, "number"), json), "7");
  assert.equal(convert(inline("free text"), text), "free text");
  assert.equal(convert(inline({ a: 1 }, "object", "json"), json), "{\"a\":1}");
});

test("the first difference names the path where two values diverge", () => {
  assert.equal(firstDifference({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }), undefined);
  assert.equal(firstDifference({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] }), "$.a[1].b");
  assert.equal(firstDifference({ a: 1 }, { a: 1, c: 2 }), "$.c");
  assert.equal(firstDifference([1], { 0: 1 }), "$");
});

const outcome = (runId: string, status: MigrationResult["runs"][number]["status"], extra: Partial<MigrationResult["runs"][number]> = {}) =>
  ({ runId, status, issues: [], notices: [], ...extra });

test("the summary counts each status of its mode and the exit code is non-zero while anything is blocked or failed", () => {
  const check: MigrationResult = { mode: "check", runs: [outcome("a", "ready"), outcome("b", "resumable"), outcome("c", "ready")] };
  assert.deepEqual(summarize(check), { ready: 2, resumable: 1, blocked: 0, failed: 0 });
  assert.equal(exitCode(check), 0);
  const write: MigrationResult = { mode: "write", runs: [outcome("a", "converted"), outcome("b", "resumed"), outcome("c", "blocked")] };
  assert.deepEqual(summarize(write), { converted: 1, resumed: 1, blocked: 1, failed: 0 });
  assert.equal(exitCode(write), 1);
  assert.equal(exitCode({ mode: "write", runs: [outcome("a", "failed")] }), 1);
  assert.equal(exitCode({ mode: "write", runs: [] }), 0);
});

test("the receipt matches its public contract and points each failure at a retry, or at --check when the write result is unknown", () => {
  const contract = z.object(migrateContracts["migrate run-flow-graph"][0].fields).strict();
  const write = runFlowGraphReceipt({ mode: "write", manifest: "m/manifest.jsonl", runs: [
    outcome("a", "converted", { backup: "m/backup/a", notices: [{ code: "agent_attempts_not_kept", message: "m", paths: ["step_1"] }] }),
    outcome("b", "failed", { archived: true, stage: "publish", issues: [{ code: "write_failed", detail: "lost" }], effects: { graphPublished: "unknown", sourceLocation: "original" } }),
    outcome("c", "failed", { stage: "move", issues: [{ code: "write_failed", detail: "busy" }], effects: { graphPublished: true, sourceLocation: "original" } }),
    outcome("d", "blocked", { issues: [{ code: "procedure_mismatch", path: "flow[1] -> step_1", detail: "x" }] })
  ] }, "demo");
  contract.parse(write);
  const runs = write.runs as Array<{ runId: string; nextAction?: { args: string[] } }>;
  assert.deepEqual(runs.map(run => run.nextAction?.args), [undefined,
    ["--project", "demo", "migrate", "run-flow-graph", "--check", "--run", "b"],
    ["--project", "demo", "migrate", "run-flow-graph", "--write", "--run", "c"], undefined]);
  assert.deepEqual(write.nextAction?.args, ["--project", "demo", "migrate", "run-flow-graph", "--check"]);
  assert.deepEqual(write.summary, { converted: 1, resumed: 0, blocked: 1, failed: 2 });

  const check = runFlowGraphReceipt({ mode: "check", runs: [outcome("a", "ready"), outcome("d", "blocked")] });
  contract.parse(check);
  assert.deepEqual(check.nextAction?.args, ["migrate", "run-flow-graph", "--write"]);
  assert.equal(runFlowGraphReceipt({ mode: "check", runs: [outcome("d", "blocked")] }).nextAction, undefined);
});

test("argument rules are checked before the Project is read", async () => {
  const code = (error: unknown) => (error as { code?: string }).code;
  for (const options of [{}, { check: true, write: true }]) await assert.rejects(migrateRunFlowGraphCommand(options), (error: unknown) => code(error) === "INVALID_ARGUMENT");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, procedure: "p.yaml" }), (error: unknown) => code(error) === "INVALID_ARGUMENT");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, procedure: "p.yaml", run: ["a", "b"] }), (error: unknown) => code(error) === "INVALID_ARGUMENT");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, procedure: "/nonexistent/memsphere/p.yaml", run: ["a"] }), (error: unknown) => code(error) === "INPUT_UNREADABLE");
});

test("a held migration lock is a public error that names only the lock file", () => {
  const error = Object.assign(new Error("locked"), { code: "MIGRATION_LOCKED", details: { path: "/p/migrations/run-flow-graph.lock", holder: { pid: 1 } } });
  const publicError = publicCommandError(error);
  assert.deepEqual(publicError, { code: "MIGRATION_LOCKED", details: { path: "/p/migrations/run-flow-graph.lock" } });
  assert.ok(acceptsPublicError(publicError));
});
