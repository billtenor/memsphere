import { invalidArgs, rejectManagedArgs, rejectSubcommands } from "./args.js";
import type { AcpProviderAdapter } from "./types.js";

export const traex = {
  id: "traex",
  name: "Traex",
  defaultCommand: "traex",
  versionArgs: ["--version"],
  installHelp: "Install and authenticate Traex CLI before using this Provider.",
  windowsSupport: {
    status: "unsupported",
    reason: "No verified native Windows ACP CLI and end-to-end evidence is available yet."
  },
  // The workspace-write sandbox confines writes; approval "never" means
  // nothing reaches Memsphere for confirmation.
  permissionControl: "provider_enforced",
  validate({ args }) {
    const normalized = [...args];
    const acpIndex = normalized.indexOf("acp");
    if (acpIndex >= 0) {
      if (normalized[acpIndex + 1] !== "serve") throw invalidArgs("Traex only supports the 'acp serve' subcommand");
      normalized.splice(acpIndex, 2);
    } else if (normalized.includes("serve")) {
      throw invalidArgs("Traex only supports the 'acp serve' subcommand");
    }
    rejectSubcommands(normalized, [
      "exec", "review", "login", "update", "logout", "mcp", "plugin", "mcp-server",
      "app-server", "remote-control", "completion", "sandbox", "debug", "models", "apply",
      "resume", "fork", "archive", "delete", "unarchive", "exec-server", "features", "doctor", "migrate"
    ], "Traex");
    rejectManagedArgs(normalized, [
      "--model", "-m", "--config", "-c", "--sandbox", "-s", "--ask-for-approval", "-a", "--permission-mode",
      "--yolo", "-y", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"
    ], "Traex");
    return normalized;
  },
  session: {
    archive: {
      agent: "traecli-acp",
      native: {
        version: "0.226.0",
        // The native command also accepts titles. Only verified ACP UUIDs are safe.
        args: id => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ? ["archive", id] : undefined
      }
    }
  },
  launchArgs(model) {
    return {
      before: [
        "--sandbox", "workspace-write",
        "--ask-for-approval", "never",
        // With approval "never" the sandbox is the only gate, so network has to be opened here.
        "-c", "sandbox_workspace_write.network_access=true",
        ...(model ? ["-c", `model=${JSON.stringify(model)}`] : [])
      ],
      after: ["acp", "serve"],
      env: {}
    };
  }
} as const satisfies AcpProviderAdapter<"traex">;
