import { reviewerCommand } from "./reviewer-invocation.js";
import { explorationReviewIdentity } from "../context_control/exploration-review.js";
import { reviewNodeView } from "../review-nodes.js";
import { reviewNodePromptModel } from "../prompts/review-nodes.js";
import type { ArtifactReviewAgentContext } from "../run/state.js";
import { currentStep } from "../run/state.js";
import { renderPrompt, type PromptLocale } from "../prompts/index.js";
import type { ReviewerPermissionControl } from "./providers/index.js";
import { buildAgentReviewContract, formatArtifactFormat } from "./review-contract.js";

/**
 * What a Reviewer Agent is told at launch. `systemPrompt` holds the Actor's role
 * prompt and the fixed review boundaries; it is delivered exactly once, as the ACP session
 * system prompt when the Agent supports it and otherwise ahead of `firstMessage`.
 */
export type ArtifactReviewerPrompt = { systemPrompt: string; firstMessage: string };

export async function buildArtifactReviewerPrompt(input: {
  context: ArtifactReviewAgentContext;
  locale?: PromptLocale;
  /** How the Provider governs operations outside the default directory. */
  permissionControl: ReviewerPermissionControl;
}): Promise<ArtifactReviewerPrompt> {
  const unrestricted = input.permissionControl === "unrestricted";
  const { run, review, round, assignment } = input.context;
  const submission = review.submissions.find((candidate) => candidate.id === round.submissionId);
  if (!submission) throw new Error(`Artifact Review Submission not found: ${round.submissionId}`);
  const contract = buildAgentReviewContract(input.context);
  const step = currentStep(run);
  if ((!step || step.id !== review.stepId) && !explorationReviewIdentity(review.id)) {
    throw new Error(`Artifact Review current Step is unavailable: ${review.stepId}`);
  }
  const actorPrompt = run.controlPlane?.actors[assignment.actorId]?.systemPrompt;
  const rolePrompts = actorPrompt ? [actorPrompt] : [];
  const locale = input.locale ?? "zh-CN";
  const permissions = assignment.permissions.map((permission) => {
    const definition = run.controlPlane?.permissionCatalog.definitions.find((candidate) => candidate.id === permission);
    return {
      id: permission,
      description: definition?.descriptions[locale]
        ?? definition?.descriptions.en
        ?? (locale === "zh-CN" ? "本次产物评审已授予此权限。" : "Permission granted for this Artifact Review.")
    };
  });
  // Every Agent Review has progressive Review nodes; the historical flow protocol is retired.
  if (!assignment.nodeTree) throw new Error("Review node state is unavailable");
  const assignmentOption = `--assignment ${assignment.id}`;
  // Premises are the accepted Artifacts the candidate depends on directly and the Externals they and the
  // candidate cite. The message names one command that lists them; the Reviewer decides what to read.
  const present = submission.contextArtifacts.length > 0 || (submission.contextExternals?.length ?? 0) > 0;
  const extension = contract.artifact.format?.name === "markdown" ? "md" : "txt";
  const firstMessage = renderPrompt("acp.review-v3.initial", locale, {
    ...reviewNodePromptModel(reviewNodeView(assignment, assignment.draft.comments, { status: assignment.status })),
    permissions,
    subject: {
      name: contract.artifact.name,
      format: formatArtifactFormat(contract.artifact.format),
      readCommand: reviewerCommand(`run artifact show ${assignmentOption} --out candidate.${extension}`),
      contractCommand: reviewerCommand(`run artifact contract show ${assignmentOption}`),
      revised: Boolean(submission.revisionSummary),
      revisionCommand: reviewerCommand(`run artifact show ${assignmentOption}`)
    },
    premises: { present, command: reviewerCommand(`run review assignment show ${assignmentOption}`) },
    ...((run.memorySnapshot || run.frozenMemoryRunId) ? { memoryRunId: run.id } : {})
  });
  const systemPrompt = renderPrompt("acp.review-v3.system", locale, { rolePrompts, unrestricted });
  return { systemPrompt, firstMessage };
}

export function buildArtifactReviewerReminder(
  locale: PromptLocale,
  access: { permissionControl: ReviewerPermissionControl; permissionDenied?: boolean }
): string {
  return renderPrompt("acp.review-v3.reminder", locale, { permissionDenied: access.permissionDenied ?? false });
}
