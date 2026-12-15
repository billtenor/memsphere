import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { reviewNodeFixture } from "./helpers/review-nodes.js";
import { reviewMaterialFixture, completeReview } from "./helpers/review-node-materials.js";
import * as reviews from "../src/context_control/review-repository.js";
import { GraphRuntime } from "../src/context_control/graph-runtime.js";
import { currentReviewNode, reviewCommentId } from "../src/review-nodes.js";

for (const material of ["inputA", "inputB"] as const) test(`graph: ${material} anchor retains target and content digest through editing and submission`, async t => {
  const f = await reviewMaterialFixture(t), targetId = f.result.materials[material];
  const n = currentReviewNode(f.claimed.assignment)!;
  let c = await reviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-add", artifact: { rulePath: n.asserts[0].rulePath, result: "undetermined", body: "Finding", severity: "risk", anchor: { targetRef: { kind: "artifact", id: targetId }, location: "markdown:h1:0", context: material } } } });
  const id = reviewCommentId(c.assignment.draft.comments[0]);
  const expected = { targetRef: { kind: "artifact", id: targetId }, submissionId: targetId, sourceHash: createHash("sha256").update(`# ${material}\n\nMaterial body.`).digest("hex"), target: "markdown:h1:0", location: "markdown:h1:0", context: material };
  assert.deepEqual(c.assignment.draft.comments[0].anchor, expected);
  c = await reviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-update", commentId: id, artifact: { body: "Edited" } } });
  assert.deepEqual(c.assignment.draft.comments[0].anchor, expected);
  await completeReview(f.bound);
  c = await reviews.submitArtifactReviewAgentAssignment({ ...f.bound, vote: "approve" });
  assert.deepEqual(c.assignment.submitted!.comments[0].anchor, expected);
  assert.equal(c.review.submissions.at(-1)!.contextArtifacts.find(a => a.artifactId === targetId)?.artifact.name, material);
});

test("graph: deleting an input anchored finding preserves other material targets", async t => {
  const f = await reviewMaterialFixture(t), n = currentReviewNode(f.claimed.assignment)!;
  let c;
  for (const key of ["inputA", "inputB"]) c = await reviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-add", artifact: { rulePath: n.asserts[0].rulePath, result: "undetermined", body: key, severity: "risk", anchor: { targetRef: { kind: "artifact", id: f.result.materials[key] }, location: "markdown:h1:0" } } } });
  const remaining = c!.assignment.draft.comments[1];
  c = await reviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-delete", commentId: reviewCommentId(c!.assignment.draft.comments[0]) } });
  assert.deepEqual(c.assignment.draft.comments, [remaining]);
});

for (const target of ["previous", "unrelated", "arbitrary"] as const) test(`graph: revised round rejects ${target} anchor atomically`, async t => {
  const f = await reviewMaterialFixture(t);
  await completeReview(f.bound);
  await reviews.submitArtifactReviewAgentAssignment({ ...f.bound, vote: "approve" });
  await f.service.withGraph(async g => {
    await g.submitReview(f.runId, f.stepId, f.input.roundId, "runner", "request_changes", [], "Revise candidate");
    await g.enter(f.runId, f.stepId);
  });
  const next = await f.service.withGraph(g => g.report(f.runId, f.stepId, { text: "# New Candidate", revisionSummary: "Revision" }));
  const input = { ...f.input, roundId: next.step.reviewRounds!.at(-1)!.id };
  const claimed = (await reviews.claimArtifactReviewAgentAssignment({ ...input }))!;
  const bound = { ...input, attemptId: claimed.attempt.id }; await reviews.markArtifactReviewAgentCliReady(bound);
  const before = (await reviews.readArtifactReviewForActor(input)).assignment;
  const id = target === "previous" ? f.result.artifact!.id : target === "unrelated" ? f.result.materials.unrelated : "artifact-does-not-exist";
  const n = currentReviewNode(before)!;
  await assert.rejects(reviews.mutateArtifactReviewNodes({ ...bound, mutation: { operation: "comment-add", artifact: { rulePath: n.asserts[0].rulePath, result: "undetermined", body: "Invalid", severity: "risk", anchor: { targetRef: { kind: "artifact", id }, location: "markdown:h1:0" } } } }), /outside the current materials/);
  assert.deepEqual((await reviews.readArtifactReviewForActor(input)).assignment, before);
  for (const valid of [next.artifact!.id, f.result.materials.inputA]) {
    const c = await reviews.mutateArtifactReviewNodes({ ...bound, mutation: { operation: "comment-add", artifact: { rulePath: n.asserts[0].rulePath, result: "undetermined", body: "Valid", severity: "risk", anchor: { targetRef: { kind: "artifact", id: valid }, location: "markdown:h1:0" } } } });
    assert.equal(c.assignment.draft.comments.at(-1)!.anchor!.submissionId, valid);
  }
});

for (const vote of ["request_changes", "abstain"] as const) for (const summary of [undefined, "Independent summary"]) test(`graph: ${vote} validates final comments after an intervening deletion${summary ? " with summary" : ""}`, async t => {
  const f = await reviewNodeFixture(t);
  const ready = await completeReview(f.bound, [{ body: "Only explanation", severity: "risk" }]);
  const id = reviewCommentId(ready.assignment.draft.comments[0]);
  const remove = () => reviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-delete", commentId: id } });
  const original = GraphRuntime.prototype.submitReview;
  t.mock.method(GraphRuntime.prototype, "submitReview", async function(this: GraphRuntime, ...args: Parameters<typeof original>) { await remove(); return original.apply(this, args); });
  const submit = reviews.submitArtifactReviewAgentAssignment({ ...f.bound, vote, summary });
  if (summary) { const c = await submit; assert.equal(c.assignment.status, "submitted"); assert.deepEqual(c.assignment.submitted!.comments, []); assert.equal(c.assignment.submitted!.summary, summary); }
  else { await assert.rejects(submit, /explanation|Comment or Summary/); const c = await reviews.readArtifactReviewForActor(f.input); assert.notEqual(c.assignment.status, "submitted"); assert.deepEqual(c.assignment.draft.comments, []); }
});

test(`graph: final submission preserves a concurrently edited reason`, async t => {
  const f = await reviewNodeFixture(t);
  const ready = await completeReview(f.bound, [{ body: "Initial", severity: "risk" }]);
  const id = reviewCommentId(ready.assignment.draft.comments[0]);
  const update = () => reviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-update", commentId: id, artifact: { body: "Latest reason" } } });
  const original = GraphRuntime.prototype.submitReview; t.mock.method(GraphRuntime.prototype, "submitReview", async function(this: GraphRuntime, ...args: Parameters<typeof original>) { await update(); return original.apply(this, args); });
  const c = await reviews.submitArtifactReviewAgentAssignment({ ...f.bound, vote: "request_changes" });
  assert.equal(c.assignment.submitted!.comments[0].body, "Latest reason");
});
