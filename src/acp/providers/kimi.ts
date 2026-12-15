import { rejectManagedArgs, rejectSubcommands } from "./args.js";
import type { AcpProviderAdapter } from "./types.js";

export const kimi = {
  id: "kimi",
  name: "Kimi Code CLI",
  defaultCommand: "kimi",
  versionArgs: ["--version"],
  installHelp: "Install and authenticate Kimi Code CLI before using this Provider.",
  windowsSupport: {
    status: "experimental",
    reason: "Kimi Code CLI requires Git Bash on Windows; Memsphere ACP end-to-end validation is pending."
  },
  permissionControl: "unrestricted",
  validate({ args }) {
    const normalized = [...args];
    const acpIndex = normalized.indexOf("acp");
    if (acpIndex >= 0) normalized.splice(acpIndex, 1);
    rejectSubcommands(normalized, ["login", "web", "doctor", "export", "migrate", "upgrade", "provider"], "Kimi");
    rejectManagedArgs(normalized, [
      "--model", "-m", "--auto", "--yolo", "-y", "--auto-approve", "--yes",
      "--plan", "--prompt", "-p", "--session", "-S", "--continue", "-c"
    ], "Kimi");
    return normalized;
  },
  launchArgs(model) {
    return {
      before: [...(model ? ["--model", model] : []), "--auto"],
      after: ["acp"],
      env: {}
    };
  }
} as const satisfies AcpProviderAdapter<"kimi">;
