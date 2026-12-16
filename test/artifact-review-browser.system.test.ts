import { browserScope } from "./helpers/browser.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { after } from "node:test";
import { createViewServer } from "../src/commands/view.js";
import type { MemsphereConfig } from "../src/config.js";
import { parseControlPlaneConfig } from "../src/control-plane/index.js";
import type { RunState } from "../src/run/state.js";
import type { ControlPlaneConfig } from "../src/control-plane/index.js";
import type { RunReviewConfiguration } from "../src/control-plane/index.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import { openContextControl } from "../src/project/context-control.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { artifactReviewAssignmentId } from "../src/artifact-review.js";
import { runArtifactReviewAgentWorker } from "../src/acp/review-worker.js";
import type { AgentReviewProvider } from "../src/acp/provider.js";
import { agentActivityPath, readAgentActivitySnapshot } from "../src/acp/activity.js";
import { reviewConfiguration } from "./helpers/review.js";
import { runGit } from "../src/git.js";
import { reviewMaterialFixture, completeReview } from "./helpers/review-node-materials.js";
import * as graphReviews from "../src/context_control/review-repository.js";
import { currentReviewNode } from "../src/review-nodes.js";

const browserTestDirectory = dirname(fileURLToPath(import.meta.url));
const browserFakeReviewer = join(browserTestDirectory, "fixtures", "fake-acp-reviewer.mjs");
const browserFakeCli = join(browserTestDirectory, "fixtures", "fake-review-cli.mjs");

const { readRun, updateArtifactReviewDraft, submitArtifactReviewAssignment, submitArtifactReviewRunnerVote } = graphReviews;
const suiteAbort = new AbortController();
after(() => suiteAbort.abort());
/** An initialized Project for one graph Run; its folders are removed after the suite. */
function graphProject() {
  return initializedContextFixture({ signal: suiteAbort.signal, after: cleanup => { after(cleanup); } });
}
type GraphActionInput = { id: string; description: string; artifact: string; review?: string[]; from?: string | string[] };
/** A graph Procedure of Markdown Actions; each Action depends on the previous one unless it names its sources. */
function graphProcedure(name: string, actions: GraphActionInput[]): GraphProcedureMemory {
  return { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: [name], defines: [`${name} fixture`], goals: [],
    actions: actions.map((action, index) => ({ tag: "!action", id: action.id, description: action.description,
      dependencies: [{ tag: "!dependency", from: action.from ?? (index ? actions[index - 1].id : "START") }],
      artifact: { name: action.artifact, model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" },
        ...(action.review ? { review: action.review } : {}) } })) };
}
async function startRun(input: { root: string; name: string; procedure: GraphProcedureMemory; controlPlane: ControlPlaneConfig; reviewConfiguration: RunReviewConfiguration }) {
  const service = (await openContextControl(input.root))!;
  const start = await service.withGraph(g => g.start({ name: input.name, procedure: input.procedure, controlPlane: input.controlPlane, reviewConfiguration: input.reviewConfiguration }));
  return { id: start.run.id };
}
/** Report the next open Step, or the open Step of `actionId`: Steps that are ready in parallel have no defined order,
 * so a fixture with parallel Actions must name the one it reports. A pending Step is entered first; a Step sent back
 * for revision is re-entered. */
async function reportRun(input: { runsRoot: string; runId: string; artifact: { kind: "inline"; value: string }; revisionSummary?: string; actionId?: string }): Promise<RunState> {
  const service = (await openContextControl(dirname(input.runsRoot)))!;
  await service.withGraph(async g => {
    const step = (await g.snapshot(input.runId)).steps.find(candidate => candidate.status !== "done" && (!input.actionId || candidate.source?.actionId === input.actionId));
    assert(step, "graph Run has no open Step");
    if (step.status !== "running") await g.enter(input.runId, step.id);
    await g.report(input.runId, step.id, { text: input.artifact.value, ...(input.revisionSummary ? { revisionSummary: input.revisionSummary } : {}) });
  });
  return readRun(input.runsRoot, input.runId);
}
/** The Review still open in the Run, else the latest one. */
function currentArtifactReview(run: RunState) {
  const reviews = run.artifactReviews ?? [];
  return reviews.filter(review => review.status !== "passed" && review.status !== "cancelled").at(-1) ?? reviews.at(-1);
}

// Both input materials share the candidate's Markdown location; one Review holds
// a comment on each so locating must pick the anchored input, not the first input
// or the candidate.
test("graph Review locates inputA and inputB rather than the candidate at the same Markdown location", async t => {
  const inputs = ["inputA", "inputB"] as const;
  const f = await reviewMaterialFixture(t), n = currentReviewNode(f.claimed.assignment)!;
  for (const input of inputs) await graphReviews.mutateArtifactReviewNodes({ ...f.bound, mutation: { operation: "comment-add", artifact: { rulePath: n.asserts[0].rulePath, result: "undetermined", body: `Locate ${input}`, severity: "risk", anchor: { targetRef: { kind: "artifact", id: f.result.materials[input] }, location: "markdown:h1:0" } } } });
  await completeReview(f.bound); await graphReviews.submitArtifactReviewAgentAssignment({ ...f.bound, vote: "approve" });
  const config: MemsphereConfig = { configPath: join(f.root, "config.json"), scopeRoot: f.root, memoryRoot: join(f.root, "memory"), reviewsRoot: join(f.root, "reviews"), runsRoot: f.input.runsRoot, archiveRoot: join(f.root, "archives"), view: { host: "127.0.0.1", port: 0 }, controlPlane: f.controlPlane };
  await withReviewBrowser(config, { width: 1440, height: 900 }, async (page, origin) => {
    for (const input of inputs) {
      await page.goto(`${origin}/tasks/${f.runId}/artifact-reviews/${f.input.reviewId}`);
      const modal = page.locator("#artifact-review-modal"); await modal.waitFor();
      await modal.getByRole("button", { name: "评审详情", exact: true }).first().click();
      const comment = modal.locator(".comment-card").filter({ hasText: `Locate ${input}` }); await comment.waitFor();
      const opinion = await page.request.get(`${origin}/api/runs/${f.runId}/artifact-reviews/${f.input.reviewId}/rounds/${f.input.roundId}?view=compact&opinion_actor=agent`);
      assert.equal(opinion.status(), 200);
      const dto = await opinion.json();
      const comments = dto.rounds.find((r: any) => r.id === f.input.roundId).assignments.find((a: any) => a.actorId === "agent").submitted.comments;
      const anchor = comments.find((c: any) => String(c.body).includes(`Locate ${input}`)).anchor;
      assert.equal(anchor.targetRef.id, f.result.materials[input]); assert.equal(anchor.submissionId, f.result.materials[input]);
      await comment.getByRole("button", { name: "定位", exact: true }).click();
      const located = modal.locator('[data-anchor="markdown:h1:0"].artifact-review-target-located'); await located.waitFor();
      assert.match(await located.innerText(), new RegExp(input)); assert.doesNotMatch(await located.innerText(), /Candidate/);
      assert.doesNotMatch(await located.innerText(), new RegExp(inputs.find(other => other !== input)!));
      assert.equal(await located.locator(".inline-plus").count(), 0);
      assert.match(new URL(page.url()).searchParams.get("material")!, /^context:/);
    }
  });
});

