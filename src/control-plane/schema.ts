import { z } from "zod";
import {
  acpProviderTypes,
  defaultAcpProviderInstance,
  defaultAcpProviderInstances,
  type AcpProviderInstance,
  type AcpProviderType
} from "../acp/catalog.js";
import {
  AcpProviderConfigurationError,
  validateAcpProviderConfiguration
} from "../acp/validation.js";
import { isPermissionId, type PermissionId } from "./catalog.js";
import { contextContinuityModes, contextContinuityUnsupportedReason, providerSupportsContextContinuity } from "./context-continuity.js";
import type { ControlPlaneActor, ControlPlaneConfig, ControlPlaneSnapshot, RunnerAuthority } from "./model.js";

const idPattern = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const nonEmptyString = z.string().trim().min(1);

const actorIdSchema = nonEmptyString.regex(idPattern, "Actor id must contain only letters, numbers, dots, underscores, or hyphens");

const permissionSchema = z.string().superRefine((value, context) => {
  if (!isPermissionId(value)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: `Unknown Permission id: ${value}` });
  }
}).transform((value) => value as PermissionId);

const permissionListSchema = z.array(permissionSchema).superRefine((values, context) => {
  const firstIndex = new Map<string, number>();
  for (const [index, value] of values.entries()) {
    const previous = firstIndex.get(value);
    if (previous !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [index],
        message: `Duplicate Permission id; first used at index ${previous}`
      });
    } else {
      firstIndex.set(value, index);
    }
  }
});

const systemPromptSchema = z.string().superRefine((value, context) => {
  if (!value.trim()) context.addIssue({ code: z.ZodIssueCode.custom, message: "system_prompt must not be blank" });
}).optional();

const providerIdSchema = nonEmptyString.regex(
  idPattern,
  "ACP Provider id must contain only letters, numbers, dots, underscores, or hyphens"
);
const providerEnvironmentSchema = z.record(z.string()).superRefine((environment, context) => {
  for (const name of Object.keys(environment)) {
    const normalizedName = name.toUpperCase();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: [name], message: "Invalid environment variable name" });
      continue;
    }
    if (
      name.startsWith("MEMSPHERE_")
      || /(?:TOKEN|SECRET|PASSWORD|COOKIE|AUTHORIZATION|API_?KEY|CREDENTIAL)/i.test(name)
      || [
        "PATH",
        "PATHEXT",
        "HOME",
        "USERPROFILE",
        "HOMEDRIVE",
        "HOMEPATH",
        "APPDATA",
        "LOCALAPPDATA",
        "COMSPEC",
        "SYSTEMROOT",
        "CODEX_HOME",
        "TRAE_HOME",
        "KIMI_HOME",
        "QWEN_HOME",
        "CODEX_CONFIG",
        "NO_BROWSER",
        "INITIAL_AGENT_MODE",
        "NODE_OPTIONS",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH"
      ].includes(normalizedName)
      || normalizedName.startsWith("XDG_")
      || normalizedName.startsWith("DYLD_")
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [name],
        message: `ACP Provider environment variable is reserved or sensitive: ${name}`
      });
    }
  }
});

function providerInstanceFileSchema(type: AcpProviderType) {
  return z.object({
  args: z.array(z.string()).optional(),
  env: providerEnvironmentSchema.optional(),
  startup_timeout_ms: z.number().int().positive().optional(),
  idle_timeout_ms: z.number().int().positive().nullable().optional(),
  max_runtime_ms: z.number().int().positive().nullable().optional()
}).strict().superRefine((input, context) => {
  const defaults = defaultAcpProviderInstance(type);
  try {
    validateAcpProviderConfiguration({
      type,
      command: defaults.command,
      args: input.args ?? defaults.args,
      env: input.env
    });
  } catch (error) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: [error instanceof AcpProviderConfigurationError ? error.field : "args"],
      message: error instanceof Error ? error.message : String(error)
    });
  }
});
}

function providerInstanceInputSchema(type: AcpProviderType) {
  return providerInstanceFileSchema(type).transform((input): AcpProviderInstance => {
  const defaults = defaultAcpProviderInstance(type);
  return {
    type,
    command: defaults.command,
    args: [...(input.args ?? defaults.args)],
    env: { ...(input.env ?? defaults.env) },
    startupTimeoutMs: input.startup_timeout_ms ?? defaults.startupTimeoutMs,
    idleTimeoutMs: input.idle_timeout_ms === undefined ? defaults.idleTimeoutMs : input.idle_timeout_ms,
    maxRuntimeMs: input.max_runtime_ms === undefined ? defaults.maxRuntimeMs : input.max_runtime_ms
  };
  });
}

