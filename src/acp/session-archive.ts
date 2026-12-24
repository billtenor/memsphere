import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import type * as acp from "@agentclientprotocol/sdk";
import { z } from "zod";
import { spawnCommand, terminateProcessTree } from "../platform-process.js";
import type { AgentReviewProviderLaunch } from "./provider.js";
import type { ArchiveSupport } from "./providers/types.js";

export type ArchiveResult = "archived" | "unsupported" | "unverified" | "failed" | "timeout";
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
      if (!state?.archived || (state.state && state.state !== "idle")) throw new Error("Unverified archived session");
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

/** A separate, bounded management connection. No Reviewer launcher, tools, prompt or permission grants. */
export async function archiveSession(launch: AgentReviewProviderLaunch, target: SessionTarget & { version: string }): Promise<ArchiveResult> {
  const support = launch.runtime.session?.archive;
  if (!support) return "unsupported";
  const signal = AbortSignal.timeout(Math.min(launch.startupTimeoutMs, 15_000));
  const directory = await mkdtemp(join(tmpdir(), "memsphere-acp-cleanup-"));
  try {
    const sdk = await import("@agentclientprotocol/sdk");
    const args = support.native ? support.native.args(target.sessionId) : launch.args;
    if (!args || (support.native && support.native.version !== target.version)) return "unverified";
    const child = spawnCommand(launch.command, args, {
      env: launch.env, cwd: directory, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "ignore"]
    });
    const done = once(child, "close", { signal }).then(([code]) => code as number | null, () => null);
    child.on("error", () => child.stdout?.destroy());
    child.stdin!.on("error", () => child.stdout?.destroy());
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      child.stdin!.destroy();
      child.stdout!.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        void terminateProcessTree(child.pid, "SIGKILL", process.platform, true).catch(() => child.kill("SIGKILL"));
      }
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      signal.throwIfAborted();
      if (support.native) {
        child.stdin!.end();
        child.stdout!.resume();
        const code = await done;
        return signal.aborted ? "timeout" : code === 0 ? "archived" : "failed";
      }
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
      return await sdk.client({ name: "memsphere" }).connectWith<ArchiveResult>(stream, async context => {
        const init = await context.request(sdk.methods.agent.initialize, {
          protocolVersion: sdk.PROTOCOL_VERSION, clientCapabilities: { ...archiveCapabilities, fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: "memsphere", version: "0.1.5" }
        }, { cancellationSignal: signal });
        if (!supportsArchive(support, init)) return "unsupported";
        if (init.agentInfo?.version !== target.version) return "unverified";
        const state = await sessionState(context, target, signal);
        if (!state || (state.state && state.state !== "idle")) return "unverified";
        if (!state.archived) ack.parse(await context.request("_session/archive", { sessionId: target.sessionId }, { cancellationSignal: signal }));
        return "archived";
      });
    } finally {
      signal.removeEventListener("abort", stop);
      stop();
      await done;
      if (signal.aborted) child.unref();
    }
  } catch {
    return signal.aborted ? "timeout" : "failed";
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}
