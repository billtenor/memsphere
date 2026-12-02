import assert from "node:assert/strict";
import test from "node:test";
import { TemplateError, missing, parseTemplate, references, render, renderEntries, resolveVars } from "../src/config-template/index.js";

const fails = (fn: () => unknown, code: string, path?: string) => {
  assert.throws(fn, (error: unknown) => {
    assert.ok(error instanceof TemplateError);
    assert.equal(error.code, code);
    if (path !== undefined) assert.equal(error.path, path);
    return true;
  });
};

test("whole-value placeholders keep the variable's JSON type", () => {
  const t = parseTemplate({ n: "{{n}}", b: "{{b}}", o: "{{o}}", z: "{{z}}", s: "{{s}}" });
  assert.deepEqual(render(t, { n: 5, b: false, o: { a: [1] }, z: null, s: "x" }), { n: 5, b: false, o: { a: [1] }, z: null, s: "x" });
});

test("embedded placeholders accept only strings and numbers", () => {
  const t = parseTemplate({ prefix: "sales/{{name}}/{{n}}/" });
  assert.deepEqual(render(t, { name: "orders", n: 2 }), { prefix: "sales/orders/2/" });
  fails(() => render(t, { name: { a: 1 }, n: 1 }), "TYPE", "$.prefix");
  fails(() => render(t, { name: true, n: 1 }), "TYPE", "$.prefix");
});

test("escaped braces stay literal and are not references", () => {
  const t = parseTemplate({ v: "\\{{name}} and {{name}}" });
  assert.deepEqual(render(t, { name: "x" }), { v: "{{name}} and x" });
  assert.deepEqual(references(t), [{ name: "name", path: "$.v" }]);
});

test("syntax errors carry JSON paths", () => {
  fails(() => parseTemplate({ a: { b: ["{{bad"] } }), "SYNTAX", "$.a.b[0]");
  fails(() => parseTemplate({ a: "{{1x}}" }), "SYNTAX", "$.a");
  fails(() => parseTemplate({ "{{k}}": 1 }), "KEY_PLACEHOLDER");
});

test("undefined variables report the path", () => {
  fails(() => render(parseTemplate({ config: { bucket: "{{bucket}}" } }), {}), "UNDEFINED", "$.config.bucket");
});

test("references lists every occurrence with its path", () => {
  const t = parseTemplate({ a: "{{x}}", b: ["{{x}}-{{y}}"] });
  assert.deepEqual(references(t), [{ name: "x", path: "$.a" }, { name: "x", path: "$.b[0]" }, { name: "y", path: "$.b[0]" }]);
  assert.deepEqual(missing(t, { x: 1 }), ["y"]);
});

test("override replaces earlier values; fill only supplies unassigned names, including falsy ones", () => {
  const { vars, filled } = resolveVars([
    { vars: { a: 1, b: false, c: 0, d: null, e: "" }, mode: "override" },
    { vars: { a: 2 }, mode: "override" },
    { vars: { a: 9, b: true, c: 9, d: 9, e: 9, f: "new" }, mode: "fill" }
  ]);
  assert.deepEqual(vars, { a: 2, b: false, c: 0, d: null, e: "", f: "new" });
  assert.deepEqual(filled, ["f"]);
});

test("renderEntries reports per-entry missing variables and shares fill values", () => {
  const t = parseTemplate({ bucket: "{{bucket}}", prefix: "p/{{name}}/" });
  const results = renderEntries(t, [], {
    a: [{ vars: { name: "a", bucket: "own" }, mode: "override" }, { vars: { bucket: "shared" }, mode: "fill" }],
    b: [{ vars: { name: "b" }, mode: "override" }, { vars: { bucket: "shared" }, mode: "fill" }],
    c: [{ vars: { name: "c" }, mode: "override" }]
  });
  assert.deepEqual(results.a.value, { bucket: "own", prefix: "p/a/" });
  assert.deepEqual(results.b.value, { bucket: "shared", prefix: "p/b/" });
  assert.deepEqual(results.c, { missing: ["bucket"] });
});

test("builtins win and may not be shadowed by user variables", () => {
  const t = parseTemplate({ id: "{{storeId}}" });
  const ok = renderEntries(t, [], { "x/1": [] }, key => ({ storeId: key }));
  assert.deepEqual(ok["x/1"].value, { id: "x/1" });
  const bad = renderEntries(t, [{ vars: { storeId: "mine" }, mode: "override" }], { "x/1": [] }, key => ({ storeId: key }));
  assert.equal(bad["x/1"].error?.code, "RESERVED_VAR");
});

test("rendering returns a deep copy", () => {
  const shared = { list: [1, 2] };
  const out = render(parseTemplate({ v: "{{v}}" }), { v: shared }) as { v: { list: number[] } };
  out.v.list.push(3);
  assert.deepEqual(shared.list, [1, 2]);
});
