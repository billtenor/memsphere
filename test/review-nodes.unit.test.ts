import assert from "node:assert/strict";
import test from "node:test";
import { allReviewNodes, assertReviewNodes, createReviewNodes, currentReviewNode, mutateReviewNode, reviewNodeProgress, reviewNodeView, type NodeComment, type NodeMutation } from "../src/review-nodes.js";
import { resolveRuleParts } from "../src/memory/rules.js";
import { renderReviewNodeOutput } from "../src/prompts/review-nodes.js";
import { publicCommandError } from "../src/commands/cli-errors.js";
let count = 0;
function make(body: { body: string; severity: NodeComment["severity"] }): NodeComment { return { ...body, commentId: `c${++count}` }; }
async function fixture(rules = true) {
  const tree = await resolveRuleParts("asserts", rules ? ["Check a", "Check b"] : [], async () => { throw new Error("unexpected lookup"); });
  return { value: createReviewNodes([{ name: "A", source: { kind: "step", path: "actions[0]", memoryRef: "procedures/p" }, asserts: tree }], "Open review"), comments: [] as NodeComment[] };
}
function edit(f: Awaited<ReturnType<typeof fixture>>, mutation: NodeMutation) { const next = structuredClone(f); next.comments = mutateReviewNode(next.value, next.comments, mutation, make); Object.assign(f, next); }
function report(f: Awaited<ReturnType<typeof fixture>>, artifact = { applicable: true }) { edit(f, { operation: "report", artifact, expectedNodeId: currentReviewNode(f.value)!.nodeId }); }