function providerKeyedSchema<T extends z.ZodTypeAny>(entry: (type: AcpProviderType) => T) {
  return z.object(Object.fromEntries(
    acpProviderTypes.map(type => [type, entry(type).optional()])
  ) as Record<AcpProviderType, z.ZodOptional<T>>).strict();
}

export const acpProviderConfigSchema = providerKeyedSchema(providerInstanceFileSchema);

const providerInstancesInputSchema = providerKeyedSchema(providerInstanceInputSchema);

export function resolveAcpProviders(config: Record<string, unknown> = {}) {
  const providers = defaultAcpProviderInstances();
  const errors = new Map<string, string>();
  for (const [id, entry] of Object.entries(config)) {
    const schema = Object.hasOwn(providerInstancesInputSchema.shape, id)
      ? providerInstancesInputSchema.shape[id as AcpProviderType]
      : undefined;
    if (!schema) {
      errors.set(id, `Unknown ACP Provider id: ${id} (acp_providers.${id})`);
      continue;
    }
    const result = schema.safeParse(entry);
    if (result.success && result.data) {
      providers[id] = result.data;
    } else if (!result.success) {
      delete providers[id];
      errors.set(id, describeConfigIssues(`acp_providers.${id}`, result.error.issues));
    }
  }
  return { providers, errors };
}

const agentRuntimeInputSchema = z.object({
  provider: providerIdSchema.optional(),
  model: nonEmptyString.optional(),
  context_continuity: z.enum(contextContinuityModes).optional()
}).strict();

const actorInputSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("human"),
    name: z.string().trim().optional(),
    permissions: permissionListSchema
  }).strict(),
  z.object({
    kind: z.literal("agent"),
    name: z.string().trim().optional(),
    permissions: permissionListSchema,
    system_prompt: systemPromptSchema,
    agent: agentRuntimeInputSchema
  }).strict()
]);

type ActorInput = z.infer<typeof actorInputSchema>;

function resolveActor(
  actorId: string,
  actor: ActorInput,
  providers: Record<string, AcpProviderInstance>
): ControlPlaneActor {
  const authority = {
    name: actor.name?.trim() ? actor.name : actorId,
    permissions: [...actor.permissions]
  };
  if (actor.kind === "human") return { kind: "human", ...authority };
  const provider = actor.agent.provider ?? "traex";
  const instance = providers[provider];
  if (!Object.hasOwn(providers, provider)) throw new Error(`Unknown ACP Provider id: ${provider}`);
  return {
    kind: "agent",
    ...authority,
    systemPrompt: actor.system_prompt,
    agent: {
      provider,
      providerType: instance.type,
      command: instance.command,
      args: [...instance.args],
      env: { ...instance.env },
      model: actor.agent.model,
      startupTimeoutMs: instance.startupTimeoutMs,
      idleTimeoutMs: instance.idleTimeoutMs,
      maxRuntimeMs: instance.maxRuntimeMs,
      ...(actor.agent.context_continuity ? { contextContinuity: actor.agent.context_continuity } : {})
    }
  };
}

/** A continuous mode on a Provider that does not support it yet; undefined when the configuration is allowed. */
function unsupportedContinuity(actorId: string, actor: ActorInput, providers: Record<string, AcpProviderInstance>): string | undefined {
  if (actor.kind !== "agent" || !actor.agent.context_continuity || actor.agent.context_continuity === "round") return undefined;
  const instance = providers[actor.agent.provider ?? "traex"];
  if (!instance || providerSupportsContextContinuity(instance.type)) return undefined;
  return contextContinuityUnsupportedReason(actorId, instance.type);
}

const runnerFileSchema = z.object({
  permissions: permissionListSchema
}).strict();

const runnerInputSchema = runnerFileSchema.transform((runner): RunnerAuthority => ({
  permissions: [...runner.permissions]
}));

