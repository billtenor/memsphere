import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { contextModuleFixture } from "./helpers/module-context.js";
import { readMemoryFile } from "../src/memory/store.js";
import { collectMemoryReferenceTargets } from "../src/memory/references.js";
import type { GraphProcedureMemory, MemoryEntity } from "../src/memory/ast.js";
import type { GraphRuntime } from "../src/context_control/graph-runtime.js";
import type { Review, Snapshot } from "../src/context_control/types.js";
import { graphReviewId } from "../src/context_control/graph-review.js";

// The shipped agile Procedure's formal technical/product Review contexts are
// workflow semantics of the graph module: which accepted versions a candidate
// fixes as its inputs and which earlier confirmations those inputs carry, through
// gates, loops and rewind. agile-reviewer-context.system keeps the restricted
// Reviewer CLI reads and rendering for the first technical/product acceptance.
const root = fileURLToPath(new URL("../", import.meta.url));
const source = "reserved-memory/official-memory/procedures/generic-agile-requirement-development.yaml";

// Static Memory inputs are read once; each scenario owns its records.
const shipped = (async () => {
  const file = join(root, source);
  const procedure = (await readMemoryFile("procedures", file)).entity as GraphProcedureMemory;
  const name = procedure.names[0];
  const memories: Record<string, { memoryRef: string; payload: { contentType: string; content: string } }> = {
    [`procedures/${name}`]: { memoryRef: `procedures/${name}`, payload: { contentType: "application/yaml", content: await readFile(file, "utf8") } }
  };
  const statements = new Map<string, { entity: MemoryEntity; content: string }>();
  const directory = join(root, ".memsphere/memory/statements");
  for (const filename of await readdir(directory)) {
    if (!filename.endsWith(".yaml")) continue;
    const path = join(directory, filename), memory = await readMemoryFile("statements", path);
    statements.set(`statements/${memory.entity.names[0]}`, { entity: memory.entity, content: await readFile(path, "utf8") });
  }
  const references = collectMemoryReferenceTargets(procedure);
  while (references.length) {
    const reference = references.pop()!;
    if (memories[reference]) continue;
    const statement = statements.get(reference);
    assert.ok(statement, `Referenced Statement must be available: ${reference}`);
    memories[reference] = { memoryRef: reference, payload: { contentType: "application/yaml", content: statement.content } };
    references.push(...collectMemoryReferenceTargets(statement.entity));
  }
  return { procedure, name, memories };
})();

type Produced = { stepId: string; artifactId: string; body: string; roundId?: string };
type Inputs = { requirements: Produced; plan: Produced; pr: Produced };

