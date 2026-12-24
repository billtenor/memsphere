import { z } from "zod";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createCliProgram } from "../src/cli-program.js";
import { formatCliCommand, renderCliResult } from "../src/commands/output.js";
import { createReviewerContinueRouter } from "../src/commands/review-nodes.js";
import { cliCommandSchema } from "../src/prompts/cli-output.js";
import { withActionScope } from "../src/prompts/contracts/actions.js";
import { cliProtocol, commandCases, selectReceipt, type CliRole, type ReceiptContext } from "../src/prompts/contracts/dispatch.js";
import { hasReviewerReceiptText } from "../src/prompts/reviewer-receipts.js";
import { cliShell, formatCliLauncher } from "../src/prompts/cli-command.js";

type Example = { expected?: Record<string, unknown>; omitted?: string[]; value: Record<string, unknown>; options?: Record<string, unknown>; context?: ReceiptContext };
type Row = { id: string } & (Example | { like: string });

function assertFacts(text: string, value: unknown, id: string) {
  const command = cliCommandSchema.safeParse(value);
  if (command.success) {
    assert.ok(text.includes(formatCliCommand(command.data)) || text.includes(JSON.stringify(command.data)), id);
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value)) assertFacts(text, item, id);
  } else {
    assert.ok(text.includes(String(value)), id + " missing " + String(value));
  }
}

const runBindingReceipts = new Set(["cli-run-binding-show-1", "cli-run-binding-update-1", "cli-run-binding-continuity-1"]);
function withContinuityWords(value: Record<string, unknown>, locale: "en" | "zh-CN"): Record<string, unknown> {
  const word = locale === "en" ? "not supported yet" : "暂不支持";
  const map = (modes: unknown) => Object.fromEntries(Object.entries((modes ?? {}) as Record<string, string>).map(([actor, mode]) => [actor, mode === "unsupported" ? word : mode]));
  return { ...value, participants: map(value.participants),
    rounds: (value.rounds as Array<Record<string, unknown>>).map(round => ({ ...round, participants: map(round.participants) })) };
}

function assertLabeledFacts(text: string, value: Record<string, unknown>, id: string) {
  const lines = text.split(/\r?\n/);
  for (const [key, item] of Object.entries(value)) {
    if (key === "items" || key === "nextAction" || item === undefined) continue;
    if (key === "details" && JSON.stringify(item) === JSON.stringify(value.nextAction)) {
      assertFacts(text, item, id);
      continue;
    }
    const action = cliCommandSchema.safeParse(value.nextAction);
    if (key === "position" && action.success && action.data.args.some((arg, i) => arg === "--position" && action.data.args[i + 1] === item)) {
      assertFacts(text, item, id);
      continue;
    }
    const line = lines.find(row => row.startsWith(key + ": ") || row.startsWith(key + "："));
    assert.ok(line, id + " missing field " + key);
    const display = line.slice(key.length).replace(/^(?:: |：)/, "");
    if (item === "") assert.equal(display, '""', id + "." + key);
    else assertFacts(display, item, id + "." + key);
  }
}

/**
 * Reviewer scenarios with their own template state facts in reading order instead of field listings. Every
 * public identifier, text, command and count must still appear; enumerated states and flags are worded, and
 * internal positions (tree root, source kind, anchor hashes, timestamps of comments) are not repeated. graph
 * contract details are JSON strings decoded into the model line and Artifact rules, so they are not echoed raw.
 */
const worded = new Set(["phase", "status", "kind", "severity", "result", "protocol", "binding", "confirmation", "storage", "type", "final",
  "operation", "options", "truncated", "valueTruncated", "reported", "applicable", "requiresReport", "complete", "hasContent", "isCurrent",
  "commentIds", "reasonCommentId", "assertCount", "suggestCount", "path", "submissionId", "sourceHash", "context", "targetRef", "createdAt", "updatedAt", "details",
  // An earlier round read by its Reviewer words the Runner's disposition and decision like a vote.
  "disposition", "runnerDecision"]);
