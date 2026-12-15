/**
 * Context continuity of an Agent participant: how far one Reviewer ACP session reaches.
 * - `round`: every review round (and every retry) starts a new session in a new, empty directory;
 * - `review`: every round of one Step's review resumes the same session, until that review ends;
 * - `run`: every review of the participant in one Run resumes the same session, until the Run ends.
 * Runner self-checks and Human reviewers have no session and therefore no continuity.
 */
export const contextContinuityModes = ["round", "review", "run"] as const;
export type ContextContinuity = typeof contextContinuityModes[number];
/** The modes that keep a session beyond one round. */
export type SessionContinuity = Exclude<ContextContinuity, "round">;

export const CONTEXT_CONTINUITY_UNSUPPORTED = "CONTEXT_CONTINUITY_UNSUPPORTED";

export function isContextContinuity(value: unknown): value is ContextContinuity {
  return typeof value === "string" && (contextContinuityModes as readonly string[]).includes(value);
}

export function isSessionContinuity(value: unknown): value is SessionContinuity {
  return value === "review" || value === "run";
}

/**
 * Whether a Provider type may be configured with a continuous mode. This is the configuration rule only;
 * a launch still needs the Provider to declare session resume in `initialize`. Traex is not supported yet:
 * its session resume cannot be verified in the current test environment.
 */
export function providerSupportsContextContinuity(providerType: string): boolean {
  return providerType !== "traex";
}

/**
 * The value an Agent participant uses when neither the Project nor the Run sets one: `review`, or `round` for a
 * Provider that cannot resume a session. Runs started before continuity existed froze no value and keep reading
 * `round` (see context_control/review-continuity.ts).
 */
export function defaultContextContinuity(providerType: string): ContextContinuity {
  return providerSupportsContextContinuity(providerType) ? "review" : "round";
}

/** The reason a configuration is rejected when it gives an unsupported Provider a continuous mode. */
export function contextContinuityUnsupportedReason(actorId: string, providerType: string): string {
  return `${CONTEXT_CONTINUITY_UNSUPPORTED}: context continuity is not supported yet for the ${providerType} Provider of Actor ${actorId}; only round is available`;
}

/** The value a configuration surface shows for an Agent participant whose Provider cannot use continuous modes. */
export const CONTEXT_CONTINUITY_UNSUPPORTED_DISPLAY = "unsupported";
