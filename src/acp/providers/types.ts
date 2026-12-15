import type * as acp from "@agentclientprotocol/sdk";

/**
 * How a Reviewer's operations outside its default directory are governed.
 * - `provider_enforced`: the Provider's own automatic approval or sandbox decides;
 *   permission requests that still reach Memsphere need a human and are denied.
 * - `unrestricted`: the Provider approves everything inside and outside the directory.
 */
export type ReviewerPermissionControl = "provider_enforced" | "unrestricted";

export type ProviderWindowsSupport = {
  status: "supported" | "experimental" | "unsupported";
  reason: string;
};

/** Arguments a Provider wraps around the user-configured ones, plus fixed environment. */
export type ProviderLaunchArgs = {
  before: string[];
  after: string[];
  env: Record<string, string>;
};

/**
 * Everything specific to one ACP Provider. Shared launch assembly, permission
 * answering and session preparation live in the generic ACP runtime and only
 * consult these declarations.
 */
export type AcpProviderAdapter<Id extends string = string> = {
  id: Id;
  name: string;
  defaultCommand: string;
  versionArgs: string[];
  installHelp: string;
  windowsSupport: ProviderWindowsSupport;
  permissionControl: ReviewerPermissionControl;
  /** Validates the configured command/env and returns the normalized configured args. */
  validate(input: { command: string; args: readonly string[]; env: Record<string, string> }): string[];
  /** Fixed launch arguments; `model` is the Actor's model, or a placeholder for previews. */
  launchArgs(model: string | undefined): ProviderLaunchArgs;
  /** Host environment variables passed through when the Actor does not configure them. */
  inheritEnv?: readonly string[];
  /**
   * How the Actor's model reaches the Agent. Absent means `launchArgs` already
   * carries it; "session_config_option" means the ACP client selects it on the
   * new session through `session/set_config_option` before the first prompt.
   */
  modelSelection?: "session_config_option";
  /**
   * Declared by a Provider that sandboxes the Reviewer's writes: Memsphere
   * resolves the review storage directories its Session launcher writes to and
   * passes them to the Provider through the returned environment.
   */
  reviewStorageEnv?(directories: readonly string[]): Record<string, string>;
  /** Picks the option that denies the request while letting the Reviewer continue. */
  chooseRejection?(options: readonly acp.PermissionOption[]): acp.PermissionOption | undefined;
  session?: {
    assertAgent?(agentInfo: { name: string } | null | undefined): void;
    newSessionRequest?(cwd: string, model: string | undefined): acp.NewSessionRequest;
    /** The `session/resume` request of a continuous session; derived from `newSessionRequest` when absent. */
    resumeSessionRequest?(cwd: string, model: string | undefined, sessionId: string): acp.ResumeSessionRequest;
    /** Permission mode the session must effectively run in before the first prompt. */
    requiredMode?: string;
    /** Extra diagnosis appended when the required mode is unavailable. */
    requiredModeHint?: string;
  };
};
