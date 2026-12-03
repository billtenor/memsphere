import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { reviewerEvidenceFixture, reviseEvidence } from "./helpers/reviewer-evidence.js";
import { tryReviewerResource } from "../src/acp/reviewer-resources.js";
import { agentReviewAssignmentDetailPayload, boundAgentReviewSession, mutateBoundReviewNode } from "../src/acp/review-session.js";
import { errorCode } from "../src/commands/cli-errors.js";
import { graphReviewId } from "../src/context_control/graph-review.js";
import * as reviews from "../src/context_control/review-repository.js";
import { bytesContent } from "../src/data/extensions/shared/payload.js";
import { currentReviewNode, nodeCommentInputSchema, nodeCommentUpdateSchema, nodeReportSchema, nodeUpdateSchema } from "../src/review-nodes.js";

// The restricted Reviewer's resource scope and Session binding over real
// Context Control Stores. These cases call the Session functions in-process
// with the variables a restricted launcher would carry; the launcher, command
// tree wiring and representative failures stay in reviewer-session-integration.system.
type Evidence = Awaited<ReturnType<typeof reviewerEvidenceFixture>>;

async function inSession<T>(f: Evidence, operation: () => Promise<T>, changes: Record<string, string> = {}): Promise<T> {
  const previous = { cwd: process.cwd(), env: { ...process.env } };
  for (const key of Object.keys(process.env)) if (key.startsWith("MEMSPHERE_")) delete process.env[key];
  // The command tree sets the Session Project before dispatch.
  Object.assign(process.env, f.session, { MEMSPHERE_PROJECT: "test-project" }, changes);
  process.chdir(f.attempt);
  try { return await operation(); }
  finally {
    process.chdir(previous.cwd);
    for (const key of Object.keys(process.env)) if (!(key in previous.env)) delete process.env[key];
    Object.assign(process.env, previous.env);
  }
}
function reader(f: Evidence, changes: Record<string, string> = {}) {
  const read = (operation: string, options: Parameters<typeof tryReviewerResource>[1] = {}) =>
    inSession(f, () => tryReviewerResource(operation, options), changes);
  const facts = async (operation: string, options: Parameters<typeof tryReviewerResource>[1] = {}) => {
    const result = await read(operation, options);
    assert.ok(result, `${operation} is handled by the restricted resource scope`);
    return { ...result, value: result.facts() as Record<string, any> };
  };
  return { read, facts };
}
const code = (expected: string) => (error: unknown) => { assert.equal(errorCode(error), expected); return true; };

