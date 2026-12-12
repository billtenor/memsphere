import assert from "node:assert/strict";
import test from "node:test";
import { fingerprintFiles, flowBoolean, normalizeRuleEntries, type LegacyRunSource, type LegacyStep } from "../src/migration/legacy-flow-run-source.js";
import { adaptFrozenTree, firstDifference } from "../src/migration/run-flow-graph-procedure.js";
import { convertArtifactContent } from "../src/migration/run-flow-graph-history.js";
import { claimExternal, exitCode, migratedRunId, readMigrationClaim, summarize, type MigrationClaim, type MigrationResult } from "../src/migration/run-flow-graph.js";
import { textContent, type External } from "../src/context_control/types.js";
import { migrateRunFlowGraphCommand, runFlowGraphReceipt } from "../src/commands/migrate-run-flow-graph.js";
import { migrateContracts } from "../src/prompts/contracts/migrate.js";
import { z } from "zod";

const bytes = (text: string) => Buffer.from(text, "utf8");

test("flow reads true, yes, y, 1, 继续 and 是 as true and every other value as false", () => {
  for (const value of [true, "true", " Yes ", "y", "1", "继续", "是"]) assert.equal(flowBoolean(value), true, String(value));
  for (const value of [false, "false", "no", "0", "停止", "", "maybe", 1, null, undefined]) assert.equal(flowBoolean(value), false, String(value));
});