function recordWithValidatedKeys<T>(
  keySchema: z.ZodTypeAny,
  valueSchema: z.ZodType<T, z.ZodTypeDef, unknown>
): z.ZodType<Record<string, T>, z.ZodTypeDef, unknown> {
  return z.unknown().superRefine((record, context) => {
    if (!record || typeof record !== "object" || Array.isArray(record)) return;
    for (const key of Object.keys(record)) {
      const result = keySchema.safeParse(key);
      if (result.success) continue;
      for (const issue of result.error.issues) {
        context.addIssue({ ...issue, path: [key, ...issue.path] });
      }
    }
  }).pipe(z.record(valueSchema));
}

const actorsInputSchema = recordWithValidatedKeys(actorIdSchema, actorInputSchema);

const controlPlaneInputSchema = z.object({
  runner: runnerInputSchema,
  acp_providers: providerInstancesInputSchema.optional(),
  actors: actorsInputSchema
}).strict().superRefine((controlPlane, context) => {
  const providers = { ...defaultAcpProviderInstances(), ...(controlPlane.acp_providers ?? {}) };
  for (const [actorId, actor] of Object.entries(controlPlane.actors)) {
    if (actor.kind !== "agent") continue;
    const provider = actor.agent.provider ?? "traex";
    if (!Object.hasOwn(providers, provider)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["actors", actorId, "agent", "provider"],
        message: `Unknown ACP Provider id: ${provider}`
      });
      continue;
    }
    const unsupported = unsupportedContinuity(actorId, actor, providers);
    if (unsupported) context.addIssue({ code: z.ZodIssueCode.custom, path: ["actors", actorId, "agent", "context_continuity"], message: unsupported });
  }
}).transform((controlPlane): ControlPlaneConfig => {
  const acpProviders = { ...defaultAcpProviderInstances(), ...(controlPlane.acp_providers ?? {}) };
  return {
    runner: controlPlane.runner,
    acpProviders,
    actors: Object.fromEntries(
      Object.entries(controlPlane.actors).map(([id, actor]) => [id, resolveActor(id, actor, acpProviders)])
    )
  };
});

export const controlPlaneConfigSchema: z.ZodType<ControlPlaneConfig, z.ZodTypeDef, unknown> =
  controlPlaneInputSchema;

export const projectControlPlaneConfigSchema = z.object({
  runner: runnerFileSchema,
  actors: actorsInputSchema
}).strict();

// Keep individual entries intact so other settings can be read and written
// even when this CLI cannot validate every entry.
export const controlPlaneEntriesFileSchema = z.custom<Record<string, unknown>>(value =>
  value !== null && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value)),
  { message: "Expected a configuration object" }
);

export const projectControlPlaneFileSchema = projectControlPlaneConfigSchema.extend({
  actors: controlPlaneEntriesFileSchema
});

export function validProjectActorEntries(actors: Record<string, unknown>): Record<string, ActorInput> {
  return Object.fromEntries(parseProjectActorEntries(actors).actors);
}

export type ProjectControlPlaneConfigFile = z.infer<typeof projectControlPlaneConfigSchema>;
export type ProjectControlPlaneFile = z.infer<typeof projectControlPlaneFileSchema>;
export type AcpProviderConfigFile = z.infer<typeof acpProviderConfigSchema>;

export function resolveProjectControlPlane(
  project: ProjectControlPlaneConfigFile,
  providers: AcpProviderConfigFile | undefined
): ControlPlaneConfig {
  return controlPlaneConfigSchema.parse({
    ...project,
    ...(providers ? { acp_providers: providers } : {})
  });
}

export function resolveAvailableProjectControlPlane(
  project: ProjectControlPlaneFile,
  providerConfig?: Record<string, unknown>
): ControlPlaneConfig {
  const { providers, errors: providerErrors } = resolveAcpProviders(providerConfig);
  const { actors: configuredActors, errors: actorErrors } = parseProjectActorEntries(project.actors);
  const actors = new Map<string, ControlPlaneActor>();
  for (const [id, actor] of configuredActors) {
    if (actor.kind === "agent") {
      const provider = actor.agent.provider ?? "traex";
      if (!Object.hasOwn(providers, provider)) {
        const reason = providerErrors.get(provider) ?? `Unknown ACP Provider id: ${provider}`;
        actorErrors.set(id, `control_plane.actors.${id}.agent.provider: ${reason}`);
        continue;
      }
      const unsupported = unsupportedContinuity(id, actor, providers);
      if (unsupported) {
        actorErrors.set(id, `control_plane.actors.${id}.agent.context_continuity: ${unsupported}`);
        continue;
      }
    }
    actors.set(id, resolveActor(id, actor, providers));
  }
  return {
    runner: project.runner,
    acpProviders: providers,
    actors: Object.fromEntries(actors),
    ...(actorErrors.size ? { actorErrors } : {})
  };
}

