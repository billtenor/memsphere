import assert from "node:assert/strict";
import test from "node:test";
import { graphNext } from "../src/commands/procedure-graph.js";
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