test("an older v3 rule entry {kind, text, ruleId} reads as rulePath (and source for <source>#<path>); anything else is left as stored", () => {
  assert.deepEqual(normalizeRuleEntries({ kind: "rule", text: "t", ruleId: "local:asserts[0]" }), { kind: "rule", text: "t", rulePath: "asserts[0]" });
  assert.deepEqual(normalizeRuleEntries({ kind: "rule", text: "t", ruleId: "statements/x#sections[1].asserts[2]" }),
    { kind: "rule", text: "t", rulePath: "sections[1].asserts[2]", source: "statements/x" });
  assert.deepEqual(normalizeRuleEntries({ kind: "rule", text: "t", ruleId: "asserts[0]" }), { kind: "rule", text: "t", rulePath: "asserts[0]" }, "an id without prefix is the path itself");
  const kept = [
    { kind: "rule", text: "t", rulePath: "asserts[0]", source: "statements/x" },
    { kind: "rule", text: "t", ruleId: "local:a", extra: 1 },
    { kind: "rule", text: "t", ruleId: 3 },
    { kind: "note", text: "t", ruleId: "local:a" }
  ];
  for (const entry of kept) assert.deepEqual(normalizeRuleEntries(entry), entry);
  // Rule trees are rewritten wherever they nest; a stored Artifact value is business content and never touched.
  const value = { kind: "rule", text: "t", ruleId: "local:a" };
  assert.deepEqual(normalizeRuleEntries({ steps: [{ rules: [value] }], artifact: { value } }),
    { steps: [{ rules: [{ kind: "rule", text: "t", rulePath: "a" }] }], artifact: { value } });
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

test("the summary counts each status of its mode; ready is counted only under --check", () => {
  const check: MigrationResult = { mode: "check", runs: [outcome("a", "ready"), outcome("b", "converted", { reused: true }), outcome("c", "ready"), outcome("d", "failed")] };
  assert.deepEqual(summarize(check), { ready: 2, converted: 1, blocked: 0, failed: 1 });
  const write: MigrationResult = { mode: "write", runs: [outcome("a", "converted"), outcome("b", "converted", { reused: true }), outcome("c", "blocked")] };
  assert.deepEqual(summarize(write), { converted: 2, blocked: 1, failed: 0 });
  assert.deepEqual(summarize({ mode: "write", runs: [] }), { converted: 0, blocked: 0, failed: 0 });
});

test("the exit code is non-zero exactly while some Run is blocked or failed", () => {
  for (const status of ["ready", "converted"] as const) assert.equal(exitCode({ mode: "check", runs: [outcome("a", status)] }), 0, status);
  for (const status of ["blocked", "failed"] as const) assert.equal(exitCode({ mode: "write", runs: [outcome("a", "converted"), outcome("b", status)] }), 1, status);
  assert.equal(exitCode({ mode: "write", runs: [] }), 0);
});

test("the target Run id is derived from the source Project and the legacy Run id only", () => {
  const id = migratedRunId("source", "run-1");
  assert.match(id, /^run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(migratedRunId("source", "run-1"), id);
  assert.notEqual(migratedRunId("other", "run-1"), id);
  assert.notEqual(migratedRunId("source", "run-2"), id);
});

const writeBatch = (): MigrationResult => ({ mode: "write", runs: [
  outcome("a", "converted", { targetRunId: "run-new-a", notices: [{ code: "agent_attempts_not_kept", message: "m", paths: ["step_1"] }] }),
  outcome("b", "failed", { targetRunId: "run-new-b", archived: true, stage: "publish", issues: [{ code: "write_failed", detail: "lost" }], effects: { graphPublished: "unknown" } }),
  outcome("c", "failed", { stage: "publish", issues: [{ code: "write_failed", detail: "busy" }], effects: { graphPublished: false } }),
  outcome("d", "blocked", { issues: [{ code: "procedure_mismatch", path: "flow[1] -> step_1", detail: "x" }] }),
  outcome("e", "converted", { targetRunId: "run-new-e", reused: true })
] });
const receiptTarget = { project: "archive", storeSet: "legacy" };
const followUp = ["--to-project", "archive", "--to-store-set", "legacy"];

test("the receipt matches its public contract and reports the target, each Run's new id, reuse and whether its Run record was published", () => {
  const contract = z.object(migrateContracts["migrate run-flow-graph"][0].fields).strict();
  const write = runFlowGraphReceipt(writeBatch(), receiptTarget, "demo", { runIds: ["a", "b", "c", "d", "e"] });
  contract.parse(write);
  contract.parse(runFlowGraphReceipt({ mode: "check", runs: [outcome("a", "ready"), outcome("d", "blocked"),
    outcome("f", "failed", { stage: "check", issues: [{ code: "check_failed" }], effects: { graphPublished: false } })] }, receiptTarget));
  assert.deepEqual(write.target, receiptTarget);
  const runs = write.runs as Array<{ targetRunId?: string; reused?: boolean; graphPublished?: unknown }>;
  assert.deepEqual(runs.map(run => [run.targetRunId, run.reused, run.graphPublished]),
    [["run-new-a", undefined, undefined], ["run-new-b", undefined, "unknown"], [undefined, undefined, false], [undefined, undefined, undefined], ["run-new-e", true, undefined]]);
  assert.deepEqual(write.summary, { converted: 2, blocked: 1, failed: 2 });
});

test("follow-up commands retry a failed Run, verify an unknown write with --check, never turn a --check into a write, and keep the selection and the resolved StoreSet", () => {
  const scope = ["--project", "demo", "migrate", "run-flow-graph"];
  const write = runFlowGraphReceipt(writeBatch(), receiptTarget, "demo", { runIds: ["a", "b", "c", "d", "e"] });
  const runs = write.runs as Array<{ nextAction?: { args: string[] } }>;
  assert.deepEqual(runs.map(run => run.nextAction?.args), [undefined, [...scope, "--check", ...followUp, "--run", "b"], [...scope, "--write", ...followUp, "--run", "c"], undefined, undefined]);
  assert.deepEqual(write.nextAction?.args, [...scope, "--check", ...followUp, ...["a", "b", "c", "d", "e"].flatMap(id => ["--run", id])]);

  const check = runFlowGraphReceipt({ mode: "check", runs: [outcome("a", "ready"), outcome("d", "blocked")] }, { project: "archive", storeSet: "default" });
  assert.deepEqual(check.nextAction?.args, ["migrate", "run-flow-graph", "--write", "--to-project", "archive", "--to-store-set", "default"]);
  const one = runFlowGraphReceipt({ mode: "check", runs: [outcome("a", "ready")] }, receiptTarget, undefined, { runIds: ["a"], procedure: "p.yaml" });
  assert.deepEqual(one.nextAction?.args, ["migrate", "run-flow-graph", "--write", ...followUp, "--run", "a", "--procedure", "p.yaml"]);
  const failed = runFlowGraphReceipt({ mode: "write", runs: [outcome("a", "failed", { stage: "publish", issues: [{ code: "write_failed" }], effects: { graphPublished: false } })] }, receiptTarget, undefined, { runIds: ["a"], procedure: "p.yaml" });
  assert.deepEqual((failed.runs[0] as { nextAction?: { args: string[] } }).nextAction?.args, ["migrate", "run-flow-graph", "--write", ...followUp, "--run", "a", "--procedure", "p.yaml"]);
  // A failure in a --check is retried with --check: following the receipt never turns a read-only call into a write.
  const checkFailed = runFlowGraphReceipt({ mode: "check", runs: [outcome("a", "failed", { stage: "check", issues: [{ code: "check_failed" }], effects: { graphPublished: false } })] }, receiptTarget);
  assert.deepEqual((checkFailed.runs[0] as { nextAction?: { args: string[] } }).nextAction?.args, ["migrate", "run-flow-graph", "--check", ...followUp, "--run", "a"]);
  assert.equal(runFlowGraphReceipt({ mode: "check", runs: [outcome("d", "blocked")] }, receiptTarget).nextAction, undefined);
  // A --check with some Runs ready and others not checked suggests checking again, never writing the whole scope.
  const mixed = runFlowGraphReceipt({ mode: "check", runs: [outcome("a", "ready"), outcome("b", "failed", { stage: "check", issues: [{ code: "check_failed" }], effects: { graphPublished: false } })] }, receiptTarget);
  assert.deepEqual(mixed.nextAction?.args, ["migrate", "run-flow-graph", "--check", ...followUp]);
});

test("a claim reads back only when it is a complete legacy-flow-run claim; anything else is not a claim of this migration", () => {
  const claim: MigrationClaim = { kind: "legacy-flow-run", sourceProject: "demo", sourceRunId: "run-1", sourceFingerprint: "sha256:f", planDigest: "sha256:p",
    plan: [{ entity: "step", id: "step-1", digest: "sha256:s" }] };
  const external = claimExternal("run-new", claim, "2026-12-01T00:00:00.000Z");
  assert.deepEqual(readMigrationClaim(external), claim, "a written claim reads back as written");
  const withContent = (content: string): External => ({ ...external, content: textContent(content, "application/json") });
  const { plan: _plan, ...withoutPlan } = claim;
  for (const [label, value] of [
    ["no External", undefined],
    ["no content", { ...external, content: undefined } as unknown as External],
    ["not JSON", withContent("{")],
    ["JSON null", withContent("null")],
    ["another kind", withContent(JSON.stringify({ ...claim, kind: "snapshot" }))],
    ["missing sourceRunId", withContent(JSON.stringify({ ...claim, sourceRunId: undefined }))],
    ["non-string sourceProject", withContent(JSON.stringify({ ...claim, sourceProject: 1 }))],
    ["missing fingerprint", withContent(JSON.stringify({ ...claim, sourceFingerprint: undefined }))],
    ["missing planDigest", withContent(JSON.stringify({ ...claim, planDigest: undefined }))],
    ["missing plan", withContent(JSON.stringify(withoutPlan))],
    ["plan not a list", withContent(JSON.stringify({ ...claim, plan: {} }))]
  ] as const) assert.equal(readMigrationClaim(value), undefined, label);
});

test("argument rules are checked before the Project is read", async () => {
  const code = (error: unknown) => (error as { code?: string }).code;
  const path = (error: unknown) => (error as { issues?: Array<{ path: string[] }> }).issues?.[0]?.path[0];
  for (const options of [{ toProject: "q" }, { check: true, write: true, toProject: "q" }]) await assert.rejects(migrateRunFlowGraphCommand(options), (error: unknown) => code(error) === "INVALID_ARGUMENT");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true }), (error: unknown) => code(error) === "INVALID_ARGUMENT" && path(error) === "--to-project");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, toProject: " " }), (error: unknown) => code(error) === "INVALID_ARGUMENT" && path(error) === "--to-project");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, toProject: "q", procedure: "p.yaml" }), (error: unknown) => code(error) === "INVALID_ARGUMENT");
  await assert.rejects(migrateRunFlowGraphCommand({ check: true, toProject: "q", procedure: "p.yaml", run: ["a", "b"] }), (error: unknown) => code(error) === "INVALID_ARGUMENT");
});