function parseProjectActorEntries(entries: Record<string, unknown>) {
  const actors = new Map<string, ActorInput>();
  const errors = new Map<string, string>();
  for (const [id, entry] of Object.entries(entries)) {
    const key = actorIdSchema.safeParse(id);
    const actor = actorInputSchema.safeParse(entry);
    const path = `control_plane.actors.${id}`;
    if (!key.success) errors.set(id, describeConfigIssues(path, key.error.issues));
    else if (!actor.success) errors.set(id, describeConfigIssues(path, actor.error.issues));
    else actors.set(id, actor.data);
  }
  return { actors, errors };
}

function describeConfigIssues(prefix: string, issues: z.ZodIssue[]): string {
  return issues.map(issue => `${[prefix, ...issue.path].join(".")}: ${issue.message}`).join("; ");
}

const snapshotAgentRuntimeSchema = z.object({
  provider: nonEmptyString.optional(),
  // A frozen Run may have been written by a CLI that knows more Providers.
  // The worker resolves the adapter when it uses this Actor.
  providerType: nonEmptyString.optional(),
  command: nonEmptyString,
  args: z.array(z.string()),
  env: z.record(z.string()).optional(),
  cwd: nonEmptyString.optional(),
  model: nonEmptyString.optional(),
  promptVersion: nonEmptyString.optional(),
  startupTimeoutMs: z.number().int().positive().optional(),
  idleTimeoutMs: z.number().int().positive().nullable().optional(),
  maxRuntimeMs: z.number().int().positive().nullable().optional()
}).strict().transform((agent) => ({
  provider: agent.provider ?? "traex",
  providerType: agent.providerType ?? (
    acpProviderTypes.includes(agent.provider as AcpProviderType)
      ? agent.provider as AcpProviderType
      : "traex"
  ),
  command: agent.command,
  args: [...agent.args],
  env: { ...(agent.env ?? {}) },
  model: agent.model,
  startupTimeoutMs: agent.startupTimeoutMs ?? 60_000,
  idleTimeoutMs: agent.idleTimeoutMs ?? null,
  maxRuntimeMs: agent.maxRuntimeMs ?? null
}));

const snapshotActorSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("human"),
    name: nonEmptyString,
    permissions: permissionListSchema,
    grantablePermissions: permissionListSchema.optional(),
    systemPrompt: z.string().optional()
  }).strict(),
  z.object({
    kind: z.literal("agent"),
    name: nonEmptyString,
    permissions: permissionListSchema,
    grantablePermissions: permissionListSchema.optional(),
    systemPrompt: z.string().optional(),
    agent: snapshotAgentRuntimeSchema
  }).strict()
]);

const snapshotRunnerSchema = z.object({
  name: nonEmptyString,
  permissions: permissionListSchema,
  grantablePermissions: permissionListSchema.optional()
}).omit({ name: true }).strict();

export const controlPlaneSnapshotSchema = z.object({
  contractVersion: z.literal(1),
  revision: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  permissionCatalog: z.object({
    version: nonEmptyString,
    definitions: z.array(z.object({
      id: permissionSchema,
      version: nonEmptyString,
      descriptions: z.object({
        "zh-CN": nonEmptyString,
        en: nonEmptyString
      }).strict()
    }).strict())
  }).strict(),
  decisionPolicyCatalog: z.object({
    version: nonEmptyString,
    definitions: z.array(z.object({
      id: nonEmptyString,
      version: nonEmptyString,
      kind: z.literal("artifact_acceptance"),
      completion: z.literal("all_assigned"),
      resolution: z.literal("unanimous")
    }).strict())
  }).strict(),
  runner: snapshotRunnerSchema,
  actors: z.record(snapshotActorSchema)
}).strict() as unknown as z.ZodType<ControlPlaneSnapshot, z.ZodTypeDef, unknown>;

export function parseControlPlaneConfig(value: unknown): ControlPlaneConfig {
  return controlPlaneConfigSchema.parse(value);
}
