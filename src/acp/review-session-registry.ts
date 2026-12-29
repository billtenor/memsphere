import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, unlink } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withNativeFileLock } from "../file-lock.js";
import { graphReviewId } from "../context_control/graph-review.js";
import { removeReviewDirectory, workspaceId } from "./review-directory.js";
import { archiveReleasedSession, providerStopped } from "./review-archive.js";
import { AgentActivityRecorder } from "./activity.js";
import { atomicWriteJson } from "../persistence.js";
import { captureProcessIdentity, tracksProcessIdentity, type ProcessIdentity } from "../context_control/review-process.js";
import { reviewSessionEnded, type ReviewSessionEntry } from "../context_control/review-continuity.js";
import type { ReviewSessionRuntime, ReviewSessionSweepState } from "../context_control/runtime.js";
import type { SessionContinuity } from "../control-plane/index.js";

/**
 * Local registry of continuous Reviewer sessions. ACP sessions and their directories exist only on this machine, so
 * their lifecycle is recorded here, outside the shared Run records:
 * `<scopeRoot>/.runtime/review-sessions/<runId>/<keyHash>.json`, one file per session key, read and written only in
 * short critical sections under the sibling `.lock` file.
 *
 * A session key is (Run, Step, participant) in `review` mode and (Run, participant) in `run` mode. Under one key at
 * most one session is open; entries queue FIFO on it and the queue head holds the session until its Provider
 * process tree has stopped. An ended session takes no new entries, but tickets queued before the end still complete
 * in it; its directory is removed once no ticket is bound to it. Ended sessions stay as tombstones, so the
 * cross-machine guard can tell a session that ended on this machine from one this machine never had.
 */

/** The directory of a continuous session; nothing else is ever removed by the registry. */
export const REVIEW_SESSION_DIRECTORY_PREFIX = "memsphere-review-session-";
/**
 * Without process identities (Windows), a ticket whose Attempt ended longer ago than this is stale even if its pid
 * appears alive again (a recycled pid). It covers a normal Provider shutdown after its Attempt completed.
 */
export const REVIEW_SESSION_RELEASE_GRACE_MS = 60_000;

export type ReviewSessionKey = { runId: string; actorId: string; mode: SessionContinuity; stepId?: string };
export type SessionTicket = {
  reviewHandle: string; stepId: string; roundId: string; attemptId: string;
  pid: number; identity?: ProcessIdentity; enqueuedAt: string;
  /** The session this ticket runs in, bound when it was queued behind an open session or when it reached the head. */
  session?: string;
};
export type RegisteredSession = {
  localId: string; sessionId?: string; directory: string; provider: string; mode: SessionContinuity; stepId?: string;
  createdByAttemptId: string; entries: ReviewSessionEntry[];
  ended?: { at: string; reason: "run_ended" | "review_ended" | "mode_changed" };
  cleanup?: { state: "done" | "pending"; error?: string };
};
export type SessionKeyRecord = { version: 1; key: ReviewSessionKey; queue: SessionTicket[]; sessions: RegisteredSession[] };

/** The key of the session an Attempt in the given mode uses. */
export function reviewSessionKey(input: { runId: string; actorId: string; stepId: string }, mode: SessionContinuity): ReviewSessionKey {
  return mode === "review" ? { runId: input.runId, actorId: input.actorId, mode, stepId: input.stepId } : { runId: input.runId, actorId: input.actorId, mode };
}

// Pure state transitions. Every change happens inside the key's critical section.

export function emptySessionRecord(key: ReviewSessionKey): SessionKeyRecord { return { version: 1, key, queue: [], sessions: [] }; }
export function openSession(record: SessionKeyRecord): RegisteredSession | undefined { return [...record.sessions].reverse().find(session => !session.ended); }

/** Queues an Attempt; behind an open session it is bound to that session at once. Queuing twice is a no-op. */
export function enqueueTicket(record: SessionKeyRecord, ticket: Omit<SessionTicket, "session">): void {
  if (record.queue.some(queued => queued.attemptId === ticket.attemptId)) return;
  const open = openSession(record);
  record.queue.push({ ...ticket, ...(open ? { session: open.localId } : {}) });
}
export function removeTicket(record: SessionKeyRecord, attemptId: string): void { record.queue = record.queue.filter(ticket => ticket.attemptId !== attemptId); }
export function holderTicket(record: SessionKeyRecord): SessionTicket | undefined { return record.queue[0]; }

