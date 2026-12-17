import { fileURLToPath } from "node:url";
import { AcpProviderConfigurationError, invalidArgs } from "./args.js";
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
    // Routes, credentials and other dsh settings come from the user's own dsh
    // profile (or DSH_HOME); launch arguments are managed by Memsphere.
    if (args.length) throw invalidArgs("DeepSeek Harness launch arguments are managed by Memsphere; configure dsh in its own profile or point DSH_HOME at another one");
    return [];
  },
  // The managed sandbox layer goes on top of the user's dsh profile.
  launchArgs() {
    return { before: ["--profile", "acp", "--patch", deepseekReviewerPatchPath], after: [], env: {} };
  },
  inheritEnv: ["DEEPSEEK_API_KEY", "DSH_HOME"],
  modelSelection: "session_config_option",
  reviewStorageEnv(directories) {
    return { MEMSPHERE_DSH_WRITABLE_ROOTS: JSON.stringify(directories) };
  }
} as const satisfies AcpProviderAdapter<"deepseek">;
