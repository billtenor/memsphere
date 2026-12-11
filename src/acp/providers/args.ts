import { basename } from "node:path";

export class AcpProviderConfigurationError extends Error {
  constructor(
    readonly field: "command" | "args" | "env",
    message: string
  ) {
    super(message);
  }
}

/** Executable name without directory or Windows launcher extension, lower-cased. */
export function executableName(command: string): string {
  return basename(command).toLowerCase().replace(/\.(?:cmd|exe)$/i, "");
}

export function rejectSubcommands(args: readonly string[], commands: readonly string[], label: string): void {
  const command = args.find((arg) => commands.includes(arg));
  if (command) throw invalidArgs(`${label} cannot launch the '${command}' subcommand`);
}

export function rejectManagedArgs(args: readonly string[], managed: readonly string[], label: string): void {
  const name = args.map(arg => arg.split("=", 1)[0]).find(arg => managed.includes(arg));
  if (name) throw invalidArgs(`${label} does not allow managed argument '${name}'`);
}

export function invalidArgs(message: string): AcpProviderConfigurationError {
  return new AcpProviderConfigurationError("args", message);
}
