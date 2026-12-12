import { reviewerCommand } from "./reviewer-invocation.js";
import { explorationReviewIdentity, isModelReviewHandle } from "../context_control/exploration-review.js";
import { reviewNodeView } from "../review-nodes.js";
import { reviewNodePromptModel } from "../prompts/review-nodes.js";
import type { ArtifactReviewAgentContext } from "../run/store.js";
import { activeProcedureAssertTrees, currentStep, renderEffectiveRuleTree } from "../run/store.js";
import { renderPrompt, type PromptLocale } from "../prompts/index.js";
import type { ReviewerPermissionControl } from "./providers/index.js";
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
  const permissions = assignment.permissions.map((permission) => {
    const definition = run.controlPlane?.permissionCatalog.definitions.find((candidate) => candidate.id === permission);
    return {
      id: permission,
      description: definition?.descriptions[locale]
        ?? definition?.descriptions.en
        ?? (locale === "zh-CN" ? "本次产物评审已授予此权限。" : "Permission granted for this Artifact Review.")
    };
  });
  if (assignment.nodeTree) {
    const graph = isModelReviewHandle(review.id);
    const assignmentOption = `--assignment ${assignment.id}`;
    // Premises: the accepted upstream Artifacts and every External the candidate depends on,
    // exactly the material set frozen for this Submission. Externals are listed oldest first so a
    // later premise on the same matter reads as the one that wins.
    const premises = [
      ...submission.contextArtifacts.map((material, index) => ({
        name: material.artifact.name,
        source: `Step ${material.stepId}`,
        readCommand: graph && material.artifactId
          ? reviewerCommand(`run artifact show --run ${run.id} --artifact ${material.artifactId} --out ${material.artifactId}.txt`)
          : reviewerCommand(`run artifact show --step ${JSON.stringify(material.stepId)} --out context-${index}.txt`)
      })),
      ...[...(submission.contextExternals ?? [])]
        .sort((left, right) => left.capturedAt.localeCompare(right.capturedAt))
        .map((external) => ({
          name: external.source,
          source: `External ${external.externalId}, ${external.capturedAt}`,
          readCommand: reviewerCommand(`run external show --run ${run.id} --external ${external.externalId} --out ${external.externalId}.txt`)
        }))
    ];
    const firstMessage = renderPrompt("acp.review-v3.initial", locale, {
      ...reviewNodePromptModel(reviewNodeView(assignment, assignment.draft.comments, { status: assignment.status })),
      permissions,
      subject: {
        name: contract.artifact.name,
        format: formatArtifactFormat(contract.artifact.format),
        readCommand: reviewerCommand(`run artifact show ${assignmentOption}`),
        contractCommand: reviewerCommand(`run artifact contract show ${assignmentOption}`),
        revised: Boolean(submission.revisionSummary),
        assignmentCommand: reviewerCommand(`run review assignment show ${assignmentOption}`)
      },
      premises,
      ...((run.memorySnapshot || run.frozenMemoryRunId) ? { memoryRunId: run.id } : {})
    });
    const systemPrompt = renderPrompt("acp.review-v3.system", locale, { rolePrompts, unrestricted });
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
