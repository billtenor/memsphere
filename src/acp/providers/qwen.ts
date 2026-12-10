import { rejectManagedArgs } from "./args.js";
import type { AcpProviderAdapter } from "./types.js";

export const qwen = {
  id: "qwen",
  name: "Qwen Code",
  defaultCommand: "qwen",
  versionArgs: ["--version"],
  installHelp: "Install Qwen Code and configure its model Provider before using this Provider.",
  windowsSupport: {
    status: "experimental",
    reason: "Qwen Code supports native Windows shells, but Memsphere ACP end-to-end validation is pending."
  },
  permissionControl: "unrestricted",
  validate({ args }) {
    rejectManagedArgs(args, [
      "--acp", "--experimental-acp", "--model", "-m", "--approval-mode", "--yolo",
      "--prompt", "-p", "--input-format", "--output-format"
    ], "Qwen");
    return [...args];
  },
  launchArgs(model) {
    return {
      before: [...(model ? ["--model", model] : []), "--approval-mode=auto"],
      after: ["--acp"],
      env: {}
    };
  }
} as const satisfies AcpProviderAdapter<"qwen">;
