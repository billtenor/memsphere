import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { ChildProcess } from "node:child_process";
import { captureProcessGroup } from "../context_control/review-process.js";
import { createReviewDirectory, removeReviewDirectory } from "./review-directory.js";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import type * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import { spawnCommand, terminateProcessTree } from "../platform-process.js";
import type { AgentReviewProviderLaunch } from "./provider.js";
import type { ArchiveSupport } from "./providers/types.js";

type ArchiveOutcome = "archived" | "unsupported" | "unverified" | "failed" | "timeout"
  | "shutdown unconfirmed" | "provider identity missing or shutdown unconfirmed" | "configuration changed" | "origin mismatch" | "directory unverified"
  | "session not idle" | "archive outcome unknown" | "initialize failed" | "lookup failed";
type CleanupError = "management shutdown unconfirmed" | "management directory cleanup failed";
export type ArchiveResult = ArchiveOutcome | `${ArchiveOutcome}, ${CleanupError}`;

export const archiveCapabilities = { _meta: { jetbrains: { air: { version: 1, capabilities: ["sessionIndex"] } } } };

const capabilities = z.object({ jetbrains: z.object({ air: z.object({ version: z.literal(1), capabilities: z.array(z.string()) }) }) });
const rows = z.object({ sessions: z.array(z.object({
  sessionId: z.string(), cwd: z.string(),
  _meta: z.object({ jetbrains: z.object({ air: z.object({ archived: z.boolean(), state: z.string().optional() }) }) })
})).length(1) });
const ack = z.object({}).passthrough();

export function supportsArchive(support: ArchiveSupport | undefined, init: acp.InitializeResponse): boolean {
  if (!support || init.protocolVersion !== 1 || init.agentInfo?.name !== support.agent) return false;
  if (!init.agentInfo.version) return false;
  if (support.native) return init.agentInfo.version === support.native.version;
  const flags = capabilities.safeParse(init._meta).data?.jetbrains.air.capabilities;
  return !!flags?.includes("sessionArchive") && flags.includes("sessionBatchGet");
}

type SessionTarget = { sessionId: string; cwd: string };

/** Query only the exact ID. A matching ID in a different Provider home is insufficient. */
async function sessionState(context: acp.ClientContext, target: SessionTarget, signal: AbortSignal) {
  const response = await context.request("_session/batch_get", { sessionIds: [target.sessionId] }, { cancellationSignal: signal });
  const row = rows.safeParse(response).data?.sessions[0];
  if (!row || row.sessionId !== target.sessionId || !isAbsolute(row.cwd) || resolve(row.cwd) !== resolve(target.cwd)) return;
  return row._meta.jetbrains.air;
}

function idle(state: string | undefined, support: ArchiveSupport, version: string) {
  return state === "idle" || (state === undefined && support.implicitIdleVersion === version);
}

export async function resumeWithRecovery(input: {
  context: acp.ClientContext; request: acp.ResumeSessionRequest; signal: AbortSignal;
  support?: ArchiveSupport; initialized: acp.InitializeResponse;
  assertOwner?: (version: string) => Promise<void>;
  diagnostic?: (kind: string, message: string) => void;
}) {
  const { context, request, signal, support, initialized, assertOwner, diagnostic } = input;
  const sdk = await import("@agentclientprotocol/sdk");
  const resume = () => context.request(sdk.methods.agent.session.resume, request, { cancellationSignal: signal });
  try {
    return await resume();
  } catch (cause) {
    if (!(cause instanceof sdk.RequestError)) throw cause;
    const message = `agent_session_resume_failed: the Provider could not resume session ${request.sessionId}: ${cause.message}`;
    if (!assertOwner || !supportsArchive(support, initialized) || !support?.isArchived?.(cause, request.sessionId)) {
      throw new Error(message, { cause });
    }
    const version = initialized.agentInfo!.version;
    let stage = "verify";
    try {
      signal.throwIfAborted();
      const state = await sessionState(context, request, signal);
      if (!state?.archived || !idle(state.state, support, version)) throw new Error("Unverified archived session");
      await assertOwner(version);
      signal.throwIfAborted();
      stage = "unarchive";
      diagnostic?.("session_unarchive", "Restoring the archived Reviewer session");
      ack.parse(await context.request("_session/unarchive", { sessionId: request.sessionId }, { cancellationSignal: signal }));
      stage = "retry";
      await assertOwner(version);
      signal.throwIfAborted();
      diagnostic?.("session_resume_retry", "Retrying resume of the same Reviewer session once");
      return await resume();
    } catch (error) {
      signal.throwIfAborted();
      diagnostic?.("session_recovery_failed", `Archived session recovery failed at ${stage}`);
      throw new Error(`${message} (archived session recovery failed at ${stage})`, { cause: error });
    }
  }
}

