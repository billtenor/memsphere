import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { contextModuleFixture } from "./helpers/module-context.js";
import { businessFixture } from "./helpers/business-data.js";
import { currentReviewNode } from "../src/review-nodes.js";
import * as reviews from "../src/context_control/review-repository.js";
import { convertFlowProcedureToGraph } from "../src/migration/procedure-flow-graph.js";
import { parseMemoryEntity } from "../src/memory/store.js";
import { parseMemoryYaml } from "../src/memory/yaml.js";
import { serializeMemoryYaml } from "../src/memory/serializer.js";
import { createBuiltInArtifactValidatorRegistry, prepareArtifactCandidate, type CompiledArtifactContract } from "../src/artifact-validation.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import type { Snapshot } from "../src/context_control/types.js";

/**
 * Converter output handed to the real graph runtime (fake stores, clock and workers): the collaboration between the
 * migration module and the Run module. Expected behaviour is written out by hand; no flow runtime is involved.
 */

const header = (name = "converted-flow") => `!procedure
syntax: memsphere-20261027-stable
names: [${name}]
defines: [Converted for execution]
`;

function converted(flowYaml: string): GraphProcedureMemory {
  const result = convertFlowProcedureToGraph(flowYaml);
  assert.equal(result.status, "ready", JSON.stringify(result.issues));
  if (result.status !== "ready") throw new Error("not ready");
  return parseMemoryEntity("procedures", parseMemoryYaml(result.outputText)) as GraphProcedureMemory;
}

const act = (name: string, extra = "") => `!action { action: ${name}, artifact: !artifact { name: ${name}${extra} } }`;
const cond = (name: string) => `!action { action: ${name}, artifact: !artifact { name: ${name}, type: boolean } }`;

/** Runs every ready Step in creation order, answering conditions from `answers`, and returns the executed Action IDs. */
async function execute(g: GraphRuntime, procedure: GraphProcedureMemory, answers: Record<string, string[]> = {}) {
  const start = await g.start({ name: "execution", procedure });
  const runId = start.run.id;
  const executed: string[] = [];
  let snapshot: Snapshot = start;
  for (let guard = 0; guard < 50; guard++) {
    const step = g.ready(snapshot)[0];
    if (!step) break;
    const actionId = step.source!.actionId;
    const answer = answers[actionId]?.shift();
    await g.enter(runId, step.id);
    snapshot = (await g.report(runId, step.id, { text: answer ?? "done" })).snapshot;
    executed.push(actionId);
  }
  return { runId, executed, snapshot };
}

async function graph(t: TestContext) {
  const f = await contextModuleFixture(t);
  return f.reopen();
}

test("control flow: the first true branch of an if/elseif/else wins and the join runs once", async t => {
  const procedure = converted(`${header()}flow:
  - !if
    condition: ${cond("c1")}
    then: [${act("t1")}]
    elseif: !if
      condition: ${cond("c2")}
      then: [${act("t2")}]
    else: [${act("e")}]
  - ${act("after")}
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    assert.deepEqual((await execute(g, procedure, { step_1: ["true"] })).executed, ["step_1", "step_1_then_1", "step_2"]);
    assert.deepEqual((await execute(g, procedure, { step_1: ["false"], step_1_elseif_1: ["true"] })).executed,
      ["step_1", "step_1_elseif_1", "step_1_elseif_1_then_1", "step_2"]);
    assert.deepEqual((await execute(g, procedure, { step_1: ["false"], step_1_elseif_1: ["false"] })).executed,
      ["step_1", "step_1_elseif_1", "step_1_else_1", "step_2"]);
  });
});

for (const otherwise of ["", "    else: []\n"]) test(`control flow: a false if ${otherwise ? "with an empty else" : "without else"} continues exactly once`, async t => {
  const procedure = converted(`${header()}flow:\n  - !if\n    condition: ${cond("c")}\n    then: [${act("t")}]\n${otherwise}  - ${act("after")}\n`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const run = await execute(g, procedure, { step_1: ["false"] });
    assert.deepEqual(run.executed, ["step_1", "step_2"]);
    assert.deepEqual(g.ready(run.snapshot), []);
  });
});

test("control flow: a while runs zero or many times with a new Step per iteration, then continues once", async t => {
  const procedure = converted(`${header()}flow:\n  - !while\n    condition: ${cond("more")}\n    do: [${act("work")}]\n  - ${act("after")}\n`);
  const service = await graph(t);
  await service.withGraph(async g => {
    assert.deepEqual((await execute(g, procedure, { step_1: ["false"] })).executed, ["step_1", "step_2"]);
    const many = await execute(g, procedure, { step_1: ["true", "true", "false"] });
    assert.deepEqual(many.executed, ["step_1", "step_1_do_1", "step_1", "step_1_do_1", "step_1", "step_2"]);
    const work = many.snapshot.steps.filter(step => step.source?.actionId === "step_1_do_1");
    assert.equal(new Set(work.map(step => step.id)).size, 2);
    assert.deepEqual(g.ready(many.snapshot), []);
  });
});

test("control flow: nested loops with a branch follow the given condition sequence", async t => {
  const procedure = converted(`${header()}flow:
  - !while
    condition: ${cond("outer")}
    do:
      - !if
        condition: ${cond("check")}
        then: [${act("fix")}]
  - ${act("done")}
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const run = await execute(g, procedure, { step_1: ["true", "true", "false"], step_1_do_1: ["true", "false"] });
    assert.deepEqual(run.executed, ["step_1", "step_1_do_1", "step_1_do_1_then_1", "step_1", "step_1_do_1", "step_1", "step_2"]);
  });
});

