import { resolve } from "node:path";
import type { ControlPlaneActor } from "../control-plane/index.js";
import { findAcpProviderAdapter, type AcpProviderAdapter } from "./providers/index.js";

export { deepseekReviewerPatchPath } from "./providers/index.js";
import { stripRunnerEnvironment } from "../runner/agent-types.js";

type AgentActor = Extract<ControlPlaneActor, { kind: "agent" }>;

export const currentAgentReviewPromptVersion = "artifact-review-v2";

/** Provider behaviour the ACP client consults; every launch must declare it, including test doubles. */
export type AgentReviewProviderRuntime = Pick<AcpProviderAdapter, "permissionControl" | "chooseRejection" | "session">;

export type AgentReviewProviderLaunch = {
  provider: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  startupTimeoutMs: number;
  idleTimeoutMs: number | null;
  maxRuntimeMs: number | null;
  promptVersion: string;
  model?: string;
  /** See {@link AcpProviderAdapter.modelSelection}. */
  modelSelection?: "session_config_option";
  runtime: AgentReviewProviderRuntime;
};

export type AgentReviewProviderLaunchInput = {
  actor: AgentActor;
  workspaceRoot: string;
  sessionEnv: Record<string, string>;
  /**
   * Physical directories outside the workspace that the Reviewer's Session
   * launcher writes to. Resolved only for Providers that declare
   * `sandboxesReviewStorage`; ignored by all others.
   */
  reviewWritableRoots?: readonly string[];
};

export type AgentReviewProvider = {
  id: string;
  buildLaunch(input: AgentReviewProviderLaunchInput): AgentReviewProviderLaunch;
  /** The Provider sandboxes writes and must be told where the review storage is. */
  sandboxesReviewStorage?: true;
};

export function getAgentReviewProvider(id: string | undefined): AgentReviewProvider {
  if (!id) throw new Error("agent_provider_missing: Agent Actor must configure agent.provider");
  const adapter = findAcpProviderAdapter(id);
  if (!adapter) throw new Error(`agent_provider_unsupported: ${id}`);
  return {
    id: adapter.id,
    buildLaunch: input => buildProviderLaunch(adapter, input),
    ...(adapter.reviewStorageEnv ? { sandboxesReviewStorage: true as const } : {})
  };
}

/** Assembles a Provider launch: fixed args around configured ones, safe host env, Actor env, session env. */
export function buildProviderLaunch(
  adapter: AcpProviderAdapter,
  input: AgentReviewProviderLaunchInput
): AgentReviewProviderLaunch {
  const agent = input.actor.agent;
  const configured = adapter.validate({ command: agent.command, args: agent.args, env: agent.env });
  const fixed = adapter.launchArgs(agent.model);
  const inherited: Record<string, string> = {};
  for (const name of adapter.inheritEnv ?? []) {
    const value = process.env[name];
    if (!agent.env[name] && value) inherited[name] = value;
  }
  const storageEnv = adapter.reviewStorageEnv?.(input.reviewWritableRoots ?? []) ?? {};
  const sessionEnv: NodeJS.ProcessEnv = { ...agent.env, ...inherited, ...fixed.env, ...storageEnv, ...input.sessionEnv };
  stripRunnerEnvironment(sessionEnv);
  return {
    provider: adapter.id,
    command: agent.command,
    args: [...fixed.before, ...configured, ...fixed.after],
    cwd: resolve(input.workspaceRoot),
    env: { ...safeProviderEnvironment(process.env), ...sessionEnv },
    startupTimeoutMs: agent.startupTimeoutMs,
    idleTimeoutMs: agent.idleTimeoutMs,
    maxRuntimeMs: agent.maxRuntimeMs,
    promptVersion: currentAgentReviewPromptVersion,
    model: agent.model,
    ...(adapter.modelSelection ? { modelSelection: adapter.modelSelection } : {}),
    runtime: {
      permissionControl: adapter.permissionControl,
      chooseRejection: adapter.chooseRejection,
      session: adapter.session
    }
  };
}

export function safeProviderEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const exact = new Set([
    "HOME", "PATH", "LANG", "LANGUAGE", "TMPDIR", "TEMP", "TMP", "SHELL",
    "CODEX_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "SSL_CERT_FILE", "SSL_CERT_DIR",
    "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
    "NODE_EXTRA_CA_CERTS", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
    "COMSPEC", "ComSpec", "SystemRoot", "SYSTEMROOT", "PATHEXT"
  ]);
  return Object.fromEntries(Object.entries(source).filter(([name, value]) =>
    value !== undefined && (exact.has(name) || name.startsWith("LC_"))
  ));
}