/** Change both sides of the local binding in the same registry transaction. */
export function bindLocalId(record: SessionKeyRecord, session: RegisteredSession, localId: string) {
  for (const ticket of record.queue) if (ticket.session === session.localId) ticket.session = localId;
  session.localId = localId;
}

/** Resume can touch the Provider before onSession records the Attempt. Check the departing
 * holder while its process identity is still available, even when another ticket will run next. */
export async function releaseTickets(record: SessionKeyRecord, leaving: ReadonlySet<string>) {
  const head = holderTicket(record);
  if (head?.session && leaving.has(head.attemptId)) {
    const session = record.sessions.find(candidate => candidate.localId === head.session);
    if (session?.sessionId && !session.entries.some(entry => entry.attemptId === head.attemptId)) {
      const identity = head.identity;
      const stopped = identity && identity.pid === head.pid && identity.group === head.pid
        && await providerStopped(head.pid, identity.started).catch(() => false);
      // Retain only directory ownership. Later sweeps must not infer Provider ownership from earlier entries.
      const directory = workspaceId(session.localId);
      if (!stopped && directory) bindLocalId(record, session, directory + ":");
    }
  }
  record.queue = record.queue.filter(ticket => !leaving.has(ticket.attemptId));
}

/** Ends the open session; it takes no new entries from now on. */
export function endOpenSession(record: SessionKeyRecord, at: string, reason: NonNullable<RegisteredSession["ended"]>["reason"]): RegisteredSession | undefined {
  const open = openSession(record);
  if (open) open.ended = { at, reason };
  return open;
}

/** Ended sessions whose directory may go: no ticket runs or waits in them and they are not cleaned up yet. */
export function releasableSessions(record: SessionKeyRecord): RegisteredSession[] {
  return record.sessions.filter(session => session.ended && session.cleanup?.state !== "done" && !record.queue.some(ticket => ticket.session === session.localId));
}

/** The session the head ticket runs in: the one it is bound to, else the open one; undefined means a new session. */
export function headSession(record: SessionKeyRecord, attemptId: string): RegisteredSession | undefined {
  const head = holderTicket(record);
  if (head?.attemptId !== attemptId) throw new Error(`review_session_not_head: ${attemptId} does not hold its session key`);
  const session = head.session ? record.sessions.find(candidate => candidate.localId === head.session) : openSession(record);
  if (session) head.session = session.localId;
  return session;
}

/** Registers a new session created by the head ticket. */
export function addSession(record: SessionKeyRecord, attemptId: string, session: Omit<RegisteredSession, "localId" | "entries" | "createdByAttemptId">, directoryId: string): RegisteredSession {
  const head = holderTicket(record);
  if (head?.attemptId !== attemptId) throw new Error(`review_session_not_head: ${attemptId} does not hold its session key`);
  if (openSession(record)) throw new Error("review_session_conflict: a session is already open for this key");
  const created: RegisteredSession = { localId: directoryId + ":" + randomUUID(), ...session, createdByAttemptId: attemptId, entries: [] };
  record.sessions.push(created);
  head.session = created.localId;
  return created;
}

/** Whether this machine ever had the given ACP session under this key (open, ended or cleaned up). */
export function knowsSession(record: SessionKeyRecord, sessionId: string): boolean { return record.sessions.some(session => session.sessionId === sessionId); }

/** Ends the sessions the Run's state has ended; `review` sessions also end with their review. */
export function endFinishedSessions(record: SessionKeyRecord, state: Pick<ReviewSessionSweepState, "runRunning" | "openStepIds">, at: string): void {
  for (const session of record.sessions) {
    if (session.ended || !reviewSessionEnded({ mode: session.mode, stepId: session.stepId }, { runRunning: state.runRunning, openStepIds: new Set(state.openStepIds) })) continue;
    session.ended = { at, reason: state.runRunning ? "review_ended" : "run_ended" };
  }
}