test("control flow: a while inside a while runs each inner loop to completion before the outer condition is asked again", async t => {
  const procedure = converted(`${header()}flow:
  - !while
    condition: ${cond("outer")}
    do:
      - ${act("prepare")}
      - !while
        condition: ${cond("inner")}
        do: [${act("work")}]
      - ${act("wrap")}
  - ${act("done")}
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const run = await execute(g, procedure, { step_1: ["true", "true", "false"], step_1_do_2: ["true", "true", "false", "false"] });
    assert.deepEqual(run.executed, [
      "step_1", "step_1_do_1", "step_1_do_2", "step_1_do_2_do_1", "step_1_do_2", "step_1_do_2_do_1", "step_1_do_2", "step_1_do_3",
      "step_1", "step_1_do_1", "step_1_do_2", "step_1_do_3",
      "step_1", "step_2"
    ]);
    assert.deepEqual(g.ready(run.snapshot), []);
    assert.equal(run.snapshot.steps.filter(step => step.source?.actionId === "step_2").length, 1);
  });
});

test("control flow: a boolean Artifact ending a branch is ordinary output; the join continues whatever its value", async t => {
  const procedure = converted(`${header()}flow:
  - !if
    condition: ${cond("first")}
    then: [${cond("decide")}]
    else: [${cond("fallback")}]
  - ${act("between")}
  - !if
    condition: ${cond("again")}
    then: [${act("yes")}]
    else: [${act("no")}]
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    assert.deepEqual((await execute(g, procedure, { step_1: ["true"], step_1_then_1: ["false"], step_3: ["true"] })).executed,
      ["step_1", "step_1_then_1", "step_2", "step_3", "step_3_then_1"]);
    const other = await execute(g, procedure, { step_1: ["false"], step_1_else_1: ["true"], step_3: ["false"] });
    assert.deepEqual(other.executed, ["step_1", "step_1_else_1", "step_2", "step_3", "step_3_else_1"]);
    assert.deepEqual(g.ready(other.snapshot), []);
  });
});