test("empty rules still require explicit open review before final submission", async () => {
  const f = await fixture(false); assert.equal(currentReviewNode(f.value)?.kind, "open_review");
  assert.throws(() => assertReviewNodes(f.value, f.comments, true), /incomplete/);
  report(f); assertReviewNodes(f.value, f.comments, true); assert.deepEqual(reviewNodeProgress(f.value), { phase: "final_review", processed: 1, total: 1 });
});
test("rule reports and skipped rule nodes always lead to mandatory open review", async () => {
  const f = await fixture(); edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: false, comments: [{ body: "Outside role", severity: "suggestion" }] } });
  assert.equal(currentReviewNode(f.value)?.kind, "open_review");
  assert.throws(() => edit(f, { operation: "report", expectedNodeId: "3", artifact: { applicable: false } }), /must_be_completed/);
  report(f); assertReviewNodes(f.value, f.comments, true);
});
test("open findings have no rule result and allow multiple comments in the sole collection", async () => {
  const f = await fixture(false);
  for (const body of ["Missing requirement", "Wrong assumption", "Missing requirement"]) edit(f, { operation: "comment-add", artifact: { body, severity: "risk" } });
  assert.equal(f.comments.length, 3); assert.equal(f.value.nodeStates.at(-1)!.ruleResults.length, 0);
  assert.deepEqual(f.value.nodeStates.at(-1)!.commentIds, f.comments.map(c => c.commentId));
  report(f); assertReviewNodes(f.value, f.comments, true);
});
test("open review rejects statement-linked comments without storing partial state", async () => {
  const f = await fixture(false), before = structuredClone(f);
  assert.throws(() => edit(f, { operation: "comment-add", artifact: { rulePath: "asserts[0]", result: "not_satisfied", body: "Invalid", severity: "risk" } }), /no_rule/);
  assert.deepEqual(f, before);
});
test("editing a future node does not advance progress or omit its later report", async () => {
  const f = await fixture(); edit(f, { operation: "comment-add", nodeId: "3", artifact: { body: "Extra", severity: "risk" } });
  assert.equal(currentReviewNode(f.value)?.nodeId, "2"); assert.equal(reviewNodeProgress(f.value)?.processed, 0);
  report(f); assert.equal(currentReviewNode(f.value)?.nodeId, "3"); report(f); assert.equal(f.comments.length, 1);
});
test("omitted comments retain edits and identity; explicit empty comments clear outcomes", async () => {
  const f = await fixture(); edit(f, { operation: "comment-add", artifact: { rulePath: "actions[0].asserts[0]", result: "undetermined", body: "Need evidence", severity: "risk" } });
  const id = f.comments[0].commentId!; edit(f, { operation: "comment-update", commentId: id, artifact: { body: "Need execution evidence" } }); report(f);
  assert.equal(f.comments[0].commentId, id); assert.equal(f.comments[0].body, "Need execution evidence");
  edit(f, { operation: "update", nodeId: "2", artifact: { applicable: true, comments: [] } });
  assert.equal(f.comments.length, 0); assert.equal(f.value.nodeStates[1].ruleResults.length, 0); assert.equal(currentReviewNode(f.value)?.nodeId, "3");
});
test("deleting the final exception comment preserves its outcome and reported progress", async () => {
  const f = await fixture(); edit(f, { operation: "comment-add", artifact: { rulePath: "actions[0].asserts[0]", result: "not_satisfied", body: "Missing", severity: "risk" } }); report(f);
  edit(f, { operation: "comment-delete", commentId: f.comments[0].commentId! });
  assert.deepEqual(f.value.nodeStates[1].ruleResults, [{ rulePath: "actions[0].asserts[0]", result: "not_satisfied", commentIds: [] }]);
  assert.equal(reviewNodeProgress(f.value)?.processed, 1); report(f); assertReviewNodes(f.value, f.comments, true);
});
test("deleting an inapplicability reason preserves progress but final submission waits for repair", async () => {
  const f = await fixture(); edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: false, comments: [{ body: "Outside scope", severity: "suggestion" }] } }); report(f);
  edit(f, { operation: "comment-delete", commentId: f.comments[0].commentId! }); assert.equal(reviewNodeProgress(f.value)?.phase, "final_review");
  assert.throws(() => assertReviewNodes(f.value, f.comments, true), /incomplete: 2/);
  edit(f, { operation: "comment-add", nodeId: "2", artifact: { body: "Outside role", severity: "suggestion" } }); assertReviewNodes(f.value, f.comments, true);
});
test("stale report target cannot report the next node after another report advances", async () => {
  const f = await fixture(); report(f); const before = structuredClone(f);
  assert.throws(() => edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true } }), /conflict/); assert.deepEqual(f, before);
});
test("final overview has no implicit comment-add target; explicit node edits stay in final review", async () => {
  const f = await fixture(false); report(f);
  assert.throws(() => edit(f, { operation: "comment-add", artifact: { body: "Extra", severity: "risk" } }), /required/);
  edit(f, { operation: "comment-add", nodeId: "3", artifact: { body: "Extra", severity: "risk" } }); assert.equal(reviewNodeProgress(f.value)?.phase, "final_review");
});
test("different Statement sources preserve root rule paths and parent-before-child order", async () => {
  const statement = { tag: "!statement" as const, names: ["S"], defines: ["Root definition"], asserts: ["Root"], suggests: ["Advice"], sections: [{ tag: "!statement" as const, names: ["Child"], defines: ["Child definition"], asserts: ["Child"] }] };
  const lookup = async () => statement;
  const value = createReviewNodes([{ name: "Action", source: { kind: "step", path: "actions[0]" }, asserts: await resolveRuleParts("asserts", [{ tag: "!ref", target: "statements/a" }, { tag: "!ref", target: "statements/b" }], lookup), suggests: await resolveRuleParts("suggests", [{ tag: "!ref", target: "statements/a" }], lookup) }], "Open");
  const a = value.nodeTree.root.children[0].children[0]; assert.equal(a.source?.memoryRef, "statements/a"); assert.equal(a.asserts[0].rulePath, "asserts[0]"); assert.equal(a.suggests[0].rulePath, "suggests[0]"); assert.equal(a.children[0].asserts[0].rulePath, "sections[0].asserts[0]");
  assert.deepEqual(allReviewNodes(value.nodeTree).map(n => n.nodeId), ["1", "2", "3", "4", "5", "6", "7"]); assertReviewNodes(value, []);
});
for (const locale of ["zh-CN", "en"] as const) test(`open-review ${locale} prompt asks for independent additional issues without inventing findings`, async () => {
  const f = await fixture(false), text = renderReviewNodeOutput("show", reviewNodeView(f.value, f.comments), locale);
  assert.match(text, locale === "en" ? /professional experience/ : /专业经验/); assert.match(text, locale === "en" ? /Do not manufacture/ : /不要求为了完成/); assert.doesNotMatch(text, /"nodeId"|\{"/);
});


test("twenty applicable rules report only two exceptions and leave other nodes untouched", async () => {
  const rules = await resolveRuleParts("asserts", Array.from({ length: 20 }, (_, i) => `Requirement ${i}`), async () => { throw Error("unexpected lookup"); });
  const f = { value: createReviewNodes([{ name: "Scope", source: { kind: "step" as const, path: "actions[0]" }, asserts: rules }], "Open review"), comments: [] as NodeComment[] };
  edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [
    { rulePath: "actions[0].asserts[3]", result: "not_satisfied", body: "Missing requirement", severity: "suggestion" },
    { rulePath: "actions[0].asserts[19]", result: "undetermined", body: "Need evidence", severity: "risk" }
  ] } });
  assert.equal(f.value.nodeStates[1].ruleResults.length, 2); assert.equal(f.comments.length, 2);
  assert.equal(f.value.nodeStates[2].reported, false);
  const results = reviewNodeView(f.value, f.comments, { all: true });
  assert.doesNotMatch(JSON.stringify(results), /Requirement 0/);
  edit(f, { operation: "update", nodeId: "2", artifact: { applicable: true, comments: [] } });
  assert.equal(f.comments.length, 0); assert.equal(f.value.nodeStates[1].reported, true);
});

