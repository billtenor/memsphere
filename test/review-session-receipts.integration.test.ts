import assert from "node:assert/strict";
import test from "node:test";
import * as reviews from "../src/context_control/review-repository.js";
import { reviewReceipt } from "../src/commands/review-output.js";
import { reviewNodeFixture } from "./helpers/review-nodes.js";

const facts = (result: ReturnType<typeof reviewReceipt>): any => (result.facts as () => unknown)();

// Runner receipts make a queued continuous session and an unresumable one visible with what to do next.
test("the Runner sees a queued Attempt's session holder, and a failed resume offers retry or switching to round", async t => {
  const f = await reviewNodeFixture(t, true, false, { reuseService: false });
  // The fixture has claimed the Agent's Attempt: it is running.
  const claimed = f.claimed, attempt = f.bound;
  const holder = { stepId: "other-step", roundId: "other-round" };
  await reviews.recordArtifactReviewAgentSessionWait({ ...attempt, holder });
  const read = async () => reviews.readArtifactReviewForRunner({ runsRoot: f.input.runsRoot, reviewId: f.input.reviewId });
  const runId = claimed.run.id;
  const expected = { holder: { ...holder, reviewHandle: `graph-review-${runId}__other-step` } };

  let context = await read();
  const waiting = facts(reviewReceipt("run review wait", { run: context.run, review: context.review, round: context.round }));
  assert.equal(waiting.waitingForSession?.length, 1);
  assert.equal(waiting.waitingForSession[0].actorId, "agent");
  assert.deepEqual(waiting.waitingForSession[0].holder, expected.holder);
  const shown = facts(reviewReceipt("run review show", { run: context.run, review: context.review, round: context.round }));
  assert.deepEqual(shown.assignments.find((a: { actorId: string }) => a.actorId === "agent").waitingForSession.holder, expected.holder);
  // A holder Step the receipt can see is named on read (Artifact name) with its round number; the record keeps IDs only.
  const stepId = f.input.reviewId.split("__").pop()!, roundId = f.input.roundId!;
  await reviews.recordArtifactReviewAgentSessionWait({ ...attempt, holder: { stepId, roundId } });
  context = await read();
  const named = { stepId, reviewHandle: f.input.reviewId, roundId, stepName: "Result", roundNumber: 1 };
  assert.deepEqual(facts(reviewReceipt("run review wait", { run: context.run, review: context.review, round: context.round })).waitingForSession[0].holder, named);
  assert.deepEqual(facts(reviewReceipt("run review show", { run: context.run, review: context.review, round: context.round })).assignments.find((a: { actorId: string }) => a.actorId === "agent").waitingForSession.holder, named);

  await reviews.failArtifactReviewAgentAssignment({ ...attempt, stopReason: "worker_error",
    failure: { stage: "session", code: "agent_session_resume_failed", message: "agent_session_resume_failed: session s-1 is not on this machine", category: "provider" } });
  context = await read();
  const failed = facts(reviewReceipt("run review wait", { run: context.run, review: context.review, round: context.round }));
  assert.equal(failed.waitingForSession, undefined);
  assert.equal(failed.nextAction.kind, "choose");
  const commands: string[] = failed.nextAction.choices.map((choice: { args: string[] }) => choice.args.join(" "));
  assert.ok(commands.some(command => /^run review retry --review \S+ --assignment \S+$/.test(command)), commands.join("\n"));
  assert.ok(commands.includes(`run binding continuity --run ${runId} --actor agent --mode round`), commands.join("\n"));
  // The receipt names why the retry is offered.
  assert.deepEqual(failed.failedAssignments, [{ actorId: "agent", failureCode: "agent_session_resume_failed" }]);
});