test("control flow: a final Action directly followed by an if feeds the condition without an extra hop", async t => {
  const procedure = converted(`${header()}flow:
  - ${act("report", ", final: true")}
  - !if
    condition: ${cond("approve")}
    then: [${act("ship")}]
    else: [${act("rework")}]
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    assert.deepEqual((await execute(g, procedure, { step_2: ["true"] })).executed, ["step_1", "step_2", "step_2_then_1"]);
    const rejected = await execute(g, procedure, { step_2: ["false"] });
    assert.deepEqual(rejected.executed, ["step_1", "step_2", "step_2_else_1"]);
    assert.deepEqual(g.ready(rejected.snapshot), []);
  });
});

test("conditions accept only JSON booleans; rejected answers keep the Step running without successors", async t => {
  const procedure = converted(`${header()}flow:\n  - !if\n    condition: ${cond("ok")}\n    then: [${act("t")}]\n`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const start = await g.start({ name: "strict", procedure });
    const step = start.steps[0];
    await g.enter(start.run.id, step.id);
    await assert.rejects(g.report(start.run.id, step.id, { text: "是" }), /JSON/);
    await assert.rejects(g.report(start.run.id, step.id, { text: '"是"' }), /boolean/);
    const after = await g.snapshot(start.run.id);
    assert.equal(after.steps.find(s => s.id === step.id)!.status, "running");
    assert.equal(after.steps.length, 1);
    const done = await g.report(start.run.id, step.id, { text: "true" });
    assert.ok(done.snapshot.steps.some(s => s.source?.actionId === "step_1_then_1"));
  });
});

async function flowAccepts(contract: CompiledArtifactContract, text: string): Promise<boolean> {
  const registry = createBuiltInArtifactValidatorRegistry();
  const context = { runId: "r", stepId: "s", artifactPath: "artifact", attemptId: "a" };
  const candidate = await prepareArtifactCandidate(contract, { kind: "inline", value: text }, context);
  return (await registry.execute(registry.resolvePlan(contract), { contract, candidate, context })).status === "passed";
}

async function graphAccepts(g: GraphRuntime, procedure: GraphProcedureMemory, text: string): Promise<boolean> {
  const start = await g.start({ name: "contract", procedure });
  await g.enter(start.run.id, start.steps[0].id);
  try {
    await g.report(start.run.id, start.steps[0].id, { text });
    return true;
  } catch (error) {
    // Only a content rejection counts as "not accepted": the payload parser raises an uncoded SyntaxError/TypeError,
    // while Run-state problems carry a public code and must fail the test instead of passing as a rejection.
    if ((error as { code?: unknown }).code !== undefined || !(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    const after = await g.snapshot(start.run.id);
    assert.equal(after.steps.find(step => step.id === start.steps[0].id)!.status, "running");
    return false;
  }
}

test("contracts: graph accepts what flow accepted, except the Human-confirmed strict JSON differences", async t => {
  const cases: [string, CompiledArtifactContract, [string, boolean, boolean][]][] = [
    ["", { name: "a", type: "string", format: { name: "plain", options: {} }, final: false },
      [["free text", true, true], ["  spaced  ", true, true]]],
    [", type: number", { name: "a", type: "number", format: { name: "plain", options: {} }, final: false },
      // [input, flow, graph]: +42, hex and leading zeros were flow leniencies; -0 is a confirmed JSON strictness.
      [["42", true, true], [" 42 ", true, true], ["-3.5", true, true], ["+42", true, false], ["0x1F", true, false], ["042", true, false], ["-0", true, false], ["abc", false, false]]],
    [", type: object, format: json", { name: "a", type: "object", format: { name: "json", options: {} }, final: false },
      [['{"a":1}', true, true], ["null", true, false], ["[1]", false, false]]],
    [", type: object, format: yaml", { name: "a", type: "object", format: { name: "yaml", options: {} }, final: false },
      [["a: 1", true, true], ["- 1", false, false]]]
  ];
  const service = await graph(t);
  await service.withGraph(async g => {
    for (const [extra, contract, inputs] of cases) {
      const procedure = converted(`${header()}flow:\n  - ${act("a", extra)}\n`);
      for (const [text, flow, graphResult] of inputs) {
        assert.equal(await flowAccepts(contract, text), flow, `flow ${contract.type}/${contract.format.name} ${JSON.stringify(text)}`);
        assert.equal(await graphAccepts(g, procedure, text), graphResult, `graph ${contract.type}/${contract.format.name} ${JSON.stringify(text)}`);
      }
    }
  });
});

test("contracts: a named Schema without root format runs from both a JSON and a YAML Action", async t => {
  const schema = "!schema\nsyntax: memsphere-20261027-stable\nnames: [report]\ntype: object\nfields: [summary]\n";
  const procedure = converted(`${header("named-schema")}flow:
  - !action { action: J, artifact: !artifact { name: j, type: object, format: json, schema: report } }
  - !action { action: Y, artifact: !artifact { name: y, type: object, format: yaml, schema: report } }
`);
  const memorySnapshot = { memories: {
    "procedures/named-schema": { memoryRef: "procedures/named-schema", payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure) } },
    "schemas/report": { memoryRef: "schemas/report", payload: { contentType: "application/yaml", content: schema } }
  } };
  const service = await graph(t);
  await service.withGraph(async g => {
    const start = await g.start({ name: "named", procedure, memorySnapshot });
    const runId = start.run.id;
    await g.enter(runId, start.steps[0].id);
    await assert.rejects(g.report(runId, start.steps[0].id, { text: "{}" }), /summary/);
    const json = await g.report(runId, start.steps[0].id, { text: '{"summary":"ok"}' });
    const yamlStep = json.snapshot.steps.find(step => step.source?.actionId === "step_2")!;
    await g.enter(runId, yamlStep.id);
    const yaml = await g.report(runId, yamlStep.id, { text: "summary: ok\n" });
    assert.equal(yaml.step.status, "done");
  });
});

test("final: an Artifact that was final in flow can be added to the Run outputs whether its successor ran or not", async t => {
  const procedure = converted(`${header()}flow:
  - !action { action: Report, artifact: !artifact { name: report, final: true } }
  - !if
    condition: ${cond("more")}
    then: [${act("extra")}]
`);
  const service = await graph(t);
  for (const more of ["true", "false"]) {
    const run = await service.withGraph(g => execute(g, procedure, { step_2: [more] }));
    const report = run.snapshot.artifacts.find(artifact => run.snapshot.steps.find(step => step.id === artifact.stepId)?.source?.actionId === "step_1")!;
    // The condition consumes the report, so it is not derived as an output until it is added back explicitly.
    assert.ok(!(await service.outputs(run.runId)).includes(report.id), `before adding, successor ran: ${more}`);
    await service.updateOutputs(run.runId, [report.id], []);
    assert.ok((await service.outputs(run.runId)).includes(report.id), `after adding, successor ran: ${more}`);
  }
});

test("structured Markdown: release-candidate's outline plan accepts a full document, rejects a missing section and supports stepwise writing", async t => {
  const root = "evals/procedure-writing-quality/cases/002-seeded-review/fixtures/memories";
  const procedure = converted(await readFile("test/fixtures/procedure-flow-corpus/release-candidate.yaml", "utf8"));
  const memorySnapshot = { memories: {
    "procedures/repair-release-candidate": { memoryRef: "procedures/repair-release-candidate", payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure) } },
    "statements/repair-evidence-rules": { memoryRef: "statements/repair-evidence-rules", payload: { contentType: "application/yaml", content: await readFile(join(root, "statements/repair-evidence-rules.yaml"), "utf8") } }
  } };
  const service = await graph(t);
  await service.withGraph(async g => {
    const reachPlan = async () => {
      const start = await g.start({ name: "release", procedure, memorySnapshot });
      const runId = start.run.id;
      await g.enter(runId, start.steps[0].id);
      let snapshot = (await g.report(runId, start.steps[0].id, { text: "工单: T-1\n影响对象: ledger\n证据引用: log-1\n" })).snapshot;
      const decision = g.ready(snapshot)[0];
      await g.enter(runId, decision.id);
      snapshot = (await g.report(runId, decision.id, { text: "false" })).snapshot;
      const plan = g.ready(snapshot)[0];
      assert.equal(plan.source?.actionId, "step_3");
      await g.enter(runId, plan.id);
      return { runId, stepId: plan.id };
    };
    const stepwise = await reachPlan();
    let state = await g.enterSchema(stepwise.runId, stepwise.stepId);
    for (const text of ["# 修复方案", "回滚并修正对账脚本", "假设上游数据完整", "重跑三天账目对账"]) {
      state = await g.schemaWrite(stepwise.runId, stepwise.stepId, "report", state.position!, text);
    }
    assert.equal(state.phase, "awaiting_finalization");
    const document = state.draft!.content!.payload.content;
    assert.equal((await g.report(stepwise.runId, stepwise.stepId, { text: document })).step.status, "done");

    const whole = await reachPlan();
    const missing = document.replace(/\n#+ 验证计划[\s\S]*$/, "\n");
    await assert.rejects(g.report(whole.runId, whole.stepId, { text: missing }), /验证计划/);
    assert.equal((await g.report(whole.runId, whole.stepId, { text: document })).step.status, "done");
  });
});

test("structured Markdown: a table is written through Schema writing, rejecting a table that misses a column", async t => {
  const procedure = converted(`${header()}flow:
  - !action
    action: Table
    artifact: !artifact
      name: table
      type: array
      format: { name: markdown, layout: table }
      schema: !schema
        type: array
        item: !schema { type: object, fields: [name, qty] }
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const start = await g.start({ name: "table", procedure });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    // A table root is written as one field: the whole GFM table at the root position.
    let state = await g.enterSchema(runId, stepId);
    const position = state.position!;
    await assert.rejects(g.schemaWrite(runId, stepId, "report", position, "| name | count |\n| --- | --- |\n| a | 1 |\n"), /qty/);
    state = await g.schemaWrite(runId, stepId, "report", position, "| name | qty |\n| --- | --- |\n| a | 1 |\n| b | 2 |\n");
    assert.equal(state.phase, "awaiting_finalization");
    assert.equal((await g.report(runId, stepId, { text: state.draft!.content!.payload.content })).step.status, "done");
  });
});

