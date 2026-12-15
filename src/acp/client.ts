import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { access, readFile, realpath, open, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import type * as acp from "@agentclientprotocol/sdk";
import type { AgentReviewProviderLaunch } from "./provider.js";
import { spawnCommand, terminateProcessTree } from "../platform-process.js";
import { answerReviewerPermission, effectiveSessionMode, requiredModeFailure } from "./reviewer-permission.js";
import type { AgentReviewProviderRuntime } from "./provider.js";
import type { SessionContinuity } from "../control-plane/index.js";
import { assertSessionModelApplied, modelInvalid, modelRequestFailed, resolveSessionModelOption, type SessionModelChoice } from "./session-model.js";

export type AgentReviewAcpSession = {
  protocolVersion: number;
  sessionId: string;
  agentName?: string;
  agentVersion?: string;
  stopReason: string;
  stderr: string;
};

/**
 * `system`: instructions delivered through the ACP session system prompt rather than a turn.
 * `follow-up`: the first message of a resumed continuous session, in place of `initial`.
 */
export type AgentReviewPromptKind = "system" | "initial" | "follow-up" | "reminder";

/** How a continuous session is entered: created anew, or resumed from an earlier Attempt. */
export type AgentReviewContinuity = { mode: SessionContinuity; resume?: { sessionId: string } };

export async function runAgentReviewAcpSession(input: {
  launch: AgentReviewProviderLaunch;
  signal?: AbortSignal;
  prompt: string;
  /**
   * Session-level instructions delivered exactly once: as the ACP `session/new` system prompt
   * (append mode, keeping the Agent's own base prompt) when the Agent declares
   * `sessionCapabilities.systemPrompt`, otherwise placed ahead of `prompt`. Never repeated in reminders.
   */
  systemPrompt?: string;
  /** Reminder for a turn that ended unsubmitted; told whether a permission request was denied in it. */
  reminder: string | ((context: { permissionDenied: boolean }) => string);
  workspaceRoot: string;
  /**
   * A continuous session (`review`/`run`). The Agent must declare `sessionCapabilities.resume`, checked before any
   * session is created. With `resume`, the session is resumed through ACP `session/resume`; `prompt` is then the
   * follow-up message and `systemPrompt` is not sent again.
   */
  continuity?: AgentReviewContinuity;
  isSubmitted(): Promise<boolean>;
  assertLaunchValid?(): Promise<void>;
  waitForSubmission?(): Promise<void>;
  onBeforeStop?(providerPid: number | undefined): Promise<void>;
  onSession(metadata: Omit<AgentReviewAcpSession, "stopReason" | "stderr">): Promise<void>;
  onUpdate?(update: acp.SessionUpdate): void | Promise<void>;
  onPrompt?(kind: AgentReviewPromptKind, prompt: string): void | Promise<void>;
  /** Provider diagnostics worth keeping with the Attempt (adapter identity, denials, mode changes). */
  onDiagnostic?(kind: string, message: string): void;
  onModelSelected?(choice: SessionModelChoice): void | Promise<void>;
}, dependencies: { spawn?: typeof spawnAgent } = {}): Promise<AgentReviewAcpSession> {
  input.signal?.throwIfAborted();
  // Every launch must declare how the Provider governs out-of-directory operations; never default to approve-all.
  if (!input.launch.runtime?.permissionControl) throw new Error("agent_provider_runtime_missing: Agent review launch must declare the Provider permission control");
  const acp = await import("@agentclientprotocol/sdk");
  if (isAbsolute(input.launch.command)) await assertAbsoluteLaunchCommand(input.launch.command);
  await input.assertLaunchValid?.();
  input.signal?.throwIfAborted();
  const process = (dependencies.spawn ?? spawnAgent)(input.launch);
  const transport = new AbortController();
  let spawnFailure: Error | undefined;
  let hasClosed = false;
  const closed = new Promise<void>(resolveClose => process.once("close", () => { hasClosed = true; resolveClose(); }));
  const settle = async () => {
    process.stdin.destroy(); process.stdout.destroy(); process.stderr.destroy();
    if (hasClosed) return;
    let timer:ReturnType<typeof setTimeout>;
    try { await Promise.race([closed,new Promise<void>(resolve=>{timer=setTimeout(resolve,2000);})]); }
    finally { clearTimeout(timer!); }
  };
  const onExit = (code: number | null, signal: string | null) => {
    transport.abort(new Error(`agent_process_exit: ${signal ? `signal ${signal}` : `exited ${code}`}`));
  };
  const onProcessError = (error: Error) => {
    spawnFailure = new Error(`agent_process_spawn: ${error.message}`, { cause: error });
    transport.abort(spawnFailure);
  };
  const onDisconnect = () => transport.abort(new Error("agent_connection_closed: ACP output stream closed"));
  const onStreamError = (error: Error) => transport.abort(new Error(`agent_connection_closed: ${error.message}`, { cause: error }));
  process.once("exit", onExit);
  process.on("error", onProcessError);
  process.stdout.once("end", onDisconnect);
  process.stdout.once("close", onDisconnect);
  process.stdout.once("error", onStreamError);
  let stderr = "";
  let idleTimeout: TimeoutWatchdog | undefined;
  let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
  let beforeStopPromise: Promise<void> | undefined;
  let failureInFlight: unknown;
  const beforeStop = () => beforeStopPromise ??= input.onBeforeStop?.(process.pid) ?? Promise.resolve();
  const kill = (signal: NodeJS.Signals) => { try { process.kill(signal); } catch { /* already exited */ } };
  // Resolves once the tree termination request has been carried out (on Windows,
  // taskkill /T has finished), so callers can wait for it before settling.
  const signalTermination = (): Promise<void> => {
    if (process.exitCode !== null || process.signalCode !== null) return Promise.resolve();
    const requested = process.pid
      ? terminateProcessTree(process.pid, "SIGTERM").catch(() => kill("SIGTERM"))
      : Promise.resolve().then(() => kill("SIGTERM"));
    if (!forceKillTimer) {
      forceKillTimer = setTimeout(() => {
        if (process.exitCode === null) {
          if (process.pid) void terminateProcessTree(process.pid, "SIGKILL").catch(() => process.kill("SIGKILL"));
          else process.kill("SIGKILL");
        }
      }, 1_000);
    }
    return requested;
  };
  // Capture descendant identities while the Provider is still attached. Voting
  // completion alone cannot prove its process tree has stopped.
  const terminate = () => { void beforeStop().then(signalTermination, signalTermination); };
  const onAbort = () => {
    transport.abort(input.signal!.reason);
    terminate();
  };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  process.once("exit", () => {
    if (forceKillTimer) clearTimeout(forceKillTimer);
    forceKillTimer = undefined;
  });
  const startupTimeout = createTimeoutWatchdog(
    input.launch.startupTimeoutMs,
    "agent_startup_timeout",
    `startup exceeded ${input.launch.startupTimeoutMs}ms`,
    terminate
  );
  const maxRuntimeTimeout = input.launch.maxRuntimeMs === null
    ? undefined
    : createTimeoutWatchdog(
        input.launch.maxRuntimeMs,
        "agent_max_runtime_timeout",
        `total runtime exceeded ${input.launch.maxRuntimeMs}ms`,
        terminate
      );
  const startupSignal = AbortSignal.any([transport.signal, combineSignals(startupTimeout.signal, maxRuntimeTimeout?.signal)]);
  const markActivity = () => idleTimeout?.touch();
  process.stderr.setEncoding("utf8");
  process.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-64 * 1024);
  });
  try {
    await waitForSpawn(process, startupSignal);
    await input.assertLaunchValid?.();
    const runtime = input.launch.runtime;
    const sessionHooks = runtime.permissionControl === "provider_enforced" ? runtime.session : undefined;
    let reviewSessionId: string | undefined;
    let permissionDenied = false;
    // Turn output seen so far; a resumed session whose first prompt fails before any is treated as not resumed.
    let turnUpdates = 0;
    // Mode updates per session, recorded from the framed message stream before
    // the SDK dispatches them: the SDK resolves a response as soon as it is read
    // but hands notifications to asynchronous handlers, so an update sent just
    // before a set_mode response could otherwise be recorded after it.
    const reportedModes = new Map<string, string>();
    const rawStream = acp.ndJsonStream(
      Writable.toWeb(process.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(process.stdout) as ReadableStream<Uint8Array>
    );
    const stream = {
      writable: rawStream.writable,
      readable: rawStream.readable.pipeThrough(new TransformStream<acp.AnyMessage, acp.AnyMessage>({
        transform(message, controller) {
          const mode = currentModeUpdate(message);
          if (mode) {
            if (reviewSessionId && mode.sessionId === reviewSessionId && reportedModes.get(mode.sessionId) !== mode.modeId) {
              input.onDiagnostic?.("mode_changed", `Provider session switched to permission mode '${mode.modeId}'`);
            }
            reportedModes.set(mode.sessionId, mode.modeId);
          }
          controller.enqueue(message);
        }
      }))
    };
    const result = await acp
      .client({ name: "memsphere" })
      .onRequest(acp.methods.client.session.requestPermission, ({ params }) => {
        markActivity();
        const answer = answerReviewerPermission(runtime, params, reviewSessionId);
        if (answer.denied) {
          permissionDenied = true;
          const tool = params.toolCall.title ?? params.toolCall.toolCallId;
          input.onDiagnostic?.("permission_denied", answer.denied.optionId === null
            ? `Permission request for '${tool}' answered as cancelled: ${answer.denied.reason}`
            : `Permission request for '${tool}' denied with option '${answer.denied.optionId}'`);
        }
        return answer.response;
      })
      .onNotification(acp.methods.client.session.update, async ({ params }) => {
        markActivity();
        if (!sessionMetadataUpdates.has(params.update.sessionUpdate)) turnUpdates += 1;
        await input.onUpdate?.(params.update);
      })
      .onRequest(acp.methods.client.fs.readTextFile, ({ params }) => {
        markActivity();
        return readWorkspaceTextFile(input.workspaceRoot, params);
      })
      .connectWith(stream, async (context) => {
        const initialized = await context.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: false }, terminal: false },
          clientInfo: { name: "memsphere", title: "Memsphere", version: "0.1.5" }
        }, { cancellationSignal: startupSignal });
        if (initialized.protocolVersion !== acp.PROTOCOL_VERSION) {
          throw new Error(`acp_protocol_mismatch: expected ${acp.PROTOCOL_VERSION}, received ${initialized.protocolVersion}`);
        }
        input.onDiagnostic?.("agent", `ACP adapter ${initialized.agentInfo?.name ?? "(unnamed)"} ${initialized.agentInfo?.version ?? "(no version)"}`);
        const cwd = resolve(input.launch.cwd);
        sessionHooks?.assertAgent?.(initialized.agentInfo);
        if (input.continuity && !acceptsSessionResume(initialized.agentCapabilities)) {
          throw new Error(`agent_session_resume_unsupported: ACP Agent ${initialized.agentInfo?.name ?? input.launch.provider} does not declare sessionCapabilities.resume; context continuity ${input.continuity.mode} needs it`);
        }
        const resumed = input.continuity?.resume;
        const providerRequest = sessionHooks?.newSessionRequest?.(cwd, input.launch.model);
        const sessionSystemPrompt = !resumed && input.systemPrompt !== undefined && acceptsSessionSystemPrompt(initialized.agentCapabilities)
          ? input.systemPrompt
          : undefined;
        const sessionRequest: acp.NewSessionRequest = sessionSystemPrompt === undefined
          ? providerRequest ?? { cwd, mcpServers: [] }
          : withSessionSystemPrompt(providerRequest ?? { cwd, mcpServers: [] }, sessionSystemPrompt);
        const firstMessage = !resumed && input.systemPrompt !== undefined && sessionSystemPrompt === undefined
          ? `${input.systemPrompt}\n\n${input.prompt}`
          : input.prompt;
        if (!resumed && input.systemPrompt !== undefined) {
          input.onDiagnostic?.("system_prompt", sessionSystemPrompt === undefined
            ? "Agent does not declare session system prompts; delivered ahead of the first message"
            : "Delivered as the ACP session system prompt");
        }
        // Turns are driven with session/prompt directly: a resumed session has no SDK ActiveSession,
        // and session/update notifications are handled by the connection-wide handler above.
        let session: { sessionId: string; modes?: acp.SessionModeState | null; configOptions?: acp.SessionConfigOption[] | null };
        if (resumed) {
          const request = resumeSessionRequest(sessionHooks, cwd, input.launch.model, resumed.sessionId);
          try {
            const response = await context.request(acp.methods.agent.session.resume, request, { cancellationSignal: startupSignal });
            session = { sessionId: resumed.sessionId, modes: response.modes, configOptions: response.configOptions };
          } catch (error) {
            if (!(error instanceof acp.RequestError)) throw error;
            throw new Error(`agent_session_resume_failed: the Provider could not resume session ${resumed.sessionId}: ${error.message}`, { cause: error });
          }
          input.onDiagnostic?.("session_resumed", `Resumed ACP session ${resumed.sessionId}`);
        } else {
          const response = await context.request(acp.methods.agent.session.new, sessionRequest, { cancellationSignal: startupSignal });
          session = { sessionId: response.sessionId, modes: response.modes, configOptions: response.configOptions };
        }
        {
          const requiredMode = sessionHooks?.requiredMode;
          if (requiredMode) {
            // A resumed session may come back in another mode; the Provider's required mode is enforced again.
            const failure = (effectiveMode?: string) => requiredModeFailure({
              provider: input.launch.provider, requiredMode, hint: sessionHooks.requiredModeHint, effectiveMode
            });
            if (!session.modes?.availableModes.some(mode => mode.id === requiredMode)) throw failure(session.modes?.currentModeId);
            let assumed = session.modes.currentModeId;
            if (assumed !== requiredMode) {
              reportedModes.delete(session.sessionId);
              await context.request(acp.methods.agent.session.setMode, {
                sessionId: session.sessionId, modeId: requiredMode
              }, { cancellationSignal: startupSignal });
              assumed = requiredMode;
            }
            const effective = effectiveSessionMode(reportedModes.get(session.sessionId), assumed);
            if (effective !== requiredMode) throw failure(effective);
          }
          if (input.launch.modelSelection === "session_config_option" && input.launch.model) {
            // Part of startup: bounded by the startup timeout and Attempt
            // cancellation, and completed before any prompt is sent.
            const choice = resolveSessionModelOption(session.configOptions, input.launch.model);
            let response: acp.SetSessionConfigOptionResponse;
            try {
              response = await context.request(acp.methods.agent.session.setConfigOption, {
                sessionId: session.sessionId, configId: choice.configId, value: choice.value
              }, { cancellationSignal: startupSignal });
            } catch (error) {
              // Cancellation, timeout and transport loss keep their own failure.
              if (startupSignal.aborted) throw error;
              // Only an invalid-params answer is the Provider refusing this value.
              if (error instanceof acp.RequestError && error.code === -32602) {
                throw modelInvalid(`the Provider rejected model ${choice.label}: ${error.message}`);
              }
              throw modelRequestFailed(choice.label, error);
            }
            // A cancelled request may still resolve when the Provider answers
            // the cancellation with a result; startup has failed regardless.
            startupSignal.throwIfAborted();
            assertSessionModelApplied(response.configOptions, choice);
            await input.onModelSelected?.(choice);
          }
          startupSignal.throwIfAborted();
          reviewSessionId = session.sessionId;
          startupTimeout.dispose();
          idleTimeout = input.launch.idleTimeoutMs === null ? undefined : createTimeoutWatchdog(
            input.launch.idleTimeoutMs,
            "agent_idle_timeout",
            `no ACP activity for ${input.launch.idleTimeoutMs}ms`,
            terminate,
            true
          );
          const runtimeSignal = AbortSignal.any([transport.signal, ...[idleTimeout?.signal, maxRuntimeTimeout?.signal].filter((signal): signal is AbortSignal => signal !== undefined)]);
          const metadata = {
            protocolVersion: initialized.protocolVersion,
            sessionId: session.sessionId,
            agentName: initialized.agentInfo?.name,
            agentVersion: initialized.agentInfo?.version
          };
          await input.onSession(metadata);
          if (sessionSystemPrompt !== undefined) await input.onPrompt?.("system", sessionSystemPrompt);
          idleTimeout?.touch();
          const turn = (prompt: string, signal: AbortSignal) => context.request(acp.methods.agent.session.prompt, {
            sessionId: session.sessionId, prompt: [{ type: "text", text: prompt }]
          }, { cancellationSignal: signal });
          const updatesBeforePrompt = turnUpdates;
          let outcome = await promptUntilSubmission(
            turn,
            firstMessage,
            resumed ? "follow-up" : "initial",
            runtimeSignal,
            input.waitForSubmission,
            input.onPrompt
          ).catch((error: unknown) => {
            // Some Providers accept session/resume and only find the session missing on the first prompt. A prompt
            // that fails before any turn output is a failed resume; the Provider's own message is kept.
            if (!resumed || runtimeSignal.aborted || turnUpdates !== updatesBeforePrompt || !(error instanceof Error)) throw error;
            const data = error instanceof acp.RequestError && error.data !== undefined ? ` ${JSON.stringify(error.data)}` : "";
            throw new Error(`agent_session_resume_failed: the Provider could not continue resumed session ${resumed.sessionId}: ${error.message}${data}`, { cause: error });
          });
          if (outcome.submitted) return { ...metadata, stopReason: "submitted" };
          let response = outcome.response;
          if (!(await input.isSubmitted())) {
            idleTimeout?.touch();
            const reminder = typeof input.reminder === "string"
              ? input.reminder
              : input.reminder({ permissionDenied });
            permissionDenied = false;
            outcome = await promptUntilSubmission(
              turn,
              reminder,
              "reminder",
              runtimeSignal,
              input.waitForSubmission,
              input.onPrompt
            );
            if (outcome.submitted) return { ...metadata, stopReason: "submitted" };
            response = outcome.response;
          }
          if (!(await input.isSubmitted())) {
            const denial = permissionDenied ? " after a permission request was denied" : "";
            throw new Error(`agent_submission_missing: ACP Agent ended with ${response.stopReason}${denial} without run review submit`);
          }
          return { ...metadata, stopReason: response.stopReason };
        }
      });
    return { ...result, stderr };
  } catch (error) {
    const timeoutError = timeoutReason(startupTimeout, idleTimeout, maxRuntimeTimeout);
    const transportAtFailure = transport.signal.aborted ? transport.signal.reason : undefined;
    failureInFlight = timeoutError ?? transportAtFailure ?? error;
    const exitCode = process.exitCode;
    startupTimeout.dispose();
    idleTimeout?.dispose();
    maxRuntimeTimeout?.dispose();
    // RPC stdout and diagnostic stderr are separate pipes. Drain stderr during
    // shutdown before constructing the error, even when stdout arrived first.
    terminate();
    await beforeStop().catch(() => undefined);
    await drainAgentStderr(process.stderr);
    await settle();
    const transportError = spawnFailure ?? transportAtFailure;
    // Keep the complete diagnostic error if lifecycle capture also fails.
    if (timeoutError) {
      failureInFlight = new Error(withAgentStderr(timeoutError.message, stderr), { cause: error });
    } else if (transportError) {
      failureInFlight = new Error(withAgentStderr(transportError.message, stderr), { cause: error });
    } else if (error instanceof Error && error.message.startsWith("agent_process_spawn:")) {
      failureInFlight = error;
    } else if (exitCode !== null && exitCode !== 0) {
      failureInFlight = new Error(withAgentStderr(`agent_process_exit: exited ${exitCode}`, stderr), { cause: error });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      failureInFlight = new Error(withAgentStderr(message, stderr), { cause: error });
    }
    throw failureInFlight;
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
    startupTimeout.dispose();idleTimeout?.dispose();maxRuntimeTimeout?.dispose();
    try { await beforeStop(); }
    catch (cleanupError) {
      if (!failureInFlight) throw cleanupError;
      const primary = failureInFlight;
      const message = primary instanceof Error ? primary.message : String(primary);
      throw new AggregateError([primary,cleanupError],`${message}\nReviewer lifecycle capture failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,{cause:primary});
    } finally {
      // beforeStop has already run (or failed); wait for the tree termination
      // itself, so a returning worker no longer races its Provider's exit.
      await signalTermination();
      await drainAgentStderr(process.stderr);
      await settle();
      const detach = () => {
        process.off("exit",onExit);process.off("error",onProcessError);
        process.stdout.off("end",onDisconnect);process.stdout.off("close",onDisconnect);process.stdout.off("error",onStreamError);
      };
      // cross-spawn may synthesize ENOENT on a Windows wrapper's exit after
      // stdout EOF. Never remove its error listener before close.
      if(hasClosed)detach();else void closed.then(detach);
    }
  }
}

async function assertAbsoluteLaunchCommand(command: string): Promise<void> {
  const candidates = [command];
  if (process.platform === "win32" && !extname(command)) {
    const extensions = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
      .split(";")
      .filter(Boolean);
    candidates.push(...extensions.map((extension) => `${command}${extension.toLowerCase()}`));
  }
  for (const candidate of candidates) {
    if (await access(candidate).then(() => true, () => false)) return;
  }
  throw new Error(`agent_process_spawn: executable not found: ${command}`);
}

async function drainAgentStderr(stderr: Readable): Promise<void> {
  if (stderr.closed) return;
  await new Promise<void>((resolveDrain) => {
    const finish = () => {
      clearTimeout(timer);
      stderr.off("close", finish);
      resolveDrain();
    };
    // Bound cleanup if a Provider descendant keeps the diagnostic pipe open.
    const timer = setTimeout(finish, 1_000);
    stderr.once("close", finish);
  });
}

function withAgentStderr(message: string, stderr: string): string {
  const diagnostic = stderr.trim();
  return diagnostic ? `${message}\nAgent stderr:\n${diagnostic}` : message;
}

function spawnAgent(launch: AgentReviewProviderLaunch): ChildProcessWithoutNullStreams {
  return spawnCommand(launch.command, launch.args, {
    cwd: launch.cwd,
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"]
  }) as ChildProcessWithoutNullStreams;
}

async function waitForSpawn(process: ChildProcessWithoutNullStreams, signal: AbortSignal): Promise<void> {
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    const cleanup = () => {
      process.off("spawn", onSpawn);
      process.off("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onSpawn = () => {
      cleanup();
      resolveSpawn();
    };
    const onError = (error: Error) => {
      cleanup();
      rejectSpawn(new Error(`agent_process_spawn: ${error.message}`, { cause: error }));
    };
    const onAbort = () => {
      cleanup();
      rejectSpawn(signal.reason ?? new Error("Agent process start aborted"));
    };
    process.once("spawn", onSpawn);
    process.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type PromptTurn = (prompt: string, signal: AbortSignal) => Promise<acp.PromptResponse>;

/** Session updates that describe the session rather than a turn's output. */
const sessionMetadataUpdates = new Set<string>(["available_commands_update", "current_mode_update", "config_option_update", "session_info_update", "usage_update"]);

/** The `session/resume` request: the adapter's own, or derived from its `session/new` request so its options apply again. */
export function resumeSessionRequest(hooks: AgentReviewProviderRuntime["session"] | undefined, cwd: string, model: string | undefined, sessionId: string): acp.ResumeSessionRequest {
  const own = hooks?.resumeSessionRequest?.(cwd, model, sessionId);
  if (own) return own;
  const created = hooks?.newSessionRequest?.(cwd, model) ?? { cwd, mcpServers: [] };
  return {
    sessionId, cwd: created.cwd, mcpServers: created.mcpServers,
    ...(created.additionalDirectories ? { additionalDirectories: created.additionalDirectories } : {}),
    ...(created._meta ? { _meta: created._meta } : {})
  };
}

/** Whether the Agent declares ACP `session/resume`; `loadSession` alone does not count. */
export function acceptsSessionResume(capabilities: acp.AgentCapabilities | undefined): boolean {
  return capabilities?.sessionCapabilities?.resume != null;
}

/**
 * ACP `session/new.systemPrompt` and its `sessionCapabilities.systemPrompt` advertisement are
 * not yet in the SDK types; an Agent that declares the capability accepts at least `append`.
 */
type NewSessionRequestWithSystemPrompt = acp.NewSessionRequest & {
  systemPrompt: { mode: "append"; content: Array<{ type: "text"; text: string }> };
};

function withSessionSystemPrompt(request: acp.NewSessionRequest, text: string): NewSessionRequestWithSystemPrompt {
  return { ...request, systemPrompt: { mode: "append", content: [{ type: "text", text }] } };
}

function acceptsSessionSystemPrompt(capabilities: acp.AgentCapabilities | undefined): boolean {
  const sessionCapabilities = capabilities?.sessionCapabilities as { systemPrompt?: unknown } | null | undefined;
  return sessionCapabilities?.systemPrompt != null;
}

async function promptUntilSubmission(
  promptTurn: PromptTurn,
  prompt: string,
  kind: "initial" | "follow-up" | "reminder",
  timeoutSignal: AbortSignal,
  waitForSubmission: (() => Promise<void>) | undefined,
  onPrompt: ((kind: AgentReviewPromptKind, prompt: string) => void | Promise<void>) | undefined
): Promise<{ submitted: true } | { submitted: false; response: acp.PromptResponse }> {
  timeoutSignal.throwIfAborted();
  await onPrompt?.(kind, prompt);
  timeoutSignal.throwIfAborted();
  if (!waitForSubmission) {
    return { submitted: false, response: await promptTurn(prompt, timeoutSignal) };
  }
  const turn = new AbortController();
  const signal = AbortSignal.any([timeoutSignal, turn.signal]);
  const response = promptTurn(prompt, signal).then((value) => ({ kind: "response" as const, value }));
  const submitted = waitForSubmission().then(() => ({ kind: "submitted" as const }));
  const outcome = await Promise.race([response, submitted]);
  if (outcome.kind === "response") return { submitted: false, response: outcome.value };
  turn.abort();
  void response.catch(() => undefined);
  return { submitted: true };
}

type AgentTimeoutCode = "agent_startup_timeout" | "agent_idle_timeout" | "agent_max_runtime_timeout";

class AgentTimeoutError extends Error {
  constructor(readonly code: AgentTimeoutCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "AgentTimeoutError";
  }
}

type TimeoutWatchdog = {
  signal: AbortSignal;
  touch(): void;
  dispose(): void;
};

function createTimeoutWatchdog(
  timeoutMs: number,
  code: AgentTimeoutCode,
  detail: string,
  onTimeout: () => void,
  resetOnActivity = false
): TimeoutWatchdog {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (controller.signal.aborted) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new AgentTimeoutError(code, detail));
      onTimeout();
    }, timeoutMs);
  };
  schedule();
  return {
    signal: controller.signal,
    touch: () => {
      if (resetOnActivity) schedule();
    },
    dispose: () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    }
  };
}

function combineSignals(required: AbortSignal, optional: AbortSignal | undefined): AbortSignal {
  return optional ? AbortSignal.any([required, optional]) : required;
}

function timeoutReason(...watchdogs: Array<TimeoutWatchdog | undefined>): AgentTimeoutError | undefined {
  for (const watchdog of watchdogs) {
    const reason = watchdog?.signal.reason;
    if (reason instanceof AgentTimeoutError) return reason;
  }
  return undefined;
}

function currentModeUpdate(message: unknown): { sessionId: string; modeId: string } | undefined {
  if (!message || typeof message !== "object") return undefined;
  const { method, params } = message as { method?: unknown; params?: unknown };
  if (method !== "session/update" || !params || typeof params !== "object") return undefined;
  const { sessionId, update } = params as { sessionId?: unknown; update?: { sessionUpdate?: unknown; currentModeId?: unknown } };
  if (typeof sessionId !== "string" || update?.sessionUpdate !== "current_mode_update" || typeof update.currentModeId !== "string") return undefined;
  return { sessionId, modeId: update.currentModeId };
}

async function readWorkspaceTextFile(
  workspaceRoot: string,
  request: acp.ReadTextFileRequest
): Promise<acp.ReadTextFileResponse> {
  const acp = await import("@agentclientprotocol/sdk");
  const path = resolve(request.path);
  if (!isAbsolute(request.path) || !isWithin(workspaceRoot, path)) {
    throw new acp.RequestError(-32000, `agent_fs_denied: path is outside the workspace: ${request.path}`, { code: "REVIEW_RESOURCE_DENIED" });
  }
  const root = await realpath(workspaceRoot), target = await realpath(path);
  if (!isWithin(root, target)) throw new acp.RequestError(-32000, `agent_fs_denied: path is outside the workspace: ${request.path}`, { code: "REVIEW_RESOURCE_DENIED" });
  const handle = await open(target, "r");
  let content: string;
  try {
    const identity = await handle.stat();
    if (!identity.isFile()) throw new acp.RequestError(-32000, "agent_fs_denied: target is not a regular file", { code: "REVIEW_RESOURCE_DENIED" });
    const verify = async () => {
      const current = await realpath(path), info = await stat(current);
      if (current !== target || !isWithin(root, current) || info.dev !== identity.dev || info.ino !== identity.ino) throw new acp.RequestError(-32000, "agent_fs_denied: file identity changed", { code: "REVIEW_RESOURCE_DENIED" });
    };
    await verify(); content = await handle.readFile("utf8"); await verify();
  } finally { await handle.close(); }
  const lines = content.split("\n");
  const start = Math.max(0, (request.line ?? 1) - 1);
  const end = request.limit === undefined || request.limit === null ? undefined : start + Math.max(0, request.limit);
  return { content: lines.slice(start, end).join("\n") };
}

function isWithin(root: string, path: string): boolean {
  const child = relative(resolve(root), path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}
