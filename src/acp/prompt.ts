import { reviewerCommand } from "./reviewer-invocation.js";
import { explorationReviewIdentity } from "../context_control/exploration-review.js";
import { reviewNodeView } from "../review-nodes.js";
import { reviewNodePromptModel } from "../prompts/review-nodes.js";
import type { ArtifactReviewAgentContext } from "../run/store.js";
import { activeProcedureAssertTrees, currentStep, renderEffectiveRuleTree } from "../run/store.js";
import { renderPrompt, type PromptLocale } from "../prompts/index.js";
import type { ReviewerPermissionControl } from "./providers/index.js";
import type { ReviewerInitialPromptModel } from "../prompts/models.js";
import {
  buildAgentReviewContract,
  formatArtifactFormat,
  summarizeAgentReviewSchema
} from "./review-contract.js";

/**
 * What a Reviewer Agent is told at launch. `systemPrompt` (v3 only) holds the Actor's role
 * prompt and the fixed review boundaries; it is delivered exactly once, as the ACP session
 * system prompt when the Agent supports it and otherwise ahead of `firstMessage`.
 */
export type ArtifactReviewerPrompt = { systemPrompt?: string; firstMessage: string };

export async function buildArtifactReviewerPrompt(input: {
  context: ArtifactReviewAgentContext;
  promptVersion: string;
  locale?: PromptLocale;
  /** How the Provider governs operations outside the default directory. */
  permissionControl: ReviewerPermissionControl;
  /** The prompt opens a new continuous session (`review`/`run`). */
  continuous?: boolean;
}): Promise<ArtifactReviewerPrompt> {
  const unrestricted = input.permissionControl === "unrestricted";
  if (!["artifact-review-v1", "artifact-review-v2", "artifact-review-v3"].includes(input.promptVersion)) {
    throw new Error(`agent_prompt_version_unsupported: ${input.promptVersion}`);
  }
  const { run, review, round, assignment } = input.context;
  const submission = review.submissions.find((candidate) => candidate.id === round.submissionId);
  if (!submission) throw new Error(`Artifact Review Submission not found: ${round.submissionId}`);
  const contract = buildAgentReviewContract(input.context);
  const step = currentStep(run);
  if ((!step || step.id !== review.stepId) && !explorationReviewIdentity(review.id)) {
    throw new Error(`Artifact Review current Step is unavailable: ${review.stepId}`);
  }
  const systemPrompt = run.controlPlane?.actors[assignment.actorId]?.systemPrompt;
  const rolePrompts = systemPrompt ? [systemPrompt] : [];
  const locale = input.locale ?? "zh-CN";
  const permissions = permissionLines(input.context, locale);
  if (assignment.nodeTree) {
    const firstMessage = renderPrompt("acp.review-v3.initial", locale, initialModel(input.context, permissions));
    // Only a new continuous session says its directory outlives this review; round mode renders as before.
    const systemPrompt = renderPrompt("acp.review-v3.system", locale, { rolePrompts, unrestricted, ...(input.continuous ? { continuous: true } : {}) });
    return { systemPrompt, firstMessage };
  }
  if (!step) throw new Error("Review node state is unavailable");
  const promptId = input.promptVersion === "artifact-review-v1"
    ? "acp.artifact-review.initial"
    : "acp.artifact-review.initial-v2";
  return { firstMessage: renderPrompt(promptId, locale, {
    unrestricted,
    rolePrompts,
    contract: {
      actionInstruction: contract.action.instruction,
      procedureAsserts: activeProcedureAssertTrees(run).flatMap((tree) => renderEffectiveRuleTree(tree, locale)),
      actionAsserts: renderEffectiveRuleTree(step.assertTree, locale),
      suggestions: renderEffectiveRuleTree(step.suggestTree, locale),
      details: contract.action.details,
      artifact: {
        name: contract.artifact.name,
        type: contract.artifact.type ?? (locale === "zh-CN" ? "未指定" : "unspecified"),
        format: formatArtifactFormat(contract.artifact.format),
        schema: summarizeAgentReviewSchema(step.schema),
        modelTarget: contract.artifact.modelTarget,
        final: contract.artifact.final,
        reviewPolicy: contract.artifact.review ?? (locale === "zh-CN" ? "无" : "none")
      }
    },
    earlierArtifacts: submission.contextArtifacts.map((item) => ({
      stepId: item.stepId,
      artifactName: item.artifact.name
    })),
    permissions
  }) };
}

function permissionLines(context: ArtifactReviewAgentContext, locale: PromptLocale) {
  return context.assignment.permissions.map((permission) => {
    const definition = context.run.controlPlane?.permissionCatalog.definitions.find((candidate) => candidate.id === permission);
    return {
      id: permission,
      description: definition?.descriptions[locale]
        ?? definition?.descriptions.en
        ?? (locale === "zh-CN" ? "本次产物评审已授予此权限。" : "Permission granted for this Artifact Review.")
    };
  });
}

/**
 * The commands that read the candidate. A follow-up message lands in a session directory that still holds earlier
 * exports, so it exports to a file named after the round (unique per review and round) instead of `candidate.<ext>`.
 */
function subjectCommands(context: ArtifactReviewAgentContext, followUp = false) {
  const contract = buildAgentReviewContract(context);
  const assignmentOption = `--assignment ${context.assignment.id}`;
  const extension = contract.artifact.format?.name === "markdown" ? "md" : "txt";
  const file = followUp ? `candidate-${context.round.id}.${extension}` : `candidate.${extension}`;
  return {
    name: contract.artifact.name,
    format: formatArtifactFormat(contract.artifact.format),
    readCommand: reviewerCommand(`run artifact show ${assignmentOption} --out ${file}`),
    contractCommand: reviewerCommand(`run artifact contract show ${assignmentOption}`),
    revisionCommand: reviewerCommand(`run artifact show ${assignmentOption}`)
  };
}

