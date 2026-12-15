import { listDecisionPolicyDefinitions, type ControlPlaneActor, type ControlPlaneSnapshot, type RunReviewConfiguration } from "./index.js";
import { CONTEXT_CONTINUITY_UNSUPPORTED, CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY, contextContinuityModes, contextContinuityUnsupportedReason, defaultContextContinuity, isContextContinuity, providerSupportsContextContinuity } from "./context-continuity.js";
import type { RunProcedureTemplate, RunReviewPreflight, RunStep } from "../procedure-steps/types.js";

/** Review configuration preflight shared by flow and graph Run start; it reads only compiled step templates. */

export class RunReviewConfigurationRequired extends Error {
  constructor(readonly preflight: RunReviewPreflight) {
    super(`Review configuration is required:\n${JSON.stringify(preflight, null, 2)}`);
  }
}

export class RunReviewControlPlaneRequired extends Error {
  readonly code = "CONTROL_PLANE_REQUIRED";
}

/**
 * Graph Runs may bind the reserved `runner` id to a Review Slot; flow Runs keep Actor-only bindings.
 * `participants` (graph only) carries the live Project Actors, whose default context continuity is not part of the
 * frozen snapshot; flow Runs reject a configured `participants` section.
 */
export type RunReviewBindingOptions = { runnerBinding?: boolean; participants?: { actors: Record<string, ControlPlaneActor> } };
const RUNNER_BINDING_ID = "runner";
const RUNNER_SELF_CHECK_PERMISSIONS = ["artifact.read", "decision.decide"];
const runnerCanSelfCheck = (snapshot: ControlPlaneSnapshot | undefined) =>
  !!snapshot && RUNNER_SELF_CHECK_PERMISSIONS.every((permission) => snapshot.runner.permissions.includes(permission as never));

export function buildRunReviewPreflight(
  procedureSnapshots: Record<string, RunProcedureTemplate>,
  snapshot: ControlPlaneSnapshot | undefined,
  options: RunReviewBindingOptions = {}
): RunReviewPreflight {
  const templates = [...new Map(
    Object.values(procedureSnapshots).map((template) => [template.memoryName, template])
  ).values()];
  const reviews: RunReviewPreflight["reviews"] = [];
  const slots = new Map<string, RunReviewPreflight["slots"][number]>();
  const policies = (snapshot?.decisionPolicyCatalog.definitions ?? listDecisionPolicyDefinitions())
    .map((policy) => policy.id);
  for (const template of templates) {
    for (const step of flattenRunSteps(template.steps)) {
      if (!step.artifact || !step.reviewSlots?.length) continue;
      const scope = `${template.memoryName}#${step.id}`;
      reviews.push({ scope, artifact: step.artifact, slots: [...step.reviewSlots], policies });
      for (const name of step.reviewSlots) {
        const key = `${template.memoryName}::${name}`;
        slots.set(key, { key, procedure: template.memoryName, name });
      }
    }
  }
  const actors: RunReviewPreflight["actors"] = Object.entries(snapshot?.actors ?? {}).map(([id, actor]) => ({
    id,
    name: actor.name,
    kind: actor.kind,
    permissions: [...actor.permissions],
    ...(options.participants && actor.kind === "agent" ? {
      contextContinuity: providerSupportsContextContinuity(actor.agent.providerType) ? projectDefault(options.participants.actors[id]) : CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY
    } : {})
  }));
  if (options.runnerBinding && runnerCanSelfCheck(snapshot)) {
    actors.push({ id: RUNNER_BINDING_ID, name: "Runner", kind: "runner", permissions: [...snapshot!.runner.permissions] });
  }
  const defaultPolicy = policies[0] ?? "artifact_acceptance.unanimous";
  const defaultActor = actors[0]?.id;
  return {
    reviews: reviews.sort((left, right) => left.scope.localeCompare(right.scope)),
    slots: [...slots.values()].sort((left, right) => left.key.localeCompare(right.key)),
    actors,
    example: {
      reviews: Object.fromEntries(reviews.map((review) => [
        review.scope,
        { policy: defaultPolicy }
      ])),
      slots: Object.fromEntries([...slots.keys()].map((key) => [
        key,
        defaultActor ? { actors: [defaultActor] } : { skip: true }
      ]))
    }
  };
}

