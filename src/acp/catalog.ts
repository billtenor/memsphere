import {
  acpProviderAdapters,
  acpProviderTypes,
  requireAcpProviderAdapter,
  type AcpProviderType,
  type ProviderWindowsSupport,
  type ReviewerPermissionControl
} from "./providers/index.js";

export { acpProviderTypes, claudeAcpPackageName, type AcpProviderType } from "./providers/index.js";

export type AcpProviderInstance = {
  type: AcpProviderType;
  command: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutMs: number;
  idleTimeoutMs: number | null;
  maxRuntimeMs: number | null;
};

/** Placeholder standing for the participant's model in launch previews. */
export const acpLaunchPreviewModelToken = "{{model}}";

export type AcpProviderDefinition = {
  type: AcpProviderType;
  name: string;
  defaultCommand: string;
  versionArgs: string[];
  installHelp: string;
  windowsSupport: ProviderWindowsSupport;
  permissionControl: ReviewerPermissionControl;
  /**
   * Fixed arguments around the configured ones and fixed environment, with the model as
   * {@link acpLaunchPreviewModelToken}. Never contains values taken from the host environment.
   */
  launchPreview: { before: string[]; after: string[]; env: Record<string, string>; modelToken: string };
  /** Set when the model is selected in the ACP session instead of on the command line. */
  modelSelection?: "session_config_option";
};

function definition(type: AcpProviderType): AcpProviderDefinition {
  const adapter = requireAcpProviderAdapter(type);
  const launch = adapter.launchArgs(acpLaunchPreviewModelToken);
  return {
    type,
    name: adapter.name,
    defaultCommand: adapter.defaultCommand,
    versionArgs: [...adapter.versionArgs],
    installHelp: adapter.installHelp,
    windowsSupport: { ...adapter.windowsSupport },
    permissionControl: adapter.permissionControl,
    launchPreview: { before: [...launch.before], after: [...launch.after], env: { ...launch.env }, modelToken: acpLaunchPreviewModelToken },
    ...(adapter.modelSelection ? { modelSelection: adapter.modelSelection } : {})
  };
}

export function listAcpProviderDefinitions(): AcpProviderDefinition[] {
  return acpProviderAdapters.map(adapter => definition(adapter.id));
}

export function requireAcpProviderDefinition(type: AcpProviderType): AcpProviderDefinition {
  return definition(type);
}

export function defaultAcpProviderInstance(type: AcpProviderType): AcpProviderInstance {
  return {
    type,
    command: requireAcpProviderAdapter(type).defaultCommand,
    args: [],
    env: {},
    startupTimeoutMs: 60_000,
    idleTimeoutMs: null,
    maxRuntimeMs: null
  };
}

export function defaultAcpProviderInstances(): Record<string, AcpProviderInstance> {
  return Object.fromEntries(acpProviderTypes.map((type) => [type, defaultAcpProviderInstance(type)]));
}