/**
 * Facts a Reviewer receipt leaves out of its text on purpose; --output json keeps them. Assignment show drops binding
 * internals (slots, permission IDs, steps, rounds) and names the frozen Memory Run once; the candidate read points to
 * assignment show for premises instead of inlining them and keeps only the revision text; raw dependency references are never repeated.
 * The review tree's root only groups the nodes: "tree.root" hides its own fields in list and checks its children;
 * "nodes.root" drops it from the first entry of show --all.
 */
const hiddenInReviewerText: Record<string, string[]> = {
  "reviewer-run-review-assignment-show": ["slots", "permissions", "stepId", "roundId", "memoryReads"],
  "reviewer-run-artifact-show": ["dependencies", "contextArtifacts", "contextExternals", "confirmations", "digest", "previousSubmissionId"],
  "reviewer-run-external-show": ["dependencies"],
  "reviewer-run-review-list": ["tree.root"],
  "reviewer-continue-continue-list": ["tree.root"],
  "reviewer-run-review-show": ["nodes.root"],
  "reviewer-continue-continue-show": ["nodes.root"]
};
function assertReadableFacts(text: string, value: unknown, id: string, key = ""): void {
  const hidden = hiddenInReviewerText[id.replace(/-\d+$/, "")] ?? [];
  if (hidden.includes(key)) return;
  if (key === "nodes" && hidden.includes("nodes.root") && Array.isArray(value) && (value[0] as { requiresReport?: boolean })?.requiresReport === false) {
    for (const item of value.slice(1)) assertReadableFacts(text, item, id, key); return;
  }
  if (key === "tree" && hidden.includes("tree.root")) { assertReadableFacts(text, (value as { children: unknown }).children, id, "children"); return; }
  if (worded.has(key) && key !== "createdAt") return;
  if (key === "createdAt" && !id.includes("artifact-show")) return;
  const command = cliCommandSchema.safeParse(value);
  if (command.success) { assert.ok(text.includes(formatCliCommand(command.data)), id + " missing command"); return; }
  if (key === "vote" && typeof value === "string") return;
  if (Array.isArray(value)) { for (const item of value) assertReadableFacts(text, item, id, key); return; }
  if (value && typeof value === "object") {
    for (const [name, item] of Object.entries(value)) assertReadableFacts(text, item, id, key === "vote" && name === "value" ? "result" : name);
    return;
  }
  if (typeof value === "boolean") return;
  assert.ok(text.includes(String(value)), id + " missing " + key + "=" + String(value));
}

test("two equal field values and an empty string retain independent labels", () => {
  const value = { draft: false, submitted: false, summary: "" };
  const text = 'draft: false\nsubmitted: false\nsummary: ""';
  assertLabeledFacts(text, value, "round");
  for (const missing of Object.keys(value)) {
    assert.throws(() => assertLabeledFacts(text.split("\n").filter(line => !line.startsWith(missing + ":")).join("\n"), value, "round"));
  }
});

test("report previews stop at 20 and the full list is scoped to an explicit native read", () => {
  const keys = Array.from({ length: 21 }, (_, i) => "external:" + i);
  const report = { role: "native" as const, route: "run report", options: {}, args: [] };
  const saved = { runId: "run", stepId: "step", artifactId: "artifact", stepStatus: "done", artifactStatus: "submitted" };
  assert.equal(selectReceipt(report, { ...saved, candidates: keys.slice(0, 20), candidateCount: 20 }).data.candidateCount, undefined);
  assert.throws(() => selectReceipt(report, { ...saved, candidates: keys, candidateCount: 21 }));
  const preview = { ...saved, candidates: keys.slice(0, 20), candidateCount: 21 };
  assert.throws(() => selectReceipt(report, preview));
  const candidateDetails = { kind: "command", launcher: "memsphere", args: ["run", "step", "show", "--step", "step", "--candidates", "--run", "run"] };
  assert.deepEqual(selectReceipt(report, { ...preview, candidateDetails }).data.candidateDetails, candidateDetails);
  assert.throws(() => selectReceipt(report, { ...preview, stepId: "another", candidateDetails }));
  const full = { runId: "run", stepId: "step", candidates: keys };
  const read = { ...report, route: "run step show" };
  assert.throws(() => selectReceipt(read, full));
  assert.deepEqual(selectReceipt({ ...read, options: { candidates: true } }, full).data, full);
  assert.throws(() => selectReceipt({ ...read, options: { candidates: true }, role: "reviewer" }, full));
});

