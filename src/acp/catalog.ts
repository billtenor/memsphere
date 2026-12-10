export const acpProviderTypes = ["traex", "qwen", "kimi", "codex", "claude", "deepseek"] as const;
export const claudeAcpPackageName = "@agentclientprotocol/claude-agent-acp";

export type AcpProviderType = typeof acpProviderTypes[number];

export type AcpProviderInstance = {
  type: AcpProviderType;
  command: string;
  args: string[];
  env: Record<string, string>;
  startupTimeoutMs: number;
  idleTimeoutMs: number | null;
  maxRuntimeMs: number | null;
};

export type AcpProviderDefinition = {
  type: AcpProviderType;
  name: string;
  defaultCommand: string;
  versionArgs: string[];
  installHelp: string;
  windowsSupport: {
    status: "supported" | "experimental" | "unsupported";
    reason: string;
  };
};

const definitions: Record<AcpProviderType, AcpProviderDefinition> = {
  traex: {
    type: "traex",
    name: "Traex",
    defaultCommand: "traex",
    versionArgs: ["--version"],
    installHelp: "Install and authenticate Traex CLI before using this Provider.",
    windowsSupport: {
      status: "unsupported",
      reason: "No verified native Windows ACP CLI and end-to-end evidence is available yet."
    }
  },
  qwen: {
    type: "qwen",
    name: "Qwen Code",
    defaultCommand: "qwen",
    versionArgs: ["--version"],
    installHelp: "Install Qwen Code and configure its model Provider before using this Provider.",
    windowsSupport: {
      status: "experimental",
      reason: "Qwen Code supports native Windows shells, but Memsphere ACP end-to-end validation is pending."
    }
  },
  kimi: {
    type: "kimi",
    name: "Kimi Code CLI",
    defaultCommand: "kimi",
    versionArgs: ["--version"],
    installHelp: "Install and authenticate Kimi Code CLI before using this Provider.",
    windowsSupport: {
      status: "experimental",
      reason: "Kimi Code CLI requires Git Bash on Windows; Memsphere ACP end-to-end validation is pending."
    }
  },
  codex: {
    type: "codex",
    name: "Codex",
    defaultCommand: "codex-acp",
    versionArgs: ["--version"],
    installHelp: "Install @agentclientprotocol/codex-acp and authenticate Codex before using this Provider.",
    windowsSupport: {
      status: "experimental",
      reason: "The Windows PowerShell launch path requires Memsphere ACP end-to-end validation."
    }
  },
  claude: {
    type: "claude",
    name: "Claude Code",
    defaultCommand: "claude-agent-acp",
    versionArgs: ["--version"],
    installHelp: `Install ${claudeAcpPackageName} and authenticate Claude Code.`,
    windowsSupport: {
      status: "experimental",
      reason: "Claude Reviewer tool and lifecycle validation on native Windows is pending."
    }
  },
  deepseek: {
    type: "deepseek",
    name: "DeepSeek Harness",
    defaultCommand: "dsh",
    versionArgs: ["--version"],
    installHelp: "Install @deepseek-ai/dsh (verified with 0.2.2-rc.5, requires Node.js 24.9+) and configure its model route and credentials before using this Provider.",
    windowsSupport: {
      status: "experimental",
      reason: "On Windows, DeepSeek Harness applies extra writable directories to file tools but not to subprocesses; Memsphere ACP end-to-end validation is pending."
    }
  }
};

export function listAcpProviderDefinitions(): AcpProviderDefinition[] {
  return acpProviderTypes.map((type) => structuredClone(definitions[type]));
}

export function requireAcpProviderDefinition(type: AcpProviderType): AcpProviderDefinition {
  return structuredClone(definitions[type]);
}

export function defaultAcpProviderInstance(type: AcpProviderType): AcpProviderInstance {
  return {
    type,
    command: definitions[type].defaultCommand,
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
