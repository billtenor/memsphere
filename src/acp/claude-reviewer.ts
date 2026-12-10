import type * as acp from "@agentclientprotocol/sdk";
import { claudeAcpPackageName } from "./catalog.js";

export function assertClaudeAdapter(agentInfo?: { name: string } | null) {
  if (agentInfo?.name !== claudeAcpPackageName) {
    throw new Error(`agent_provider_unsupported: Claude Reviewer requires the ${claudeAcpPackageName} adapter`);
  }
}

export function claudeReviewerSession(cwd: string, model?: string): acp.NewSessionRequest {
  return {
    cwd,
    mcpServers: [],
    _meta: {
      claudeCode: {
        options: {
          allowDangerouslySkipPermissions: false,
          strictMcpConfig: true,
          extraArgs: { "safe-mode": null },
          ...(model ? { model } : {})
        }
      }
    }
  };
}

export const claudeReviewerPermissionMode = "auto";

// In auto mode Claude Code decides permissions itself; a request that still
// reaches the client needs a human, and nobody can confirm during a review.
// Selecting the adapter's reject option yields an ordinary denial the model can
// continue from, whereas `cancelled` surfaces as "Tool use aborted".
export function answerClaudePermission(
  params: acp.RequestPermissionRequest,
  sessionId?: string
): acp.RequestPermissionResponse {
  const reject = sessionId && params.sessionId === sessionId
    ? params.options.find(option => option.kind === "reject_once")
      ?? params.options.find(option => option.kind === "reject_always")
    : undefined;
  return reject
    ? { outcome: { outcome: "selected", optionId: reject.optionId } }
    : { outcome: { outcome: "cancelled" } };
}