test("structured Markdown: Repeat groups and optional fields of an inline Schema can be written step by step", async t => {
  const procedure = converted(`${header()}flow:
  - !action
    action: Write
    artifact: !artifact
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        type: object
        fields:
          - summary
          - !schema { name: notes, optional: true }
          - !repeat { limit: { min: 0, max: 2 }, body: [evidence] }
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const start = await g.start({ name: "repeat", procedure });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    let state = await g.enterSchema(runId, stepId);
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "# Report");
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "Conclusion");
    state = await g.schemaWrite(runId, stepId, "skip", state.position!);
    state = await g.schemaWrite(runId, stepId, "repeat", state.position!, 2);
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "First source");
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "Second source");
    assert.equal(state.phase, "awaiting_finalization");
    assert.equal((await g.report(runId, stepId, { text: state.draft!.content!.payload.content })).step.status, "done");
  });
});

test("review gate: the specified schema-artifact-composition-review sample blocks its continuation until the Agent, the Runner and a deciding Human all approve", async t => {
  const f = await businessFixture(t, {});
  const service = (await contextModuleFixture(t)).reopen();
  // The sample omits defines (class B3); the test supplies them, as the empty_defines guidance asks.
  const sample = await readFile("test/fixtures/schema-artifact-composition-review/procedure.yaml", "utf8");
  // Fixtures may be checked out with CRLF line endings (Windows).
  const procedure = converted(sample.replace(/^name: schema-artifact-composition-review\r?$/m, "name: schema-artifact-composition-review\ndefines: [Review a complete Schema delivery]"));
  const memorySnapshot = { memories: {
    "procedures/schema-artifact-composition-review": { memoryRef: "procedures/schema-artifact-composition-review", payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure) } },
    "schemas/reviewed-delivery": { memoryRef: "schemas/reviewed-delivery", payload: { contentType: "application/yaml", content: await readFile("test/fixtures/schema-artifact-composition-review/schema.yaml", "utf8") } }
  } };
  const controlPlane = { runner: { permissions: ["artifact.read" as const, "artifact.write" as const, "artifact.submit" as const, "decision.decide" as const] }, acpProviders: {}, actors: {
    agent: { kind: "agent" as const, name: "Agent", permissions: ["artifact.read" as const, "decision.assess" as const], agent: { provider: "test", providerType: "traex" as const, command: process.execPath, args: [], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: 10000 } },
    human: { kind: "human" as const, name: "Human", permissions: ["artifact.read" as const, "decision.decide" as const] }
  } };
  let draftDocument = "";
  const started = await service.withGraph(async g => {
    const start = await g.start({ name: "review", procedure, memorySnapshot, controlPlane, reviewConfiguration: {
      reviews: { "schema-artifact-composition-review#actions[step_1]": { policy: "artifact_acceptance.unanimous" } },
      slots: {
        "schema-artifact-composition-review::agent_reviewer": { actorIds: ["agent"] },
        "schema-artifact-composition-review::human_reviewer": { actorIds: ["human"] }
      }
    } });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    let state = await g.enterSchema(runId, stepId);
    for (const text of ["# Delivery", "Converted the Procedure.", "All converter tests pass."]) state = await g.schemaWrite(runId, stepId, "report", state.position!, text);
    draftDocument = state.draft!.content!.payload.content;
    return g.report(runId, stepId, { text: draftDocument });
  });
  const runId = started.snapshot.run.id, stepId = started.step.id;
  const base = { service, runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, stepId) };
  const successors = async () => (await service.snapshot(runId)).steps.filter(step => step.source?.actionId === "step_2").length;

  const agentApproves = async (roundId: string) => {
    const input = { ...base, roundId, actorId: "agent" };
    const claimed = (await reviews.claimArtifactReviewAgentAssignment(input))!;
    const agent = { ...input, attemptId: claimed.attempt.id };
    await reviews.markArtifactReviewAgentCliReady(agent);
    let pending = await reviews.readArtifactReviewForActor(agent);
    while (currentReviewNode(pending.assignment)) {
      pending = await reviews.mutateArtifactReviewNodes({ ...agent, mutation: { operation: "report", artifact: { applicable: true }, expectedNodeId: currentReviewNode(pending.assignment)!.nodeId } });
    }
    await reviews.submitArtifactReviewAgentAssignment({ ...agent, vote: "approve" });
  };

  // Round 1: the deciding Human asks for changes; nothing downstream starts.
  const round1 = started.step.reviewRounds![0].id;
  await agentApproves(round1);
  await reviews.submitArtifactReviewRunnerVote({ ...base, roundId: round1, actorId: "agent", vote: "approve" });
  await reviews.submitArtifactReviewHumanAssignmentForRunner({ ...base, runId, roundId: round1, assignmentId: "human", vote: "request_changes", comments: [{ body: "Add the rollback plan." }], authorizationNote: "Fixture Human requests changes." });
  assert.equal((await reviews.readArtifactReviewForRunner({ ...base, roundId: round1, actorId: "agent" })).review.status, "awaiting_revision");
  assert.equal(await successors(), 0);

  // Round 2: Agent and Runner approve, the Human has not decided yet; still nothing downstream.
  const revised = await service.withGraph(g => g.report(runId, stepId, { text: draftDocument.replace("All converter tests pass.", "All converter tests pass, including the rollback plan."), revisionSummary: "Added the rollback plan" }));
  const round2 = revised.step.reviewRounds!.at(-1)!.id;
  await agentApproves(round2);
  await reviews.submitArtifactReviewRunnerVote({ ...base, roundId: round2, actorId: "agent", vote: "approve" });
  assert.equal(await successors(), 0);

  await reviews.submitArtifactReviewHumanAssignmentForRunner({ ...base, runId, roundId: round2, assignmentId: "human", vote: "approve", comments: [], authorizationNote: "Fixture Human approves." });
  assert.equal(await successors(), 1);
  assert.equal(await successors(), 1);
});

test("arrays with a typed element Schema run as JSON lists and as Markdown tables", async t => {
  const procedure = converted(`${header()}flow:
  - !action
    action: List
    artifact: !artifact
      name: rows
      type: array
      format: json
      schema: !schema
        type: array
        item: !schema { type: object, fields: [name, qty] }
  - !action
    action: Table
    artifact: !artifact
      name: table
      type: array
      format: { name: markdown, layout: table }
      schema: !schema
        type: array
        item: !schema { type: object, fields: [name, qty] }
`);
  const service = await graph(t);
  await service.withGraph(async g => {
    const start = await g.start({ name: "arrays", procedure });
    const runId = start.run.id;
    await g.enter(runId, start.steps[0].id);
    await assert.rejects(g.report(runId, start.steps[0].id, { text: '[{"name":"a"}]' }), /qty/);
    const list = await g.report(runId, start.steps[0].id, { text: '[{"name":"a","qty":"1"}]' });
    const table = list.snapshot.steps.find(step => step.source?.actionId === "step_2")!;
    await g.enter(runId, table.id);
    const done = await g.report(runId, table.id, { text: "| name | qty |\n| --- | --- |\n| a | 1 |\n" });
    assert.equal(done.step.status, "done");
  });
});

test("structured Markdown: a Repeat whose members come from a named Schema converts, freezes and is accepted", async t => {
  const procedure = converted(`${header("repeat-ref")}flow:
  - !action
    action: Report
    artifact: !artifact
      name: report
      type: object
      format: { name: markdown, layout: outline }
      schema: !schema
        type: object
        fields:
          - summary
          - !repeat { limit: { min: 1, max: 2 }, body: [!ref { target: schemas/evidence }] }
`);
  const evidence = "!schema\nsyntax: memsphere-20261027-stable\nnames: [evidence]\ntype: string\n";
  const memorySnapshot = { memories: {
    "procedures/repeat-ref": { memoryRef: "procedures/repeat-ref", payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure) } },
    "schemas/evidence": { memoryRef: "schemas/evidence", payload: { contentType: "application/yaml", content: evidence } }
  } };
  const service = await graph(t);
  await service.withGraph(async g => {
    const start = await g.start({ name: "repeat-ref", procedure, memorySnapshot });
    const runId = start.run.id, stepId = start.steps[0].id;
    await g.enter(runId, stepId);
    let state = await g.enterSchema(runId, stepId);
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "# Report");
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "Conclusion");
    state = await g.schemaWrite(runId, stepId, "repeat", state.position!, 1);
    state = await g.schemaWrite(runId, stepId, "report", state.position!, "Log line 42");
    assert.equal(state.phase, "awaiting_finalization");
    assert.equal((await g.report(runId, stepId, { text: state.draft!.content!.payload.content })).step.status, "done");
  });
});
