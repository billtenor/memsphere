import { delimiter, join, resolve } from "node:path";
import { mkdir, realpath } from "node:fs/promises";
import { artifactReviewAssignmentId, type ArtifactReviewAgentFailure } from "../artifact-review.js";
import { readConfig } from "../config.js";
import { resolveMemsphereHome } from "../home.js";
import { resolveWorkspaceIdentity } from "../project/workspace.js";
import {
  assertArtifactReviewAgentAttemptRunning,
  claimArtifactReviewAgentAssignment,
  failArtifactReviewAgentAssignment,
  readArtifactReviewForActor,
  readOwnEarlierReviewRound,
  readReviewContinuityFacts,
  readReviewSessionState,
  recordArtifactReviewAgentContinuity,
  recordArtifactReviewAgentSession,
  recordArtifactReviewAgentSessionWait,
  recordArtifactReviewAgentProcesses,
  recordArtifactReviewAgentStop
} from "../context_control/review-repository.js";
import { archiveAttempt, archiveReleasedSession, localSessionId, managedSession } from "./review-archive.js";
import { createReviewDirectory, directoryIdentity, removeReviewDirectory, workspaceId } from "./review-directory.js";
import { runAgentReviewAcpSession } from "./client.js";
import { AgentActivityRecorder } from "./activity.js";
import { createAgentReviewCliRuntime } from "./cli-runtime.js";
import { buildArtifactReviewerFollowUp, buildArtifactReviewerPrompt, buildArtifactReviewerReminder } from "./prompt.js";
import { effectiveContinuity, followUpKind } from "../context_control/review-continuity.js";
import { ReviewSessionRegistry, reviewSessionKey, type RegisteredSession, type ReviewSessionKey } from "./review-session-registry.js";
import { endOverlappingSessions, enterReviewSession, leaveReviewSession, recordSessionEntry, type EnteredSession } from "./review-session-entry.js";
import type { ArtifactReviewAgentContext } from "../run/state.js";
import type { PromptLocale } from "../prompts/index.js";
import { getAgentReviewProvider, type AgentReviewProvider } from "./provider.js";
import { AcpProviderConfigurationError } from "./validation.js";
import { resolvePromptLocale } from "../prompts/index.js";
import { assertWindowsPrerequisites } from "../windows-prerequisites.js";

export type AgentReviewWorkerOptions = {
  signal?: AbortSignal;
  config?: string;
  review?: string;
  round?: string;
  assignment?: string;
  nodeExecutable?: string;
  cliEntrypoint?: string;
  workspaceRoot?: string;
  providerResolver?: (id: string | undefined) => AgentReviewProvider;
  runSession?: typeof runAgentReviewAcpSession;
  /** How often a running worker checks that its attempt is still current. */
  cancellationCheckMs?: number;
};

/** A Store-confirmed cancellation of this attempt, as opposed to a worker failure. */
export class ReviewAttemptCancelled extends Error {
  constructor() { super("review_attempt_cancelled: the attempt is no longer current"); this.name = "ReviewAttemptCancelled"; }
}

/**
 * The worker owns its Provider process, so it stops the Provider itself once a
 * rewind, cancellation or retry makes its attempt stale. Only a Store-confirmed
 * conflict that is not a completed submission aborts; read errors are checked
 * again on the next interval.
 */
export function watchAttemptCancellation(input: {
  assertCurrent(): Promise<void>;
  isSubmitted(): Promise<boolean>;
  intervalMs: number;
}): { signal: AbortSignal; stop(): Promise<void> } {
  const cancellation = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let inFlight: Promise<void> = Promise.resolve();
  const check = async () => {
    try { await input.assertCurrent(); }
    catch (error) {
      if ((error as { code?: string }).code === "REVIEW_CONFLICT" && !(await input.isSubmitted().catch(() => false))) {
        cancellation.abort(new ReviewAttemptCancelled());
        return;
      }
    }
    schedule();
  };
  const schedule = () => { if (!stopped) timer = setTimeout(() => { inFlight = check(); }, input.intervalMs); };
  schedule();
  // Stopping also waits for a check already reading the Store, so a returning
  // worker leaves no open Store file behind (Windows cannot remove it otherwise).
  return { signal: cancellation.signal, stop: async () => { stopped = true; clearTimeout(timer); await inFlight; } };
}

