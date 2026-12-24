import { defaultContextContinuity, isContextContinuity, isSessionContinuity, type ContextContinuity, type ControlPlaneActor, type SessionContinuity } from "../control-plane/index.js";
import type { ReviewRound, Run } from "./types.js";

/**
 * Reviewer context continuity, read-time normalized in one place: a Runner, a Human or an unknown participant
 * always reads as `round`. A Run freezes only the values set explicitly (Run override or Project configuration);
 * an Agent participant without one uses the default. A Run started before continuity existed has no
 * participants at all and keeps reading `round`, without any migration.
 */

/** The value an Agent participant uses from the next round on in this Run. */
export function participantContinuity(run: Pick<Run, "reviewConfig" | "permissionConfig">, actorId: string): ContextContinuity {
  const actor = run.permissionConfig?.actors[actorId];
  if (actor?.kind !== "agent") return "round";
  const participants = run.reviewConfig?.participants;
  const value = participants?.[actorId]?.contextContinuity;
  if (isContextContinuity(value)) return value;
  return participants ? defaultContextContinuity : "round";
}

/**
 * Whether the participant runs on the default rather than an explicit value. Only then may a continuous Attempt
 * whose Provider turns out not to declare session resume fall back to `round`; an explicit value fails instead.
 */
export function participantUsesDefault(run: Pick<Run, "reviewConfig" | "permissionConfig">, actorId: string): boolean {
  const participants = run.reviewConfig?.participants;
  return run.permissionConfig?.actors[actorId]?.kind === "agent" && participants !== undefined && !isContextContinuity(participants[actorId]?.contextContinuity);
}

/** The value frozen for one participant when the round opened. */
export function roundContinuity(round: Pick<ReviewRound, "reviewConfig">, actorId: string): ContextContinuity {
  const reviewer = round.reviewConfig.reviewers[actorId];
  if (reviewer?.kind !== "agent") return "round";
  return isSessionContinuity(reviewer.contextContinuity) ? reviewer.contextContinuity : "round";
}

/**
 * The values frozen when a Run starts: the Run-level override, else the Project's value, for the Agent participants
 * that have one. The others are left out and use the default (`review`).
 */
export function freezeParticipants(actors: Record<string, ControlPlaneActor>, overrides: Record<string, { contextContinuity: ContextContinuity }> = {}): Record<string, { contextContinuity: ContextContinuity }> {
  const frozen: Record<string, { contextContinuity: ContextContinuity }> = {};
  for (const [id, actor] of Object.entries(actors).sort(([a], [b]) => a.localeCompare(b))) {
    if (actor.kind !== "agent") continue;
    const value = overrides[id]?.contextContinuity ?? actor.agent.contextContinuity;
    if (value) frozen[id] = { contextContinuity: value };
  }
  return frozen;
}

/** The field a round freezes for one reviewer; `round` is written as absence. */
export function frozenRoundContinuity(run: Pick<Run, "reviewConfig" | "permissionConfig">, actorId: string): { contextContinuity?: SessionContinuity; contextContinuityDefaulted?: boolean } {
  const value = participantContinuity(run, actorId);
  // A later binding change must not alter fallback eligibility on a retry of this round.
  return value === "round" ? {} : { contextContinuity: value, contextContinuityDefaulted: participantUsesDefault(run, actorId) };
}

/**
 * The mode one Attempt runs in: the round's frozen value. The single exception is a retry within the round
 * (an earlier Attempt of the participant exists) while the Run's current value is `round`: that retry already
 * runs as `round`. Changing between the two continuous modes takes effect only from the next round.
 */
export function effectiveContinuity(input: { frozen: ContextContinuity; current: ContextContinuity; earlierAttempt: boolean }): ContextContinuity {
  if (input.earlierAttempt && input.current === "round") return "round";
  return input.frozen;
}

/** Whether a session of the given mode has ended, given the Run's state now. */
export function reviewSessionEnded(session: { mode: SessionContinuity; stepId?: string }, state: { runRunning: boolean; openStepIds: ReadonlySet<string> }): boolean {
  if (!state.runRunning) return true;
  if (session.mode === "run") return false;
  // A review session ends once its Step has passed its review or no longer is effective (superseded by rewind).
  return !session.stepId || !state.openStepIds.has(session.stepId);
}

/** One review a session has already handled. */
export type ReviewSessionEntry = { stepId: string; roundId: string; attemptId: string };

/**
 * What the next message of a session says:
 * - `initial`: a new session, which gets the first review message;
 * - `retry` (5b): the same round enters the session again;
 * - `round` (5a): the participant reviewed an earlier round of this Step in this session; `previousRoundId` is the latest;
 * - `step` (5c): a review this session has not seen (only in `run` mode).
 */
export type FollowUpKind = { kind: "initial" } | { kind: "retry" } | { kind: "round"; previousRoundId: string } | { kind: "step" };

export function followUpKind(entries: readonly ReviewSessionEntry[], current: { stepId: string; roundId: string }): FollowUpKind {
  if (!entries.length) return { kind: "initial" };
  if (entries.some(entry => entry.stepId === current.stepId && entry.roundId === current.roundId)) return { kind: "retry" };
  const previous = entries.filter(entry => entry.stepId === current.stepId).at(-1);
  return previous ? { kind: "round", previousRoundId: previous.roundId } : { kind: "step" };
}
