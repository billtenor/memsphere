import type * as acp from "@agentclientprotocol/sdk";
import type { AgentReviewProviderRuntime } from "./provider.js";

export type ReviewerPermissionAnswer = {
  response: acp.RequestPermissionResponse;
  /** Set when a request from the review session was denied. */
  denied?: { optionId: string } | { optionId: null; reason: string };
};

/**
 * Answers a Provider permission request for a Reviewer.
 * - unrestricted (or no runtime declared): approve, as before the layering.
 * - provider_enforced: whatever the Provider's own approval let through never
 *   reaches here, so the request needs a human; deny it with the Provider's
 *   rejection option so the Reviewer can continue. Requests from any other
 *   session, or before the review session exists, are not answered positively.
 */
export function answerReviewerPermission(
  runtime: AgentReviewProviderRuntime | undefined,
  params: acp.RequestPermissionRequest,
  reviewSessionId: string | undefined
): ReviewerPermissionAnswer {
  if (!runtime || runtime.permissionControl === "unrestricted") return { response: approveAgentPermission(params.options) };
  if (!reviewSessionId || params.sessionId !== reviewSessionId) return { response: cancelled };
  const rejection = (runtime.chooseRejection ?? defaultRejection)(params.options);
  if (!rejection) {
    return {
      response: cancelled,
      denied: { optionId: null, reason: `no rejection option offered (${params.options.map(option => `${option.optionId}:${option.kind}`).join(", ") || "none"})` }
    };
  }
  return { response: { outcome: { outcome: "selected", optionId: rejection.optionId } }, denied: { optionId: rejection.optionId } };
}

export function defaultRejection(options: readonly acp.PermissionOption[]): acp.PermissionOption | undefined {
  return options.find(option => option.kind === "reject_once") ?? options.find(option => option.kind === "reject_always");
}

export function approveAgentPermission(options: readonly acp.PermissionOption[]): acp.RequestPermissionResponse {
  const allow = options.find((option) => option.kind === "allow_always")
    ?? options.find((option) => option.kind === "allow_once");
  return allow
    ? { outcome: { outcome: "selected", optionId: allow.optionId } }
    : cancelled;
}

const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/**
 * The mode a session effectively runs in after preparation: the last mode the
 * session reported, or else the one it started in / was switched to.
 */
export function effectiveSessionMode(reported: string | undefined, assumed: string | undefined): string | undefined {
  return reported ?? assumed;
}

export function requiredModeFailure(input: {
  provider: string;
  requiredMode: string;
  hint?: string;
  effectiveMode?: string;
}): Error {
  const hint = input.hint ? `; ${input.hint}` : "";
  const effective = input.effectiveMode === undefined ? "" : ` (effective mode: ${input.effectiveMode})`;
  return new Error(`agent_provider_unsupported: ${input.provider} Reviewer permission mode '${input.requiredMode}' is unavailable${hint}${effective}`);
}
