import { basename, posix } from "node:path";
import type { AcpProviderType } from "./catalog.js";

export class AcpProviderConfigurationError extends Error {
  constructor(
    readonly field: "command" | "args" | "env",
    message: string
  ) {
    super(message);
  }
}

export function validateAcpProviderConfiguration(input: {
  type: AcpProviderType;
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
}): string[] {
  validateProviderCommand(input.type, input.command);
  if (input.type === "claude") {
    for (const name of Object.keys(input.env ?? {})) {
      if (name !== "ANTHROPIC_BASE_URL" && name !== "CLAUDE_CONFIG_DIR") {
        throw new AcpProviderConfigurationError("env", `Claude Reviewer does not allow configuring ${name}`);
      }
    }
  }
  if (input.type === "deepseek") {
    for (const name of Object.keys(input.env ?? {})) {
      // MEMSPHERE_* names are reserved for every Provider already.
      if (name.toUpperCase() === "DSH_PERMISSION_MODE") {
        throw new AcpProviderConfigurationError("env", `DeepSeek Harness reviewer sandbox setting ${name} is managed by Memsphere`);
      }
    }
  }
  return normalizeProviderArgs(input.type, input.args);
}

export function normalizeProviderArgs(type: AcpProviderType, configuredArgs: readonly string[]): string[] {
  switch (type) {
    case "traex":
      return normalizeTraexArgs(configuredArgs);
    case "qwen":
      return normalizeQwenArgs(configuredArgs);
    case "kimi":
      return normalizeKimiArgs(configuredArgs);
    case "codex":
      return normalizeCodexArgs(configuredArgs);
    case "claude":
      if (configuredArgs.length) throw invalidArgs("Claude Reviewer launch arguments are managed by Memsphere");
      return [];
    case "deepseek":
      return normalizeDeepseekArgs(configuredArgs);
  }
}

function validateProviderCommand(type: AcpProviderType, command: string): void {
  const executable = basename(command).toLowerCase().replace(/\.(?:cmd|exe)$/i, "");
  if (type === "claude" && executable !== "claude-agent-acp") {
    throw new AcpProviderConfigurationError("command", "Claude Provider requires an installed claude-agent-acp executable");
  }
  if (type === "codex" && ["npx", "npm", "pnpm", "yarn", "bun", "bunx", "corepack"].includes(executable)) {
    throw new AcpProviderConfigurationError(
      "command",
      "Codex Provider command must resolve to an installed codex-acp executable; package runners are not allowed"
    );
  }
}

function normalizeTraexArgs(configuredArgs: readonly string[]): string[] {
  const args = [...configuredArgs];
  const acpIndex = args.indexOf("acp");
  if (acpIndex >= 0) {
    if (args[acpIndex + 1] !== "serve") {
      throw invalidArgs("Traex only supports the 'acp serve' subcommand");
    }
    args.splice(acpIndex, 2);
  } else if (args.includes("serve")) {
    throw invalidArgs("Traex only supports the 'acp serve' subcommand");
  }
  rejectSubcommands(args, [
    "exec", "review", "login", "update", "logout", "mcp", "plugin", "mcp-server",
    "app-server", "remote-control", "completion", "sandbox", "debug", "models", "apply",
    "resume", "fork", "archive", "delete", "unarchive", "exec-server", "features", "doctor", "migrate"
  ], "Traex");
  rejectManagedArgs(args, [
    "--model", "-m", "--config", "-c", "--sandbox", "-s", "--ask-for-approval", "-a", "--permission-mode",
    "--yolo", "-y", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust"
  ], "Traex");
  return args;
}

function normalizeQwenArgs(configuredArgs: readonly string[]): string[] {
  const args = [...configuredArgs];
  rejectManagedArgs(args, [
    "--acp", "--experimental-acp", "--model", "-m", "--approval-mode", "--yolo",
    "--prompt", "-p", "--input-format", "--output-format"
  ], "Qwen");
  return args;
}

function normalizeKimiArgs(configuredArgs: readonly string[]): string[] {
  const args = [...configuredArgs];
  const acpIndex = args.indexOf("acp");
  if (acpIndex >= 0) args.splice(acpIndex, 1);
  rejectSubcommands(args, ["login", "web", "doctor", "export", "migrate", "upgrade", "provider"], "Kimi");
  rejectManagedArgs(args, [
    "--model", "-m", "--auto", "--yolo", "-y", "--auto-approve", "--yes",
    "--plan", "--prompt", "-p", "--session", "-S", "--continue", "-c"
  ], "Kimi");
  return args;
}

function normalizeCodexArgs(configuredArgs: readonly string[]): string[] {
  const args = [...configuredArgs];
  rejectManagedArgs(args, ["--version", "-V", "--help", "-h"], "Codex");
  return args;
}

/**
 * An absolute path that names the same file from any working directory. On
 * Windows that requires a drive letter or a UNC share: `\\x` and `C:x` depend
 * on the current drive or its current directory.
 */
export function isFixedAbsolutePath(path: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32"
    ? /^[A-Za-z]:[\\/]/.test(path) || /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/.test(path)
    : posix.isAbsolute(path);
}

// DeepSeek Harness' ACP profile accepts no app options; the only user-facing
// launcher option is --patch, which layers extra dsh profile configuration.
// Relative paths are rejected because dispatch and try-run use different cwds.
function normalizeDeepseekArgs(configuredArgs: readonly string[]): string[] {
  const args: string[] = [];
  for (let index = 0; index < configuredArgs.length; index += 1) {
    const arg = configuredArgs[index]!;
    let path: string | undefined;
    if (arg === "--patch") path = configuredArgs[++index];
    else if (arg.startsWith("--patch=")) path = arg.slice("--patch=".length);
    else throw invalidArgs(`DeepSeek Harness only accepts '--patch <absolute path>' arguments; '${arg}' is not allowed`);
    if (!path || !isFixedAbsolutePath(path)) {
      throw invalidArgs("DeepSeek Harness '--patch' requires an absolute file path");
    }
    args.push("--patch", path);
  }
  return args;
}

function rejectSubcommands(args: readonly string[], commands: readonly string[], label: string): void {
  const command = args.find((arg) => commands.includes(arg));
  if (command) throw invalidArgs(`${label} cannot launch the '${command}' subcommand`);
}

function rejectManagedArgs(args: readonly string[], managed: readonly string[], label: string): void {
  const name = args.map(arg => arg.split("=", 1)[0]).find(arg => managed.includes(arg));
  if (name) throw invalidArgs(`${label} does not allow managed argument '${name}'`);
}

function invalidArgs(message: string): AcpProviderConfigurationError {
  return new AcpProviderConfigurationError("args", message);
}