test("restricted resource reads authorize only the Assignment's fixed graph context", { timeout: 60000 }, async t => {
  const f = await reviewerEvidenceFixture(t);
  const { read, facts } = reader(f);

  await t.test("blank resource targets are rejected before any read", async () => {
    for (const key of ["artifact", "external", "review", "round", "step", "out"])
      for (const value of ["", "  "])
        await assert.rejects(read("artifact-show", { [key]: value }), code("INVALID_ARGUMENT"));
  });

  await t.test("unrelated Artifact, External, Step, contract and confirmation targets are denied", async () => {
    for (const [operation, options] of [
      ["artifact-show", { artifact: f.u.artifact.id }],
      ["artifact-show", { step: f.u.step.id }],
      ["artifact-contract", { artifact: f.u.artifact.id }],
      ["external-show", { run: f.runId, external: f.outside.id }],
      ["step-show", { run: f.runId, step: f.u.step.id }],
      ["review-list", { artifact: f.u.artifact.id }],
      ["review-list", { artifact: f.c.artifact.id }],
      ["review-show", { review: graphReviewId(f.c.step.reviewRounds![0].id, "owner") }]
    ] as const) await assert.rejects(read(operation, options), code("REVIEW_RESOURCE_DENIED"), `${operation} ${JSON.stringify(options)}`);
  });

  await t.test("an explicit Run or Assignment must match the Session", async () => {
    await assert.rejects(read("artifact-show", { run: "other" }), code("REVIEW_IDENTITY_CONFLICT"));
    await assert.rejects(read("artifact-show", { assignment: "other" }), code("REVIEW_IDENTITY_CONFLICT"));
  });

  await t.test("the Run summary lists only the fixed Steps", async () => {
    const { value } = await facts("run-show", { run: f.runId });
    const steps = (value.steps as Array<{ id: string; artifactIds: string[] }>);
    assert.deepEqual(new Set(steps.map(s => s.id)), new Set([f.a.step.id, f.plan.step.id, f.c.step.id]));
    assert.doesNotMatch(JSON.stringify(value), /UNRELATED_SECRET|EXTERNAL_SECRET|reviewConfig|nodeStates/);
    assert.deepEqual((await facts("step-show", { run: f.runId, step: f.a.step.id })).value.steps.map((s: { id: string }) => s.id), [f.a.step.id]);
  });

  await t.test("an upstream contract carries the complete frozen global contract", async () => {
    const { value } = await facts("artifact-contract", { artifact: f.a.artifact.id });
    assert.match(JSON.stringify(value.procedure.asserts), /Global frozen rule/);
    assert.equal(value.action.instruction, "A");
    assert.equal(value.artifact.name, "Result");
  });

  await t.test("original Human confirmations are readable by Review and by Artifact", async () => {
    const owner = graphReviewId(f.a.step.reviewRounds![0].id, "owner");
    const { value } = await facts("review-show", { review: owner });
    assert.equal(value.artifactId, f.a.artifact.id);
    assert.equal(value.vote.value, "approve");
    assert.equal(value.kind, "human");
    const list = (await facts("review-list", { artifact: f.a.artifact.id })).value;
    assert.deepEqual(list.items.map((r: { id: string }) => r.id).sort(), [owner, graphReviewId(f.a.step.reviewRounds![0].id, "runner")].sort());
  });

  await t.test("the candidate payload lists fixed context without unrelated records", async () => {
    const { value } = await facts("artifact-show", { assignment: f.first.assignment.id });
    assert.equal(value.artifactId, f.c.artifact.id);
    assert.equal(value.artifact.value, "candidate");
    assert.deepEqual(new Set(value.contextArtifacts.map((a: { artifactId: string }) => a.artifactId)), new Set([f.a.artifact.id, f.plan.artifact.id]));
    assert.deepEqual(new Set(value.contextExternals.map((e: { externalId: string }) => e.externalId)), new Set([f.e.id, f.eRef.id]));
    assert.doesNotMatch(JSON.stringify(value), /UNRELATED_SECRET|EXTERNAL_SECRET/);
  });

  await t.test("External previews point to the full body and exports preserve inline and contentRef bytes", async () => {
    const preview = (await facts("external-show", { run: f.runId, external: f.e.id })).value;
    assert.equal(preview.truncated, true);
    assert.deepEqual(preview.viaArtifactIds, [f.c.artifact.id]);
    assert.ok(preview.nextAction.args.includes("--out"));
    for (const [external, out] of [[f.e.id, "full.txt"], [f.eRef.id, "full-ref.txt"]]) {
      const exported = await facts("external-show", { run: f.runId, external, out });
      assert.equal(exported.value.out, out);
      assert.deepEqual(exported.saved, { id: out, inspect: { kind: "command", launcher: "reviewer", args: ["run", "external", "show", "--external", external] } });
      assert.deepEqual(await readFile(join(f.attempt, out)), f.bytes);
    }
  });

  await t.test("an Artifact export saves its body and an Artifact inspection command", async () => {
    const exported = await facts("artifact-show", { artifact: f.c.artifact.id, out: "artifact.txt" });
    assert.deepEqual(exported.saved, { id: "artifact.txt", inspect: { kind: "command", launcher: "reviewer", args: ["run", "artifact", "show", "--artifact", f.c.artifact.id] } });
    assert.equal(await readFile(join(f.attempt, "artifact.txt"), "utf8"), "candidate");
  });

  await t.test("a changed contentRef exports nothing and a deleted source leaves candidate reads intact", async () => {
    await f.opened.store.update({}, { id: "source.txt", model: "text.json", payload: { contentType: "text/plain", content: bytesContent(Buffer.from("changed")) } });
    await assert.rejects(read("external-show", { run: f.runId, external: f.eRef.id, out: "corrupt.txt" }), code("CONTENT_CHANGED"));
    await assert.rejects(readFile(join(f.attempt, "corrupt.txt")), { code: "ENOENT" });
    await f.opened.store.delete({}, "source.txt");
    assert.equal((await facts("artifact-show", { assignment: f.first.assignment.id })).value.artifact.value, "candidate");
  });
});

