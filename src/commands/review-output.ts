import { z } from "zod";
import { artifactReviewAssignmentId, artifactReviewRoundControlPlane, type ArtifactReview, type ArtifactReviewRound } from "../artifact-review.js";
import { reviewCommentId, reviewNodeProgress } from "../review-nodes.js";
import type { RunState } from "../run/state.js";
import { buildArtifactReviewNextActionPromptModel } from "../prompts/review.js";
import { nextAction } from "../prompts/cli-output.js";
import { cliCommand, commandFacts, previewText } from "./output.js";
import { registeredWait, reviewReceipts, type ReviewReceiptCommand } from "../prompts/review-receipts.js";
import type { RunProgress } from "./run-result.js";

type Review = ArtifactReview<RunState["events"][number]["artifact"]>;
/** Public identity of the Runner when it is bound as a graph reviewer. */
const RUNNER_ACTOR_ID = "runner";

export function reviewReceipt(command: ReviewReceiptCommand, input: {
  project?: string;
  run: Pick<RunState, "id" | "language">;
  review: Review;
  round: ArtifactReviewRound;
  progress?: RunProgress;
  taskId?: string;
  assignmentId?: string;
  vote?: string;
  statusOnly?: boolean;
  fullComments?: boolean;
  assignmentPage?: number;
}) {
  const { project, run, review, round, progress } = input;
  const invoke = (...args: string[]) => cliCommand([...(project ? ["--project", project] : []), "run", ...args]);
  const resume = invoke("review", "wait", "--review", review.id);
  const result = buildArtifactReviewNextActionPromptModel(review, round, run.id);
  const opinion = review.id.startsWith("exploration-review-");
  const failed = round.assignments.filter(assignment => assignment.status === "failed");
  let action: z.input<typeof nextAction>;
  const step = review.id.startsWith("graph-review-") ? ["--step", review.stepId] : [];
  const inspect = artifactReviewRoundControlPlane(review, round).permissions.runner.effective.includes("artifact.read")
    ? invoke("review", "show", "--review", review.id, "--round", round.id, "--all") : undefined;
  if (input.statusOnly) action = input.fullComments ? undefined : inspect;
  else if (input.taskId) action = { kind: "wait", resume };
  else if (progress) action = progress.nextAction;
  else if (opinion && round.assignments.every(assignment => assignment.status === "submitted")) action = undefined;
  else if (result.kind === "wait" && !failed.length) action = { kind: "wait", resume };
  else if (result.kind === "runner_self_check") action = invoke("review", "show", "--run", run.id, "--review", review.id);
  else if (result.kind === "runner_vote") action = { kind: "choose", choices: [
    invoke("review", "vote", "--review", review.id, "--round", round.id, "--vote", "approve"),
    invoke("review", "vote", "--review", review.id, "--round", round.id, "--vote", "request_changes", "--comment", "<reason>")
  ] };
  else if (result.kind === "revision") action = invoke("report", "--run", run.id, ...step,
    "--artifact-file", "<candidate>", "--revision-summary-file", "<revision-summary>");
  else if (result.kind === "human_vote") action = { kind: "human_confirmation", resume: invoke(
    "review", "submit-for-human", "--run", run.id, "--review", review.id, "--round", round.id,
    "--assignment", result.assignments.length === 1 ? result.assignments[0].assignmentId : "<assignment-id>",
    "--vote", "<approve|request_changes|abstain>", "--comments-file", "<comments>",
    "--authorization-note-file", "<authorization>"
  ) };
  else if (failed.length) action = { kind: "choose", choices: failed.slice(0, 10).flatMap(assignment => [
    invoke("review", "retry", "--review", review.id, ...(review.id.startsWith("exploration-review-")
      ? [] : ["--assignment", artifactReviewAssignmentId(assignment)])),
    // A continuous session that cannot be resumed is never replaced silently: retry after fixing the Provider, or
    // switch the participant to round so the retry starts a new session.
    ...(/^agent_session_resume_(?:unsupported|failed)$/.test(assignment.attempts?.at(-1)?.failure?.code ?? "")
      ? [invoke("binding", "continuity", "--run", run.id, "--actor", assignment.actorId, "--mode", "round")] : [])
  ]).slice(0, 10) };
  const summary = {
    runId: run.id, stepId: review.stepId, reviewId: review.id, roundId: round.id,
    candidateId: round.submissionId, scope: opinion ? "opinion" as const : "decision" as const,
    status: opinion ? round.assignments[0]?.status ?? review.status :
      round.id !== review.currentRoundId ? (round.status === "changes_requested" ? "awaiting_revision" : round.status) : review.status,
    // A Runner self-check is listed among the assignments and counts as one of them.
    roundStatus: round.status, assignmentCount: round.assignments.length + (round.runnerSelfCheck ? 1 : 0),
    commentCount: round.assignments.reduce((total, item) => total + (item.submitted?.comments.length ?? 0), 0)
      + (round.runnerSelfCheck?.status === "submitted" ? round.runnerOpinion?.comments.length ?? 0 : 0),
    details: input.fullComments ? undefined : inspect,
    nextAction: action
  };
  const options = { locale: run.language,
    saved: command === "run review show" || command === "run review wait" && !input.taskId
      ? undefined : { id: input.taskId ?? review.id, inspect } };
  const receipt = { ...summary, outcome: opinion ? undefined : round.result?.status };
  // Queued continuous sessions are part of the current round's progress, not of a historical read.
  const waits = input.statusOnly ? [] : round.assignments.flatMap(assignment => {
    const wait = assignment.attempts?.at(-1)?.waitingForSession;
    return wait ? [{ actorId: assignment.actorId, ...wait }] : [];
  });
  const waitingForSession = waits.length ? waits : undefined;
  // A wait that offers retries after a continuous session could not be resumed says why, next to the commands.
  const failures = input.statusOnly || input.taskId ? [] : failed.flatMap(assignment => {
    const code = assignment.attempts?.at(-1)?.failure?.code;
    return code && /^agent_session_resume_(?:unsupported|failed)$/.test(code) ? [{ actorId: assignment.actorId, failureCode: code }] : [];
  });
  const failedAssignments = failures.length && action && typeof action === "object" && "kind" in action && action.kind === "choose" ? failures : undefined;
  switch (command) {
    case "run review wait":
      if (input.taskId) {
        return commandFacts(() => registeredWait.parse({ ...summary, waitingForSession, taskId: input.taskId, nextAction: { kind: "wait", resume } }), options);
      }
      return commandFacts(() => reviewReceipts[command].parse({ ...receipt, waitingForSession, failedAssignments }), { ...options, receiptContext: input.statusOnly ? "historical-round" : undefined });
    case "run review vote":
      return commandFacts(() => reviewReceipts[command].parse({ ...receipt, vote: input.vote! }), options);
    case "run review retry":
      return commandFacts(() => reviewReceipts[command].parse({ ...receipt, assignmentId: input.assignmentId }), options);
    case "run review submit-for-human":
      return commandFacts(() => reviewReceipts[command].parse({ ...receipt, assignmentId: input.assignmentId!, vote: input.vote! }), options);
    case "run review submit": {
      const vote = round.votes.find(item => item.subject.kind === "runner");
      return commandFacts(() => reviewReceipts[command].parse({ ...receipt, vote: vote?.value ?? input.vote!, summary: vote?.comment,
        progress: round.runnerSelfCheck?.reviewProgress, decisionVote: "included" }), options);
    }
  }
  const opinionComments = (actorId: string, items: NonNullable<typeof round.runnerOpinion>["comments"]) => items.map(item => {
    const commentId = reviewCommentId(item);
    const preview = input.fullComments ? undefined : previewText(item.body, 96);
    return {
      commentId, actorId, severity: item.severity, body: preview?.text ?? item.body,
      truncated: preview?.truncated,
      disposition: round.commentDispositions?.find(d => d.commentId === commentId)?.disposition
    };
  });
  const selfCheck = round.runnerSelfCheck;
  const comments = [
    ...round.assignments.flatMap(assignment => opinionComments(assignment.actorId, assignment.submitted?.comments ?? [])),
    // A Runner bound as reviewer shows its submitted self-check opinions like any reviewer.
    ...(selfCheck?.status === "submitted" ? opinionComments(RUNNER_ACTOR_ID, round.runnerOpinion?.comments ?? []) : [])
  ];
  const runnerVote = round.votes.find(vote => vote.subject.kind === "runner");
  const summaryText = (value: string | undefined) => value === undefined ? undefined : input.fullComments ? value : previewText(value, 160).text;
  const entries = [
    ...round.assignments.map(assignment => ({
      assignmentId: artifactReviewAssignmentId(assignment), actorId: assignment.actorId,
      name: previewText(assignment.actorName, 160).text, kind: assignment.actorKind ?? "human",
      binding: assignment.binding, status: assignment.status, vote: assignment.submitted?.vote,
      summary: summaryText(assignment.submitted?.summary),
      progress: reviewNodeProgress(assignment, assignment.status),
      failureCode: assignment.status === "failed" && /^[a-z0-9_]{1,64}$/i.test(assignment.attempts?.at(-1)?.failure?.code ?? "")
        ? assignment.attempts?.at(-1)?.failure?.code : undefined,
      waitingForSession: assignment.attempts?.at(-1)?.waitingForSession
    })),
    ...(selfCheck ? [{
      assignmentId: RUNNER_ACTOR_ID, actorId: RUNNER_ACTOR_ID, name: "Runner", kind: "runner" as const, binding: "decision" as const,
      status: selfCheck.status, vote: selfCheck.status === "submitted" ? runnerVote?.value : undefined,
      summary: selfCheck.status === "submitted" ? summaryText(runnerVote?.comment) : undefined, progress: selfCheck.reviewProgress
    }] : [])
  ];
  const page = input.assignmentPage ?? 1;
  const assignments = entries.slice((page - 1) * 10, page * 10);
  const nextPage = input.fullComments && inspect && page * 10 < entries.length
    ? cliCommand([...inspect.args, "--assignment-page", String(page + 1)]) : undefined;
  return commandFacts(() => reviewReceipts[command].parse({
    ...receipt, details: nextPage ?? receipt.details,
    assignments,
    comments: input.fullComments ? comments : comments.slice(0, 8)
  }), { ...options });
}
