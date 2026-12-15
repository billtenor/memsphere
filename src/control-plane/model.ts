import type { PermissionId } from "./catalog.js";
import type { AcpProviderInstance } from "../acp/catalog.js";
import type { ContextContinuity } from "./context-continuity.js";

export type PermissionLocale = "zh-CN" | "en";

export type LocalizedPermissionText = Readonly<Record<PermissionLocale, string>>;

export type HumanActorRuntime = {
  kind: "human";
};

export type AgentActorRuntime = {
  kind: "agent";
  agent: {
    provider: string;
    providerType: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    model?: string;
    startupTimeoutMs: number;
    idleTimeoutMs: number | null;
    maxRuntimeMs: number | null;
    /** Project default context continuity; absent means `round`. Not part of the frozen control plane snapshot. */
    contextContinuity?: ContextContinuity;
  };
};

export type ControlPlaneActor = (HumanActorRuntime | AgentActorRuntime) & {
  name: string;
  permissions: PermissionId[];
  systemPrompt?: string;
};

export type RunnerAuthority = {
  permissions: PermissionId[];
};

export type ControlPlaneConfig = {
  runner: RunnerAuthority;
  acpProviders: Record<string, AcpProviderInstance>;
  actors: Record<string, ControlPlaneActor>;
  actorErrors?: ReadonlyMap<string, string>;
};

export type SlotBindings = Record<string, { actorIds: string[]; source: string; skipped?: boolean }>;

export type PermissionDefinitionSnapshot = {
  id: PermissionId;
  version: string;
  descriptions: LocalizedPermissionText;
};

export type DecisionPolicyDefinitionSnapshot = {
  id: string;
  version: string;
  kind: "artifact_acceptance";
  completion: "all_assigned";
  resolution: "unanimous";
};

export type ControlPlaneSnapshot = {
  contractVersion: 1;
  revision: string;
  permissionCatalog: {
    version: string;
    definitions: PermissionDefinitionSnapshot[];
  };
  decisionPolicyCatalog: {
    version: string;
    definitions: DecisionPolicyDefinitionSnapshot[];
  };
  runner: RunnerAuthority;
  actors: Record<string, ControlPlaneActor>;
};

export type ResolvedActorPermissions = {
  base: PermissionId[];
  grants: PermissionId[];
  effective: PermissionId[];
  authoritySource: string;
  grantSource?: string;
};

export type ArtifactControlPlane = {
  revision: string;
  artifactScope: string;
  policyId: string;
  bindings: SlotBindings;
  permissions: Record<string, ResolvedActorPermissions>;
};

export type AuthorizationSubject =
  | { kind: "runner" }
  | { kind: "actor"; actorId: string };

export type AuthorizationDecision = {
  allowed: boolean;
  permission: PermissionId;
  subject: AuthorizationSubject;
  artifactScope: string;
  revision: string;
  actorId: string;
  authoritySource: string;
  grantSource?: string;
  basePermissions: PermissionId[];
  grantedPermissions: PermissionId[];
  effectivePermissions: PermissionId[];
  reason: "allowed" | "actor_not_found" | "actor_not_bound" | "permission_missing";
};

export type PermissionGuidance = {
  allowed: boolean;
  locale: PermissionLocale;
  lines: string[];
  permissionIds: PermissionId[];
};

export type RunReviewConfiguration = {
  reviews: Record<string, {
    policy: string;
  }>;
  slots: Record<string, { actorIds: string[] } | { skip: true }>;
  /** Run-level context continuity of Agent participants; absent participants keep the Project default. */
  participants?: Record<string, { contextContinuity: ContextContinuity }>;
};
