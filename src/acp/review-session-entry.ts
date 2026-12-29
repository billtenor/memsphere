import { createReviewDirectory, directoryIdentity } from "./review-directory.js";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { SessionContinuity } from "../control-plane/index.js";
import type { ReviewSessionEntry } from "../context_control/review-continuity.js";
import { captureProcessIdentity, tracksProcessIdentity } from "../context_control/review-process.js";
import type { ReviewSessionSweepState } from "../context_control/runtime.js";
import {
  REVIEW_SESSION_DIRECTORY_PREFIX, addSession, enqueueTicket, headSession, holderTicket, knowsSession, releaseTickets, reviewSessionKey, staleTickets,
  type RegisteredSession, type ReviewSessionKey, type ReviewSessionRegistry
} from "./review-session-registry.js";

/** How often a queued Attempt checks whether it holds its session. */
export const REVIEW_SESSION_POLL_MS = 1_000;

/** Another participant Attempt in the same Run, as the cross-machine guard reads it. */
export type ContinuityAttempt = { stepId: string; roundId: string; attemptId: string; createdAt: string; continuity?: SessionContinuity; sessionId?: string };

export type SessionEntryInput = {
  registry: ReviewSessionRegistry;
  mode: SessionContinuity;
  runId: string; stepId: string; roundId: string; actorId: string; attemptId: string; reviewHandle: string;
  provider: string;
  /** Session directories are created under `<callerDirectory>/tmp`, like round-mode Attempt directories. */
  callerDirectory: string;
  otherAttempts: ContinuityAttempt[];
  signal: AbortSignal;
  /** Called when the review holding the session changes while this Attempt waits; undefined once it enters. */
  onWait(holder: { stepId: string; roundId: string } | undefined): Promise<void>;
  /** Store facts needed to judge stale tickets where process identities cannot be tracked. */
  readState(): Promise<ReviewSessionSweepState>;
  pollMs?: number;
  platform?: NodeJS.Platform;
};

export type EnteredSession = {
  key: ReviewSessionKey;
  session: RegisteredSession;
  /** The ACP session to resume; absent when the session is started anew. */
  resume?: string;
  /** Reviews this session handled before this Attempt. */
  entries: ReviewSessionEntry[];
};

/**
 * Queues the Attempt on its session key and waits FIFO until it holds the session, then resolves the session:
 * resume the open (or bound) one, fail when the session should exist but is not on this machine, else create one.
 * The ticket stays queued afterwards; `leaveSession` removes it once the Provider process tree has stopped.
 */
export async function enterReviewSession(input: SessionEntryInput): Promise<EnteredSession> {
  const key = reviewSessionKey(input, input.mode);
  const identity = tracksProcessIdentity(input.platform) ? await captureProcessIdentity(process.pid) : undefined;
  let queued = false, holder: { stepId: string; roundId: string } | undefined;
  for (;;) {
    input.signal.throwIfAborted();
    const attemptEndedAt = tracksProcessIdentity(input.platform) ? {} : (await input.readState()).attemptEndedAt;
    const outcome = await input.registry.update(key, async (record): Promise<EntryOutcome> => {
      if (!queued) {
        enqueueTicket(record, { reviewHandle: input.reviewHandle, stepId: input.stepId, roundId: input.roundId, attemptId: input.attemptId,
          pid: process.pid, ...(identity ? { identity } : {}), enqueuedAt: new Date().toISOString() });
        queued = true;
      }
      const stale = await staleTickets(record, { attemptEndedAt, now: Date.now(), platform: input.platform });
      stale.delete(input.attemptId);
      await releaseTickets(record, stale);
      const head = holderTicket(record)!;
      if (head.attemptId !== input.attemptId) return { wait: { stepId: head.stepId, roundId: head.roundId } };
      const session = headSession(record, input.attemptId);
      if (session) {
        if (!(await directoryExists(session.directory))) return { failure: `the session directory no longer exists: ${session.directory}` };
        const original = session.directoryIdentity;
        if (original && await directoryIdentity(session.directory).catch(() => undefined) !== original)
          return { failure: "the session directory was replaced" };
        return { entered: { key, session: structuredClone(session), ...(session.sessionId ? { resume: session.sessionId } : {}), entries: [...session.entries] } };
      }
      const previous = previousSession(input);
      if (previous && !knowsSession(record, previous)) return { failure: `session ${previous} is not on this machine` };
      const root = join(input.callerDirectory, "tmp");
      await mkdir(root, { recursive: true });
      const { directory, identity: directoryId } = await createReviewDirectory(join(root, REVIEW_SESSION_DIRECTORY_PREFIX));
      const created = addSession(record, input.attemptId, { directory, directoryIdentity: directoryId, provider: input.provider, mode: input.mode,
        ...(input.mode === "review" ? { stepId: input.stepId } : {}) });
      return { entered: { key, session: structuredClone(created), entries: [] } };
    }, { create: true });
    if (!outcome) throw new Error("review_session_registry_unavailable");
    if ("failure" in outcome) throw new Error(`agent_session_resume_failed: ${outcome.failure}`);
    if ("entered" in outcome) {
      if (holder) await input.onWait(undefined);
      return outcome.entered;
    }
    if (!holder || holder.stepId !== outcome.wait.stepId || holder.roundId !== outcome.wait.roundId) {
      holder = outcome.wait;
      await input.onWait(holder);
    }
    await delay(input.pollMs ?? REVIEW_SESSION_POLL_MS, undefined, { signal: input.signal });
  }
}