/** A record with nothing left to do once its Run has ended. */
export function settledRecord(record: SessionKeyRecord): boolean {
  return !record.queue.length && record.sessions.every(session => session.ended && session.cleanup?.state === "done");
}

/** Stale tickets: the worker process that queued it is gone (see REVIEW_SESSION_RELEASE_GRACE_MS without identities). */
export async function staleTickets(record: SessionKeyRecord, input: { attemptEndedAt: Readonly<Record<string, string>>; now: number; platform?: NodeJS.Platform; capture?: typeof captureProcessIdentity; alive?: (pid: number) => boolean }): Promise<Set<string>> {
  const stale = new Set<string>();
  const capture = input.capture ?? captureProcessIdentity, alive = input.alive ?? pidAlive;
  for (const ticket of record.queue) {
    if (tracksProcessIdentity(input.platform) && ticket.identity) {
      if (!isDeepStrictEqual(await capture(ticket.pid), ticket.identity)) stale.add(ticket.attemptId);
      continue;
    }
    const endedAt = input.attemptEndedAt[ticket.attemptId];
    if (!alive(ticket.pid) || endedAt !== undefined && input.now - Date.parse(endedAt) > REVIEW_SESSION_RELEASE_GRACE_MS) stale.add(ticket.attemptId);
  }
  return stale;
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Removes a released session directory after checking it is one the registry created. */
async function removeSessionDirectory(session: RegisteredSession) {
  if (!basename(session.directory).startsWith(REVIEW_SESSION_DIRECTORY_PREFIX)) {
    session.cleanup = { state: "pending", error: "refused: not a review session directory" };
    return;
  }
  const { identity, error } = await removeReviewDirectory(session.directory, workspaceId(session.localId));
  session.cleanup = error ? { state: "pending", error } : { state: "done" };
  return identity;
}

export class ReviewSessionRegistry {
  constructor(
    readonly scopeRoot: string,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly onRelease?: (key: ReviewSessionKey, session: RegisteredSession, state?: ReviewSessionSweepState, directory?: string) => Promise<void>
  ) {}

  runDirectory(runId: string): string { return join(resolve(this.scopeRoot), ".runtime", "review-sessions", safeSegment(runId)); }
  private paths(key: ReviewSessionKey) {
    const hash = createHash("sha256").update(JSON.stringify([key.mode, key.actorId, key.stepId ?? null])).digest("hex").slice(0, 32);
    const directory = this.runDirectory(key.runId);
    return { directory, file: join(directory, `${hash}.json`), lock: join(directory, `${hash}.lock`) };
  }

  /**
   * Reads, changes and writes one key's record inside its critical section. Without `create`, a key with no record is
   * left alone and `change` is not called.
   */
  async update<T>(key: ReviewSessionKey, change: (record: SessionKeyRecord) => Promise<T> | T, options: { create?: boolean } = {}): Promise<T | undefined> {
    const { directory, file, lock } = this.paths(key);
    if (options.create) await mkdir(directory, { recursive: true });
    else if (!(await exists(file))) return undefined;
    return withNativeFileLock(lock, async () => {
      const current = await readRecord(file);
      if (!current && !options.create) return undefined;
      const record = current ?? emptySessionRecord(key);
      const result = await change(record);
      await atomicWriteJson(file, record);
      return result;
    }, { timeoutMs: 30_000 });
  }

  async read(key: ReviewSessionKey): Promise<SessionKeyRecord | undefined> { return readRecord(this.paths(key).file); }

  /** Ends the open session under a key, then removes its directory when no ticket is bound to it. */
  async endSession(key: ReviewSessionKey, reason: NonNullable<RegisteredSession["ended"]>["reason"]): Promise<RegisteredSession[]> {
    return this.release(key, record => { endOpenSession(record, this.now(), reason); });
  }

  /** A committed first directory release is the only opportunity to archive. Never replay pending deletions. */
  private async release(key: ReviewSessionKey, change: (record: SessionKeyRecord) => void | Promise<void>, state?: ReviewSessionSweepState) {
    const first: Array<{ session: RegisteredSession; directory?: string }> = [];
    const pending: RegisteredSession[] = [];
    const finished = await this.update(key, async record => {
      await change(record);
      for (const session of releasableSessions(record)) {
        const dispatch = this.onRelease && !session.cleanup && session.sessionId && isDeepStrictEqual(record.key, key);
        const directory = await removeSessionDirectory(session);
        if (dispatch) first.push({ session, directory });
        if (session.cleanup?.state === "pending") pending.push(session);
      }
      return state && !state.runRunning && settledRecord(record);
    });
    if (finished) await unlink(this.paths(key).file).catch(() => undefined);
    // update has atomically written the directory outcome and released the key lock.
    for (const { session, directory } of first) await this.onRelease!(key, session, state, directory).catch(() => undefined);
    return pending;
  }

  /**
   * Settles one key with the Run's state as read after it was committed: drops stale tickets, ends finished sessions
   * and removes released directories. Returns sessions whose directory could not be removed.
   */
  async settle(key: ReviewSessionKey, state: ReviewSessionSweepState, options: { platform?: NodeJS.Platform } = {}): Promise<RegisteredSession[]> {
    return this.release(key, async record => {
      const stale = await staleTickets(record, { attemptEndedAt: state.attemptEndedAt, now: Date.parse(this.now()), platform: options.platform });
      await releaseTickets(record, stale);
      endFinishedSessions(record, state, this.now());
    }, state);
  }

  /**
   * Clean-up entry for one Run: every key is settled; an ended Run's registry is removed once everything is clean.
   * Returns, with their keys, the sessions whose directory could not be removed.
   */
  async sweep(runId: string, readState: () => Promise<ReviewSessionSweepState>): Promise<Array<{ key: ReviewSessionKey; session: RegisteredSession }>> {
    const directory = this.runDirectory(runId);
    let names: string[];
    try { names = await readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    const state = await readState();
    const pending: Array<{ key: ReviewSessionKey; session: RegisteredSession }> = [];
    for (const name of names.filter(name => name.endsWith(".json"))) {
      const record = await readRecord(join(directory, name)).catch(() => undefined);
      if (!record || record.key.runId !== runId) continue;
      for (const session of await this.settle(record.key, state)) pending.push({ key: record.key, session });
    }
    if (!state.runRunning && !(await readdir(directory).catch(() => [] as string[])).some(name => name.endsWith(".json"))) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
    return pending;
  }
}

function safeSegment(value: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value === "." || value === "..") throw new Error(`review_session_key_invalid: ${value}`);
  return value;
}

async function exists(file: string): Promise<boolean> {
  try { await stat(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

async function readRecord(file: string): Promise<SessionKeyRecord | undefined> {
  try {
    const record = JSON.parse(await readFile(file, "utf8")) as SessionKeyRecord;
    if (record?.version !== 1 || !Array.isArray(record.queue) || !Array.isArray(record.sessions)) throw new Error(`review_session_registry_invalid: ${file}`);
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Records a retained session directory in the Activity of the last review the session served, as the worker does
 * when its own release fails. A session that never served a review has no Activity to record in.
 */
export async function recordSweepCleanupFailure(runsRoot: string, key: ReviewSessionKey, session: RegisteredSession): Promise<void> {
  const entry = session.entries.at(-1);
  if (!entry) return;
  const activity = new AgentActivityRecorder({
    runsRoot, runId: key.runId, reviewId: `graph-review-${key.runId}__${entry.stepId}`, roundId: entry.roundId,
    assignmentId: graphReviewId(entry.roundId, key.actorId), attemptId: entry.attemptId, workspaceRoot: session.directory
  });
  activity.recordLifecycle("cleanup_failed", `Review session directory retained: ${session.directory}; ${session.cleanup?.error ?? "unknown"}`);
  await activity.close();
}

/** The local session capability injected into a Project's ContextRuntime. */
export function reviewSessionRuntime(scopeRoot: string, runsRoot: string): ReviewSessionRuntime {
  const registry = new ReviewSessionRegistry(scopeRoot, undefined, (key, session, state, directory) =>
    archiveReleasedSession(scopeRoot, runsRoot, key, session, state, directory));
  return {
    sweep: async (runId, state) => {
      for (const { key, session } of await registry.sweep(runId, state)) await recordSweepCleanupFailure(runsRoot, key, session).catch(() => undefined);
    }
  };
}