test("skipping a parent still checks children; prompts contain only current definitions and ancestry labels", async () => {
  const rules = await resolveRuleParts("asserts", ["Check"], async () => { throw Error("unexpected lookup"); });
  const f = { value: createReviewNodes([{ name: "Parent", defines: ["Parent long definition"], source: { kind: "step" as const, path: "actions[0]" }, asserts: rules, children: [{ name: "Child", defines: ["Child definition"], source: { kind: "schema" as const, path: "fields[0]", memoryRef: "schemas/s" }, asserts: rules }] }], "Open review"), comments: [] as NodeComment[] };
  edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: false, comments: [{ body: "Outside role", severity: "suggestion" }] } });
  assert.equal(currentReviewNode(f.value)?.name, "Child");
  const prompt = renderReviewNodeOutput("report", reviewNodeView(f.value, f.comments), "en");
  assert.match(prompt, /Child definition/); assert.match(prompt, /Parent/); assert.doesNotMatch(prompt, /Parent long definition/);
});

for (const first of ["asserts", "suggests"] as const) test(`Statement sections keep declaration order when the first section has only ${first}`, async () => {
  const other = first === "asserts" ? "suggests" : "asserts";
  const ref = { tag: "!ref" as const, target: "statements/s" };
  const childRef = { tag: "!ref" as const, target: "statements/child" };
  const statement = { tag: "!statement" as const, names: ["S"], defines: [], asserts: [childRef], suggests: [childRef], sections: [
    { tag: "!statement" as const, names: ["First"], defines: [], [first]: ["First rule"], sections: [
      { tag: "!statement" as const, names: ["Nested first"], defines: [], [first]: ["Nested first rule"] },
      { tag: "!statement" as const, names: ["Nested second"], defines: [], [other]: ["Nested second rule"] }
    ] },
    { tag: "!statement" as const, names: ["Second"], defines: [], [other]: ["Second rule"] }
  ] };
  const lookup = async (target: string) => target === "statements/s" ? statement : { tag: "!statement" as const, names: ["Referenced sibling"], defines: [], asserts: ["Ref rule"], suggests: ["Ref advice"] };
  const value = createReviewNodes([{ name: "Step", source: { kind: "step", path: "actions[0]" }, asserts: await resolveRuleParts("asserts", [ref, ref], lookup), suggests: await resolveRuleParts("suggests", [ref], lookup) }], "Open");
  const nodes = allReviewNodes(value.nodeTree).filter(n => n.source?.kind === "statement");
  assert.deepEqual(nodes.map(n => n.name), ["S", "Referenced sibling", "First", "Nested first", "Nested second", "Second"]);
  assert.deepEqual(nodes.slice(2).map(n => [...n.asserts, ...n.suggests][0].rulePath), [`sections[0].${first}[0]`, `sections[0].sections[0].${first}[0]`, `sections[0].sections[1].${other}[0]`, `sections[1].${other}[0]`]);
  assert.equal(nodes[1].source?.memoryRef, "statements/child");
  assert.deepEqual(nodes[1].asserts, [{ rulePath: "asserts[0]", text: "Ref rule" }]);
});