export async function runArtifactReviewAgentWorker(options: AgentReviewWorkerOptions): Promise<void> {
  options.signal?.throwIfAborted();
  const reviewId = requiredOption(options.review, "--review");
  const roundId = requiredOption(options.round, "--round");
  const assignmentId = requiredOption(options.assignment, "--assignment");
  const nodeExecutable = requiredOption(options.nodeExecutable, "--node-executable");
  const cliEntrypoint = requiredOption(options.cliEntrypoint, "--cli-entrypoint");
  const config = await readConfig(requiredOption(options.config, "--config"));
  options.signal?.throwIfAborted();
  const claimed = await claimArtifactReviewAgentAssignment({
    runsRoot: config.runsRoot,
    reviewId,
    roundId,
    actorId: assignmentId,
    workerPid: process.pid
  });
  if (!claimed) return;

  const { actorId } = claimed.assignment;
  const common = {
    runsRoot: config.runsRoot,
    reviewId,
    roundId,
    actorId,
    attemptId: claimed.attempt.id
  };
  const callerDirectory = resolve(options.workspaceRoot ?? process.cwd());
  let sourceWorkspace = callerDirectory;

  let workspaceRoot = callerDirectory;
  let attemptDirectory: Awaited<ReturnType<typeof createReviewDirectory>> | undefined;
  const activity = new AgentActivityRecorder({
    ...common,
    runId: claimed.run.id,
    assignmentId: artifactReviewAssignmentId(claimed.assignment),
    workspaceRoot,
    onError: (error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`Agent Activity recording failed: ${message.slice(0, 2_000)}\n`);
    }
  });
  activity.recordLifecycle("running", "Agent worker started");
  let cliRuntime: Awaited<ReturnType<typeof createAgentReviewCliRuntime>> | undefined;
  const isSubmitted = async () => {
    const current = await readArtifactReviewForActor({
      runsRoot: config.runsRoot,
      reviewId,
      roundId,
      actorId
    });
    return current.assignment.status === "submitted";
  };
  const cancellation = watchAttemptCancellation({
    assertCurrent: () => assertArtifactReviewAgentAttemptRunning(common),
    isSubmitted,
    intervalMs: options.cancellationCheckMs ?? 2_000
  });
  const sessionSignal = options.signal ? AbortSignal.any([options.signal, cancellation.signal]) : cancellation.signal;
  const actor = claimed.run.controlPlane?.actors[actorId];
  let created: { sessionId: string; cwd: string; version?: string; localId?: string } | undefined;
  let closed = false;
  let receivedId = false;
  const registry = new ReviewSessionRegistry(config.scopeRoot, undefined, async (key, session, state, directory) =>
    archiveReleasedSession(config.scopeRoot, config.runsRoot, key, session, state ?? await readReviewSessionState(common), directory));
  let sessionKey: ReviewSessionKey | undefined;
  let entered: EnteredSession | undefined;
  const recordCleanupFailure = (session: RegisteredSession) =>
    activity.recordLifecycle("cleanup_failed", `Review session directory retained: ${session.directory}; ${session.cleanup?.error ?? "unknown"}`);
  try {
    options.signal?.throwIfAborted();
    if (config.project?.store?.type === "embedded") {
      const canonical = await resolveWorkspaceIdentity(config.memoryRoot);
      const caller = await resolveWorkspaceIdentity(callerDirectory);
      // View/server launches can have a cwd in a different repository. Keep an
      // actual source worktree when present; otherwise use this verified Project.
      if (caller.kind !== "git" || caller.key !== canonical.key) sourceWorkspace = canonical.path;
    }
    // Context continuity applies to graph Reviews only; free exploration Reviews always run as round.
    const facts = await readReviewContinuityFacts(common);
    const mode = facts ? effectiveContinuity(facts) : "round";
    if (facts) {
      // A different mode in an overlapping scope ends the participant's earlier session.
      for (const session of await endOverlappingSessions(registry, facts, mode)) recordCleanupFailure(session);
    }
    // A round Attempt works in its own new, empty directory.
    const enterRoundWorkspace = async () => {
      const temporaryRoot = join(callerDirectory, "tmp");
      await mkdir(temporaryRoot, { recursive: true });
      attemptDirectory = await createReviewDirectory(join(temporaryRoot, "memsphere-review-"));
      workspaceRoot = attemptDirectory.directory;
      activity.recordLifecycle("workspace", `Attempt working directory: ${workspaceRoot}`);
    };
    if (mode === "round" || !facts) {
      await enterRoundWorkspace();
    } else {
      await recordArtifactReviewAgentContinuity({ ...common, continuity: mode });
      const readState = () => readReviewSessionState(common);
      sessionKey = reviewSessionKey(facts, mode);
      entered = await enterReviewSession({
        registry, mode, runId: facts.runId, stepId: facts.stepId, roundId, actorId, attemptId: claimed.attempt.id, reviewHandle: reviewId,
        provider: actor?.kind === "agent" ? actor.agent.providerType : "", callerDirectory, otherAttempts: facts.otherAttempts, signal: sessionSignal,
        readState,
        onWait: async holder => {
          await recordArtifactReviewAgentSessionWait({ ...common, ...(holder ? { holder } : {}) });
          activity.recordLifecycle("session_wait", holder ? `Waiting for the ${mode} session held by Step ${holder.stepId}, Round ${holder.roundId}` : "Session acquired");
        }
      });
      workspaceRoot = await realpath(entered.session.directory);
      activity.recordLifecycle("workspace", `${entered.resume ? "Resumed" : "New"} ${mode} session working directory: ${workspaceRoot}`);
    }
    await assertWindowsPrerequisites();
    if (!actor || actor.kind !== "agent") throw new Error(`agent_actor_missing: ${actorId}`);
    const runtime = cliRuntime = await createAgentReviewCliRuntime({ nodeExecutable, cliEntrypoint });
    const launchReview = async () => {
      const provider = (options.providerResolver ?? getAgentReviewProvider)(actor.agent.providerType);
      const launch = provider.buildLaunch({
        actor,
        workspaceRoot,
        sessionEnv: {
          TMPDIR: workspaceRoot,
          TMP: workspaceRoot,
          TEMP: workspaceRoot,
          MEMSPHERE_CLI: runtime.launcherPath,
          MEMSPHERE_HOME: resolveMemsphereHome(),
          MEMSPHERE_REVIEW_SOURCE_WORKSPACE: sourceWorkspace,
          MEMSPHERE_REVIEW_HANDLE: reviewId,
          MEMSPHERE_REVIEW_ROUND_ID: roundId,
          MEMSPHERE_REVIEW_RUN_ID: claimed.run.id,
          ...(claimed.run.frozenMemoryRunId ? { MEMSPHERE_REVIEW_MEMORY_RUN_ID: claimed.run.id } : {}),
          MEMSPHERE_REVIEW_ASSIGNMENT_ID: artifactReviewAssignmentId(claimed.assignment),
          MEMSPHERE_REVIEW_ATTEMPT_ID: claimed.attempt.id,
          MEMSPHERE_CONFIG_PATH: config.configPath,
          MEMSPHERE_WORKSPACE_ROOT: workspaceRoot,
          PATH: [runtime.directory, process.env.PATH].filter(Boolean).join(delimiter)
        }
      });
      const permissionControl = launch.runtime.permissionControl;
      const locale = resolvePromptLocale(claimed.run.language);
      // A resumed session already holds its system prompt, so only the follow-up message is sent.
      const prompt: { firstMessage: string; systemPrompt?: string } = entered?.resume
        ? { firstMessage: await followUpMessage(entered, claimed, locale, { ...common, stepId: facts!.stepId }) }
        : await buildArtifactReviewerPrompt({ context: claimed, locale, permissionControl, ...(entered ? { continuous: true } : {}) });
      const localId = launch.runtime.session?.archive
        ? await directoryIdentity(workspaceRoot).then(dir => localSessionId(launch, dir)).catch(() => undefined) : undefined;
      closed = false;
      return (options.runSession ?? runAgentReviewAcpSession)({
        launch,
        signal: sessionSignal,
        assertLaunchValid: () => assertArtifactReviewAgentAttemptRunning(common),
        onBeforeStop: providerPid => recordArtifactReviewAgentProcesses({ ...common, workerPid: process.pid, providerPid }),
        prompt: prompt.firstMessage,
        systemPrompt: prompt.systemPrompt,
        ...(entered ? { continuity: { mode: entered.session.mode, ...(entered.resume ? { resume: { sessionId: entered.resume } } : {}) } } : {}),
        reminder: ({ permissionDenied }) => buildArtifactReviewerReminder(locale, { permissionControl, permissionDenied }),
        workspaceRoot,
        isSubmitted,
        onCreated: (sessionId, version) => { receivedId = true; created = { sessionId, version, cwd: workspaceRoot, localId }; },
        onStopped: () => { closed = true; },
        assertResumeOwner: async version => {
          if (!entered?.resume) throw new Error("No continuous session");
          const record = await registry.read(entered.key);
          const head = record?.queue[0];
          const session = record?.sessions.find(s => s.localId === entered!.session.localId);
          if (head?.attemptId !== common.attemptId || head.pid !== process.pid || head.session !== session?.localId
            || !session || session.cleanup || session.localId !== localId || session.sessionId !== entered.resume || session.directory !== workspaceRoot)
            throw new Error("Reviewer no longer owns this session");
          const target = await managedSession(config.scopeRoot, entered.key, session, await readReviewSessionState(common), false, await directoryIdentity(workspaceRoot));
          if (!target || typeof target === "string" || target.version !== version) throw new Error("Reviewer session identity changed");
          await assertArtifactReviewAgentAttemptRunning(common);
        },
        onSession: async (metadata) => {
          // Registered at once, so a retry can resume the session even if this Attempt fails later.
          if (entered) {
            // From here a failed write can be ambiguous. Never give the same ID two cleanup owners.
            created = undefined;
            await recordSessionEntry(registry, entered, metadata.sessionId, { stepId: facts!.stepId, roundId, attemptId: claimed.attempt.id }, localId);
          }
          await recordArtifactReviewAgentSession({ ...common, ...metadata });
          activity.recordLifecycle("connected", "ACP session connected");
        },
        onUpdate: (update) => activity.recordSessionUpdate(update),
        onPrompt: (kind, text) => activity.recordPrompt(kind, text),
        onDiagnostic: (kind, message) => activity.recordLifecycle(kind, message)
      });
    };
    let result: Awaited<ReturnType<typeof launchReview>>;
    try {
      result = await launchReview();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Only a default may fall back: a Provider that does not declare session resume reviews this Attempt as round.
      // An explicit review or run keeps failing, and a session that was already resumed never falls back.
      if (!facts?.defaulted || !entered || entered.resume || !sessionKey || cancellation.signal.aborted || !message.startsWith("agent_session_resume_unsupported:")) throw error;
      activity.recordLifecycle("continuity_fallback", `The Provider does not declare session resume; the default ${mode} falls back to round for this Attempt`);
      for (const session of await leaveReviewSession(registry, sessionKey, claimed.attempt.id, () => readReviewSessionState(common))) recordCleanupFailure(session);
      sessionKey = undefined; entered = undefined;
      for (const session of await endOverlappingSessions(registry, facts, "round")) recordCleanupFailure(session);
      await recordArtifactReviewAgentContinuity(common);
      await enterRoundWorkspace();
      result = await launchReview();
    }
    activity.recordLifecycle(result.stopReason === "submitted" ? "submitted" : "stopped", "Agent review stopped");
    await recordArtifactReviewAgentStop({ ...common, stopReason: result.stopReason });
  } catch (error) {
    if (cancellation.signal.aborted) {
      // The attempt was already cancelled in the Store; there is nothing to fail.
      activity.recordLifecycle("stopped", "Agent review stopped: the attempt is no longer current");
      return;
    }
    const failure = classifyAgentFailure(error);
    activity.recordLifecycle("failed", `Agent review failed: ${failure.code}`);
    await failArtifactReviewAgentAssignment({
      ...common,
      failure,
      stopReason: "worker_error"
    });
  } finally {
    await cancellation.stop();
    await cliRuntime?.cleanup().catch(() => undefined);
    // The Provider process tree has stopped: leave the session queue, and remove the session directory if its
    // session has ended and no other review waits for it.
    if (sessionKey) {
      try { for (const session of await leaveReviewSession(registry, sessionKey, claimed.attempt.id, () => readReviewSessionState(common))) recordCleanupFailure(session); }
      catch (error) { activity.recordLifecycle("cleanup_failed", `Review session queue not released: ${error instanceof Error ? error.message : String(error)}`); }
    }
    let directory: string | undefined;
    if (attemptDirectory) {
      const result = await removeReviewDirectory(attemptDirectory.directory, attemptDirectory.identity);
      directory = result.identity;
      if (result.error) activity.recordLifecycle("cleanup_failed", `Attempt directory retained: ${attemptDirectory.directory}; ${result.error}`);
    } else if (created && entered) {
      // session/new succeeded before the continuous registration could take ownership.
      const current = await directoryIdentity(created.cwd).catch(() => undefined);
      if (current === workspaceId(entered.session.localId)) directory = current;
    }
    if (created) {
      const result = await archiveAttempt(config.scopeRoot, actorId, actor, created, closed, directory).catch(() => "failed");
      activity.recordLifecycle("session_archive", `Reviewer session archive: ${result}`);
    } else if (!entered?.resume && !receivedId) {
      activity.recordLifecycle("session_archive", "Reviewer session archive skipped: no session ID");
    }
    await activity.close();
  }
}

