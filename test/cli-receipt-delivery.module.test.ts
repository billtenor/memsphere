import assert from "node:assert/strict";
import test from "node:test";
import { Command } from "commander";
import { ZodError } from "zod";
import { bindCliOutputs, cliCommand, CliOutputError, flushCliOutput, registerResultAction, withCliOutput } from "../src/commands/output.js";
import { commandCases } from "../src/prompts/contracts/dispatch.js";
import { createPromptRenderer } from "../src/prompts/renderer.js";

for (const stage of ["input", "projection", "template", "delivery", "success"] as const) {
  test(`one saved operation across ${stage} receipt processing`, async t => {
    const program = new Command("memsphere");
    const saved = { id: "note.json", inspect: cliCommand(["model", "list"]) };
    let mutations = 0, writes = 0, callbacks = 0;
    const registration = { modelRef: saved.id, name: "Note" };
    const model = commandCases("native", "model create")![0];
    const faultySelector = stage === "projection"
      ? t.mock.method(model.policy.nested!.registration, "select", () => ({ ...registration, internal: true }))
      : undefined;
    const renderer = createPromptRenderer({
      read() { if (stage === "template") throw new Error("missing result template"); return "{{command}}"; },
      partials() { return []; }
    });
    bindCliOutputs(program);
    registerResultAction(program.command("model").command("create"), () => {
      mutations++;
      return { saved, facts: () => ({ operation: "model.create", modelRef: saved.id, registration, ...(stage === "input" && { internal: true }) }),
        afterDelivery: async () => { callbacks++; } };
    });
    const execute = () => withCliOutput("text", async () => {
      await program.parseAsync(["model", "create"], { from: "user" });
      await flushCliOutput();
      await flushCliOutput();
    }, {
      locale: "en", render: renderer.renderPrompt,
      write: async output => {
        writes++;
        assert.equal(output, "model create\n");
        if (stage === "delivery") throw new Error("closed stream");
      }
    });
    if (stage === "success") await execute();
    else await assert.rejects(execute, error => {
      assert.ok(error instanceof CliOutputError);
      assert.equal(error.saved, saved);
      if (faultySelector) {
        assert.equal(faultySelector.mock.callCount(), 1);
        assert.ok(error.cause instanceof ZodError);
        assert.ok(error.cause.issues.some(issue => issue.code === "unrecognized_keys"
          && issue.path.join(".") === "registration" && issue.keys.includes("internal")));
      }
      return true;
    });
    assert.equal(mutations, 1);
    assert.equal(writes, stage === "delivery" || stage === "success" ? 1 : 0);
    assert.equal(callbacks, stage === "success" ? 1 : 0);
  });
}

// Rendering of the daemon, View and review-wait receipts selected by the real
// command tree. The system journey keeps one locale/format; this covers both.
test("daemon, View and review wait receipts keep their facts in both locales and formats", async () => {
  const { createCliProgram } = await import("../src/cli-program.js");
  const { cliOutputRouter } = await import("../src/commands/cli-errors.js");
  const inheritedAssignment = process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID;
  delete process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID;
  try {
    const program = createCliProgram();
    const continuation = cliOutputRouter(program.commands.find(command => command.name() === "continue")!);
    const configure = (command: Command) => { command.exitOverride(); command.configureOutput({ outputError() {} }); command.commands.forEach(configure); };
    configure(program); configure(continuation);
    const leaf = (root: Command, path: string[]) => path.reduce((command, name) => command.commands.find(child => child.name() === name)!, root);
    const reviewId = "graph-review-run-1__step-1", roundId = "round-1", taskId = "task-1";
    const resume = cliCommand(["--project", "test-project", "run", "review", "wait", "--review", reviewId]);
    const round = { runId: "run-1", stepId: "step-1", reviewId, roundId, candidateId: "candidate-1", scope: "decision",
      status: "active", roundStatus: "open", assignmentCount: 2, commentCount: 0 };
    const daemon = (running: boolean) => ({ running, view: { running: false, desiredState: "stopped" } });
    const view = { running: true, view: { running: true, desiredState: "running", url: "http://127.0.0.1:4040", settingsAccess: "local" } };
    const cases: Array<{ root: Command; path: string[]; options?: string[]; facts: Record<string, unknown>; expected: Record<string, unknown>; saved?: { id: string } }> = [
      ...["start", "restart", "status"].map(verb => ({ root: program, path: ["daemon", verb], facts: daemon(true), expected: { running: true } })),
      { root: program, path: ["daemon", "stop"], facts: daemon(false), expected: { running: false } },
      ...["start", "status", "restart", "stop"].map(verb => ({ root: program, path: ["view", verb], facts: view, expected: { view: undefined } })),
      { root: program, path: ["run", "review", "wait"], options: ["--review", reviewId], facts: { ...round, taskId, nextAction: { kind: "wait", resume } }, expected: { taskId } },
      { root: continuation, path: ["review", "wait"], facts: { ...round, taskId, nextAction: { kind: "wait", resume } }, expected: { taskId } },
      { root: continuation, path: ["review", "wait"], facts: round, expected: { roundId } },
      { root: program, path: ["run", "review", "wait", "retry"], options: ["--review", reviewId, "--round", roundId], saved: { id: taskId },
        facts: { runId: "run-1", taskId, roundId, status: "queued", mayRepeatNotification: true, nextAction: { kind: "wait", resume } },
        expected: { taskId, mayRepeatNotification: true } }
    ];
    for (const locale of ["en", "zh-CN"] as const) for (const format of ["text", "json"] as const) {
      for (const { root, path, options = [], facts, expected, saved } of cases) {
        const args = [...path, ...options];
        registerResultAction(leaf(root, path), () => ({ facts: () => facts, saved }));
        const written: string[] = [];
        await withCliOutput(format, async () => {
          await root.parseAsync(args, { from: "user" });
          await flushCliOutput();
        }, { locale, write: async output => { written.push(output); } });
        assert.equal(written.length, 1, args.join(" "));
        const [output] = written;
        for (const [fact, value] of Object.entries(expected)) {
          if (format === "json") {
            const fields = JSON.parse(output);
            assert.ok(Object.hasOwn(fields, fact), output);
            if (value !== undefined) assert.equal(fields[fact], value, output);
          } else {
            const label = fact + (locale === "en" ? ": " : "：");
            assert.ok(output.includes(label), output);
            if (value !== undefined) assert.ok(output.split("\n").includes(label + String(value)), output);
          }
        }
      }
    }
  } finally {
    if (inheritedAssignment !== undefined) process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID = inheritedAssignment;
  }
});