for (const stage of ["node", "overview", "all"] as const) test(`${stage} renders each comment body once while preserving separate duplicate opinions`, async () => {
  const f = await fixture(), body = "Unique long finding that must appear once per identity.";
  for (let i = 0; i < 2; i++) edit(f, { operation: "comment-add", artifact: { rulePath: "actions[0].asserts[0]", result: "undetermined", body, severity: "risk" } });
  if (stage === "overview") { report(f); report(f); }
  const view = reviewNodeView(f.value, f.comments, stage === "all" ? { all: true } : {});
  const prompt = renderReviewNodeOutput(stage === "all" ? "show-all" : "show", view, "en");
  assert.equal(prompt.split(body).length - 1, 2);
  const serialized = JSON.stringify(view);
  for (const c of f.comments) assert.ok(serialized.includes(c.commentId!));
  assert.equal(f.comments.length, 2);
});

for (const locale of ["zh-CN", "en"] as const) test(`${locale} node, tree and final review read as text with rules, recorded results and comments`, async () => {
  const f = await fixture();
  const node = renderReviewNodeOutput("show", reviewNodeView(f.value, f.comments), locale);
  assert.match(node, /`actions\[0\]\.asserts\[0\]`[：:] ?Check a/); assert.match(node, /`actions\[0\]\.asserts\[1\]`[：:] ?Check b/);
  assert.match(node, /procedures\/p/);
  edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ rulePath: "actions[0].asserts[1]", result: "not_satisfied", body: "Scope is missing", severity: "blocking" }] } });
  const list = renderReviewNodeOutput("list", reviewNodeView(f.value, f.comments, { list: true }), locale);
  // The root only groups the review, so the first level starts unindented.
  assert.doesNotMatch(list, /Review[：:]/); assert.match(list, /\n- [^\n]*A[^\n]*2/); assert.match(list, /Open review/);
  report(f);
  const summary = renderReviewNodeOutput("show", reviewNodeView(f.value, f.comments), locale);
  const comment = f.comments[0]!.commentId!;
  assert.match(summary, new RegExp(`${comment} \\[(?:阻断|blocking)\\] \`actions\\[0\\]\\.asserts\\[1\\]\` (?:不满足|not satisfied)[：:] ?Scope is missing`));
  assert.match(summary, /continue submit[^\n]*--help/);
  for (const text of [node, list, summary]) assert.doesNotMatch(text, /"nodeId"|requiresReport|hasContent|isCurrent|commentIds/);
});