/** The first message of a resumed session: 5a, 5b or 5c by what the session handled before. */
async function followUpMessage(entered: EnteredSession, context: ArtifactReviewAgentContext, locale: PromptLocale, input: { runsRoot: string; reviewId: string; roundId: string; actorId: string; stepId: string }): Promise<string> {
  const kind = followUpKind(entered.entries, { stepId: input.stepId, roundId: input.roundId });
  if (kind.kind === "initial") throw new Error("review_session_invalid: a resumed session has no earlier review");
  const previous = kind.kind === "round"
    ? await readOwnEarlierReviewRound({ runsRoot: input.runsRoot, reviewId: input.reviewId, actorId: input.actorId, roundId: kind.previousRoundId, beforeRoundId: input.roundId })
    : undefined;
  return buildArtifactReviewerFollowUp({ context, locale, kind: kind.kind, ...(previous ? { previous } : {}) });
}

export function classifyAgentFailure(error: unknown): ArtifactReviewAgentFailure {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof AcpProviderConfigurationError) {
    return {
      stage: "spawn",
      code: error.field === "args"
        ? "agent_provider_arguments_invalid"
        : "agent_provider_command_invalid",
      message,
      category: "provider"
    };
  }
  // Continuous sessions never fall back to a new session: both codes are final for the Attempt.
  const resumeCode = message.match(/^(agent_session_resume_(?:unsupported|failed)):/)?.[1];
  if (resumeCode) return { stage: "session", code: resumeCode, message, category: "provider" };
  if (/listen EPERM|EACCES/i.test(message)) {
    return { stage: "session", code: "agent_environment_failed", message, category: "environment" };
  }
  const timeoutCode = message.match(/^(agent_(?:startup|idle|max_runtime)_timeout):/)?.[1];
  if (timeoutCode) return { stage: "timeout", code: timeoutCode, message, category: "environment" };
  if (message.startsWith("acp_protocol") || message.includes("JSON-RPC")) return { stage: "protocol", code: "acp_protocol_error", message, category: "provider" };
  if (message.startsWith("agent_connection_closed:")) return { stage: "protocol", code: "agent_connection_closed", message, category: "provider" };
  if (message.startsWith("cli_") || message.startsWith("review_") || message.includes("CLI handshake")) {
    return { stage: "cli", code: message.split(":", 1)[0], message, category: "reviewer" };
  }
  if (message.startsWith("agent_provider") || message.startsWith("agent_identity")) {
    return { stage: "spawn", code: message.split(":", 1)[0], message, category: "provider" };
  }
  if ((message.startsWith("agent_process_spawn") || message.includes("ENOENT")) && /ENOENT|not found/i.test(message)) {
    return { stage: "spawn", code: "agent_provider_not_installed", message, category: "provider" };
  }
  if (/not authenticated|authentication required|unauthorized|please log[ -]?in|login required/i.test(message)) {
    return { stage: "session", code: "agent_provider_auth_required", message, category: "provider" };
  }
  if (/unknown model|model .*not found|invalid model|unsupported model/i.test(message)) {
    return { stage: "session", code: "agent_provider_model_invalid", message, category: "provider" };
  }
  if (message.startsWith("agent_process")) {
    return { stage: "process", code: "agent_process_failed", message, category: "environment" };
  }
  if (message.startsWith("agent_submission_missing")) return { stage: "prompt", code: "agent_submission_missing", message, category: "reviewer" };
  return { stage: "session", code: "agent_session_failed", message, category: "unknown" };
}

function requiredOption(value: string | undefined, name: string): string {
  const normalized = value?.trim();
  if (!normalized) throw new Error(`${name} is required`);
  return normalized;
}
