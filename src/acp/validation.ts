import { requireAcpProviderAdapter, type AcpProviderType } from "./providers/index.js";

export { AcpProviderConfigurationError } from "./providers/index.js";

export function validateAcpProviderConfiguration(input: {
  type: AcpProviderType;
  command: string;
  args: readonly string[];
  env?: Record<string, string>;
}): string[] {
  return requireAcpProviderAdapter(input.type).validate({
    command: input.command,
    args: input.args,
    env: input.env ?? {}
  });
}