test("reviewed examples select exactly their authorized case and preserve every displayed fact", () => {
  const program = createCliProgram();
  const reviewerProgram = createReviewerContinueRouter(program.commands.find(c => c.name() === "run")!);
  const approved = JSON.parse(readFileSync(new URL("./fixtures/cli-output-signatures.json", import.meta.url), "utf8"));
  const lines = readFileSync(new URL("./fixtures/cli-output-scenarios.jsonl", import.meta.url), "utf8").trimEnd().split("\n");
  const examples = new Map<string, Example>();
  for (const line of lines) {
    const row: Row = JSON.parse(line);
    assert.ok(!examples.has(row.id), row.id);
    const example = "like" in row ? examples.get(row.like) : row;
    assert.ok(example, row.id);
    examples.set(row.id, example);
    const [role, route, signature]: [CliRole, string, string] = approved.cases[row.id];
    const scope = { role, route, options: example.options ?? {}, args: [] };
    const reviewer = role.startsWith("reviewer");
    withActionScope({ program: reviewer ? reviewerProgram : program, reviewer, protocol: "graph" }, () => {
      const select = (value: unknown) => selectReceipt(scope, value, true, example.context);
      const { value } = example;
      let selected;
      try { selected = select(value); } catch (cause) { throw new Error(row.id, { cause }); }
      const expected = structuredClone(example.expected ?? value);
      for (const path of example.omitted ?? []) {
        const [key, member] = path.split(".");
        if (member) delete (expected[key] as Record<string, unknown>)[member];
        else delete expected[key];
      }
      assert.deepEqual(selected, { id: row.id, data: expected }, row.id);
      assert.throws(() => select({ ...value, privateState: "sentinel" }), /contract mismatch/, row.id);
      const entry = commandCases(role, route)!.find(caseEntry => caseEntry.id === row.id)!;
      for (const key of Object.keys(approved.fields[signature]).filter(k => !k.endsWith("?"))) {
        const incomplete = { ...value };
        delete incomplete[key];
        assert.equal(entry.schema.safeParse(incomplete).success, false, row.id + "." + key);
      }
      const nativeRoute = route.replace(/^continue /, role === "reviewerContinue" ? "run review " : "run ");
      if (cliProtocol(nativeRoute) !== "result" || nativeRoute === "data read" || example.options?.out === "-") return;
      assert.deepEqual(JSON.parse(renderCliResult(route, z.record(z.unknown()), selected.data, { format: "json" })), expected, row.id);
      for (const locale of ["en", "zh-CN"] as const) {
        const text = renderCliResult(route, z.record(z.unknown()), selected.data, { format: "text", locale, receiptId: row.id });
        if (hasReviewerReceiptText(row.id)) {
          assertReadableFacts(text, expected, row.id);
          // Command examples may carry JSON arguments and fenced blocks hold model definitions; everything else is prose.
          const prose = text.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "").split("\n").filter(line => !line.includes(formatCliLauncher("reviewer", cliShell()))).join("\n");
          assert.doesNotMatch(prose, /\{"|\["|requiresReport|hasContent|isCurrent/, row.id);
          continue;
        }
        assert.ok(text.includes(route), row.id);
        // graph Run binding receipts word an unsupported participant's context continuity; JSON keeps the value.
        const facts = runBindingReceipts.has(row.id) ? withContinuityWords(expected, locale) : expected;
        if (facts !== expected) assert.doesNotMatch(text, /unsupported/, row.id);
        assertLabeledFacts(text, facts, row.id);
        assertFacts(text, facts, row.id);
      }
    });
  }
  assert.deepEqual([...examples.keys()].sort(), Object.keys(approved.cases).sort());
});
