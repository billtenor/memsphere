import { fileURLToPath } from "node:url";
import { AcpProviderConfigurationError, invalidArgs, isFixedAbsolutePath } from "./args.js";
import type { AcpProviderAdapter } from "./types.js";

/** Memsphere's dsh profile layer that sets the Reviewer sandbox; always applied last. */
export const deepseekReviewerPatchPath = fileURLToPath(new URL("../deepseek-reviewer.patch.yml", import.meta.url));

export const deepseek = {
  id: "deepseek",
  name: "DeepSeek Harness",
  defaultCommand: "dsh",
  versionArgs: ["--version"],
  installHelp: "Install @deepseek-ai/dsh (verified with 0.2.2-rc.5, requires Node.js 24.9+) and configure its model route and credentials before using this Provider.",
  windowsSupport: {
    status: "experimental",
    reason: "On Windows, DeepSeek Harness applies extra writable directories to file tools but not to subprocesses; Memsphere ACP end-to-end validation is pending."
  },
  // dsh's workspace-write sandbox decides; it sends no permission requests for sandboxed work.
  permissionControl: "provider_enforced",
  validate({ args, env }) {
    for (const name of Object.keys(env)) {
      // MEMSPHERE_* names are reserved for every Provider already.
      if (name.toUpperCase() === "DSH_PERMISSION_MODE") {
        throw new AcpProviderConfigurationError("env", `DeepSeek Harness reviewer sandbox setting ${name} is managed by Memsphere`);
      }
    }
    // The ACP profile accepts no app options; the only user-facing launcher
    // option is --patch, which layers extra dsh profile configuration. Relative
    // paths are rejected because each Attempt runs in a fresh working directory.
    const normalized: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]!;
      let path: string | undefined;
      if (arg === "--patch") path = args[++index];
      else if (arg.startsWith("--patch=")) path = arg.slice("--patch=".length);
      else throw invalidArgs(`DeepSeek Harness only accepts '--patch <absolute path>' arguments; '${arg}' is not allowed`);
      if (!path || !isFixedAbsolutePath(path)) throw invalidArgs("DeepSeek Harness '--patch' requires an absolute file path");
      normalized.push("--patch", path);
    }
    return normalized;
  },
  // User --patch layers come first so the managed sandbox overlay wins.
  launchArgs() {
    return { before: ["--profile", "acp"], after: ["--patch", deepseekReviewerPatchPath], env: {} };
  },
  inheritEnv: ["DEEPSEEK_API_KEY", "DSH_HOME"],
  modelSelection: "session_config_option",
  reviewStorageEnv(directories) {
    return { MEMSPHERE_DSH_WRITABLE_ROOTS: JSON.stringify(directories) };
  }
} as const satisfies AcpProviderAdapter<"deepseek">;