test("only the latest running Attempt binds the restricted Session", { timeout: 60000 }, async t => {
  const f = await reviewerEvidenceFixture(t);
  const bind = (attempt: string) => inSession(f, () => boundAgentReviewSession(), { MEMSPHERE_REVIEW_ATTEMPT_ID: attempt });
  assert.equal((await bind(f.first.attempt.id)).attemptId, f.first.attempt.id);
  await reviews.failArtifactReviewAgentAssignment({ ...f.input, attemptId: f.first.attempt.id, failure: { stage: "process", code: "fixture", message: "controlled failure" } });
  await assert.rejects(bind(f.first.attempt.id), code("REVIEW_SESSION_INVALID"));
  await reviews.retryArtifactReviewAgentAssignment(f.input);
  const queued = (await reviews.readArtifactReviewForActor(f.input)).assignment.attempts!.at(-1)!;
  await assert.rejects(bind(queued.id), code("REVIEW_SESSION_INVALID"));
  const second = (await reviews.claimArtifactReviewAgentAssignment({ ...f.input }))!;
  assert.equal(second.attempt.id, queued.id);
  await assert.rejects(bind(f.first.attempt.id), code("REVIEW_SESSION_INVALID"));
  assert.equal((await bind(second.attempt.id)).attemptId, second.attempt.id);
});

test("current Session reads do not load a missing unrelated old-round candidate", { timeout: 60000 }, async t => {
  const f = await reviewerEvidenceFixture(t), revised = await reviseEvidence(f);
  await f.service.withGraph(g => g.records.stores.artifact.delete({}, g.records.key("artifact", f.runId, f.c.artifact.id)));
  const current = <T>(operation: () => Promise<T>) => inSession(f, operation, revised.changes);
  assert.equal((await current(() => boundAgentReviewSession())).attemptId, revised.claim.attempt.id);
  const detail = await current(() => agentReviewAssignmentDetailPayload()) as { artifactId: string };
  assert.equal(detail.artifactId, revised.next.artifact.id);
  const { facts } = reader(f, revised.changes);
  assert.equal((await facts("artifact-show", { assignment: revised.claim.assignment.id })).value.artifact.value, "revised candidate");
});

test("personal reads never load the damaged anchor of a peer draft", { timeout: 60000 }, async t => {
  const f = await reviewerEvidenceFixture(t);
  await f.service.withGraph(async g => {
    const row = await g.records.require<any>("review", f.runId, graphReviewId(f.input.roundId, "owner"));
    await g.records.update("review", f.runId, row, { ...row.value, comments: [{ commentId: "peer-anchor", body: "Peer private draft", severity: "risk", createdAt: new Date().toISOString(), anchor: { targetRef: { kind: "external", id: f.eRef.id }, location: "line 1" } }] });
  });
  await f.opened.store.delete({}, "source.txt");
  assert.equal((await inSession(f, () => boundAgentReviewSession())).attemptId, f.first.attempt.id);
  const detail = await inSession(f, () => agentReviewAssignmentDetailPayload());
  assert.doesNotMatch(JSON.stringify(detail), /Peer private draft/);
  const { value } = await reader(f).facts("artifact-show", { assignment: f.first.assignment.id });
  assert.doesNotMatch(JSON.stringify(value), /Peer private draft/);
});