/** The v3 first-message model; a continuous session entering a new review (5c) reuses it as its task. */
function initialModel(context: ArtifactReviewAgentContext, permissions: ReturnType<typeof permissionLines>, followUp = false): ReviewerInitialPromptModel {
  const { run, review, round, assignment } = context;
  const submission = review.submissions.find((candidate) => candidate.id === round.submissionId)!;
  // Premises are the accepted Artifacts the candidate depends on directly and the Externals they and the
  // candidate cite. The message names one command that lists them; the Reviewer decides what to read.
  const present = submission.contextArtifacts.length > 0 || (submission.contextExternals?.length ?? 0) > 0;
  const subject = subjectCommands(context, followUp);
  return {
    ...reviewNodePromptModel(reviewNodeView(assignment, assignment.draft.comments, { status: assignment.status })),
    permissions,
    subject: { ...subject, revised: Boolean(submission.revisionSummary) },
    premises: { present, command: reviewerCommand(`run review assignment show --assignment ${assignment.id}`) },
    ...((run.memorySnapshot || run.frozenMemoryRunId) ? { memoryRunId: run.id } : {})
  };
}

/** At most this many own comments are listed one by one in a new round's follow-up (5a); above it, counts and a read command. */
export const FOLLOW_UP_COMMENT_LIST_LIMIT = 10;
const FOLLOW_UP_COMMENT_SUMMARY_LENGTH = 120;

export type OwnEarlierRound = {
  roundId: string; sequence: number; current: { sequence: number; version: number };
  vote?: string; summary?: string;
  comments: Array<{ commentId?: string; body: string; severity?: string; disposition?: string; note?: string; validationSummary?: string }>;
  requestChanges: string[]; runnerDecision?: string;
};

/**
 * The first message of a resumed continuous session (v3 node reviews only): 5a for a later round of a review this
 * session saw, 5b for the same round again, 5c for a review the session has not seen.
 */
export function buildArtifactReviewerFollowUp(input: {
  context: ArtifactReviewAgentContext;
  locale: PromptLocale;
  kind: "round" | "retry" | "step";
  /** 5a only: the participant's own previous round of this review. */
  previous?: OwnEarlierRound;
}): string {
  const { context, locale } = input;
  if (!context.assignment.nodeTree) throw new Error("agent_prompt_version_unsupported: continuous sessions need node reviews");
  if (input.kind === "step") return renderPrompt("acp.review-v3.follow-up-step", locale, initialModel(context, permissionLines(context, locale), true));
  if (input.kind === "retry") {
    const view = reviewNodePromptModel(reviewNodeView(context.assignment, context.assignment.draft.comments, { status: context.assignment.status }));
    if (!view.progress) throw new Error("Review node progress is unavailable");
    return renderPrompt("acp.review-v3.follow-up-retry", locale, { progress: view.progress });
  }
  const previous = input.previous;
  if (!previous) throw new Error("The previous round is required for a new round's follow-up");
  const { subject, submission } = { subject: subjectCommands(context, true), submission: context.review.submissions.find(s => s.id === context.round.submissionId) };
  const listed = previous.comments.length <= FOLLOW_UP_COMMENT_LIST_LIMIT;
  const counts = new Map<string, number>();
  for (const comment of previous.comments) counts.set(comment.disposition ?? "undisposed", (counts.get(comment.disposition ?? "undisposed") ?? 0) + 1);
  return renderPrompt("acp.review-v3.follow-up-round", locale, {
    round: previous.current,
    subject: { name: subject.name, format: subject.format, readCommand: subject.readCommand, contractCommand: subject.contractCommand },
    ...(submission?.revisionSummary ? { revision: submission.revisionSummary.body } : {}),
    previous: {
      sequence: previous.sequence,
      ...(previous.vote ? { vote: previous.vote } : {}), ...(previous.summary ? { summary: previous.summary } : {}),
      requestChanges: previous.requestChanges,
      ...(previous.runnerDecision ? { runnerDecision: previous.runnerDecision } : {}),
      comments: {
        total: previous.comments.length,
        listed: listed ? previous.comments.map(comment => ({
          summary: firstLine(comment.body),
          ...(comment.disposition ? { disposition: comment.disposition } : {}),
          ...(comment.note ? { note: comment.note } : {}),
          ...(comment.validationSummary ? { validation: comment.validationSummary } : {})
        })) : [],
        counts: listed ? [] : [...counts].map(([disposition, count]) => ({ disposition, count })),
        readCommand: reviewerCommand(`run review show --round ${previous.roundId}`)
      }
    }
  });
}

/** The first line of a comment, cut to the summary length. */
function firstLine(body: string): string {
  const line = body.trim().split(/\r?\n/, 1)[0] ?? "";
  const characters = [...line];
  return characters.length > FOLLOW_UP_COMMENT_SUMMARY_LENGTH ? `${characters.slice(0, FOLLOW_UP_COMMENT_SUMMARY_LENGTH - 1).join("")}…` : line;
}

export function buildArtifactReviewerReminder(
  locale: PromptLocale,
  promptVersion: string,
  access: { permissionControl: ReviewerPermissionControl; permissionDenied?: boolean }
): string {
  const permissionDenied = access.permissionDenied ?? false;
  if (promptVersion === "artifact-review-v3") {
    return renderPrompt("acp.review-v3.reminder", locale, { permissionDenied });
  }
  return renderPrompt(
    promptVersion === "artifact-review-v1"
      ? "acp.artifact-review.reminder"
      : "acp.artifact-review.reminder-v2",
    locale,
    { permissionDenied }
  );
}
