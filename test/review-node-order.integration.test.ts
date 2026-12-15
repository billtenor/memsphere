import assert from "node:assert/strict";
import test from "node:test";
import { reviewNodeFixture } from "./helpers/review-nodes.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { openContextControl } from "../src/project/context-control.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import { serializeMemoryYaml } from "../src/memory/serializer.js";
import type { GraphProcedureMemory, StatementMemory } from "../src/memory/ast.js";
import { allReviewNodes } from "../src/review-nodes.js";

for (const first of ["asserts", "suggests"] as const) test(`graph: automatic frozen tree respects mixed Statement section declaration order (${first} first)`, async t => {
  const f = await reviewNodeFixture(t), other = first === "asserts" ? "suggests" : "asserts";
  const statement: StatementMemory = { tag: "!statement", names: ["s"], defines: ["Statement scope"], sections: [
    { tag: "!statement", names: ["first"], defines: [], [first]: ["First rule"], sections: [
      { tag: "!statement", names: ["nested-first"], defines: [], [first]: ["Nested first rule"] },
      { tag: "!statement", names: ["nested-second"], defines: [], [other]: ["Nested second rule"] }
    ] },
    { tag: "!statement", names: ["second"], defines: [], [other]: ["Second rule"] }
  ] };
  const service = (await openContextControl(f.root))!;
  const ref = { tag: "!ref" as const, target: "statements/s" };
  const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["order"], defines: ["Declaration order"], actions: [{ tag: "!action", id: "a", description: "Produce", asserts: [ref], suggests: [ref], dependencies: [{ tag: "!dependency", from: "START" }], artifact: { name: "Candidate", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" }, review: ["reviewer"] } }] };
  const result = await service.withGraph(async g => {
    const start = await g.start({ name: "Order", procedure, memorySnapshot: { memories: { "procedures/order": { memoryRef: "procedures/order", payload: { contentType: "application/yaml", content: serializeMemoryYaml(procedure) } }, "statements/s": { memoryRef: "statements/s", payload: { contentType: "application/yaml", content: withCurrentMemorySyntax(serializeMemoryYaml(statement)) } } } }, controlPlane: f.controlPlane, reviewConfiguration: { reviews: { "order#actions[a]": { policy: "artifact_acceptance.unanimous" } }, slots: { "order::reviewer": { actorIds: ["agent", "human"] } } } });
    await g.enter(start.run.id, start.steps[0].id); return g.report(start.run.id, start.steps[0].id, { text: "Candidate" });
  });
  const tree = result.snapshot.reviews.find(r => r.reviewer.actorId === "agent")!.nodeTree!;
  const nodes = allReviewNodes(tree).filter(n => n.source?.kind === "statement");
  assert.deepEqual(nodes.map(n => n.name), ["s", "first", "nested-first", "nested-second", "second"]);
  assert.deepEqual(nodes.slice(1).map(n => n.source!.path), ["sections[0]", "sections[0].sections[0]", "sections[0].sections[1]", "sections[1]"]);
  assert.deepEqual(nodes.slice(1).map(n => [...n.asserts, ...n.suggests][0].rulePath), [`sections[0].${first}[0]`, `sections[0].sections[0].${first}[0]`, `sections[0].sections[1].${other}[0]`, `sections[1].${other}[0]`]);
});