test("frozen contract reads as text: nested references, sections, Artifact rules and model from details", async () => {
  const { reviewerReceiptPrompt } = await import("../src/prompts/reviewer-receipts.js");
  const { renderPrompt } = await import("../src/prompts/renderer.js");
  const artifactAsserts = await resolveRuleParts("asserts", ["Keep evidence"], async () => { throw new Error("unexpected lookup"); });
  const artifactSuggests = await resolveRuleParts("suggests", ["Prefer tables"], async () => { throw new Error("unexpected lookup"); });
  const data = {
    procedure: { name: "p", asserts: [{ reference: "statements/base", asserts: ["Base rule"], sections: [{ name: "Scope", defines: ["Only code"], suggests: ["Small diff"] }] }] },
    action: { instruction: "Write plan", asserts: ["Use real code"], suggests: ["Be brief"],
      details: [JSON.stringify({ definedBy: "json-schema/draft-07.json", definition: "{\"type\":\"object\"}" }), JSON.stringify({ artifactAsserts, artifactSuggests }), "min: 1"] },
    artifact: { name: "Plan", format: { name: "markdown", options: {} }, final: true }
  };
  const scene = reviewerReceiptPrompt("reviewer-run-artifact-contract-show-1", data)!;
  const text = renderPrompt(scene.template, "zh-CN", scene.input as never);
  for (const line of ["流程：p", "流程规则：", "- 引用 statements/base：", "  - Base rule", "  - Scope：", "    - 说明：Only code", "    - （建议）Small diff",
    "必须满足的规则：\n- Use real code", "建议遵循的规则：\n- Be brief", "补充说明：\n- min: 1", "最终产物", "产物模型：json-schema/draft-07.json\n```\n{\"type\":\"object\"}\n```",
    "产物规则：\n- Keep evidence\n- （建议）Prefer tables"]) assert.ok(text.includes(line), line + "\n" + text);
  assert.doesNotMatch(text.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, ""), /\{"|artifactAsserts|channel/);
});

test("viewing another node is labelled read-only instead of as the current node", async () => {
  const { reviewNodePromptModel } = await import("../src/prompts/review-nodes.js");
  const { renderPrompt } = await import("../src/prompts/renderer.js");
  const f = await fixture(), view = reviewNodeView(f.value, f.comments) as { node: { isCurrent: boolean } };
  for (const [current, heading] of [[true, "## 当前规则节点"], [false, "## 查看节点"]] as const) {
    const text = renderPrompt("acp.review-v3.node", "zh-CN", reviewNodePromptModel({ ...view, node: { ...view.node, isCurrent: current } }));
    assert.ok(text.includes(heading), text);
    assert.equal(text.includes(current ? "## 查看节点" : "## 当前规则节点"), false, text);
  }
});

test("only the current node is reported next; viewing another node or all results returns to it first", async () => {
  const { emitReviewNodeResult } = await import("../src/commands/review-node-output.js");
  const f = await fixture();
  report(f);
  const next = (view: unknown) => ((emitReviewNodeResult("show", view, { reviewer: true }).facts as () => { nextAction?: { args: string[] } })()).nextAction?.args;
  assert.deepEqual(next(reviewNodeView(f.value, f.comments)), ["continue", "report", "--artifact-file", "<node-result>"]);
  assert.deepEqual(next(reviewNodeView(f.value, f.comments, { nodeId: "2" })), ["continue", "show"]);
  assert.deepEqual(next(reviewNodeView(f.value, f.comments, { all: true })), ["continue", "show"]);
});

for (const locale of ["zh-CN", "en"] as const) test(`${locale} a deletion receipt mentions what it left behind only when it matters`, () => {
  const receipt = (extra: object) => renderReviewNodeOutput("comment-delete", { operation: "comment-delete", savedNodeId: "2", commentId: "comment-1", savedCommentIds: [], progress: { phase: "reviewing", processed: 0, total: 2 }, ...extra }, locale);
  const plain = receipt({});
  assert.doesNotMatch(plain, /update --node|comment add --node/);
  const kept = receipt({ keptRuleResult: { rulePath: "actions[0].asserts[1]", result: "not_satisfied" } });
  assert.match(kept, /`actions\[0\]\.asserts\[1\]`[^\n]*(?:不满足|not satisfied)[^\n]*continue update --node 2/);
  assert.doesNotMatch(kept, /comment add --node/);
  const reason = receipt({ reasonMissing: true });
  assert.match(reason, /continue comment add --node 2/);
});

for (const locale of ["zh-CN", "en"] as const) test(`${locale} show --all leaves out the grouping root and final review mentions missing content only when a node lacks it`, async () => {
  const f = await fixture();
  report(f); report(f);
  const all = renderReviewNodeOutput("show-all", reviewNodeView(f.value, f.comments, { all: true }), locale);
  assert.doesNotMatch(all, /Review[：:]/);
  const summary = renderReviewNodeOutput("show", reviewNodeView(f.value, f.comments), locale);
  assert.doesNotMatch(summary, /需补充内容|content missing/);
  const view = reviewNodeView(f.value, f.comments) as { nodes: Array<{ complete: boolean }> };
  view.nodes[0]!.complete = false;
  assert.match(renderReviewNodeOutput("show", view, locale), /需补充内容”的节点必须先补齐|"content missing" must be completed/);
});

test("en review tree counts use singular for one rule or comment and plural otherwise", async () => {
  const one = await resolveRuleParts("asserts", ["Check a"], async () => { throw new Error("unexpected lookup"); });
  const two = await resolveRuleParts("asserts", ["Check a", "Check b"], async () => { throw new Error("unexpected lookup"); });
  const f = { value: createReviewNodes([
    { name: "One", source: { kind: "step", path: "actions[0]", memoryRef: "procedures/p" }, asserts: one },
    { name: "Two", source: { kind: "step", path: "actions[1]", memoryRef: "procedures/p" }, asserts: two }
  ], "Open review"), comments: [] as NodeComment[] };
  edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ rulePath: "actions[0].asserts[0]", result: "not_satisfied", body: "Missing", severity: "risk" }] } });
  const list = renderReviewNodeOutput("list", reviewNodeView(f.value, f.comments, { list: true }), "en");
  assert.match(list, /- Node 2 One: [^\n]*, 1 rule, 1 comment\b/);
  assert.match(list, /- Node 3 Two: [^\n]*, 2 rules\b/);
});