test("personal node edits use the bound revised round and anchor only fixed materials", { timeout: 60000 }, async t => {
  const f = await reviewerEvidenceFixture(t), revised = await reviseEvidence(f);
  const input = { ...f.input, roundId: revised.next.step.reviewRounds!.at(-1)!.id };
  const context = await reviews.readArtifactReviewForActor(input), firstNode = currentReviewNode(context.assignment)!.nodeId;
  const all = (n: any): any[] => [n, ...n.children.flatMap(all)];
  const openNode = all(context.assignment.nodeTree!.root).find(n => n.kind === "open_review").nodeId as string;
  await f.service.withGraph(g => g.records.stores.artifact.delete({}, g.records.key("artifact", f.runId, f.c.artifact.id)));
  const mutate = (mutation: Parameters<typeof mutateBoundReviewNode>[0]) => inSession(f, () => mutateBoundReviewNode(mutation), revised.changes);
  const draft = async () => (await reviews.readArtifactReviewForActor(input)).assignment;

  await mutate({ operation: "report", artifact: nodeReportSchema.parse({ applicable: true }) });
  await mutate({ operation: "update", nodeId: firstNode, artifact: nodeUpdateSchema.parse({ applicable: true, comments: [] }) });
  await mutate({ operation: "comment-add", nodeId: openNode, artifact: nodeCommentInputSchema.parse({ body: "Fixed context", severity: "suggestion", anchor: { targetRef: { kind: "artifact", id: f.a.artifact.id }, location: "line 1" } }) });
  const comment = (await draft()).draft.comments.find(c => c.body === "Fixed context")!;
  assert.ok(comment?.commentId);
  await mutate({ operation: "comment-update", commentId: comment.commentId!, artifact: nodeCommentUpdateSchema.parse({ body: "Edited fixed context", severity: "risk" }) });
  assert.ok((await draft()).draft.comments.some(c => c.body === "Edited fixed context"));
  await mutate({ operation: "comment-delete", commentId: comment.commentId! });
  assert.ok(!(await draft()).draft.comments.some(c => c.commentId === comment.commentId));

  const before = await draft();
  await assert.rejects(mutate({ operation: "comment-add", nodeId: openNode, artifact: nodeCommentInputSchema.parse({ body: "Outside", severity: "risk", anchor: { targetRef: { kind: "external", id: f.outside.id }, location: "1" } }) }));
  const after = await draft();
  assert.deepEqual(after.nodeStates, before.nodeStates);
  assert.deepEqual(after.draft, before.draft);
});

test("comments may anchor authorized fixed External evidence but not another External", { timeout: 60000 }, async t => {
  const f = await reviewerEvidenceFixture(t);
  const tree = (await reviews.readArtifactReviewForActor(f.input)).assignment.nodeTree!;
  const all = (n: any): any[] => [n, ...n.children.flatMap(all)];
  const openNode = all(tree.root).find(n => n.kind === "open_review").nodeId as string;
  const add = (id: string) => inSession(f, () => mutateBoundReviewNode({ operation: "comment-add", nodeId: openNode,
    artifact: nodeCommentInputSchema.parse({ body: "External checked " + id, severity: "suggestion", anchor: { targetRef: { kind: "external", id }, location: "line 1" } }) }));
  await add(f.e.id);
  const before = (await reviews.readArtifactReviewForActor(f.input)).assignment;
  assert.ok(before.draft.comments.some(c => c.body === "External checked " + f.e.id));
  await assert.rejects(add(f.outside.id));
  assert.deepEqual((await reviews.readArtifactReviewForActor(f.input)).assignment.draft, before.draft);
});
