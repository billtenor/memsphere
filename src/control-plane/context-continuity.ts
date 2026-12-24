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

export const defaultContextContinuity: ContextContinuity = "review";

export function isContextContinuity(value: unknown): value is ContextContinuity {
  return typeof value === "string" && (contextContinuityModes as readonly string[]).includes(value);
}

export function isSessionContinuity(value: unknown): value is SessionContinuity {
  return value === "review" || value === "run";
}
