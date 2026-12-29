import assert from "node:assert/strict";
import test from "node:test";
import {
  REVIEW_SESSION_RELEASE_GRACE_MS, addSession, emptySessionRecord, endFinishedSessions, endOpenSession, enqueueTicket, headSession, holderTicket,
  knowsSession, openSession, releasableSessions, removeTicket, reviewSessionKey, settledRecord, staleTickets
} from "../src/acp/review-session-registry.js";

const ticket = (attemptId: string, extra: Partial<{ pid: number; identity: { pid: number; started: string; group: number } }> = {}) =>
  ({ reviewHandle: "h", stepId: "s1", roundId: "r1", attemptId, pid: extra.pid ?? 1, ...(extra.identity ? { identity: extra.identity } : {}), enqueuedAt: "2026-01-01T00:00:00.000Z" });
const session = { directory: "/tmp/memsphere-review-session-x", provider: "claude", mode: "review" as const, stepId: "s1" };

test("session keys separate review sessions per Step from the Run session", () => {
  assert.deepEqual(reviewSessionKey({ runId: "r", actorId: "a", stepId: "s" }, "review"), { runId: "r", actorId: "a", mode: "review", stepId: "s" });
  assert.deepEqual(reviewSessionKey({ runId: "r", actorId: "a", stepId: "s" }, "run"), { runId: "r", actorId: "a", mode: "run" });
});

test("entries queue first in, first out and the head holds the session", () => {
  const record = emptySessionRecord({ runId: "r", actorId: "a", mode: "review", stepId: "s1" });
  enqueueTicket(record, ticket("a1")); enqueueTicket(record, ticket("a2")); enqueueTicket(record, ticket("a1"));
  assert.deepEqual(record.queue.map(t => t.attemptId), ["a1", "a2"]);
  assert.equal(headSession(record, "a1"), undefined);
  assert.throws(() => headSession(record, "a2"), /review_session_not_head/);
  const created = addSession(record, "a1", session, "directory");
  assert.equal(record.queue[0].session, created.localId);
  assert.throws(() => addSession(record, "a1", session, "directory"), /review_session_conflict/);
  removeTicket(record, "a1");
  assert.equal(holderTicket(record)?.attemptId, "a2");
  assert.equal(headSession(record, "a2")?.localId, created.localId);
});

test("an ended session takes no new entries, but tickets queued before the end still run in it", () => {
  const record = emptySessionRecord({ runId: "r", actorId: "a", mode: "review", stepId: "s1" });
  enqueueTicket(record, ticket("a1"));
  const first = addSession(record, "a1", session, "directory");
  enqueueTicket(record, ticket("a2"));
  endOpenSession(record, "2026-01-01T00:00:00.000Z", "mode_changed");
  enqueueTicket(record, ticket("a3"));
  assert.equal(openSession(record), undefined);
  assert.equal(record.queue[1].session, first.localId);
  assert.equal(record.queue[2].session, undefined);
  // Bound tickets keep the ended session's directory.
  assert.deepEqual(releasableSessions(record), []);
  removeTicket(record, "a1"); removeTicket(record, "a2");
  assert.deepEqual(releasableSessions(record).map(s => s.localId), [first.localId]);
  // The next entry starts a new session under the same key; the old one stays as a tombstone.
  assert.equal(headSession(record, "a3"), undefined);
  first.sessionId = "acp-1"; first.cleanup = { state: "done" };
  const second = addSession(record, "a3", session, "directory");
  assert.equal(record.sessions.length, 2);
  assert.equal(knowsSession(record, "acp-1"), true);
  assert.equal(knowsSession(record, "acp-elsewhere"), false);
  assert.equal(openSession(record)?.localId, second.localId);
});

test("sessions end with their Run, and review sessions also with their review", () => {
  const record = emptySessionRecord({ runId: "r", actorId: "a", mode: "review", stepId: "s1" });
  enqueueTicket(record, ticket("a1")); addSession(record, "a1", session, "directory"); removeTicket(record, "a1");
  endFinishedSessions(record, { runRunning: true, openStepIds: ["s1"] }, "t");
  assert.equal(openSession(record)?.ended, undefined);
  endFinishedSessions(record, { runRunning: true, openStepIds: [] }, "t");
  assert.equal(record.sessions[0].ended?.reason, "review_ended");
  assert.equal(settledRecord(record), false);
  record.sessions[0].cleanup = { state: "done" };
  assert.equal(settledRecord(record), true);

  const run = emptySessionRecord({ runId: "r", actorId: "a", mode: "run" });
  enqueueTicket(run, ticket("a1")); addSession(run, "a1", { ...session, mode: "run", stepId: undefined }, "directory"); removeTicket(run, "a1");
  endFinishedSessions(run, { runRunning: true, openStepIds: [] }, "t");
  assert.equal(run.sessions[0].ended, undefined);
  endFinishedSessions(run, { runRunning: false, openStepIds: [] }, "t");
  assert.equal(run.sessions.at(0)?.ended?.reason, "run_ended");
});

test("stale tickets: a changed process identity, or without identities a dead pid or an Attempt ended past the grace", async () => {
  const identity = { pid: 10, started: "boot:1", group: 10 };
  const record = emptySessionRecord({ runId: "r", actorId: "a", mode: "run" });
  enqueueTicket(record, ticket("same", { pid: 10, identity }));
  enqueueTicket(record, ticket("changed", { pid: 11, identity: { ...identity, pid: 11 } }));
  const tracked = await staleTickets(record, { attemptEndedAt: {}, now: 0, platform: "linux", capture: async pid => pid === 10 ? identity : { pid, started: "boot:2", group: pid } });
  assert.deepEqual([...tracked], ["changed"]);

  const windows = emptySessionRecord({ runId: "r", actorId: "a", mode: "run" });
  for (const id of ["alive", "dead", "submitted", "recycled"]) enqueueTicket(windows, ticket(id, { pid: id === "dead" ? 2 : 1 }));
  const now = Date.parse("2026-01-01T01:00:00.000Z");
  const stale = await staleTickets(windows, {
    platform: "win32", now, alive: pid => pid === 1,
    attemptEndedAt: { submitted: new Date(now - 1_000).toISOString(), recycled: new Date(now - REVIEW_SESSION_RELEASE_GRACE_MS - 1).toISOString() }
  });
  // A holder that submitted but whose Provider has not exited yet keeps its ticket.
  assert.deepEqual([...stale].sort(), ["dead", "recycled"]);
});