/** The detached group can outlive its leader, including when a wrapper leaves stdout open. */
async function stopManagement(child: ChildProcess, closed: Promise<number | null>): Promise<boolean> {
  const pid = child.pid;
  if (!pid) return true;
  const terminate = async () => {
    try {
      if (process.platform === "win32") {
        if (child.exitCode === null && child.signalCode === null)
          await terminateProcessTree(pid, "SIGKILL", process.platform, true);
      } else {
        // After exit, inspect the group itself. A live replacement leader is not ours.
        if (child.exitCode !== null || child.signalCode !== null) {
          const members = await captureProcessGroup(pid);
          if (members.some(member => member.pid === pid)) return false;
          if (!members.length) {
            await closed;
            return true;
          }
        }
        await terminateProcessTree(pid, "SIGKILL", process.platform, true);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
    await closed;
    if (process.platform === "win32") return true;
    for (let i = 0; i < 20; i++) {
      // A signal probe can fail while the kernel is reaping a dead group.
      // Check live members as in rewind cleanup, excluding zombies.
      if (!(await captureProcessGroup(pid)).length) return true;
      await delay(25);
    }
    return false;
  };
  const controller = new AbortController();
  try {
    return await Promise.race([terminate().catch(() => false), delay(2000, false, { signal: controller.signal })]);
  } finally {
    controller.abort();
    child.unref();
  }
}

/** A separate, bounded management connection. No Reviewer launcher, tools, prompt or permission grants. */
export async function archiveSession(launch: AgentReviewProviderLaunch, target: SessionTarget & { version: string }): Promise<ArchiveResult> {
  const support = launch.runtime.session?.archive;
  if (!support) return "unsupported";
  const signal = AbortSignal.timeout(Math.min(launch.startupTimeoutMs, 15_000));
  let stage: ArchiveOutcome = "failed";
  let clean = true;
  const { directory, identity } = await createReviewDirectory(join(tmpdir(), "memsphere-acp-cleanup-"));
  const request = async (): Promise<ArchiveOutcome> => {
    const sdk = await import("@agentclientprotocol/sdk");
    const args = support.native ? support.native.args(target.sessionId) : launch.args;
    if (!args || (support.native && support.native.version !== target.version)) return "unverified";
    const child = spawnCommand(launch.command, args, {
      env: launch.env, cwd: directory, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"]
    });
    const done = once(child, "close").then(([code]) => code as number | null, () => null);
    child.on("error", () => child.stdout?.destroy());
    child.stdin!.on("error", () => child.stdout?.destroy());
    const disconnect = () => {
      child.stdin!.destroy();
      child.stdout!.destroy();
    };
    signal.addEventListener("abort", disconnect, { once: true });
    try {
      signal.throwIfAborted();
      if (support.native) {
        child.stdin!.end();
        child.stdout!.resume();
        stage = "archive outcome unknown";
        const code = await Promise.race([done, once(signal, "abort").then(() => null)]);
        return code === 0 ? "archived" : "archive outcome unknown";
      }
      stage = "initialize failed";
      // Only initialize, one exact-ID lookup and an acknowledgement are expected.
      let bytes = 0;
      const stdout = Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>;
      const bounded = stdout.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > 1024 * 1024) controller.error(new Error("Excessive archive response"));
          else controller.enqueue(chunk);
        }
      }));
      const stream = sdk.ndJsonStream(Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>, bounded);
      return await sdk.client({ name: "memsphere" }).connectWith<ArchiveOutcome>(stream, async context => {
        const init = await context.request(sdk.methods.agent.initialize, {
          protocolVersion: sdk.PROTOCOL_VERSION, clientCapabilities: { ...archiveCapabilities, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "memsphere", version: "0.1.5" }
        }, { cancellationSignal: signal });
        if (!supportsArchive(support, init)) return "unsupported";
        if (init.agentInfo?.version !== target.version) return "unverified";
        stage = "lookup failed";
        const state = await sessionState(context, target, signal);
        if (!state) return "unverified";
        if (!idle(state.state, support, target.version)) return "session not idle";
        if (!state.archived) {
          signal.throwIfAborted();
          stage = "archive outcome unknown";
          ack.parse(await context.request("_session/archive", { sessionId: target.sessionId }, { cancellationSignal: signal }));
        }
        return "archived";
      });
    } finally {
      signal.removeEventListener("abort", disconnect);
      disconnect();
      clean = await stopManagement(child, done);
    }
  };
  const outcome = await request().catch(() => signal.aborted && stage !== "archive outcome unknown" ? "timeout" : stage);
  if (!clean) return `${outcome}, management shutdown unconfirmed`;
  const cleanup = await removeReviewDirectory(directory, identity);
  return cleanup.error ? `${outcome}, management directory cleanup failed` : outcome;
}
