import assert from "node:assert/strict";
import test from "node:test";
import { signalGroups } from "../../scripts/ci/test-processes.mjs";

const failure = (code: string) => Object.assign(new Error(`kill ${code}`), { code, syscall: "kill" });

test("a group that refuses its signal does not stop signalling the remaining owned groups", () => {
  // macOS reports EPERM for a group whose members exited but are not yet reaped.
  const signalled: Array<[number, string]> = [];
  const refused = signalGroups(new Set([11, 22, 33]), "SIGTERM", (pid: number, signal: string) => {
    signalled.push([pid, signal]);
    if (pid === -11) throw failure("EPERM");
    if (pid === -22) throw failure("ESRCH");
  });
  assert.deepEqual(signalled, [[-11, "SIGTERM"], [-22, "SIGTERM"], [-33, "SIGTERM"]]);
  assert.equal(refused?.code, "EPERM", "the refusal stays available as the cause if a member survives");
});

test("groups that are gone or accept the signal leave no refusal", () => {
  assert.equal(signalGroups(new Set([11, 22]), "SIGKILL", (pid: number) => { if (pid === -22) throw failure("ESRCH"); }), undefined);
});

test("an unexpected signalling failure still aborts cleanup", () => {
  assert.throws(() => signalGroups(new Set([11]), "SIGTERM", () => { throw failure("EINVAL"); }), { code: "EINVAL" });
});