type EntryOutcome = { wait: { stepId: string; roundId: string } } | { failure: string } | { entered: EnteredSession };

/** Records the ACP session id of a session and the review now entering it. */
export async function recordSessionEntry(registry: ReviewSessionRegistry, entered: EnteredSession, sessionId: string, entry: ReviewSessionEntry, providerIdentity?: string): Promise<void> {
  await registry.update(entered.key, async record => {
    const session = record.sessions.find(candidate => candidate.localId === entered.session.localId);
    const head = holderTicket(record);
    if (!session || !head || head.attemptId !== entry.attemptId || head.session !== session.localId
      || head.stepId !== entry.stepId || head.roundId !== entry.roundId || !sessionId
      || (session.sessionId && session.sessionId !== sessionId))
      throw new Error("review_session_conflict: session entry no longer owns its ticket");
    if (!session.sessionId) {
      // A failed launch may have reserved the directory without creating a usable ACP session.
      session.createdByAttemptId = entry.attemptId;
      session.sessionId = sessionId;
      if (session.directoryIdentity) {
        if (await directoryIdentity(session.directory).catch(() => undefined) !== session.directoryIdentity)
          throw new Error("review_session_conflict: directory changed");
        if (providerIdentity) session.providerIdentity = providerIdentity;
      }
    }
    if (!session.entries.some(existing => existing.attemptId === entry.attemptId)) session.entries.push(entry);
  });
}

/**
 * Leaves the queue once the Provider has stopped, then settles the key with the Run's current state: a session
 * that has ended and has no other ticket loses its directory. Returns sessions whose directory could not be removed.
 */
export async function leaveReviewSession(registry: ReviewSessionRegistry, key: ReviewSessionKey, attemptId: string, readState: () => Promise<ReviewSessionSweepState>): Promise<RegisteredSession[]> {
  await registry.update(key, record => releaseTickets(record, new Set([attemptId])));
  return registry.settle(key, await readState());
}

/**
 * Ends the participant's sessions whose scope overlaps this Attempt but whose mode differs from the mode it runs in:
 * `round` ends both, `review` ends the Run session, `run` ends this Step's review session.
 */
export async function endOverlappingSessions(registry: ReviewSessionRegistry, input: { runId: string; stepId: string; actorId: string }, mode: SessionContinuity | "round"): Promise<RegisteredSession[]> {
  const pending: RegisteredSession[] = [];
  for (const other of ["review", "run"] as const) if (other !== mode) pending.push(...await registry.endSession(reviewSessionKey(input, other), "mode_changed"));
  return pending;
}

/** The session the participant's latest Attempt in this scope and mode ran in, if any. */
function previousSession(input: SessionEntryInput): string | undefined {
  return input.otherAttempts
    .filter(attempt => attempt.continuity === input.mode && attempt.sessionId && (input.mode === "run" || attempt.stepId === input.stepId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1)?.sessionId;
}

async function directoryExists(path: string): Promise<boolean> {
  try { return (await stat(path)).isDirectory(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}
