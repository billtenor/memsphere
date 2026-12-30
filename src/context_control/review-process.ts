import { readFile, readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { RewindWorker } from "./types.js";
import { failure } from "./errors.js";
import { terminateProcessTree } from "../platform-process.js";

const exec = promisify(execFile);
export type ProcessIdentity = { pid: number; started: string; group: number };

/**
 * POSIX exposes cheap kernel start identities and isolated process groups, so a
 * later CLI process can verify and stop an old Reviewer. Windows has no such
 * lightweight identity; a Windows Reviewer worker stops its own Provider tree
 * once its attempt is no longer current, and stale writes are rejected by the
 * Store. Windows therefore records no process identity and never waits for one.
 */
export const tracksProcessIdentity = (platform: NodeJS.Platform = process.platform) => platform !== "win32";

/** A kernel start identity, distinct from a persisted ACP session or a recycled PID. */
export async function captureProcessIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  if (!Number.isSafeInteger(pid) || pid < 1) throw failure("INVALID_ARGUMENT", "Invalid worker PID");
  if (!tracksProcessIdentity()) return undefined;
  try {
    if (process.platform === "linux") {
      const stat = await readFile(`/proc/${pid}/stat`, "utf8"), fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (fields[0] === "Z" || fields[0] === "X") return undefined;
      const boot = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
      return { pid, group: Number(fields[2]), started: `${boot}:${fields[19]}` };
    }
    const { stdout } = await exec("ps", ["-p", String(pid), "-o", "pgid=", "-o", "lstart="]);
    const match = stdout.trim().match(/^(\d+)\s+(.+)$/);
    return match ? { pid, group: Number(match[1]), started: match[2] } : undefined;
  } catch (error) {
    if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "") || (error as { code?: unknown }).code === 1) return undefined;
    throw error;
  }
}
export async function captureProcessGroup(group: number): Promise<ProcessIdentity[]> {
  if (!tracksProcessIdentity()) return [];
  if (process.platform !== "linux") {
    const query = exec("ps", ["-axo", "pid=,pgid=,stat=,lstart="]);
    const { stdout } = await query;
    return stdout.split("\n").flatMap(line => {
      const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/);
      // When a worker checks its own group, ps itself is not a surviving Provider.
      return match && Number(match[1]) !== query.child.pid && Number(match[2]) === group && !match[3].includes("Z")
        ? [{ pid: Number(match[1]), group, started: match[4].trim() }] : [];
    });
  }
  const ids = (await readdir("/proc")).filter(s => /^\d+$/.test(s)).map(Number);
  const identities = await Promise.all(ids.map(captureProcessIdentity));
  return identities.filter((p): p is ProcessIdentity => Boolean(p && p.group === group));
}
function same(a: ProcessIdentity, b: ProcessIdentity) { return a.pid === b.pid && a.started === b.started && a.group === b.group; }
export async function stopRewindWorker(worker: RewindWorker) {
  // Windows Reviewers stop themselves after cancellation (see tracksProcessIdentity).
  if (!tracksProcessIdentity()) return;
  const leader = await captureProcessIdentity(worker.pid);
  if (!worker.identity) {
    if (!leader && !(await captureProcessGroup(worker.pid)).length) return;
    throw failure("PROCESS_IDENTITY_UNAVAILABLE", "Cannot safely identify old Reviewer; rewind is saved, retry status after resolving the worker");
  }
  const members = await captureProcessGroup(worker.identity.group);
  if (!members.length) return;
  if (leader && !same(worker.identity, leader) || !leader && members.some(p => !worker.members?.some(old => same(old, p))))
    throw failure("PROCESS_IDENTITY_CHANGED", "Reviewer process identity changed; no termination signal sent");
  if (worker.identity.group !== worker.pid || worker.pid === process.pid) throw failure("PROCESS_IDENTITY_UNAVAILABLE", "Reviewer is not an isolated worker process group");
  await terminateProcessTree(worker.pid, "SIGTERM", process.platform, true).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  });
  for (let i = 0; i < 40; i++) {
    const survivors = await captureProcessGroup(worker.identity.group);
    if (!survivors.length) return;
    await delay(25);
  }
  throw failure("PROCESS_TERMINATION_PENDING", "Reviewer process group has not exited; rewind saved, retry run status");
}