test("Human Artifact Review keeps each participant's draft private", async () => {
  const fixture = await createTwoActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const reviewModal = page.locator(".view-overlay-layer #artifact-review-modal");
      await reviewModal.waitFor();
      assert.equal(await page.locator("#memsphere-view-root > .run-loading").count(), 0);
      const modalColors = await reviewModal.evaluate(element => ({
        background: getComputedStyle(element).backgroundColor,
        backdrop: getComputedStyle(element.closest(".view-overlay-layer")!).backgroundColor,
        reviewPane: getComputedStyle(element.querySelector("#artifact-review-review-pane")!).backgroundColor,
      }));
      assert.notEqual(modalColors.background, "rgba(0, 0, 0, 0)");
      assert.notEqual(modalColors.backdrop, "rgba(0, 0, 0, 0)");
      assert.notEqual(modalColors.reviewPane, "rgba(0, 0, 0, 0)");
      for (const heading of ["评审材料", "评审范围", "我的评审", "评审结果"]) {
        await reviewModal.getByRole("heading", { name: heading, exact: true }).waitFor();
      }
      assert.equal(await reviewModal.locator(".artifact-review-material-name").count(), 1);
      assert.equal(await reviewModal.locator(".artifact-review-material-meta .run-pill").count(), 0);
      assert((await reviewModal.locator(".artifact-review-participant").count()) >= 2);
      const identity = page.getByRole("combobox", { name: "评审身份" });
      await selectIdentity(page, identity, "alice");
      assert.equal(await reviewModal.getByPlaceholder("补充整体评审意见").count(), 0);
      const composer = await openReviewComposer(reviewModal);
      await composer.fill("Alice private draft");
      await reviewModal.getByText("意见类型", { exact: true }).waitFor();
      const commentType = reviewModal.getByRole("combobox", { name: "意见类型" });
      assert.equal(await commentType.inputValue(), "blocking");
      await commentType.selectOption("blocking");
      await clickAndWaitForDraftSave(
        page,
        reviewModal.getByRole("button", { name: "添加意见", exact: true })
      );
      const savedComment = reviewModal.locator(".comment-card").filter({ hasText: "Alice private draft" });
      await savedComment.getByText("已保存意见 · 阻塞", { exact: true }).waitFor();
      assert.equal(await composer.count(), 0);
      assert.equal(await savedComment.locator("xpath=parent::*[contains(@class, 'artifact-review-compose-group')]").count(), 1);
      assert.equal(await reviewModal.locator(".artifact-review-compose-head button").getAttribute("aria-expanded"), "false");
      const persistedDraft = currentArtifactReview(await readRun(fixture.runsRoot, fixture.runId));
      assert.equal(persistedDraft?.rounds[0]?.assignments.find(assignment => assignment.actorId === "alice")?.draft.comments[0]?.severity, "blocking");
      const commentStyles = await savedComment.evaluate(card => {
        const input = document.querySelector("#artifact-review-my-content textarea");
        return {
          cardBackground: getComputedStyle(card).backgroundColor,
          inputBackground: input ? getComputedStyle(input).backgroundColor : "",
          accentBorder: getComputedStyle(card).borderLeftWidth
        };
      });
      assert.notEqual(commentStyles.cardBackground, commentStyles.inputBackground);
      assert.equal(commentStyles.accentBorder, "3px");
      const approve = reviewModal.getByRole("radio", { name: "通过", exact: true });
      let voteDraftRequests = 0;
      const countVoteDrafts = (request: import("playwright").Request) => {
        if (request.url().endsWith("/draft") && request.method() === "PATCH") voteDraftRequests += 1;
      };
      page.on("request", countVoteDrafts);
      await clickVote(approve);
      await waitForAnimationFrames(page, 2);
      page.off("request", countVoteDrafts);
      assert.equal(voteDraftRequests, 0);
      assert.equal(await approve.getAttribute("aria-checked"), "true");
      const voteStyles = await reviewModal.locator(".artifact-review-vote").evaluate(group => {
        const buttons = [...group.querySelectorAll("button")];
        return {
          activeBackground: getComputedStyle(buttons[0]).backgroundColor,
          inactiveBackground: getComputedStyle(buttons[1]).backgroundColor,
          borderStyle: getComputedStyle(group).borderStyle
        };
      });
      assert.notEqual(voteStyles.activeBackground, voteStyles.inactiveBackground);
      assert.equal(voteStyles.borderStyle, "solid");
      const submit = reviewModal.getByRole("button", { name: "提交评审", exact: true });
      await submit.hover();
      const submitHover = await submit.evaluate(button => ({
        background: getComputedStyle(button).backgroundColor,
        color: getComputedStyle(button).color
      }));
      assert.equal(submitHover.background, "rgb(25, 92, 86)");
      assert.equal(submitHover.color, "rgb(255, 255, 255)");

      await selectIdentity(page, identity, "bob");
      assert.equal(await reviewModal.getByText("Alice private draft", { exact: true }).count(), 0);
      await selectIdentity(page, identity, "alice");
      await reviewModal.getByText("Alice private draft", { exact: true }).waitFor();
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Human Artifact Review saves its local vote against the latest submit revision", async () => {
  const fixture = await createTwoActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await selectIdentity(page, page.getByRole("combobox", { name: "评审身份" }), "alice");
      await clickVote(modal.getByRole("radio", { name: "通过", exact: true }));

      const current = currentArtifactReview(await readRun(fixture.runsRoot, fixture.runId));
      assert(current);
      const round = current.rounds.find((candidate) => candidate.id === current.currentRoundId);
      assert(round);
      const bobDraft = await updateArtifactReviewDraft({
        runsRoot: fixture.runsRoot,
        reviewId: current.id,
        roundId: round.id,
        actorId: "bob",
        expectedRevision: round.revision,
        draft: { vote: "approve", comments: [] }
      });
      await submitArtifactReviewAssignment({
        runsRoot: fixture.runsRoot,
        reviewId: current.id,
        roundId: round.id,
        actorId: "bob",
        expectedRevision: bobDraft.round.revision
      });

      const statuses: number[] = [];
      page.on("response", response => {
        if (response.url().endsWith("/submit") && response.request().method() === "POST") {
          statuses.push(response.status());
        }
      });
      await modal.getByRole("button", { name: "提交评审", exact: true }).click();
      const dialog = page.locator("dialog.mem-view-confirm");
      await dialog.getByRole("button", { name: "提交评审", exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      assert.deepEqual(statuses, [200]);
      const completed = currentArtifactReview(await readRun(fixture.runsRoot, fixture.runId));
      assert.equal(completed?.rounds[0]?.assignments.find(assignment => assignment.actorId === "alice")?.status, "submitted");
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("submitted Human Artifact Review renders an immutable result", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await clickVote(modal.getByRole("radio", { name: "通过", exact: true }));
      await submitThroughConfirmation(page);

      const mine = modal.locator("#artifact-review-my-panel");
      await mine.getByText("投票摘要 · 通过", { exact: true }).waitFor();
      assert.equal(await mine.getByRole("radiogroup").count(), 0);
      assert.equal(await mine.getByRole("textbox").count(), 0);
      assert.equal(await mine.getByRole("button", { name: "提交评审", exact: true }).count(), 0);
      assert.equal(await mine.getByRole("combobox", { name: "评审身份" }).count(), 0);
      assert.equal(await mine.locator(".artifact-review-message.warn").count(), 0);
      assert.equal(await mine.locator(".artifact-review-opinion").count(), 0);
      assert.equal(await modal.locator("#artifact-review-progress-panel .artifact-review-participant").first().locator(".artifact-review-opinion").count(), 0);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Human Artifact Review completes once after a revised second round", async () => {
  const fixture = await createTwoActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      let reviewModal = page.locator(".view-overlay-layer #artifact-review-modal");
      await reviewModal.waitFor();
      let identity = page.getByRole("combobox", { name: "评审身份" });

      await selectIdentity(page, identity, "alice");
      await (await openReviewComposer(reviewModal)).fill("Please revise the candidate.");
      await clickAndWaitForDraftSave(
        page,
        reviewModal.getByRole("button", { name: "添加意见", exact: true })
      );
      await clickVote(reviewModal.getByRole("radio", { name: "要求修改", exact: true }));
      await submitThroughConfirmation(page);

      await selectIdentity(page, identity, "bob");
      await clickVote(reviewModal.getByRole("radio", { name: "通过", exact: true }));
      await submitThroughConfirmation(page);
      const rejected = await readRun(fixture.runsRoot, fixture.runId);
      assert.equal(currentArtifactReview(rejected)?.status, "awaiting_revision");

      const revised = await reportRun({
        runsRoot: fixture.runsRoot,
        runId: fixture.runId,
        artifact: { kind: "inline", value: "# Revised candidate\n\nThe requested change is complete.\n" },
        revisionSummary: "Addressed the requested change."
      });
      const secondReview = currentArtifactReview(revised);
      assert(secondReview);
      assert.equal(secondReview.rounds.length, 2);

      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${secondReview.id}?round=${secondReview.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      reviewModal = page.locator(".view-overlay-layer #artifact-review-modal");
      await reviewModal.waitFor();
      identity = page.getByRole("combobox", { name: "评审身份" });
      await selectIdentity(page, identity, "alice");
      await clickVote(reviewModal.getByRole("radio", { name: "通过", exact: true }));
      await submitThroughConfirmation(page);
      await selectIdentity(page, identity, "bob");
      await clickVote(reviewModal.getByRole("radio", { name: "通过", exact: true }));
      await submitThroughConfirmation(page);

      await submitArtifactReviewRunnerVote({
        runsRoot: fixture.runsRoot,
        reviewId: secondReview.id,
        roundId: secondReview.currentRoundId,
        vote: "approve"
      });
      await page.reload({ waitUntil: "domcontentloaded" });
      await page.locator("#artifact-review-modal").waitFor();
      await page.getByRole("button", { name: "关闭", exact: true }).click();
      await page.locator("#artifact-review-modal").waitFor({ state: "detached" });
      // The graph Step is accepted once, by the second round.
      const completed = currentArtifactReview(await readRun(fixture.runsRoot, fixture.runId));
      assert.equal(completed?.status, "passed");
      assert.equal(completed?.rounds.length, 2);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("failed Artifact Review draft saves retain input and retry exactly once", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await selectIdentity(page, page.getByRole("combobox", { name: "评审身份" }), "alice");

      const pendingDetails = modal.getByRole("button", { name: "评审详情", exact: true }).first();
      assert.equal(await pendingDetails.isVisible(), true);
      assert.equal(await pendingDetails.isDisabled(), true);
      assert.equal(await modal.locator(".artifact-review-result-details").count(), 0);
      const inlineToggle = modal.locator(".inline-plus").first();
      await inlineToggle.click();
      await modal.getByRole("button", { name: "取消", exact: true }).waitFor();
      const editorSurface = await modal.locator(".inline-comment-editor").first().evaluate(editor => ({
        background: getComputedStyle(editor).backgroundColor,
        border: getComputedStyle(editor).borderStyle
      }));
      assert.notEqual(editorSurface.background, "rgba(0, 0, 0, 0)");
      assert.equal(editorSurface.border, "solid");
      await inlineToggle.click();
      assert.equal(await modal.locator(".inline-comment-editor").count(), 0);
      assert.equal(await inlineToggle.getAttribute("aria-expanded"), "false");
      await inlineToggle.click();
      let inlineEditor = modal.locator(".inline-comment-editor").first();
      let inlineInput = inlineEditor.getByPlaceholder("这里应该如何修改？");
      let inlineSave = inlineEditor.getByRole("button", { name: "添加意见", exact: true });
      await inlineInput.fill("Inline text survives a failed save");
      await failNextDraftSave(page, "inline draft outage", () => inlineSave.click());
      inlineEditor = modal.locator(".inline-comment-editor").first();
      await inlineEditor.getByRole("alert").getByText("inline draft outage", { exact: true }).waitFor();
      inlineInput = inlineEditor.getByPlaceholder("这里应该如何修改？");
      inlineSave = inlineEditor.getByRole("button", { name: "添加意见", exact: true });
      assert.equal(await inlineInput.inputValue(), "Inline text survives a failed save");
      assert.equal(await inlineSave.isEnabled(), true);
      await clickAndWaitForDraftSave(page, inlineSave);

      const composer = await openReviewComposer(modal);
      const composerSave = modal.locator("#artifact-review-my-content")
        .getByRole("button", { name: "添加意见", exact: true });
      await composer.fill("Overall text survives a failed save");
      await failNextDraftSave(page, "composer draft outage", () => composerSave.click());
      await modal.locator("#artifact-review-my-content").getByRole("alert").getByText("composer draft outage", { exact: true }).waitFor();
      assert.equal(await composer.inputValue(), "Overall text survives a failed save");
      assert.equal(await composerSave.isEnabled(), true);
      await clickAndWaitForDraftSave(page, composerSave);

      const persisted = currentArtifactReview(await readRun(fixture.runsRoot, fixture.runId));
      const comments = persisted?.rounds[0]?.assignments.find(
        (assignment) => assignment.actorId === "alice"
      )?.draft.comments ?? [];
      assert.equal(comments.filter((comment) => comment.body === "Inline text survives a failed save").length, 1);
      assert.equal(comments.filter((comment) => comment.body === "Overall text survives a failed save").length, 1);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review submit absorbs repeated draft revision conflicts", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await selectIdentity(page, page.getByRole("combobox", { name: "评审身份" }), "alice");
      let conflicts = 0;
      await page.route("**/draft", async route => {
        if (route.request().method() === "PATCH" && conflicts < 2) {
          conflicts += 1;
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ error: "Artifact Review Round revision conflict", actualRevision: 99 })
          });
          return;
        }
        await route.continue();
      });
      try {
        await clickVote(modal.getByRole("radio", { name: "通过", exact: true }));
        await modal.getByRole("button", { name: "提交评审", exact: true }).click();
        const dialog = page.locator("dialog.mem-view-confirm");
        const saved = page.waitForResponse(response =>
          response.url().endsWith("/draft")
          && response.request().method() === "PATCH"
          && response.status() === 200
        );
        const submitted = page.waitForResponse(response =>
          response.url().endsWith("/submit") && response.request().method() === "POST"
        );
        await dialog.getByRole("button", { name: "提交评审", exact: true }).click();
        await saved;
        const submitResponse = await submitted;
        assert.equal(submitResponse.status(), 200, await submitResponse.text());
        await dialog.waitFor({ state: "detached" });
        assert.equal(conflicts, 2);
        assert.equal(await modal.locator(".artifact-review-message.warn").count(), 0);
        assert.equal(await modal.getByText(/revision conflict/).count(), 0);
      } finally {
        await page.unroute("**/draft");
      }
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review persists and restores the panel split", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      const reviewUrl = `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`;
      await page.goto(reviewUrl, { waitUntil: "domcontentloaded" });
      const resizer = page.getByRole("separator", { name: "调整产物与评审区域宽度" });
      await resizer.waitFor();
      const initial = Number(await resizer.getAttribute("aria-valuenow"));
      await resizer.press("ArrowRight");
      await page.waitForFunction((previous) => {
        const element = document.querySelector('[role="separator"][aria-label="调整产物与评审区域宽度"]');
        return Number(element?.getAttribute("aria-valuenow")) > previous
          && Number(localStorage.getItem("memsphere.artifactReviewSplit.v1")) > previous;
      }, initial);
      const persisted = Number(await resizer.getAttribute("aria-valuenow"));

      await page.reload({ waitUntil: "domcontentloaded" });
      const restored = page.getByRole("separator", { name: "调整产物与评审区域宽度" });
      await restored.waitFor();
      assert.equal(Number(await restored.getAttribute("aria-valuenow")), persisted);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review makes historical rounds read-only", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    const revised = await createRevisedSingleActorReview(fixture);
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${revised.id}?round=${revised.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await selectIdentity(page, page.getByRole("combobox", { name: "评审身份" }), "alice");
      const roundSelector = page.getByRole("combobox", { name: "轮次", exact: true });
      await roundSelector.selectOption(fixture.review.currentRoundId);

      await modal.getByText("历史轮次仅供查看，不能投票、添加意见或重新提交。", { exact: true }).waitFor();
      assert.match(await modal.locator(".artifact-review-progress-summary").innerText(), /评审已完成/);
      assert.doesNotMatch(await modal.locator(".artifact-review-progress-summary").innerText(), /仍在等待评审/);
      assert.equal(await modal.getByRole("radio").count(), 0);
      assert.equal(await modal.getByRole("button", { name: "添加意见", exact: true }).count(), 0);
      assert.equal(await modal.getByRole("button", { name: "提交评审", exact: true }).isVisible(), false);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review keeps a selected historical round without background polling", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    const revised = await createRevisedSingleActorReview(fixture);
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${revised.id}?round=${revised.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await selectIdentity(page, page.getByRole("combobox", { name: "评审身份" }), "alice");
      const roundSelector = page.getByRole("combobox", { name: "轮次", exact: true });
      await roundSelector.selectOption(fixture.review.currentRoundId);
      await modal.getByText("历史轮次 · 只读", { exact: true }).waitFor();

      await roundSelector.waitFor();
      let backgroundRoundRequests = 0;
      const countRoundRequests = (response: import("playwright").Response) => {
        if (response.request().method() === "GET"
          && response.url().includes(`/artifact-reviews/${revised.id}/rounds/${fixture.review.currentRoundId}`)) {
          backgroundRoundRequests += 1;
        }
      };
      page.on("response", countRoundRequests);
      // A bounded observation window is needed to detect unsolicited historical-round requests.
      await page.waitForTimeout(4_200);
      page.off("response", countRoundRequests);
      assert.equal(backgroundRoundRequests, 0);
      assert.equal(await roundSelector.isVisible(), true);
      assert.equal(await roundSelector.inputValue(), fixture.review.currentRoundId);
      await modal.getByText("历史轮次 · 只读", { exact: true }).waitFor();
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review locates an anchored historical comment in its artifact", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    const revised = await createRevisedSingleActorReview(fixture, "Locate this historical comment");
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${revised.id}?round=${revised.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await selectIdentity(page, page.getByRole("combobox", { name: "评审身份" }), "alice");
      const roundSelector = page.getByRole("combobox", { name: "轮次", exact: true });
      await roundSelector.selectOption(fixture.review.currentRoundId);
      const detailRequests:string[]=[];page.on("request",r=>{if(new URL(r.url()).searchParams.has("opinion_actor"))detailRequests.push(r.url());});
      assert.equal(await modal.locator(".artifact-review-result-details .comment-card").count(),0);
      await modal.getByRole("button", {name:"评审详情",exact:true}).first().click();
      const comment = modal.locator(".comment-card").filter({ hasText: "Locate this historical comment" });
      await comment.waitFor();assert.equal(detailRequests.length,1);
      await modal.locator(".artifact-review-opinion-vote").getByText("最终投票",{exact:true}).waitFor();
      assert.equal(await comment.locator("xpath=ancestor::*[contains(@class, 'artifact-review-opinion-comments')]").count(),1);
      await modal.getByRole("button",{name:"收起评审详情",exact:true}).first().click();assert.equal(await comment.isVisible(),false);
      await modal.getByRole("button",{name:"评审详情",exact:true}).first().click();await comment.waitFor();assert.equal(detailRequests.length,1,"reopening a loaded opinion reuses its result");
      const locateButton = comment.getByRole("button", { name: "定位", exact: true });
      const locateSize = await locateButton.evaluate(button => ({
        button: button.getBoundingClientRect().width,
        card: button.closest(".comment-card")?.getBoundingClientRect().width || 0,
        inHeader: button.parentElement?.classList.contains("comment-card-head") || false
      }));
      assert(locateSize.button < locateSize.card / 2);
      assert.equal(locateSize.inHeader, true);
      await locateButton.click();
      const located = modal.locator('[data-anchor="markdown:h1:0"].artifact-review-target-located');
      await located.waitFor();
      assert.match(await located.innerText(), /Focused candidate/);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("material selection shows a preceding artifact read-only and preserves the current draft", async () => {
  const fixture = await createReviewFixture({
    procedureName: "material-review-switch",
    secondArtifact: true,
    reviewSlots: ["Decider"],
    actors: { alice: { kind: "human", name: "Decider", permissions: ["artifact.read", "decision.decide"] } },
    slots: { Decider: ["alice"] }
  });
  try {
    await approveSingleActorReview(fixture.runsRoot, fixture.runId, fixture.review.id, fixture.review.currentRoundId, [{ body: "First artifact accepted" }]);
    const pending = await reportRun({ runsRoot: fixture.runsRoot, runId: fixture.runId,
      artifact: { kind: "inline", value: "# Second candidate" } });
    const current = currentArtifactReview(pending);
    assert(current);
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(`${origin}/tasks/${fixture.runId}/artifact-reviews/${current.id}`);
      const modal = page.locator("#artifact-review-modal");
      const chooser = modal.getByRole("combobox", { name: "选择评审材料", exact: true });
      const panel = modal.locator("#artifact-review-review-pane");
      const composer = await openReviewComposer(modal);
      await (await openReviewComposer(modal)).fill("Keep second artifact draft");
      await chooser.selectOption("context:0");
      await panel.getByText("focused candidate", { exact: true }).waitFor();
      // A graph Review does not link a preceding material to that material's own Review record.
      assert.equal(await panel.getByRole("button", { name: "提交评审", exact: true }).count(), 0);
      assert.equal(await panel.getByText("second candidate", { exact: true }).count(), 0);
      await chooser.selectOption("candidate");
      assert.equal(await composer.inputValue(), "Keep second artifact draft");
      await chooser.selectOption("context:0");
      await page.reload();
      await panel.getByText("focused candidate", { exact: true }).waitFor();
      await chooser.selectOption("candidate");
      await (await openReviewComposer(modal)).fill("Keep second artifact draft");
      await chooser.selectOption("contract");
      await panel.getByText("此材料没有独立的评审记录", { exact: true }).waitFor();
      assert.equal(await panel.locator(".artifact-review-progress-summary").count(), 0);
      await chooser.selectOption("candidate");
      await panel.getByText("second candidate", { exact: true }).waitFor();
      assert.equal(await composer.inputValue(), "Keep second artifact draft");
      assert.match(await panel.locator(".artifact-review-progress-summary").innerText(), /0\/1/);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review normalizes invalid Round and Material URLs and syncs material selection", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=round-missing&material=material-missing`,
        { waitUntil: "domcontentloaded" }
      );
      const modal = page.locator(".view-overlay-layer #artifact-review-modal");
      await modal.waitFor();
      await page.waitForFunction((roundId) => {
        const params = new URLSearchParams(location.search);
        return params.get("round") === roundId && !params.has("material");
      }, fixture.review.currentRoundId);

      const material = modal.getByRole("combobox", { name: "选择评审材料", exact: true });
      await material.selectOption("contract");
      await page.waitForFunction(() => new URLSearchParams(location.search).get("material") === "contract");
      await material.selectOption("candidate");
      await page.waitForFunction(() => !new URLSearchParams(location.search).has("material"));
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review shows the error of a frozen contract that cannot be read instead of the raw material", async () => {
  const fixture = await createSingleActorReviewFixture();
  const reason = "Artifact Review frozen Step is unavailable: fixture";
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      // Only damaged Run records make the contract unreadable; the response stands in for one.
      await page.route(url => url.pathname.includes("/artifact-reviews/") && url.pathname.includes("/rounds/"), async route => {
        const response = await route.fetch();
        const body = await response.json();
        if (body?.submission?.contractArtifact) body.submission.contractArtifact = { name: "Frozen Review Contract", type: "object", format: { name: "json", options: {} }, storage: "inline", contentError: reason };
        await route.fulfill({ response, json: body });
      });
      await page.goto(`${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?material=contract`);
      const content = page.locator("#artifact-review-modal #artifact-review-artifact-pane .artifact-review-artifact-content pre");
      await content.filter({ hasText: reason }).waitFor();
      assert.equal(await content.innerText(), reason);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("completed Artifact Review isolates dialog scrolling without mutating Host page state", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await approveSingleActorReview(fixture.runsRoot, fixture.runId, fixture.review.id, fixture.review.currentRoundId);
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      const detailPath = `/tasks/${fixture.runId}`;
      await page.goto(`${origin}${detailPath}`, { waitUntil: "domcontentloaded" });
      await page.getByText("已完成", { exact: true }).first().waitFor();
      await page.evaluate(() => document.fonts.ready);
      await waitForAnimationFrames(page, 2);
      await page.evaluate(() => {
        const workspace = document.querySelector<HTMLElement>(".run-workspace");
        if (workspace) workspace.style.paddingBottom = "2400px";
        document.querySelector<HTMLElement>("#memsphere-view-root")!.scrollTop = 600;
      });
      await waitForAnimationFrames(page, 2);
      const beforeOpen = await page.locator("#memsphere-view-root").evaluate(root => ({ scrollY: root.scrollTop }));
      assert(beforeOpen.scrollY > 0);

      // A graph Run has no Run-header Review button (that entry belonged to flow Runs); its Review dialog
      // is opened by the Review route, so navigate to it in place over the scrolled Run detail.
      // The legacy /tasks path has been canonicalized to the Project route, so extend the current path.
      await page.evaluate((suffix) => {
        history.pushState(null, "", `${location.pathname}${suffix}`);
        dispatchEvent(new PopStateEvent("popstate", { state: null }));
      }, `/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`);
      const reviewModal = page.locator("#artifact-review-modal");
      await reviewModal.waitFor();
      const artifactPane = reviewModal.locator("#artifact-review-artifact-pane");
      await artifactPane.evaluate((pane) => {
        if (pane.firstElementChild instanceof HTMLElement) pane.firstElementChild.style.minHeight = "1800px";
      });
      await artifactPane.hover();
      await page.mouse.wheel(0, 1200);
      await waitForAnimationFrames(page, 2);
      assert((await artifactPane.evaluate((pane) => pane.scrollTop)) > 0);

      await page.getByRole("button", { name: "关闭", exact: true }).click();
      await reviewModal.waitFor({ state: "hidden" });
      await page.waitForURL(url => url.pathname.endsWith(detailPath));
      assert.equal(await page.locator("#memsphere-view-root").evaluate(root => root.scrollTop), beforeOpen.scrollY);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review uses desktop panes and mobile tabs without horizontal overflow", async () => {
  const fixture = await createSingleActorReviewFixture();
  try {
    await withReviewBrowser(fixture.config, { width: 1440, height: 900 }, async (page, origin) => {
      await page.goto(
        `${origin}/tasks/${fixture.runId}/artifact-reviews/${fixture.review.id}?round=${fixture.review.currentRoundId}`,
        { waitUntil: "domcontentloaded" }
      );
      const reviewModal = page.locator(".view-overlay-layer #artifact-review-modal");
      await reviewModal.waitFor();
      assert.equal(await page.locator("#artifact-review-artifact-pane").isVisible(), true);
      assert.equal(await page.locator("#artifact-review-review-pane").isVisible(), true);
      assert.equal(await reviewModal.locator(".artifact-review-mobile-tabs").getByRole("tablist").count(), 0);

      await page.setViewportSize({ width: 390, height: 844 });
      const artifactPane = page.locator("#artifact-review-artifact-pane");
      const reviewPane = page.locator("#artifact-review-review-pane");
      const mobileTabs = reviewModal.locator(".artifact-review-mobile-tabs");
      await mobileTabs.getByRole("tablist").waitFor();
      assert.equal(await mobileTabs.getAttribute("role"), null);
      assert.equal(await mobileTabs.getByRole("tablist").count(), 1);
      const artifactTab = mobileTabs.getByRole("tab", { name: "产物", exact: true });
      let reviewTab = mobileTabs.getByRole("tab", { name: "评审", exact: true });
      assert.equal(await artifactTab.getAttribute("aria-selected"), "true");
      await artifactTab.focus();
      await page.keyboard.press("ArrowRight");
      reviewTab = mobileTabs.getByRole("tab", { name: "评审", exact: true });
      assert.equal(await reviewTab.getAttribute("aria-selected"), "true");
      assert.equal(await artifactPane.isVisible(), false);
      assert.equal(await reviewPane.isVisible(), true);
      await mobileTabs.getByRole("tab", { name: "产物", exact: true }).click();
      assert.equal(await artifactPane.isVisible(), true);
      assert.equal(await reviewPane.isVisible(), false);
      const overflow = await reviewModal.evaluate((modal) => ({
        clientWidth: modal.clientWidth,
        scrollWidth: modal.scrollWidth
      }));
      assert(overflow.scrollWidth <= overflow.clientWidth, JSON.stringify(overflow));
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForFunction(() => !document.querySelector(".artifact-review-mobile-tabs [role=tablist]"));
      assert.equal(await mobileTabs.getByRole("tablist").count(), 0);
      assert.equal(await artifactPane.isVisible(), true);
      assert.equal(await reviewPane.isVisible(), true);
    });
  } finally {
    await rm(fixture.dir, { recursive: true, force: true });
  }
});

test("Artifact Review without a Human Assignment keeps the public workspace visible", async () => {
  const dir = (await graphProject()).root;
  const memoryRoot = join(dir, "memory");
  const runsRoot = join(dir, "runs");
  const procedure = graphProcedure("agent-only-review-browser", [
    { id: "candidate", description: "Produce an Agent-only reviewed Artifact.", artifact: "agent-only candidate", review: ["Advisor"] }
  ]);
  const controlPlane = parseControlPlaneConfig({
    runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
    actors: {
      "reviewer-agent": {
        kind: "agent",
        name: "Advisor",
        permissions: ["artifact.read", "decision.assess"],
        agent: { provider: "traex" }
      }
    }
  });
  const started = await startRun({
    root: dir,
    name: "Test run",
    procedure,
    controlPlane,
    reviewConfiguration: reviewConfiguration({
      procedure: "agent-only-review-browser",
      actions: ["candidate"],
      slots: { Advisor: ["reviewer-agent"] }
    })
  });
  const pending = await reportRun({
    runsRoot,
    runId: started.id,
    artifact: { kind: "inline", value: "# Agent-only candidate\n\nPublic review material remains visible.\n" }
  });
  const agentOnlyReview = currentArtifactReview(pending);
  assert(agentOnlyReview);
  assert.equal(agentOnlyReview.rounds[0]?.assignments.length, 1);
  const config: MemsphereConfig = {
    configPath: join(dir, "config.json"),
    scopeRoot: dir,
    memoryRoot,
    runsRoot,
    archiveRoot: join(dir, "archives"),
    view: { host: "127.0.0.1", port: 0 },
    project: { name: "test-project", mounted: [] },
    debug: { agentReview: true, root: join(dir, "debug") },
    controlPlane
  };
  const server = createViewServer(config);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const browser = await browserScope();
  try {
    const runsResponse = await fetch(`http://127.0.0.1:${address.port}/api/runs`);
    const runsSource = await runsResponse.text();
    assert.equal(runsResponse.status, 200, runsSource);
    const runsPayload = JSON.parse(runsSource) as { runs: Array<{ id: string }> };
    assert.deepEqual(runsPayload.runs.map(run => run.id), [started.id]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.getByRole("button", { name: "运行", exact: true }).click();
    await page.locator(".mem-view-list-item").first().click();
    await page.waitForURL(url => url.pathname.endsWith(`/tasks/${started.id}`));
    // A graph Run opens its Review dialog by the Review route; the Run-header Review button belonged to flow Runs.
    await page.goto(`http://127.0.0.1:${address.port}/tasks/${started.id}/artifact-reviews/${agentOnlyReview.id}?round=${agentOnlyReview.currentRoundId}`);
    const modal = page.locator("#artifact-review-modal");
    await modal.getByText("Public review material remains visible.", { exact: true }).waitFor();
    await modal.locator("#artifact-review-my-panel").getByText("无需评审", { exact: true }).waitFor();
    assert.equal(await modal.getByRole("combobox", { name: "评审身份" }).count(), 0);
    await modal.locator("#artifact-review-scope-panel").getByText("全部决策票通过", { exact: true }).waitFor();
    await modal.locator("#artifact-review-progress-panel").getByText("Advisor", { exact: true }).waitFor();
    assert.equal(await modal.locator("#artifact-review-record-panel").count(),0);
  } finally {
    await browser.close();
    server.close();
    await once(server, "close");
    await rm(dir, { recursive: true, force: true });
  }
});

test("Agent Activity expands in the participant row without disrupting Human review", async () => {
  const f = await graphProject();
  const dir = f.root;
  const previousHome = process.env.MEMSPHERE_HOME;
  const home = f.home;
  const scopeRoot = f.root;
  const memoryRoot = join(scopeRoot, "memory");
  const runsRoot = join(scopeRoot, "runs");
  const configPath = join(scopeRoot, "config.json");
  process.env.MEMSPHERE_HOME = home;
  await mkdir(join(memoryRoot, "procedures"), { recursive: true });
  await runGit(["init", "-b", "master"], { cwd: scopeRoot });
  // The candidate depends on all three inputs, so each is a preceding material of its Review.
  const procedure = graphProcedure("agent-activity-browser", [
    { id: "requirement", description: "Record requirement evidence.", artifact: "current requirement", from: "START" },
    { id: "implementation", description: "Record implementation evidence.", artifact: "implementation summary", from: "START" },
    { id: "validation", description: "Record validation evidence.", artifact: "validation report", from: "START" },
    { id: "candidate", description: "Produce an Artifact with visible Agent activity.", artifact: "activity candidate", review: ["Decider", "Advisor"],
      from: ["requirement", "implementation", "validation"] }
  ]);
  const actors = {
    alice: { kind: "human", name: "Decider", permissions: ["artifact.read", "decision.decide"] },
    bob: { kind: "human", name: "Second Decider", permissions: ["artifact.read", "decision.decide"] },
    "reviewer-agent": { kind: "agent", name: "Advisor", permissions: ["artifact.read", "decision.assess"], agent: { provider: "traex" } }
  };
  const controlPlane = parseControlPlaneConfig({
    runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
    actors
  });
  const reviewer = controlPlane.actors["reviewer-agent"];
  if (!reviewer || reviewer.kind !== "agent") throw new Error("missing reviewer fixture");
  reviewer.agent.command = process.execPath;
  reviewer.agent.args = [browserFakeReviewer, "approve"];
  await writeFile(join(home, "config.json"), `${JSON.stringify({
    acp_providers: { traex: {} }
  }, null, 2)}\n`);
  const projectConfig = JSON.parse(await readFile(configPath, "utf8"));
  await writeFile(configPath, `${JSON.stringify({
    ...projectConfig,
    store: { type: "embedded", repository_path: scopeRoot, memory_path: "memory" },
    control_plane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors }
  }, null, 2)}\n`);
  const started = await startRun({
    root: scopeRoot,
    name: "Test run",
    procedure,
    controlPlane,
    reviewConfiguration: reviewConfiguration({
      procedure: "agent-activity-browser",
      actions: ["candidate"],
      slots: { Decider: ["alice", "bob"], Advisor: ["reviewer-agent"] }
    })
  });
  await reportRun({ runsRoot, runId: started.id, actionId: "requirement", artifact: { kind: "inline", value: "# Current requirement\n\nKeep Activity visible.\n" } });
  await reportRun({ runsRoot, runId: started.id, actionId: "implementation", artifact: { kind: "inline", value: "# Implementation summary\n\nImplemented Activity projection.\n" } });
  await reportRun({ runsRoot, runId: started.id, actionId: "validation", artifact: { kind: "inline", value: "# Validation report\n\nFocused tests passed.\n" } });
  const pending = await reportRun({
    runsRoot,
    runId: started.id,
    actionId: "candidate",
    artifact: { kind: "inline", value: "# Activity candidate\n\nReview this implementation.\n" }
  });
  const review = currentArtifactReview(pending);
  assert(review);
  const round = review.rounds[0];
  const agent = round.assignments.find((assignment) => assignment.actorId === "reviewer-agent");
  assert(agent);
  const provider: AgentReviewProvider = {
    id: "traex",
    buildLaunch({ actor, workspaceRoot, sessionEnv }) {
      return {
        provider: "fake-browser-provider",
        command: actor.agent.command,
        args: [...actor.agent.args],
        cwd: workspaceRoot,
        env: { ...process.env, ...sessionEnv },
        // This tests Activity UI, not ACP timing. The fake reviewer invokes
        // several CLI processes, which can exceed 10s on a busy Windows runner.
        startupTimeoutMs: 30_000,
        idleTimeoutMs: 30_000,
        maxRuntimeMs: 60_000,
        runtime: { permissionControl: "unrestricted" }
      };
    }
  };
  await runArtifactReviewAgentWorker({
    config: configPath,
    review: review.id,
    round: round.id,
    assignment: artifactReviewAssignmentId(agent),
    nodeExecutable: process.execPath,
    cliEntrypoint: browserFakeCli,
    providerResolver: () => provider
  });
  const completedAgentRun = await readRun(runsRoot, started.id);
  const completedAgent = currentArtifactReview(completedAgentRun)?.rounds[0].assignments.find(
    (assignment) => assignment.actorId === "reviewer-agent"
  );
  assert(completedAgent?.attempts?.[0]);
  assert.equal(completedAgent.attempts[0].status, "submitted", JSON.stringify(completedAgent.attempts[0]));
  assert.equal(completedAgent.submitted?.vote, "approve");

  const config: MemsphereConfig = {
    configPath,
    scopeRoot,
    memoryRoot,
    runsRoot,
    archiveRoot: join(scopeRoot, "archives"),
    view: { host: "127.0.0.1", port: 0 },
    project: { name: "test-project", mounted: [] },
    controlPlane
  };
  const server = createViewServer(config);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const browser = await browserScope();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.getByRole("button", { name: "运行", exact: true }).click();
    await page.locator(".mem-view-list-item").first().click();
    await page.waitForURL(url => url.pathname.endsWith(`/tasks/${started.id}`));
    // A graph Run opens its Review dialog by the Review route; the Run-header Review button belonged to flow Runs.
    const activityReview = currentArtifactReview(completedAgentRun);
    assert(activityReview);
    await page.goto(`http://127.0.0.1:${address.port}/tasks/${started.id}/artifact-reviews/${activityReview.id}?round=${activityReview.currentRoundId}`);
    const modal = page.locator("#artifact-review-modal");
    await selectIdentity(page, modal.getByRole("combobox", { name: "评审身份" }), "alice");
    let materialChooser = modal.getByRole("combobox", { name: "选择评审材料" });
    await materialChooser.selectOption({ label: "前序产物 · current requirement" });
    await modal.getByText("Keep Activity visible.", { exact: true }).waitFor();
    // A graph preceding material keeps locate anchors (.artifact-review-target) for comments anchored to it,
    // but it is read-only: it offers no inline comment entry.
    assert.equal(await modal.locator("#artifact-review-artifact-pane .inline-plus").count(), 0);
    materialChooser = modal.getByRole("combobox", { name: "选择评审材料" });
    await materialChooser.selectOption({ label: "待评审产物 · activity candidate" });
    await modal.getByText("Review this implementation.", { exact: true }).waitFor();
    assert((await modal.locator("#artifact-review-artifact-pane .artifact-review-target").count()) > 0);
    assert((await modal.locator("#artifact-review-artifact-pane .inline-plus").count()) > 0);
    assert.equal(await modal.getByText("评审证据包", { exact: true }).count(), 0);
    const composer = await openReviewComposer(modal);
    await composer.fill("Human draft remains visible");
    materialChooser = modal.getByRole("combobox", { name: "选择评审材料" });
    await materialChooser.selectOption({ label: "冻结契约 · Frozen Review Contract" });
    await modal.getByText(/Produce an Artifact with visible Agent activity\./).waitFor();
    materialChooser = modal.getByRole("combobox", { name: "选择评审材料" });
    await materialChooser.selectOption({ label: "前序产物 · validation report" });
    await modal.getByText("Focused tests passed.", { exact: true }).waitFor();
    await modal.getByText("此材料没有独立的评审记录", { exact: true }).waitFor();
    materialChooser = modal.getByRole("combobox", { name: "选择评审材料" });
    await materialChooser.selectOption({ label: "待评审产物 · activity candidate" });
    await modal.getByText("Review this implementation.", { exact: true }).waitFor();
    const agentRow = modal.locator(".artifact-review-row").filter({ hasText: "Advisor" }).first();
    const totalNodes = completedAgent.nodeTree ? completedAgent.nodeStates?.filter(s => s.reported).length : 0;
    assert.ok(totalNodes && totalNodes > 0);
    await agentRow.getByText(`${totalNodes}/${totalNodes}`, { exact: true }).waitFor();
    const detailToggle = agentRow.getByRole("button", { name: "运行记录", exact: true });
    assert.equal(await detailToggle.locator("xpath=ancestor::*[contains(@class, 'artifact-review-participant-head')]").count(), 1);
    assert.equal(await detailToggle.locator("xpath=ancestor::*[contains(@class, 'artifact-review-row-main')]").count(), 0);
    assert.equal(await agentRow.locator(".comment-actions").getByRole("button", { name: "运行记录", exact: true }).count(), 0);
    await detailToggle.click();
    await agentRow.getByRole("button", { name: "收起运行记录", exact: true }).waitFor();
    await agentRow.getByText("Reviewing implementation evidence.", { exact: true }).waitFor();
    const activity = agentRow.locator(".artifact-review-activity");
    assert.equal(await activity.evaluate(element => element.previousElementSibling?.classList.contains("artifact-review-participant-head")), true);
    await activity.getByText("消息", { exact: true }).first().waitFor();
    await activity.getByText("工具调用", { exact: true }).waitFor();
    await activity.getByText("执行计划", { exact: true }).waitFor();
    await activity.getByText("运行状态", { exact: true }).first().waitFor();
    const completedTool = activity.locator('.artifact-review-activity-event[data-kind="tool"]');
    await completedTool.waitFor();
    assert.equal(await completedTool.getByText("已完成", { exact: true }).count(), 0);
    const toolKindBox = await completedTool.locator(".artifact-review-activity-kind").boundingBox();
    const toolTimeBox = await completedTool.locator("time").boundingBox();
    const toolTitleBox = await completedTool.locator(".artifact-review-activity-event-title").boundingBox();
    assert(toolKindBox && toolTimeBox && toolTitleBox);
    assert(toolTimeBox.x > toolKindBox.x);
    assert(Math.abs(
      (toolTimeBox.y + toolTimeBox.height / 2) - (toolKindBox.y + toolKindBox.height / 2)
    ) < 3);
    assert(toolTitleBox.y >= toolKindBox.y + toolKindBox.height);
    assert.equal(await agentRow.getByText(/^实现证据：/).count(),0);
    assert.equal(await composer.inputValue(), "Human draft remains visible");
    const attemptChooser = agentRow.getByRole("combobox", { name: "选择尝试" });
    assert.equal(await attemptChooser.evaluate((element) => element.tagName), "SELECT");
    assert.equal(await attemptChooser.evaluate((element) => element.getBoundingClientRect().width <= 260), true);
    await attemptChooser.selectOption("1");
    await composer.focus();
    const log = agentRow.locator(".artifact-review-activity-log");
    assert.equal(await log.evaluate((element) => element.scrollHeight > element.clientHeight), true);
    await log.evaluate((element) => {
      element.scrollTop = 0;
      element.dispatchEvent(new Event("scroll"));
    });

    const location = {
      runsRoot,
      runId: started.id,
      reviewId: review.id,
      roundId: round.id,
      assignmentId: artifactReviewAssignmentId(agent),
      attemptId: completedAgent.attempts[0].id
    };
    const snapshot = await readAgentActivitySnapshot(location);
    const revision = snapshot.revision + 1;
    snapshot.revision = revision;
    snapshot.events.push({
      id: "message:browser-late-update",
      sequence: Math.max(...snapshot.events.map((event) => event.sequence)) + 1,
      updatedRevision: revision,
      kind: "message",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      title: "Agent message",
      body: "Late activity must not steal scroll position."
    });
    const activityPolled = page.waitForResponse((response) =>
      response.url().includes(`/attempts/${completedAgent.attempts?.[0]?.sequence}/activity`)
      && response.request().method() === "GET"
    );
    await writeFile(agentActivityPath(location), `${JSON.stringify(snapshot, null, 2)}\n`);
    const activityResponse = await activityPolled;
    assert.equal(activityResponse.status(), 200);
    const activityPayload = await activityResponse.json() as { events: Array<{ body?: string }> };
    assert.equal(activityPayload.events.some((event) => event.body === "Late activity must not steal scroll position."), true);
    await agentRow.getByText("Late activity must not steal scroll position.", { exact: true }).waitFor();
    assert.equal(await log.evaluate((element) => element.scrollTop < 4), true);
    assert.equal(await composer.inputValue(), "Human draft remains visible");
    await log.evaluate((element) => {
      element.dataset.stabilityMarker = "preserved";
    });
    const settledScrollTop = await log.evaluate((element) => element.scrollTop);
    await page.waitForResponse((response) =>
      response.url().includes(`/attempts/${completedAgent.attempts?.[0]?.sequence}/activity`)
      && response.request().method() === "GET"
    );
    assert.equal(await log.getAttribute("data-stability-marker"), "preserved");
    assert.equal(await log.evaluate((element) => element.scrollTop), settledScrollTop);

    // Every operation below rebuilds the review surface; await the replacement,
    // then query the new participant row instead of accidentally checking old DOM.
    const assertActivityOpen = async () => {
      await agentRow.getByRole("button", { name: "收起运行记录", exact: true }).waitFor();
      await agentRow.getByText("Reviewing implementation evidence.", { exact: true }).waitFor();
    };
    const beforeComment = await modal.elementHandle();
    await composer.fill("Human preserves expanded Activity");
    await clickAndWaitForDraftSave(page, modal.getByRole("button", { name: "添加意见", exact: true }));
    await page.waitForFunction(old => !old?.isConnected, beforeComment);
    await modal.locator(".comment-card").filter({ hasText: "Human preserves expanded Activity" }).waitFor();
    await assertActivityOpen();

    await modal.locator(".inline-plus").first().click();
    const inlineActivityComment = modal.locator(".inline-comment-editor").first();
    await inlineActivityComment.getByPlaceholder("这里应该如何修改？").fill("Inline opinion preserves expanded Activity");
    const beforeInlineComment = await modal.elementHandle();
    await clickAndWaitForDraftSave(page, inlineActivityComment.getByRole("button", { name: "添加意见", exact: true }));
    await page.waitForFunction(old => !old?.isConnected, beforeInlineComment);
    await modal.locator(".comment-card").filter({ hasText: "Inline opinion preserves expanded Activity" }).waitFor();
    await assertActivityOpen();

    const beforeVote = await modal.elementHandle();
    await clickVote(modal.getByRole("radio", { name: "通过", exact: true }));
    await page.waitForFunction(old => !old?.isConnected, beforeVote);
    assert.equal(await modal.getByRole("radio", { name: "通过", exact: true }).getAttribute("aria-checked"), "true");
    await assertActivityOpen();

    // Frozen contract is a distinct material, even when it shows the same round.
    await modal.getByRole("combobox", { name: "选择评审材料" }).selectOption("contract");
    await modal.getByText(/Produce an Artifact with visible Agent activity\./).waitFor();
    const contractAgent = modal.locator(".artifact-review-row").filter({ hasText: "Advisor" }).first();
    assert.equal(await contractAgent.locator('.artifact-review-activity-toggle[aria-expanded="true"]').count(), 0);
    await modal.getByRole("combobox", { name: "选择评审材料" }).selectOption("candidate");
    await modal.getByText("Review this implementation.", { exact: true }).waitFor();
    await assertActivityOpen();

    // Collapsed Activity must also survive a comment save and a full refresh.
    await agentRow.getByRole("button", { name: "收起运行记录", exact: true }).click();
    const beforeCollapsedComment = await modal.elementHandle();
    await (await openReviewComposer(modal)).fill("Human preserves collapsed Activity");
    await clickAndWaitForDraftSave(page, modal.getByRole("button", { name: "添加意见", exact: true }));
    await page.waitForFunction(old => !old?.isConnected, beforeCollapsedComment);
    await modal.locator(".comment-card").filter({ hasText: "Human preserves collapsed Activity" }).waitFor();
    assert.equal(await agentRow.getByRole("button", { name: "运行记录", exact: true }).getAttribute("aria-expanded"), "false");
    assert.equal(await agentRow.locator(".artifact-review-activity").count(), 0);

    // Delay the real Activity response, then close before it arrives. A late
    // response must not resurrect the collapsed panel or replace another row.
    let releaseActivity!: () => void;
    const activityGate = new Promise<void>(resolve => { releaseActivity = resolve; });
    const activityStarted = page.waitForRequest(request => request.url().includes("/activity?") && request.method() === "GET");
    const delayedActivity = async (route: import("playwright").Route) => {
      const response = await route.fetch();
      await activityGate;
      await route.fulfill({ response });
    };
    await page.route("**/attempts/*/activity?*", delayedActivity);
    await agentRow.getByRole("button", { name: "运行记录", exact: true }).click();
    await activityStarted;
    await agentRow.getByRole("button", { name: "收起运行记录", exact: true }).click();
    const lateActivity = page.waitForResponse(response => response.url().includes("/activity?") && response.request().method() === "GET");
    releaseActivity();
    assert.equal((await lateActivity).status(), 200);
    await page.unroute("**/attempts/*/activity?*", delayedActivity);
    await waitForAnimationFrames(page, 2);
    assert.equal(await agentRow.locator(".artifact-review-activity").count(), 0, "late Activity response must not reopen a collapsed row");
    assert.equal(await agentRow.getByRole("button", { name: "运行记录", exact: true }).getAttribute("aria-expanded"), "false");
    await agentRow.getByRole("button", { name: "运行记录", exact: true }).click();
    await assertActivityOpen();
    const beforeSubmit = await modal.elementHandle();
    await submitThroughConfirmation(page);
    await page.waitForFunction(old => !old?.isConnected, beforeSubmit);
    await assertActivityOpen();
    const submittedReview = currentArtifactReview(await readRun(runsRoot, started.id));
    assert.equal(submittedReview?.rounds[0].assignments.find(a => a.actorId === "alice")?.status, "submitted");

    // A real identity switch fetches and rebuilds the whole dialog after an external decision.
    assert(submittedReview);
    const bobDraft = await updateArtifactReviewDraft({ runsRoot, reviewId: review.id, roundId: round.id, actorId: "bob", expectedRevision: submittedReview.rounds[0].revision, draft: { vote: "approve", comments: [] } });
    await submitArtifactReviewAssignment({ runsRoot, reviewId: review.id, roundId: round.id, actorId: "bob", expectedRevision: bobDraft.round.revision });
    await submitArtifactReviewRunnerVote({ runsRoot, reviewId: review.id, roundId: round.id, vote: "request_changes", comment: "Request a second round to verify isolated Activity state." });
    const beforeExternalRefresh = await modal.elementHandle();
    const refreshed = page.waitForResponse(response => response.request().method() === "GET" && response.url().includes(`/artifact-reviews/${review.id}/rounds/${round.id}`));
    await selectIdentity(page, modal.getByRole("combobox", { name: "评审身份" }), "bob");
    assert.equal((await refreshed).status(), 200);
    await page.waitForFunction(old => !old?.isConnected, beforeExternalRefresh);
    await modal.locator("#artifact-review-scope-panel").getByText("需修改", { exact: true }).waitFor();
    await selectIdentity(page, modal.getByRole("combobox", { name: "评审身份" }), "alice");
    await assertActivityOpen();
    assert.equal(new URL(page.url()).searchParams.get("round"), round.id);
    assert.equal(new URL(page.url()).searchParams.has("material"), false);

    await page.setViewportSize({ width: 720, height: 900 });
    await modal.locator(".artifact-review-mobile-tabs").getByRole("tab", { name: "评审", exact: true }).click();
    await agentRow.getByText("Late activity must not steal scroll position.", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await page.setViewportSize({ width: 1280, height: 800 });
    // Give a revised round its own genuine Agent execution. It must not inherit
    // the expanded execution details of the previous round for the same Actor.
    const revisedRun = await reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: "# Revised Activity candidate\n\nReview this revision.\n" }, revisionSummary: "Address the runner's revision request." });
    const revisedReview = currentArtifactReview(revisedRun);
    assert(revisedReview);
    assert.equal(revisedReview.rounds.length, 2);
    const revisedRound = revisedReview.rounds.find(candidate => candidate.id === revisedReview.currentRoundId);
    const revisedAgent = revisedRound?.assignments.find(assignment => assignment.actorId === "reviewer-agent");
    assert(revisedRound && revisedAgent);
    await runArtifactReviewAgentWorker({ config: configPath, review: review.id, round: revisedRound.id, assignment: artifactReviewAssignmentId(revisedAgent), nodeExecutable: process.execPath, cliEntrypoint: browserFakeCli, providerResolver: () => provider });
    await selectIdentity(page, modal.getByRole("combobox", { name: "评审身份" }), "bob");
    const roundChooser = modal.getByRole("combobox", { name: "轮次", exact: true });
    await roundChooser.selectOption(revisedRound.id);
    await modal.getByText("Review this revision.", { exact: true }).waitFor();
    assert.equal(await agentRow.getByRole("button", { name: "运行记录", exact: true }).getAttribute("aria-expanded"), "false");
    assert.equal(await agentRow.locator(".artifact-review-activity").count(), 0);
    await roundChooser.selectOption(round.id);
    await modal.getByText("Review this implementation.", { exact: true }).waitFor();
    await assertActivityOpen();
    await roundChooser.selectOption(revisedRound.id);
    await modal.getByText("Review this revision.", { exact: true }).waitFor();
    assert.equal(await agentRow.getByRole("button", { name: "运行记录", exact: true }).getAttribute("aria-expanded"), "false");
    const identity = modal.getByRole("combobox", { name: "评审身份" });
    await identity.click();
    assert.equal(await modal.getByRole("option", { name: /Activity Agent/ }).count(), 0);
  } finally {
    await browser.close();
    server.close();
    await once(server, "close");
    if (previousHome === undefined) delete process.env.MEMSPHERE_HOME;
    else process.env.MEMSPHERE_HOME = previousHome;
    await rm(dir, { recursive: true, force: true });
  }
});

type BrowserReviewFixture = {
  dir: string;
  runsRoot: string;
  runId: string;
  review: NonNullable<ReturnType<typeof currentArtifactReview>>;
  config: MemsphereConfig;
};

async function createTwoActorReviewFixture(): Promise<BrowserReviewFixture> {
  return createReviewFixture({
    procedureName: "two-actor-review-browser",
    reviewSlots: ["Decider", "Advisor"],
    actors: {
      alice: {
        kind: "human",
        name: "Decider",
        permissions: ["artifact.read", "decision.decide"]
      },
      bob: {
        kind: "human",
        name: "Advisor",
        permissions: ["artifact.read", "decision.assess"]
      }
    },
    slots: { Decider: ["alice"], Advisor: ["bob"] }
  });
}

async function createSingleActorReviewFixture(): Promise<BrowserReviewFixture> {
  return createReviewFixture({
    procedureName: "focused-review-browser",
    reviewSlots: ["Decider"],
    actors: {
      alice: {
        kind: "human",
        name: "Decider",
        permissions: ["artifact.read", "decision.decide"]
      }
    },
    slots: { Decider: ["alice"] }
  });
}

async function createReviewFixture(input: {
  procedureName: string;
  secondArtifact?: boolean;
  reviewSlots: string[];
  actors: Record<string, {
    kind: "human";
    name: string;
    permissions: Array<"artifact.read" | "decision.decide" | "decision.assess">;
  }>;
  slots: Record<string, string[]>;
}): Promise<BrowserReviewFixture> {
  const f = await graphProject();
  const dir = f.root;
  const runsRoot = join(dir, "runs");
  const procedure = graphProcedure(input.procedureName, [
    { id: "focused", description: "Produce one reviewed Artifact.", artifact: "focused candidate", review: input.reviewSlots },
    ...(input.secondArtifact ? [{ id: "second", description: "Produce a second reviewed Artifact.", artifact: "second candidate", review: input.reviewSlots }] : [])
  ]);
  const controlPlane = parseControlPlaneConfig({
    runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
    actors: input.actors
  });
  const started = await startRun({
    root: dir,
    name: "Focused review",
    procedure,
    controlPlane,
    reviewConfiguration: reviewConfiguration({
      procedure: input.procedureName,
      actions: input.secondArtifact ? ["focused", "second"] : ["focused"],
      slots: input.slots
    })
  });
  const pending = await reportRun({
    runsRoot,
    runId: started.id,
    artifact: { kind: "inline", value: "# Focused candidate\n\nReview body.\n" }
  });
  const review = currentArtifactReview(pending);
  assert(review);
  return {
    dir,
    runsRoot,
    runId: started.id,
    review,
    config: {
      configPath: join(dir, "config.json"),
      scopeRoot: dir,
      memoryRoot: join(dir, "memory"),
      runsRoot,
      archiveRoot: join(dir, "archives"),
      view: { host: "127.0.0.1", port: 0 },
      project: { name: "test-project", mounted: [] },
      controlPlane
    }
  };
}

async function approveSingleActorReview(
  runsRoot: string,
  runId: string,
  reviewId: string,
  roundId: string,
  comments: Array<{ body: string }> = []
): Promise<void> {
  const run = await readRun(runsRoot, runId);
  const revision = currentArtifactReview(run)?.rounds.find((round) => round.id === roundId)?.revision;
  assert.equal(typeof revision, "number");
  const drafted = await updateArtifactReviewDraft({
    runsRoot,
    reviewId,
    roundId,
    actorId: "alice",
    expectedRevision: revision,
    draft: { vote: "approve", comments }
  });
  await submitArtifactReviewAssignment({
    runsRoot,
    reviewId,
    roundId,
    actorId: "alice",
    expectedRevision: drafted.round.revision
  });
  await submitArtifactReviewRunnerVote({ runsRoot, reviewId, roundId, vote: "approve" });
}

async function createRevisedSingleActorReview(
  fixture: BrowserReviewFixture,
  anchoredComment?: string
): Promise<BrowserReviewFixture["review"]> {
  const round = fixture.review.rounds[0];
  const submission = fixture.review.submissions.find((candidate) => candidate.id === round.submissionId);
  assert(submission);
  const now = new Date().toISOString();
  const drafted = await updateArtifactReviewDraft({
    runsRoot: fixture.runsRoot,
    reviewId: fixture.review.id,
    roundId: round.id,
    actorId: "alice",
    expectedRevision: round.revision,
    draft: {
      vote: "request_changes",
      comments: [{
        id: "historical-anchored-comment",
        body: anchoredComment ?? "Request a focused revision",
        severity: "risk",
        ...(anchoredComment ? { anchor: {
          submissionId: submission.id,
          target: "markdown:h1:0",
          location: "markdown:h1:0",
          sourceHash: submission.digest,
          context: "Focused candidate"
        } } : {}),
        createdAt: now,
        updatedAt: now
      }]
    }
  });
  await submitArtifactReviewAssignment({
    runsRoot: fixture.runsRoot,
    reviewId: fixture.review.id,
    roundId: round.id,
    actorId: "alice",
    expectedRevision: drafted.round.revision
  });
  const rejected = currentArtifactReview(await readRun(fixture.runsRoot, fixture.runId));
  assert.equal(rejected?.status, "awaiting_revision");
  const revisedRun = await reportRun({
    runsRoot: fixture.runsRoot,
    runId: fixture.runId,
    artifact: { kind: "inline", value: "# Revised focused candidate\n\nReview body revised.\n" },
    revisionSummary: "Addressed the focused review."
  });
  const revised = currentArtifactReview(revisedRun);
  assert(revised);
  return revised;
}

async function withReviewBrowser(
  config: MemsphereConfig,
  viewport: { width: number; height: number },
  action: (page: import("playwright").Page, origin: string) => Promise<void>
): Promise<void> {
  const server = createViewServer(config);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address === "object");
  const browser = await browserScope();
  try {
    const page = await browser.newPage({ viewport });
    page.setDefaultTimeout(10_000);
    await action(page, `http://127.0.0.1:${address.port}`);
  } finally {
    await browser.close();
    server.close();
    await once(server, "close");
  }
}

async function submitThroughConfirmation(page: import("playwright").Page): Promise<void> {
  await page.getByRole("button", { name: "提交评审", exact: true }).click();
  const dialog = page.locator("dialog.mem-view-confirm");
  await dialog.waitFor();
  const actionLayout = await dialog.locator("footer").evaluate(actions => {
    const buttons = [...actions.querySelectorAll("button")];
    const boxes = buttons.map(button => button.getBoundingClientRect());
    return {
      count: buttons.length,
      sameRow: boxes.length === 2 && Math.abs(boxes[0].top - boxes[1].top) < 1,
      compact: boxes.every(box => box.width < actions.getBoundingClientRect().width / 2)
    };
  });
  assert.deepEqual(actionLayout, { count: 2, sameRow: true, compact: true });
  const submitted = page.waitForResponse((response) =>
    response.url().endsWith("/submit") && response.request().method() === "POST"
  );
  await dialog.getByRole("button", { name: "提交评审", exact: true }).click();
  const response = await submitted;
  assert.equal(response.status(), 200);
  await dialog.waitFor({ state: "detached" });
}

async function failNextDraftSave(
  page: import("playwright").Page,
  message: string,
  action: () => Promise<unknown>
): Promise<void> {
  let failed = false;
  await page.route("**/draft", async (route) => {
    if (!failed && route.request().method() === "PATCH") {
      failed = true;
      await route.fulfill({ status: 503, body: message });
      return;
    }
    await route.continue();
  });
  try {
    await action();
    await page.getByText(message, { exact: true }).waitFor();
    assert.equal(failed, true);
  } finally {
    await page.unroute("**/draft");
  }
}

async function selectIdentity(
  page: import("playwright").Page,
  _select: import("playwright").Locator,
  actorId: string
): Promise<void> {
  const select = page.locator("#artifact-review-modal").getByRole("combobox", { name: "评审身份" });
  await select.waitFor({ state: "visible" });
  if (await select.inputValue() === actorId) return;
  const loaded = page.waitForResponse(response => response.request().method() === "GET" && response.url().includes(`actor_id=${actorId}`));
  await select.selectOption(actorId);
  await loaded;
  await page.waitForFunction((expected) => {
    const control = document.querySelector(".artifact-review-actor-select .artifact-review-field-control");
    return control instanceof HTMLSelectElement && control.value === expected;
  }, actorId);
}

async function waitForAnimationFrames(page: import("playwright").Page, count: number): Promise<void> {
  await page.evaluate(async (frameCount) => {
    for (let frame = 0; frame < frameCount; frame += 1) {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    }
  }, count);
}

async function clickAndWaitForDraftSave(
  page: import("playwright").Page,
  button: import("playwright").Locator
): Promise<void> {
  const saved = page.waitForResponse((response) =>
    response.url().endsWith("/draft") && response.request().method() === "PATCH"
  );
  // Successful inline saves remove the editor. Inspect its role before clicking,
  // rather than racing the removal while querying the now-obsolete button.
  const isRadio = await button.getAttribute("role") === "radio";
  await button.click();
  if (isRadio) {
    assert.equal(await button.getAttribute("aria-checked"), "true");
  }
  const response = await saved;
  assert.equal(response.status(), 200);
}

async function clickVote(button: import("playwright").Locator): Promise<void> {
  await button.click();
  assert.equal(await button.getAttribute("aria-checked"), "true");
}

async function openReviewComposer(modal: import("playwright").Locator) {
  const composer = modal.getByPlaceholder("补充整体评审意见");
  if (!await composer.count()) await modal.locator(".artifact-review-compose-head").getByRole("button", { name: "添加意见", exact: true }).click();
  await composer.waitFor();
  return composer;
}