function rejectedEdit(f: Awaited<ReturnType<typeof fixture>>, mutation: NodeMutation) {
  const before = structuredClone(f);
  try { edit(f, mutation); } catch (error) { assert.deepEqual(f, before); return publicCommandError(error); }
  assert.fail(`expected ${mutation.operation} to be rejected`);
}

test("a rule node reported applicable rejects a comment without a rule as a caller error naming the comment", async () => {
  const f = await fixture();
  assert.deepEqual(rejectedEdit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ body: "Finding", severity: "risk" }] } }),
    { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "review_rule_comment_requires_rule", path: ["comments", "0"] }] } });
});

test("adding a comment without a rule to a node already reported applicable is rejected at once", async () => {
  const f = await fixture(); report(f);
  assert.deepEqual(rejectedEdit(f, { operation: "comment-add", nodeId: "2", artifact: { body: "Finding", severity: "risk" } }),
    { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "review_rule_comment_requires_rule", path: [] }] } });
});

test("rule comment errors point at the comment field that is wrong", async () => {
  const f = await fixture();
  assert.deepEqual(rejectedEdit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ rulePath: "actions[0].asserts[0]", result: "not_satisfied", body: "Ok", severity: "risk" }, { rulePath: "actions[0].asserts[9]", result: "not_satisfied", body: "Missing", severity: "risk" }] } }),
    { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "review_rule_result_invalid", path: ["comments", "1", "rulePath"] }] } });
  assert.deepEqual(rejectedEdit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ rulePath: "actions[0].asserts[0]", body: "Missing", severity: "risk" }] } }),
    { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "review_rule_result_invalid", path: ["comments", "0", "result"] }] } });
});

test("an inapplicability reason needs no severity", async () => {
  const f = await fixture();
  edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: false, comments: [{ body: "Outside scope" }] } });
  report(f); assertReviewNodes(f.value, f.comments, true);
  assert.equal(f.comments[0].severity, undefined);
});

