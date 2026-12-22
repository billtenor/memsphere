import assert from "node:assert/strict";
import test from "node:test";
import { graphNext, parallelSessionWaits, stepReportCommand } from "../src/commands/procedure-graph.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import type { Snapshot } from "../src/context_control/types.js";


test("graph continuation returns a status command if its auto-enter target completed concurrently", async () => {
  const snapshot = { run: { id: "run-current", status: "running", language: "zh-CN" } } as Snapshot;
  const runtime = { ready: () => [{ id: "step-next" }], enter: async () => {
    throw Object.assign(new Error("Step is done"), { code: "STEP_FINISHED" });
  } } as unknown as GraphRuntime;
  const prompt = await graphNext(runtime, snapshot, "test-project");
  assert.equal(prompt.reason, "step_completed_concurrently");
  assert.deepEqual(prompt.nextAction, { kind: "command", launcher: "memsphere",
    args: ["--project", "test-project", "run", "status", "--run", "run-current"] });
});


test("graph continuation preserves an unrelated auto-enter failure", async () => {
  const snapshot = { run: { id: "run-current", status: "running", language: "en" } } as Snapshot;
  const failure = Object.assign(new Error("CAS conflict"), { code: "REVISION_CONFLICT" });
  const runtime = { ready: () => [{ id: "step-next" }], enter: async () => { throw failure; } } as unknown as GraphRuntime;
  await assert.rejects(graphNext(runtime, snapshot, "test-project"), error => error === failure);
});

// Every graph entry (status, report, Review wait/vote/submit, Store retry)
// selects its next action here; the CLI system keeps the status entry.
for (const enter of [true, false]) for (const statusOnly of [false, true]) test(`graph continuation requires explicit enter for a pending rewind replacement (enter=${enter}, statusOnly=${statusOnly})`, async () => {
  const snapshot = { run: { id: "run-current", status: "running", language: "en",
    frames: [{ graphFrame: { rewinds: [{ id: "rewind-1", targetStepId: "step-old", replacementStepId: "step-new" }] } }] } } as unknown as Snapshot;
  const runtime = { ready: () => [{ id: "step-new", status: "pending" }], enter: async () => {
    throw new Error("a pending rewind replacement must not be entered automatically");
  } } as unknown as GraphRuntime;
  const prompt = await graphNext(runtime, snapshot, "test-project", enter, statusOnly);
  assert.equal(prompt.stepId, undefined);
  assert.deepEqual(prompt.nextAction, { kind: "command", launcher: "memsphere",
    args: ["--project", "test-project", "run", "step", "enter", "--run", "run-current", "--step", "step-new"] });
});

test("graph continuation offers explicit enter choices for multiple ready Steps without entering any", async () => {
  const ready = Array.from({ length: 11 }, (_, i) => ({ id: `step-${i}`, status: "pending" }));
  const snapshot = { run: { id: "run-current", status: "running", language: "en", frames: [{ graphFrame: {} }] } } as unknown as Snapshot;
  const runtime = { ready: () => ready, action: (_run: unknown, step: { id: string }) => ({ id: step.id, description: `Produce ${step.id}` }),
    enter: async () => { throw new Error("multiple ready Steps require an explicit choice"); } } as unknown as GraphRuntime;
  const prompt = await graphNext(runtime, snapshot, "test-project");
  assert.equal(prompt.eligibleSteps, 11);
  assert.equal(prompt.nextAction?.kind, "choose");
  const choices = (prompt.nextAction as { choices: Array<{ args: string[]; label: string }> }).choices;
  assert.deepEqual(choices.map(c => c.args.slice(-6)), ready.slice(0, 10).map(s => ["step", "enter", "--run", "run-current", "--step", s.id]));
  assert.equal(choices[0].label, "Produce step-0");
  assert.deepEqual((prompt.nextAction as { more?: { args: string[] } }).more?.args, ["--project", "test-project", "run", "show", "--run", "run-current"]);
});

test("run status lists queued Attempts of every review awaited in parallel, each with its step and review", () => {
  const run = { id: "run-1", status: "running", frames: [{ graphFrame: { rewinds: [{ affectedStepIds: ["step-old"] }] } }] };
  const waiting = (actorId: string, roundId: string, holder: { stepId: string; roundId: string }) => ({
    roundId, reviewer: { role: "reviewer", actorId }, status: "running",
    attempts: [{ id: `attempt-${actorId}-${roundId}`, startedAt: "2026-12-14T00:00:00.000Z", sessionWait: { since: "2026-12-14T00:00:01.000Z", holder } }]
  });
  const steps = [
    { id: "step-a", status: "awaiting_review", reviewRounds: [{ id: "round-a0" }, { id: "round-a1" }] },
    { id: "step-b", status: "awaiting_review", reviewRounds: [{ id: "round-b1" }] },
    { id: "step-old", status: "awaiting_review", reviewRounds: [{ id: "round-old" }] }
  ];
  const reviews = [
    waiting("kimi", "round-b1", { stepId: "step-a", roundId: "round-a1" }),
    waiting("qwen", "round-a1", { stepId: "step-b", roundId: "round-b1" }),
    // An earlier round and a superseded step are not awaited.
    waiting("codex", "round-a0", { stepId: "step-b", roundId: "round-b1" }),
    waiting("claude", "round-old", { stepId: "step-a", roundId: "round-a1" }),
    { roundId: "round-a1", reviewer: { role: "reviewer", actorId: "claude" }, status: "running", attempts: [{ id: "a", startedAt: "2026-12-14T00:00:00.000Z" }] }
  ];
  const waits = parallelSessionWaits({ run, steps } as unknown as Snapshot, reviews as never);
  assert.deepEqual(waits, [
    { actorId: "qwen", stepId: "step-a", reviewHandle: "graph-review-run-1__step-a",
      holder: { stepId: "step-b", reviewHandle: "graph-review-run-1__step-b", roundId: "round-b1" }, since: "2026-12-14T00:00:01.000Z" },
    { actorId: "kimi", stepId: "step-b", reviewHandle: "graph-review-run-1__step-b",
      holder: { stepId: "step-a", reviewHandle: "graph-review-run-1__step-a", roundId: "round-a1" }, since: "2026-12-14T00:00:01.000Z" }
  ]);
  assert.equal(parallelSessionWaits({ run, steps } as unknown as Snapshot, []), undefined);
});

test("the report command for a Step that was already reviewed carries the revision summary it requires", () => {
  const input = { project: "test-project", runId: "run-1", stepId: "step-1" };
  assert.deepEqual(stepReportCommand({ ...input, bound: false, revised: false }).args,
    ["--project", "test-project", "run", "report", "--run", "run-1", "--step", "step-1", "--artifact-file", "<file>"]);
  assert.deepEqual(stepReportCommand({ ...input, bound: false, revised: true }).args,
    ["--project", "test-project", "run", "report", "--run", "run-1", "--step", "step-1", "--artifact-file", "<file>", "--revision-summary-file", "<revision-summary>"]);
  assert.deepEqual(stepReportCommand({ ...input, bound: true, revised: true }).args,
    ["continue", "report", "--artifact-file", "<file>", "--revision-summary-file", "<revision-summary>"]);
});
