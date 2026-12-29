import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { resolveExecutable } from "./detection.js";
import { isDeepStrictEqual } from "node:util";
import type { ControlPlaneActor } from "../control-plane/index.js";
import { graphReviewId } from "../context_control/graph-review.js";
import { captureProcessGroup, captureProcessIdentity, tracksProcessIdentity } from "../context_control/review-process.js";
import type { ReviewSessionSweepState } from "../context_control/runtime.js";
import { projectPaths } from "../project/paths.js";
import { AgentActivityRecorder } from "./activity.js";
import { findAcpProviderAdapter } from "./providers/index.js";
import { getAgentReviewProvider, type AgentReviewProviderLaunch } from "./provider.js";
import type { RegisteredSession, ReviewSessionKey } from "./review-session-registry.js";
import { archiveSession, type ArchiveResult } from "./session-archive.js";

export async function directoryIdentity(directory: string) {
  if (await realpath(directory) !== directory) return;
  const info = await stat(directory, { bigint: true });
  if (info.isDirectory()) return [directory, String(info.dev), String(info.ino), String(info.birthtimeNs)];
}

/** A local ID identifies this workspace and Provider installation. No path or environment is stored in it. */
export async function localSessionId(launch: AgentReviewProviderLaunch, directory: string[] | undefined) {
  const { env, command, provider } = launch;
  if (!directory || !env.HOME || !isAbsolute(env.HOME)) return;
  const executable = await resolveExecutable(command, env.PATH);
  if (!executable || !isAbsolute(executable)) return;
  const root = provider === "codex" ? env.CODEX_HOME ?? join(env.HOME, ".codex")
    : provider === "claude" ? env.CLAUDE_CONFIG_DIR ?? join(env.HOME, ".claude")
    : provider === "traex" ? join(env.TRAE_HOME ?? join(env.HOME, ".trae"), "cli") : undefined;
  if (!root || !isAbsolute(root)) return;
  const binary = await stat(executable, { bigint: true });
  const home = await realpath(root);
  const history = await stat(home, { bigint: true });
  if (!history.isDirectory()) return;
  return createHash("sha256").update(JSON.stringify([provider, directory, await realpath(executable),
    String(binary.dev), String(binary.ino), String(binary.mtimeNs), home, String(history.dev), String(history.ino)])).digest("hex");
}

/** Never execute a command from a session record or from an obsolete Actor snapshot. */
async function managementLaunch(scopeRoot: string, actorId: string, frozen: ControlPlaneActor | undefined, workspaceRoot: string) {
  const { readConfigAt } = await import("../config.js");
  const current = (await readConfigAt(projectPaths(scopeRoot).configPath)).controlPlane?.actors[actorId];
  if (current?.kind !== "agent" || frozen?.kind !== "agent") return;
  const identity = ({ provider, providerType, command, args, env, model }: typeof current.agent) =>
    ({ provider, providerType, command, args, env, model });
  if (!isDeepStrictEqual(identity(current.agent), identity(frozen.agent))) return;
  const launch = getAgentReviewProvider(current.agent.providerType).buildLaunch({ actor: current, workspaceRoot, sessionEnv: {} });
  if (launch.runtime.session?.archive?.native && current.agent.args.some(arg => arg !== "acp" && arg !== "serve")) return;
  return launch;
}

/** A close event alone can leave descendants. The isolated worker is the only permitted survivor. */
async function stopped(pid: number, started: string) {
  try { process.kill(-pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  const group = await captureProcessGroup(pid);
  return group.every(member => member.pid === pid && member.started === started);
}

export async function archiveAttempt(scopeRoot: string, actorId: string, actor: ControlPlaneActor | undefined,
  target: { sessionId: string; cwd: string; version?: string; localId?: string }, closed: boolean, directory?: string[]): Promise<ArchiveResult> {
  if (!target.version) return "unsupported";
  if (!closed || !tracksProcessIdentity()) return "shutdown unconfirmed";
  const worker = await captureProcessIdentity(process.pid);
  if (worker?.group !== process.pid || !await stopped(process.pid, worker.started)) return "shutdown unconfirmed";
  if (!directory) return "directory unverified";
  const launch = await managementLaunch(scopeRoot, actorId, actor, target.cwd);
  if (!launch) return "configuration changed";
  if (!target.localId || target.localId !== await localSessionId(launch, directory).catch(() => undefined)) return "origin mismatch";
  return archiveSession(launch, { ...target, version: target.version });
}

/** Match each local entry to the frozen Run before allowing either direction of a history change. */
export async function managedSession(scopeRoot: string, key: ReviewSessionKey, session: RegisteredSession,
  state: ReviewSessionSweepState | undefined, releasing: boolean, directory: string[] | undefined) {
  const owners = state?.owners;
  const actor = owners?.actors[key.actorId];
  if (!owners || owners.runId !== key.runId || actor?.kind !== "agent" || actor.agent.providerType !== session.provider
    || key.mode !== session.mode || key.stepId !== session.stepId || !session.sessionId
    || session.createdByAttemptId !== session.entries[0]?.attemptId) return;
  const launch = await managementLaunch(scopeRoot, key.actorId, actor, session.directory);
  if (!launch) return "configuration changed";
  if (!directory) return "directory unverified";
  if (session.localId !== await localSessionId(launch, directory).catch(() => undefined)) return "origin mismatch";
  const support = launch.runtime.session?.archive;
  if (!support) return "unsupported";
  let version: string | undefined;
  for (const entry of session.entries) {
    const owner = owners.attempts.get(entry.attemptId);
    if (!owner || owner.actorId !== key.actorId || owner.stepId !== entry.stepId || owner.roundId !== entry.roundId
      || (key.mode === "review" && entry.stepId !== key.stepId)) return;
    const { session: source, workerIdentity, workerPid } = owner.attempt;
    if (source?.id !== session.sessionId || source.continuity !== key.mode || source.protocolVersion !== 1
      || source.agentName !== support.agent || !source.agentVersion || (version && version !== source.agentVersion)) return;
    if (releasing && (!workerIdentity || workerPid !== workerIdentity.pid || workerIdentity.group !== workerPid
      || !await stopped(workerPid, workerIdentity.started))) return "shutdown unconfirmed";
    version = source.agentVersion;
  }
  if (!version) return;
  return { launch, version, sessionId: session.sessionId, cwd: session.directory };
}

export async function archiveReleasedSession(scopeRoot: string, runsRoot: string, key: ReviewSessionKey,
  session: RegisteredSession, state?: ReviewSessionSweepState, directory?: string[]) {
  const entry = session.entries.at(-1);
  if (!entry) return;
  const activity = new AgentActivityRecorder({
    runsRoot, runId: key.runId, reviewId: `graph-review-${key.runId}__${entry.stepId}`, roundId: entry.roundId,
    assignmentId: graphReviewId(entry.roundId, key.actorId), attemptId: entry.attemptId, workspaceRoot: session.directory
  });
  let result: ArchiveResult = "origin mismatch";
  try {
    if (!directory) result = "directory unverified";
    else if (!findAcpProviderAdapter(session.provider)?.session?.archive) result = "unsupported";
    else {
      const target = await managedSession(scopeRoot, key, session, state, true, directory);
      if (typeof target === "string") result = target;
      else if (target) result = await archiveSession(target.launch, target);
    }
  } catch { result = "failed"; }
  activity.recordLifecycle("session_archive", `Reviewer session archive: ${result}`);
  await activity.close();
}