async function agileJourney(t: test.TestContext, g: GraphRuntime) {
  const { procedure, name, memories } = await shipped;
  const slots = Object.fromEntries(procedure.actions.flatMap(a => (a.artifact?.review ?? []).map(slot => [`${name}::${slot}`, { actorIds: ["human"] }])));
  assert.ok(Object.keys(slots).length > 0, "the shipped Procedure declares formal Review Slots");
  const started = await g.start({
    name: "Agile Review context", procedure, memorySnapshot: { memories },
    controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
      actors: { human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } }, acpProviders: {} },
    reviewConfiguration: {
      reviews: Object.fromEntries(procedure.actions.filter(a => a.artifact?.review?.length).map(a => [`${name}#actions[${a.id}]`, { policy: "artifact_acceptance.unanimous" }])),
      slots
    }
  });
  const runId = started.run.id;
  let current: Snapshot = started;
  async function produce(id: string, body: string, dependencies: Produced[] = []): Promise<Produced> {
    const ready = g.ready(current).filter(s => s.source?.actionId === id);
    assert.equal(ready.length, 1, id);
    await g.enter(runId, ready[0].id);
    const result = await g.report(runId, ready[0].id, { text: body,
      ...(dependencies.length ? { dependencies: dependencies.map(d => ({ kind: "artifact" as const, id: d.artifactId })) } : {}) });
    current = result.snapshot;
    return { stepId: ready[0].id, artifactId: result.artifact.id, body, roundId: result.step.reviewRounds?.at(-1)?.id };
  }
  async function accept(candidate: Produced) {
    assert.ok(candidate.roundId, `${candidate.body} is a formal Review candidate`);
    await g.submitReview(runId, candidate.stepId, candidate.roundId, "human", "approve", [], "Fixture Human confirms this fixed version.");
    current = await g.submitReview(runId, candidate.stepId, candidate.roundId, "runner", "approve");
  }
  async function confirmed(id: string, body: string) { const produced = await produce(id, body); await accept(produced); return produced; }
  async function setup(version: string): Promise<Inputs> {
    const requirements = await confirmed("requirements", `Requirements ${version}`);
    const plan = await confirmed("implementation_plan", `Plan ${version}`);
    await produce("implement", `Implementation ${version}`);
    return { requirements, plan, pr: await produce("pr", `PR ${version}`) };
  }
  // Routing values are isolated test inputs, not claims about repository CI.
  async function gate(version: string, route = version === "v1" ? "follow_ci" : "technical_acceptance") {
    const gated = await produce("release_gate", JSON.stringify({ route, headSha: `fixture-${version}`, masterSha: "fixture-master",
      prUrl: "https://example.invalid/pr/1", evidence: "Workflow access fixture only; no actual CI certification." }));
    return route === "follow_ci" ? produce("check_ci", "false") : gated;
  }
  /** The fixed context a Reviewer of this round may read, with the confirmations it inherits. */
  async function context(candidate: Produced, roundId = candidate.roundId!) {
    const snapshot = await g.reviewSnapshot(runId, candidate.stepId, roundId);
    const own = snapshot.artifacts.find(a => a.id === candidate.artifactId)!;
    assert.equal(Buffer.from((await g.readArtifact(runId, own.id)).bytes).toString(), candidate.body);
    return { ids: new Set(own.dependencies.filter(r => r.kind === "artifact").map(r => r.id)), snapshot };
  }
  async function assertContext(candidate: Produced, inputs: Produced[], excluded: Produced[] = [], roundId?: string) {
    const { ids, snapshot } = await context(candidate, roundId);
    for (const input of inputs) {
      assert.ok(ids.has(input.artifactId), `${candidate.body} fixes ${input.body}`);
      assert.ok(snapshot.artifacts.some(a => a.id === input.artifactId), `${candidate.body} Review reads ${input.body}`);
      assert.equal(Buffer.from((await g.readArtifact(runId, input.artifactId)).bytes).toString(), input.body);
      if (!input.roundId) continue;
      // The input keeps exactly the acceptance round that confirmed this version.
      const source = snapshot.steps.find(s => s.id === input.stepId)!;
      assert.deepEqual(source.reviewRounds!.filter(r => r.artifactId === input.artifactId).map(r => r.id), [input.roundId]);
      const human = await g.records.get<Review>("review", runId, graphReviewId(input.roundId, "human"));
      assert.equal(human?.value.status, "submitted"); assert.equal(human?.value.vote?.value, "approve");
      assert.equal(human?.value.artifactId, input.artifactId);
    }
    for (const other of excluded) {
      assert.ok(!ids.has(other.artifactId), `${candidate.body} does not fix ${other.body}`);
      assert.ok(!snapshot.artifacts.some(a => a.id === other.artifactId), `${candidate.body} Review cannot read ${other.body}`);
    }
    return snapshot;
  }
  async function acceptance(version: string, inputs: Inputs, excluded: Produced[] = []) {
    const signal = await gate(version);
    const technical = await produce("acceptance", `Technical ${version}`, [inputs.requirements, inputs.plan]);
    await assertContext(technical, [signal, inputs.requirements, inputs.plan], [inputs.pr, ...excluded]);
    await accept(technical);
    const product = await produce("delivery", `Product ${version}`, [inputs.requirements, inputs.plan]);
    await assertContext(product, [inputs.requirements, inputs.plan, technical], [inputs.pr, ...excluded]);
    await accept(product);
    return { signal, technical, product };
  }
  return { runId, produce, accept, setup, gate, acceptance, assertContext,
    rewind: async (target: Produced) => { await g.rewind(runId, target.stepId, "Replace confirmed requirements in fixture"); current = await g.snapshot(runId); } };
}

test("shipped agile first technical and product Reviews fix the CI signal, confirmed requirements, plan and technical version", async t => {
  const { service } = await contextModuleFixture(t);
  await service.withGraph(async g => {
    const f = await agileJourney(t, g);
    const inputs = await f.setup("v1");
    const first = await f.acceptance("v1", inputs);
    // The follow-CI route delivers check_ci=false as the technical Review's mandatory input.
    assert.equal(first.signal.body, "false");
  });
});

test("shipped agile direct product gate and acceptance loop keep earlier Review versions isolated", async t => {
  const { service } = await contextModuleFixture(t);
  await service.withGraph(async g => {
    const f = await agileJourney(t, g);
    const inputs = await f.setup("v1");
    const first = await f.acceptance("v1", inputs);
    const gated = await f.gate("product-only", "product_acceptance");
    const productOnly = await f.produce("delivery", "Product via gate", [inputs.requirements, inputs.plan, first.technical]);
    await f.assertContext(productOnly, [gated, inputs.requirements, inputs.plan, first.technical], [inputs.pr]);
    await f.accept(productOnly);
    const second = await f.acceptance("v2", inputs, [first.technical, first.product]);
    // The first product Review still reads its technical version, never the loop's newer one.
    await f.assertContext(first.product, [first.technical], [second.technical]);
    await f.assertContext(second.product, [second.technical], [first.technical]);
  });
});

test("shipped agile rewind gives later Reviews the replacement inputs while historical Reviews keep exact versions", async t => {
  const { service } = await contextModuleFixture(t);
  await service.withGraph(async g => {
    const f = await agileJourney(t, g);
    const inputs = await f.setup("v1");
    const first = await f.acceptance("v1", inputs);
    await f.rewind(inputs.requirements);
    const replacement = await f.setup("after-rewind");
    const third = await f.acceptance("after-rewind", replacement, [inputs.requirements, inputs.plan, first.technical]);
    const history = await f.assertContext(first.product, [inputs.requirements, inputs.plan, first.technical],
      [replacement.requirements, replacement.plan, third.technical]);
    assert.ok(!history.artifacts.some(a => a.id === third.technical.artifactId));
  });
});
