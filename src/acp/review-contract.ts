import {
  activeProcedureAssertTrees,
  currentFrame,
  currentStep,
  type ArtifactReviewContext
} from "../run/state.js";
import { failure } from "../context_control/errors.js";
import { explorationReviewIdentity } from "../context_control/exploration-review.js";
import type { EffectiveRuleTree } from "../memory/rules.js";
import {
  toEffectiveRuleDisplayEntries,
  toEffectiveRuleDisplayValue,
  type EffectiveRuleDisplayEntry
} from "../memory/serializer.js";

export type AgentReviewContract = {
  procedure: {
    name: string;
    asserts: EffectiveRuleDisplayEntry[];
  };
  action: {
    instruction: string;
    asserts: EffectiveRuleDisplayEntry[];
    suggests: EffectiveRuleDisplayEntry[];
    details: string[];
  };
  artifact: {
    name: string;
    type?: string;
    format?: { name: string; options: Readonly<Record<string, unknown>> };
    schema?: unknown;
    final: boolean;
    review?: string;
  };
};

export function buildAgentReviewContract(context: ArtifactReviewContext): AgentReviewContract {
  if (explorationReviewIdentity(context.review.id)) {
    const { review, round } = context;
    const artifact = review.submissions.find(item => item.id === round.submissionId)?.artifact;
    if (!artifact) throw failure("REVIEW_CONTEXT_INVALID", "Frozen Review candidate contract is unavailable");
    return buildReviewContract({ procedureName: "", procedureRules: [], artifactName: artifact.name,
      step: { instruction: artifact.name, artifact: artifact.name, type: artifact.type, format: artifact.format } });
  }
  // The reviewed Step by its id, not the current one: a Review stays readable after its Run ended.
  const frame = currentFrame(context.run);
  const step = frame?.steps.find(item => item.id === context.review.stepId);
  const scope = (context.round.controlPlane ?? context.review.controlPlane).artifactScope;
  if (!step) {
    throw failure("REVIEW_CONTEXT_INVALID", `Artifact Review frozen Step is unavailable: ${scope}`);
  }
  const contract = buildReviewContract({
    procedureName: frame?.memoryName ?? context.run.procedureName,
    procedureRules: activeProcedureAssertTrees(context.run), step,
    artifactName: context.review.artifactName
  });
  if (step.frozenSchema !== undefined) contract.artifact.schema = structuredClone(step.frozenSchema);
  return contract;
}

/** The same frozen contract shape is used for candidates and accepted inputs. */
export function buildReviewContract(input: {
  procedureName: string; procedureRules: EffectiveRuleTree[];
  step: Pick<NonNullable<ReturnType<typeof currentStep>>, "instruction" | "assertTree" | "suggestTree" | "details" | "artifact" | "type" | "format" | "schema" | "final" | "reviewPolicy">;
  artifactName: string;
}): AgentReviewContract {
  const { step } = input;
  return {
    procedure: {
      name: input.procedureName,
      asserts: input.procedureRules.flatMap(toEffectiveRuleDisplayEntries)
    },
    action: {
      instruction: step.instruction,
      asserts: toEffectiveRuleDisplayEntries(step.assertTree ?? emptyRuleTree("asserts")),
      suggests: toEffectiveRuleDisplayEntries(step.suggestTree ?? emptyRuleTree("suggests")),
      details: step.details ?? []
    },
    artifact: {
      name: step.artifact ?? input.artifactName,
      type: step.type,
      format: step.format,
      schema: toEffectiveRuleDisplayValue(step.schema),
      final: step.final ?? false,
      review: step.reviewPolicy
    }
  };
}

function emptyRuleTree(channel: "asserts" | "suggests"): EffectiveRuleTree {
  return { channel, entries: [], sections: [] };
}

export function formatArtifactFormat(
  format: { name: string; options: Readonly<Record<string, unknown>> } | undefined
): string {
  if (!format) return "unspecified";
  const options = Object.entries(format.options);
  if (!options.length) return format.name;
  return `${format.name} (${options.map(([name, value]) => `${name}: ${String(value)}`).join(", ")})`;
}
