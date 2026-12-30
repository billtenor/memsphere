import { createHash } from "node:crypto";
import { parseTemplate, references, renderEntries, TemplateError, type JsonValue, type Scope, type Vars } from "../../config-template/index.js";
import { businessStoreBindingSchema, storeSetDefinitionSchema, type BusinessStoreBinding, type ProjectConfigFile, type StoreSetDefinition } from "../model.js";

export const serviceError = (code: string, message: string, details?: unknown) => Object.assign(new Error(message), { code, details });

/** The five context_control Store IDs are reserved; only StoreSets and the compat module may bind them. */
export const CONTEXT_CONTROL_STORE_IDS = [
  "context_control/runs", "context_control/steps", "context_control/artifacts", "context_control/externals", "context_control/reviews"
] as const;
export const isReservedContextControlId = (id: string) => (CONTEXT_CONTROL_STORE_IDS as readonly string[]).includes(id);

/** The five context_control models under one Store ID prefix. */
const contextControlMembers = (prefix: string): Record<string, Vars> => ({
  [`${prefix}/runs`]: { entity: "run", name: "runs" },
  [`${prefix}/steps`]: { entity: "step", name: "steps" },
  [`${prefix}/artifacts`]: { entity: "artifact", name: "artifacts" },
  [`${prefix}/externals`]: { entity: "external", name: "externals" },
  [`${prefix}/reviews`]: { entity: "review", name: "reviews" }
});
const contextControlLocal = (prefix: string): StoreSetDefinition => ({
  template: {
    factory: "memsphere/filesystem-json",
    model: "memsphere/context_control/{{entity}}.json",
    config: { directory: `data/${prefix}/{{name}}` }
  },
  members: contextControlMembers(prefix)
});
const contextControlTos = (prefix: string): StoreSetDefinition => ({
  template: {
    factory: "memsphere/tos-json",
    model: "memsphere/context_control/{{entity}}.json",
    config: { region: "{{region}}", endpoint: "{{endpoint}}", bucket: "{{bucket}}", prefix: "{{prefix}}{{name}}/", credentials: "{{credentials}}" }
  },
  members: contextControlMembers(prefix)
});

/**
 * Builtin StoreSets are read-only and part of the compatibility contract: for the same
 * ID and the same parameters the rendered bindings must never change (golden-tested).
 * A different layout must ship under a new ID.
 */
export const BUILTIN_STORE_SETS: Readonly<Record<string, StoreSetDefinition>> = Object.freeze({
  "context_control-local": contextControlLocal("context_control"),
  "context_control-tos": contextControlTos("context_control"),
  "context_control_archive-local": contextControlLocal("context_control_archive"),
  "context_control_archive-tos": contextControlTos("context_control_archive")
});
export const DEFAULT_CONTEXT_CONTROL_STORE_SET = "context_control-local";
/** The StoreSet a new Project starts with for archived Runs. */
export const DEFAULT_ARCHIVE_STORE_SET = "context_control_archive-local";
export const isBuiltinStoreSet = (id: string) => Object.hasOwn(BUILTIN_STORE_SETS, id);

const FACTORY_KINDS: Record<string, "value" | "data"> = {
  "memsphere/filesystem-json": "value",
  "memsphere/tos-json": "value",
  "memsphere/filesystem": "data",
  "memsphere/tos": "data"
};
/** `kind` is never written in a template; it is derived from the factory. */
export function kindOf(factory: unknown): "value" | "data" {
  if (typeof factory !== "string" || !Object.hasOwn(FACTORY_KINDS, factory))
    throw serviceError("STORE_SET_INVALID", `Unsupported Store factory: ${String(factory)}`);
  return FACTORY_KINDS[factory];
}

export type StoreSetEntry = { id: string; builtin: boolean; definition: StoreSetDefinition };

export function storeSetDefinition(project: ProjectConfigFile, id: string): StoreSetEntry | undefined {
  if (isBuiltinStoreSet(id)) return { id, builtin: true, definition: BUILTIN_STORE_SETS[id] };
  const custom = project.storeSets && Object.hasOwn(project.storeSets, id) ? project.storeSets[id] : undefined;
  return custom ? { id, builtin: false, definition: custom } : undefined;
}