export function validateRunReviewConfiguration(
  preflight: RunReviewPreflight,
  configuration: RunReviewConfiguration | undefined,
  snapshot: ControlPlaneSnapshot | undefined,
  actorErrors?: ReadonlyMap<string, string>,
  options: RunReviewBindingOptions = {}
): RunReviewConfiguration | undefined {
  if (!preflight.reviews.length) return undefined;
  if (!configuration) throw new RunReviewConfigurationRequired(preflight);
  const issues: string[] = [];
  const requiredReviews = new Map(preflight.reviews.map((review) => [review.scope, review]));
  const requiredSlots = new Set(preflight.slots.map((slot) => slot.key));
  for (const [scope, preflightReview] of requiredReviews) {
    const review = configuration.reviews[scope];
    if (!review) {
      issues.push(`reviews.${scope}: required`);
      continue;
    }
    if (!preflightReview.policies.includes(review.policy)) {
      issues.push(`reviews.${scope}.policy: unknown Decision Policy id ${review.policy}`);
    }
  }
  for (const scope of Object.keys(configuration.reviews)) {
    if (!requiredReviews.has(scope)) issues.push(`reviews.${scope}: unknown Review scope`);
  }
  const actorBoundSlots: string[] = [];
  for (const key of requiredSlots) {
    const binding = configuration.slots[key];
    if (!binding) {
      issues.push(`slots.${key}: bind actors or set skip`);
      continue;
    }
    if ("actorIds" in binding) {
      actorBoundSlots.push(key);
      if (!binding.actorIds.length) issues.push(`slots.${key}.actors: at least one Actor is required`);
      const seenActorIds = new Set<string>();
      for (const [index, actorId] of binding.actorIds.entries()) {
        if (seenActorIds.has(actorId)) {
          issues.push(`slots.${key}.actors[${index}]: duplicate Actor id ${actorId}`);
          continue;
        }
        seenActorIds.add(actorId);
        if (options.runnerBinding && actorId === RUNNER_BINDING_ID) {
          // A Project Actor that also claims the reserved id keeps its conflict error instead of silently meaning the Runner.
          if (actorErrors?.has(actorId)) issues.push(`slots.${key}.actors: ${actorErrors.get(actorId)}`);
          else if (snapshot && !runnerCanSelfCheck(snapshot)) {
            issues.push(`slots.${key}.actors: Runner self-check requires ${RUNNER_SELF_CHECK_PERMISSIONS.join(" and ")}`);
          }
          continue;
        }
        if (snapshot && !Object.hasOwn(snapshot.actors, actorId)) {
          issues.push(`slots.${key}.actors: ${actorErrors?.get(actorId) ?? `unknown Actor id ${actorId}`}`);
        }
      }
    }
  }
  for (const key of Object.keys(configuration.slots)) {
    if (!requiredSlots.has(key)) issues.push(`slots.${key}: unknown Review Slot`);
  }
  issues.push(...participantIssues(configuration, snapshot, actorErrors, options));
  if (issues.length) {
    // A configuration whose only problem is a continuous mode for an unsupported Provider is reported as such.
    const unsupported = issues.every(issue => issue.includes(`: ${CONTEXT_CONTINUITY_UNSUPPORTED}:`));
    throw Object.assign(new Error(`Invalid Review configuration:\n- ${issues.join("\n- ")}`), { code: unsupported ? CONTEXT_CONTINUITY_UNSUPPORTED : "INVALID_ARGUMENT" });
  }
  if (!snapshot && actorBoundSlots.length) {
    throw new RunReviewControlPlaneRequired(`control_plane config is required for Actor-bound Review Slots:\n- ${actorBoundSlots.join("\n- ")}`);
  }
  return structuredClone(configuration);
}

const projectDefault = (actor: ControlPlaneActor | undefined) => actor?.kind === "agent" ? actor.agent.contextContinuity ?? defaultContextContinuity(actor.agent.providerType) : "round";

/** Run-level context continuity applies to the Agent participants of a graph Run only. */
function participantIssues(configuration: RunReviewConfiguration, snapshot: ControlPlaneSnapshot | undefined, actorErrors: ReadonlyMap<string, string> | undefined, options: RunReviewBindingOptions): string[] {
  const entries = Object.entries(configuration.participants ?? {});
  if (!entries.length) return [];
  if (!options.participants) return ["participants: participant context continuity requires a graph Run"];
  const issues: string[] = [];
  for (const [actorId, entry] of entries) {
    const path = `participants.${actorId}`;
    if (!isContextContinuity(entry.contextContinuity)) {
      issues.push(`${path}.context_continuity: expected one of ${contextContinuityModes.join(", ")}`);
      continue;
    }
    if (actorId === RUNNER_BINDING_ID) {
      issues.push(`${path}: the Runner has no context continuity`);
      continue;
    }
    const actor = snapshot?.actors[actorId];
    if (!actor) {
      issues.push(`${path}: ${actorErrors?.get(actorId) ?? `unknown Actor id ${actorId}`}`);
      continue;
    }
    if (actor.kind !== "agent") {
      issues.push(`${path}: Human Actor ${actorId} has no context continuity`);
      continue;
    }
    if (entry.contextContinuity !== "round" && !providerSupportsContextContinuity(actor.agent.providerType)) {
      issues.push(`${path}.context_continuity: ${contextContinuityUnsupportedReason(actorId, actor.agent.providerType)}`);
    }
  }
  return issues;
}

export function flattenRunSteps(steps: readonly RunStep[]): RunStep[] {
  const flattened: RunStep[] = [];
  for (const step of steps) {
    flattened.push(step);
    if (step.branches) {
      flattened.push(...flattenRunSteps(step.branches.truthy));
      flattened.push(...flattenRunSteps(step.branches.falsy));
    }
    if (step.loop) flattened.push(...flattenRunSteps(step.loop.body));
  }
  return flattened;
}
