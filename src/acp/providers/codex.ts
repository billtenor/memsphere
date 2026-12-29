import { AcpProviderConfigurationError, executableName, rejectManagedArgs } from "./args.js";
import type { AcpProviderAdapter } from "./types.js";

const packageRunners = ["npx", "npm", "pnpm", "yarn", "bun", "bunx", "corepack"];

export const codex = {
  id: "codex",
  name: "Codex",
  defaultCommand: "codex-acp",
  versionArgs: ["--version"],
  installHelp: "Install @agentclientprotocol/codex-acp and authenticate Codex before using this Provider.",
  windowsSupport: {
    status: "experimental",
    reason: "The Windows PowerShell launch path requires Memsphere ACP end-to-end validation."
  },
  permissionControl: "provider_enforced",
  validate({ command, args }) {
    if (packageRunners.includes(executableName(command))) {
      throw new AcpProviderConfigurationError(
        "command",
        "Codex Provider command must resolve to an installed codex-acp executable; package runners are not allowed"
      );
    }
    rejectManagedArgs(args, ["--version", "-V", "--help", "-h"], "Codex");
    return [...args];
  },
  launchArgs(model) {
    return {
      before: [],
      after: [],
      env: {
        ...(model ? { CODEX_CONFIG: JSON.stringify({ model }) } : {}),
        NO_BROWSER: "1",
        // "Auto review": workspace-write sandbox, escalations judged by Codex's reviewer.
        INITIAL_AGENT_MODE: "agent"
      }
    };
  },
  // "decline" denies and lets Codex continue; "cancel" also ends the turn, so
  // it is used only when it is the sole rejection offered.
  chooseRejection(options) {
    return options.find(option => option.optionId === "decline")
      ?? options.find(option => option.kind === "reject_once")
      ?? options.find(option => option.kind === "reject_always");
  },
  session: {
    archive: {
      agent: "@agentclientprotocol/codex-acp",
      // This version omits AIR state for persisted threads in a fresh adapter.
      // Also require independent process shutdown or an explicit archived Resume rejection.
      implicitIdleVersion: "2.17.0",
      isArchived(error, sessionId) {
        const data = error.data;
        return error.code === -32600 && !!data && typeof data === "object"
          && "reason" in data && data.reason === "archived" && "sessionId" in data && data.sessionId === sessionId;
      }
    },
    requiredMode: "agent"
  }
} as const satisfies AcpProviderAdapter<"codex">;