export function listStoreSets(project: ProjectConfigFile): StoreSetEntry[] {
  return [
    ...Object.keys(BUILTIN_STORE_SETS).map(id => ({ id, builtin: true, definition: BUILTIN_STORE_SETS[id] })),
    ...Object.entries(project.storeSets ?? {}).map(([id, definition]) => ({ id, builtin: false, definition }))
  ];
}

/** Validate a custom definition independently of activation. */
export function validateStoreSetDefinition(id: string, input: unknown): StoreSetDefinition {
  if (isBuiltinStoreSet(id)) throw serviceError("STORE_SET_READ_ONLY", `Builtin StoreSet cannot be defined or changed: ${id}`);
  const parsed = storeSetDefinitionSchema.safeParse(input);
  if (!parsed.success) throw serviceError("STORE_SET_INVALID", "Invalid StoreSet definition", { issues: parsed.error.issues });
  for (const member of Object.keys(parsed.data.members)) {
    if (/[*?[\]{}]/.test(member)) throw serviceError("STORE_SET_INVALID", `StoreSet members must be explicit Store IDs: ${member}`, { member });
  }
  try { parseTemplate(parsed.data.template); }
  catch (error) { throw templateFailure(error); }
  return parsed.data;
}

export function templateFailure(error: unknown, member?: string) {
  if (!(error instanceof TemplateError)) return error;
  return serviceError("STORE_SET_TEMPLATE_INVALID", error.message, { code: error.code, path: error.path, variable: error.variable, ...(member ? { member } : {}) });
}

export type MemberRender =
  | { ok: true; binding: BusinessStoreBinding }
  | { ok: false; missing: string[]; error?: { code: string; message: string; path?: string } };

export type StoreSetRender = { members: Record<string, MemberRender>; unusedParameters: string[] };

/**
 * Render every member: group vars (override) → member vars (override) → activation
 * parameters (fill, per member) → builtin `storeId`. Each result is validated as a normal
 * Store binding after `kind` is derived from the factory.
 */
export function renderStoreSet(definition: StoreSetDefinition, parameters: Vars = {}): StoreSetRender {
  const template = parseTemplate(definition.template);
  const shared: Scope[] = [{ vars: (definition.vars ?? {}) as Vars, mode: "override" }];
  const entries: Record<string, Scope[]> = {};
  for (const [member, vars] of Object.entries(definition.members))
    entries[member] = [{ vars: vars as Vars, mode: "override" }, { vars: parameters, mode: "fill" }];
  const rendered = renderEntries(template, shared, entries, key => ({ storeId: key }));
  const referenced = new Set(references(template).map(ref => ref.name));
  const used = new Set<string>();
  const members: Record<string, MemberRender> = {};
  for (const [member, result] of Object.entries(rendered)) {
    // A parameter is "used" by a member when the member did not assign it itself and the template references it.
    const assigned = { ...(definition.vars ?? {}), ...(definition.members[member] ?? {}) };
    for (const name of Object.keys(parameters)) if (!Object.hasOwn(assigned, name) && referenced.has(name)) used.add(name);
    if (result.error) { members[member] = { ok: false, missing: [], error: { code: result.error.code, message: result.error.message, path: result.error.path } }; continue; }
    if (result.missing.length) { members[member] = { ok: false, missing: result.missing }; continue; }
    const value = result.value as Record<string, JsonValue>;
    try {
      const binding = businessStoreBindingSchema.parse({ ...value, kind: kindOf(value?.factory) });
      members[member] = { ok: true, binding };
    } catch (error) {
      const issues = (error as { issues?: Array<{ path: Array<string | number>; message: string }> }).issues;
      members[member] = { ok: false, missing: [], error: { code: (error as { code?: string }).code ?? "STORE_BINDING_INVALID", message: issues ? issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ") : String((error as Error).message), ...(issues?.[0] ? { path: "$." + issues[0].path.join(".") } : {}) } };
    }
  }
  const unusedParameters = Object.keys(parameters).filter(name => !used.has(name));
  return { members, unusedParameters };
}

export function canonicalJson(value: unknown): string {
  const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map(k => [k, normalize((v as Record<string, unknown>)[k])])) : v;
  return JSON.stringify(normalize(value));
}
export const sha256 = (value: unknown) => createHash("sha256").update(typeof value === "string" ? value : canonicalJson(value)).digest("hex");
