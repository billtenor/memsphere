import { AcpProviderConfigurationError, executableName, invalidArgs } from "./args.js";
import type { AcpProviderAdapter } from "./types.js";

export const claudeAcpPackageName = "@agentclientprotocol/claude-agent-acp";

export const claude = {
  id: "claude",
  name: "Claude Code",
  defaultCommand: "claude-agent-acp",
  versionArgs: ["--version"],
  installHelp: `Install ${claudeAcpPackageName} and authenticate Claude Code.`,
  windowsSupport: {
    status: "experimental",
    reason: "Claude Reviewer tool and lifecycle validation on native Windows is pending."
  },
  permissionControl: "provider_enforced",
  validate({ command, args, env }) {
    if (executableName(command) !== "claude-agent-acp") {
      throw new AcpProviderConfigurationError("command", "Claude Provider requires an installed claude-agent-acp executable");
    }
    for (const name of Object.keys(env)) {
      if (name !== "ANTHROPIC_BASE_URL" && name !== "CLAUDE_CONFIG_DIR") {
        throw new AcpProviderConfigurationError("env", `Claude Reviewer does not allow configuring ${name}`);
      }
    }
    if (args.length) throw invalidArgs("Claude Reviewer launch arguments are managed by Memsphere");
    return [];
  },
  launchArgs() {
    return {
      before: [],
      after: [],
      env: {
        CLAUDE_AGENT_ACP_PROTOCOL: "v1",
        DISABLE_AUTOUPDATER: "1",
        // A Reviewer's ACP turn ends as soon as Claude stops responding; work
        // parked in a background task would outlive the turn and the review
        // would end unsubmitted.
        CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1"
      }
    };
  },
  inheritEnv: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR"],
  session: {
    archive: { agent: claudeAcpPackageName },
    assertAgent(agentInfo) {
      if (agentInfo?.name !== claudeAcpPackageName) {
        throw new Error(`agent_provider_unsupported: Claude Reviewer requires the ${claudeAcpPackageName} adapter`);
      }
    },
    newSessionRequest(cwd, model) {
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
    },
    // Claude Code's classifier approves or denies on its own in auto mode.
    requiredMode: "auto",
    requiredModeHint: "the model may not support it or Claude settings may disable it"
  }
} as const satisfies AcpProviderAdapter<"claude">;
