import assert from "node:assert/strict";
import test from "node:test";
import type { MemoryEntity, SchemaMemory, StatementMemory } from "../src/memory/ast.js";
import {
  MemoryNavigation,
  MemoryNodeNotFoundError,
  type MemoryIdentity
} from "../src/memory/navigation.js";

function identity(kind: MemoryIdentity["kind"], name: string): MemoryIdentity {
  return { reference: `${kind}/${name}`, kind, names: [name] };
}

test("node pages preserve declaration order and reject a cursor from another parent or Run", () => {
  const section = (name: string): StatementMemory => ({
    tag: "!statement", names: [name], defines: [], sections: ["zed", "alpha", "middle"].map((child) => ({
      tag: "!statement", names: [child], defines: []
    }))
  });
  const entity: StatementMemory = { tag: "!statement", names: ["rules"], defines: [], sections: [section("first"), section("second")] };
  const navigation = new MemoryNavigation(identity("statements", "rules"), entity);
  const scope = { project: "p", run: "run-a" };
  const first = navigation.listChildren("statement:first", { limit: 1 }, scope);
  const last = navigation.listChildren("statement:first", { cursor: first.nextCursor, limit: 2 }, scope);
  assert.deepEqual([...first.items, ...last.items].map((node) => node.name), ["zed", "alpha", "middle"]);
  assert.equal(last.parent_node_ref, "statement:first");
  assert.equal(last.memory.reference, "statements/rules");
  assert.equal(Object.hasOwn(last, "nextCursor"), false);
  assert.throws(() => navigation.listChildren("statement:second", { cursor: first.nextCursor }, scope), { code: "INVALID_CURSOR" });
  assert.throws(() => navigation.listChildren("statement:first", { cursor: first.nextCursor }, { ...scope, run: "run-b" }), { code: "INVALID_CURSOR" });
  assert.throws(() => navigation.listChildren(undefined, { cursor: first.nextCursor }, scope), { code: "INVALID_CURSOR" });
});

test("Statement navigation lists direct sections and preserves root and ancestor constraints", () => {
  const statement: StatementMemory = {
    tag: "!statement",
    names: ["Repository rules"],
    defines: ["Rules for the repository."],
    asserts: ["All sections apply."],
    sections: [{
      tag: "!statement",
      names: ["Testing"],
      defines: ["Testing rules."],
      suggests: ["Prefer focused tests."],
      sections: [{
        tag: "!statement",
        names: ["Core logic"],
        defines: [],
        asserts: ["Core changes require tests."]
      }]
    }]
  };
  const navigation = new MemoryNavigation(identity("statements", "Repository rules"), statement);

  const root = navigation.listChildren();
  assert.deepEqual(root.items, [{
    node_ref: "statement:Testing",
    type: "Statement",
    name: "Testing",
    summary: "Testing rules.",
    relation: "section",
    has_children: true
  }]);

  const children = navigation.listChildren("statement:Testing");
  assert.deepEqual(children.items.map((node) => node.node_ref), ["statement:Testing/statement:Core logic"]);

  const read = navigation.readNode("statement:Testing/statement:Core logic");
  assert.equal((read.context.root as StatementMemory).sections, undefined);
  assert.deepEqual((read.context.root as StatementMemory).asserts, ["All sections apply."]);
  assert.equal(read.context.ancestors.length, 1);
  assert.equal(read.context.ancestors[0].node_ref, "statement:Testing");
  assert.equal((read.context.ancestors[0].value as StatementMemory).sections, undefined);
  assert.deepEqual((read.fragment as StatementMemory).asserts, ["Core changes require tests."]);
});

test("Schema navigation exposes fields under Repeat while retaining Repeat and parent Schema context", () => {
  const schema: SchemaMemory = {
    tag: "!schema",
    names: ["Report"],
    defines: ["A report."],
    format: "outline",
    fields: [
      "Title",
      {
        tag: "!schema",
        names: ["Details"],
        defines: ["Report details."],
        fields: ["Amount"]
      },
      {
        tag: "!repeat",
        limit: { min: 1, max: 3 },
        body: [
          "Note",
          {
            tag: "!schema",
            names: ["Item"],
            defines: [],
            fields: ["Value"]
          }
        ]
      }
    ]
  };
  const navigation = new MemoryNavigation(identity("schemas", "Report"), schema);

  assert.deepEqual(navigation.listChildren().items.map((node) => node.node_ref), [
    "string:Title",
    "schema:Details",
    "repeat[1]/string:Note",
    "repeat[1]/schema:Item"
  ]);
  assert.deepEqual(navigation.listChildren("schema:Details").items.map((node) => node.node_ref), [
    "schema:Details/string:Amount"
  ]);

  const read = navigation.readNode("repeat[1]/schema:Item/string:Value");
  assert.equal((read.context.root as SchemaMemory).fields, undefined);
  assert.deepEqual(read.context.ancestors.map((entry) => entry.type), ["Repeat", "Schema"]);
  assert.deepEqual(read.context.ancestors[0].value, { tag: "!repeat", limit: { min: 1, max: 3 } });
  assert.equal((read.context.ancestors[1].value as SchemaMemory).fields, undefined);
  assert.equal(read.fragment, "Value");
});

test("Schema navigation exposes item and union items as recursive contracts", () => {
  const schema: SchemaMemory = {
    tag: "!schema",
    names: ["Values"],
    defines: [],
    type: "array",
    items: [
      { tag: "!schema", names: [], defines: [], type: "string" },
      { tag: "!schema", names: ["Record"], defines: [], type: "object", fields: ["ID"] }
    ]
  };
  const navigation = new MemoryNavigation(identity("schemas", "Values"), schema);

  assert.deepEqual(navigation.listChildren().items.map((node) => [node.node_ref, node.relation]), [
    ["items[1]", "items"],
    ["items[2]", "items"]
  ]);
  assert.deepEqual(navigation.listChildren("items[2]").items.map((node) => node.node_ref), [
    "items[2]/string:ID"
  ]);
  const read = navigation.readNode("items[2]/string:ID");
  assert.equal((read.context.root as SchemaMemory).items, undefined);
  assert.equal(read.context.ancestors[0]?.relation, "items");
  assert.equal(read.fragment, "ID");
});

test("Concept navigation is empty and unknown node references fail clearly", () => {
  const concept: MemoryEntity = {
    tag: "!concept",
    names: ["Memory"],
    defines: ["A memory."]
  };
  const navigation = new MemoryNavigation(identity("concepts", "Memory"), concept);
  assert.deepEqual(navigation.listChildren().items, []);
  assert.throws(
    () => navigation.readNode("statement:Missing"),
    (error: unknown) => error instanceof MemoryNodeNotFoundError
      && /memsphere memory list/.test(error.message)
  );
});