test("a comment without a rule on a node not yet reported waits for the report to decide what it is", async () => {
  const skipped = await fixture();
  edit(skipped, { operation: "comment-add", nodeId: "2", artifact: { body: "Outside scope" } });
  edit(skipped, { operation: "report", expectedNodeId: "2", artifact: { applicable: false } });
  assert.equal(skipped.value.nodeStates[1].reasonCommentId, skipped.comments[0].commentId);
  const applicable = await fixture();
  edit(applicable, { operation: "comment-add", nodeId: "2", artifact: { body: "Finding", severity: "risk" } });
  assert.deepEqual(rejectedEdit(applicable, { operation: "report", expectedNodeId: "2", artifact: { applicable: true } }),
    { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "review_rule_comment_requires_rule", path: [] }] } });
});

test("rule findings and open review findings still require a severity", async () => {
  const f = await fixture();
  const missing = { code: "INVALID_ARGUMENT", details: { diagnostics: [{ code: "invalid_type", path: ["comments", "0", "severity"] }] } };
  assert.deepEqual(rejectedEdit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ rulePath: "actions[0].asserts[0]", result: "not_satisfied", body: "Missing" }] } }), missing);
  report(f);
  assert.deepEqual(rejectedEdit(f, { operation: "report", expectedNodeId: "3", artifact: { applicable: true, comments: [{ body: "Open finding" }] } }), missing);
});

test("the overview without a current node keeps each comment inside its node, as --all and --node do", async () => {
  const f = await fixture();
  edit(f, { operation: "report", expectedNodeId: "2", artifact: { applicable: true, comments: [{ rulePath: "actions[0].asserts[1]", result: "not_satisfied", body: "Scope is missing", severity: "blocking" }] } });
  edit(f, { operation: "report", expectedNodeId: currentReviewNode(f.value)!.nodeId, artifact: { applicable: true, comments: [{ body: "Extra finding", severity: "risk" }] } });
  type Node = { nodeId: string; comments: NodeComment[] };
  const overview = reviewNodeView(f.value, f.comments) as { nodes: Node[]; comments?: unknown };
  const all = reviewNodeView(f.value, f.comments, { all: true }) as { nodes: Node[] };
  assert.equal(overview.comments, undefined, "no separate top-level comment list");
  for (const node of overview.nodes) {
    assert.deepEqual(node.comments, all.nodes.find(n => n.nodeId === node.nodeId)!.comments);
    assert.deepEqual(node.comments, (reviewNodeView(f.value, f.comments, { nodeId: node.nodeId }) as { node: Node }).node.comments);
  }
  assert.deepEqual(overview.nodes.flatMap(n => n.comments.map(c => c.body)), ["Scope is missing", "Extra finding"]);
});

test("the overview also lists a grouping node that holds a comment, so final review does not hide it", async () => {
  const f = await fixture();
  edit(f, { operation: "comment-add", nodeId: "1", artifact: { body: "root note" } });
  while (currentReviewNode(f.value)) edit(f, { operation: "report", expectedNodeId: currentReviewNode(f.value)!.nodeId, artifact: { applicable: true, comments: [] } });
  const overview = reviewNodeView(f.value, f.comments) as { nodes: { nodeId: string; comments: NodeComment[] }[] };
  assert.deepEqual(overview.nodes.find(n => n.nodeId === "1")?.comments.map(c => c.body), ["root note"]);
  for (const [locale, reasonLabel] of [["en", "reason not applicable"], ["zh-CN", "不适用原因"]] as const) {
    const line = renderReviewNodeOutput("show", overview, locale).split("\n").find(l => l.includes("root note"));
    assert.ok(line, `${locale} final review shows the grouping node comment`);
    assert.ok(!line.includes(reasonLabel), `${locale}: a grouping node comment is a plain comment, not an inapplicability reason`);
  }
});
