import assert from "node:assert/strict";
import test from "node:test";
import { buildArtifactReviewerFollowUp, buildArtifactReviewerPrompt, FOLLOW_UP_COMMENT_LIST_LIMIT, type OwnEarlierRound } from "../src/acp/prompt.js";
import * as reviews from "../src/context_control/review-repository.js";
import { cliShell, formatCliLauncher } from "../src/prompts/cli-command.js";
import { reviewNodeFixture } from "./helpers/review-nodes.js";

const CLI = formatCliLauncher("reviewer", cliShell());
// Words of the system prompt's role and boundaries: follow-up messages never repeat them.
const boundaries = {
  en: ["do not edit product files", "impersonate another reviewer", "change review bindings or policy"],
  "zh-CN": ["不得修改产品文件", "冒充其他 Reviewer", "改变审查绑定与策略"]
} as const;
const identity = { en: "are no longer valid", "zh-CN": "都已失效" } as const;
// A retry keeps its assignment: it says so instead of declaring earlier identifiers invalid.
const retryIdentity = { en: "The assignment of this round has not changed", "zh-CN": "本轮的分派没有变" } as const;
const savedProgress = { en: "progress made before the interruption is saved", "zh-CN": "中断前的进度已保存" } as const;
// A new round asks the reviewer to follow up on the revisions and its own earlier issues.
const roundTask = {
  en: ["focusing on the revisions and the issues from the previous round", "raise any issue that is still unresolved again in this round, and leave out the ones that have been resolved"],
  "zh-CN": ["重点关注修订内容和上一轮的问题", "仍未解决的问题需要在本轮重新提出，已解决的不必再提"]
} as const;
const internals = /"nodeId"|requiresReport|commentIds|validationSummary|requestChanges|runnerDecision|\{\{|undefined|\[object Object\]/;

const previous = (comments: number, extra: Partial<OwnEarlierRound> = {}): OwnEarlierRound => ({
  roundId: "round-1", sequence: 1, current: { sequence: 2, version: 2 }, vote: "request_changes", summary: "Evidence is missing.",
  comments: Array.from({ length: comments }, (_, index) => ({
    commentId: `c${index}`, body: `Comment ${index} ${"x".repeat(200)}\nSecond line that is never shown`, severity: "major",
    disposition: index % 2 ? "accepted" : "rejected", ...(index === 0 ? { note: "Fixed in section 2", validationSummary: "Checked by rerun" } : {})
  })),
  requestChanges: ["Agent", "Second agent"], ...extra
});

for (const locale of ["en", "zh-CN"] as const) {
  test(`${locale}: a new round's follow-up lists own comments up to the limit, then counts and a read command`, async t => {
    const f = await reviewNodeFixture(t, true);
    const context = await reviews.readArtifactReviewForActor(f.input);
    const listed = buildArtifactReviewerFollowUp({ context, locale, kind: "round", previous: previous(FOLLOW_UP_COMMENT_LIST_LIMIT, { runnerDecision: "rejected" }) });
    assert.equal(listed.split("\n").filter(line => line.startsWith("- ") && /Comment \d/.test(line)).length, FOLLOW_UP_COMMENT_LIST_LIMIT);
    // Only the first line, cut to 120 characters.
    assert.ok(listed.split("\n").filter(line => /Comment \d/.test(line)).every(line => [...line.slice(2)].length <= 120));
    assert.doesNotMatch(listed, /Second line that is never shown/);
    assert.match(listed, /Fixed in section 2/);
    assert.match(listed, /Agent.*Second agent/);
    assert.doesNotMatch(listed, /run review show --round/);
    const counted = buildArtifactReviewerFollowUp({ context, locale, kind: "round", previous: previous(FOLLOW_UP_COMMENT_LIST_LIMIT + 1) });
    assert.doesNotMatch(counted, /Comment \d/);
    assert.match(counted, /11/);
    assert.ok(counted.includes(`${CLI} run review show --round round-1`));
    for (const text of [listed, counted]) {
      // The candidate commands come first, the previous round next, the task last, and the identity paragraph closes it.
      const order = [`${CLI} run artifact show --assignment ${context.assignment.id}`, locale === "en" ? "## Previous round" : "## 上一轮", locale === "en" ? "## What to do in this round" : "## 本轮要做的事", identity[locale]].map(part => text.indexOf(part));
      assert.ok(order.every(position => position >= 0), JSON.stringify(order));
      assert.deepEqual([...order].sort((a, b) => a - b), order);
      assert.doesNotMatch(text, internals);
      for (const boundary of boundaries[locale]) assert.equal(text.includes(boundary), false, boundary);
      for (const part of roundTask[locale]) assert.ok(text.includes(part), part);
    }
    // A new round exports the candidate to a file named after the round, never over an earlier round's export.
    for (const text of [listed, counted]) assert.match(text, new RegExp(`--out candidate-${context.round.id}\\.(md|txt)`));
    assert.doesNotMatch(listed, /--out candidate\.(md|txt)/);
    const quiet = buildArtifactReviewerFollowUp({ context, locale, kind: "round", previous: previous(0, { vote: undefined, summary: undefined, requestChanges: [] }) });
    assert.match(quiet, locale === "en" ? /no participant requested changes[\s\S]*You made no comments/ : /没有参与者要求修改[\s\S]*没有提出意见/);
  });

  test(`${locale}: a retry continues from saved progress and a new step gets the full task without the boundaries`, async t => {
    const f = await reviewNodeFixture(t, true);
    const context = await reviews.readArtifactReviewForActor(f.input);
    const retry = buildArtifactReviewerFollowUp({ context, locale, kind: "retry" });
    assert.ok(retry.indexOf(retryIdentity[locale]) > 0);
    assert.ok(retry.includes(savedProgress[locale]));
    assert.equal(retry.includes(identity[locale]), false);
    assert.doesNotMatch(retry, internals);
    const step = buildArtifactReviewerFollowUp({ context, locale, kind: "step" });
    const { firstMessage } = await buildArtifactReviewerPrompt({ context, locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced", continuous: true });
    // 5c carries the same task as a first message, after an independence note and before the identity paragraph;
    // only its export lands in a file of its own, since the session directory keeps earlier exports.
    const task = firstMessage.trim().replace(/--out candidate\.(md|txt)/, `--out candidate-${context.round.id}.$1`);
    assert.notEqual(task, firstMessage.trim());
    assert.ok(step.includes(task));
    assert.ok(step.indexOf(task) < step.indexOf(identity[locale]));
    for (const text of [retry, step]) for (const boundary of boundaries[locale]) assert.equal(text.includes(boundary), false, boundary);
    assert.throws(() => buildArtifactReviewerFollowUp({ context, locale, kind: "round" }), /previous round is required/);
  });

  test(`${locale}: a continuous session's system prompt says the directory is kept for the session`, async t => {
    const f = await reviewNodeFixture(t, true);
    const context = await reviews.readArtifactReviewForActor(f.input);
    const round = await buildArtifactReviewerPrompt({ context, locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced" });
    const continuous = await buildArtifactReviewerPrompt({ context, locale, promptVersion: "artifact-review-v3", permissionControl: "provider_enforced", continuous: true });
    const kept = locale === "en" ? "kept for the later reviews of this session" : "在本会话后续的评审中保留";
    assert.ok(continuous.systemPrompt!.includes(kept));
    assert.equal(round.systemPrompt!.includes(kept), false);
    assert.equal(continuous.firstMessage, round.firstMessage);
  });
}
