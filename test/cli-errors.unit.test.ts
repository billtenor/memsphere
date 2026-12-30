import assert from "node:assert/strict";
import test from "node:test";
import { Command, Option } from "commander";
import { z } from "zod";
import { errorCode, invalidCliOptions, publicCommandError, requestedCliOutput } from "../src/commands/cli-errors.js";

function program() {
  const root = new Command().option("--project <name>");
  for (const name of ["model", "data", "project", "memory", "archive", "run"]) {
    const group = root.command(name);
    for (const action of ["list", "read", "create"]) {
      group.command(action).option("--value <json>").option("--limit <n>")
        .addOption(new Option("--output <format>").choices(["text", "json"]));
    }
  }
  const steps = root.commands.find(c => c.name() === "run")!.command("step");
  for (const name of ["rewind", "show"]) steps.command(name).option("--run <id>").option("--step <id>").option("--reason <text>").option("--dry-run").option("--output <format>");
  return root;
}

test("JSON errors are selected even when an earlier argument stops Commander parsing", () => {
  const cli = program();
  for (const args of [
    ["memory", "list", "--bad", "--output", "json"],
    ["archive", "list", "unknown-kind", "--output=json"],
    ["project", "list", "--limit", "invalid", "--output", "json"],
    ["--project", "example", "model", "create", "--output=json"],
    ["run", "read", "--output", "json"],
    ["memory", "read", "example", "--output", "json"],
    ["run", "step", "show", "--output", "json"],
    ["run", "step", "rewind", "--step", "dummy", "--dry-run", "--output", "json"],
    ["--project", "example", "run", "step", "rewind", "--run", "R", "--output=json"]
  ]) assert.equal(requestedCliOutput(cli, args), "json");
});

test("output-looking values and arguments after -- do not select the JSON error protocol", () => {
  const cli = program();
  for (const args of [
    ["data", "create", "--value", "--output=json"],
    ["memory", "list", "--", "--output", "json"],
    ["run", "step", "rewind", "--reason", "--output=json"],
    ["run", "step", "rewind", "--", "--output", "json"]
  ]) assert.equal(requestedCliOutput(cli, args), "text");
});

test("error codes preserve domain errors and never depend on their prose", () => {
  assert.equal(errorCode(Object.assign(new Error("anything"), { code: "REVISION_CONFLICT" })), "REVISION_CONFLICT");
  assert.equal(errorCode(Object.assign(new Error("anything"), { code: "ENOENT" })), "NOT_FOUND");
  assert.equal(errorCode(new TypeError("different text")), "INVALID_ARGUMENT");
  assert.equal(errorCode(new SyntaxError("different text")), "INVALID_INPUT");
  const invalid = z.object({ directory: z.string() }).safeParse({ directory: 1 });
  assert.equal(invalid.success, false);
  if (!invalid.success) assert.equal(errorCode(invalid.error), "INVALID_ARGUMENT");
});

test("invalid option combinations expose only their issue code and flag names", () => {
  for (const [issue, flags] of [["mutually_exclusive", ["--node", "--all"]], ["exactly_one_required", ["--artifact", "--artifact-file"]], ["not_allowed", ["--artifact", "--artifact-file"]]] as const) {
    const error = invalidCliOptions(issue, ...flags);
    assert.equal(errorCode(error), "INVALID_ARGUMENT");
    assert.deepEqual(publicCommandError(error, "test-project"), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: issue, path: [...flags] }] } });
  }
  // A caller-supplied value never becomes a diagnostic path.
  const leaked = Object.assign(new Error("private-body"), { code: "INVALID_ARGUMENT", issues: [{ code: "exactly_one_required", path: ["--artifact", "private body\nvalue"] }] });
  assert.deepEqual(publicCommandError(leaked), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "exactly_one_required", path: ["--artifact"] }] } });
});

test("a review node edit the reviewer can correct reports its reason instead of an internal error", () => {
  for (const reason of ["review_reason_already_exists", "review_rule_result_conflict", "review_comment_not_found"]) {
    assert.deepEqual(publicCommandError(new Error(reason)), { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: reason, path: [] }] } });
  }
  // Damaged stored state is not something the reviewer can fix, so it stays internal.
  assert.equal(publicCommandError(new Error("review_node_state_missing")).code, "INTERNAL_ERROR");
});

test("public Store errors keep namespaced Store IDs and drop unsafe ones", () => {
  const inUse = Object.assign(new Error("in use"), { code: "MODEL_IN_USE", details: { storeIds: ["context_control/runs", "biz/expenses", "../escape", "a//b", "plain"] } });
  assert.deepEqual(publicCommandError(inUse), { code: "MODEL_IN_USE", details: { storeIds: ["context_control/runs", "biz/expenses", "plain"] } });
  const invalid = Object.assign(new Error("invalid"), { code: "DATA_VALIDATION_FAILED", details: { data: [{ storeId: "biz/expenses", checked: 2, failures: [{ id: "r1" }] }] } });
  assert.deepEqual(publicCommandError(invalid), { code: "DATA_VALIDATION_FAILED", details: { data: [{ storeId: "biz/expenses", checked: 2, failureCount: 1, failures: [{ id: "r1" }] }] } });
});

test("system model conflicts keep each model and its Project-relative file", () => {
  const conflict = Object.assign(new Error("conflict"), { code: "SYSTEM_MODEL_CONFLICT", details: { systemModelConflicts: [
    { model: "memsphere/context_control/run.json", file: "models/memsphere/context_control/run.json" },
    { model: "memsphere/context_control/step.json", file: "/abs/../escape" }
  ] } });
  assert.deepEqual(publicCommandError(conflict), { code: "SYSTEM_MODEL_CONFLICT", details: { systemModelConflicts: [
    { model: "memsphere/context_control/run.json", file: "models/memsphere/context_control/run.json" }
  ] } });
});

test("ARCHIVE_MOVE_INCOMPLETE names the Run and repeats the operation that stopped", () => {
  const next = { archive: ["archive", "run", "run-1"], restore: ["archive", "restore", "run", "run-1"], migrate: ["archive", "migrate"] };
  for (const [operation, args] of Object.entries(next)) {
    const error = Object.assign(new Error("stopped"), { code: "ARCHIVE_MOVE_INCOMPLETE", details: { runId: "run-1", operation } });
    assert.deepEqual(publicCommandError(error, "demo"), {
      code: "ARCHIVE_MOVE_INCOMPLETE", details: { runId: "run-1", operation, reason: "stopped" },
      nextAction: { kind: "command", launcher: "memsphere", args: ["--project", "demo", ...args] }
    });
  }
});
