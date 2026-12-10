import { isDeepStrictEqual } from "node:util";
import type { GraphAction, GraphArtifactSpec, GraphProcedureMemory, MemoryEntity, SchemaNode } from "../memory/ast.js";
import { collectMemoryReferenceTargets } from "../memory/references.js";
import { resolveRuleParts, type EffectiveRuleTree, type RuleChannel } from "../memory/rules.js";
import { MEMSPHERE_SCHEMA_MODEL, parseSchemaModel } from "../memory/schema-model.js";
import { serializeMemoryYaml } from "../memory/serializer.js";
import { parseMemoryEntity } from "../memory/store.js";
import { parseMemoryYaml } from "../memory/yaml.js";
import { parseLogicalMemoryReference } from "../memory/logical-reference.js";
import { freezeSchemaContract, type FrozenSchemaContract } from "../context_control/schema-contract.js";
import { validateGraphSpec } from "../context_control/graph-content.js";
import type { Run } from "../context_control/types.js";
import { convertFlowProcedure } from "./flow-graph-conversion.js";
import { readFlowProcedureSource, type FlowActionSource, type FlowProcedureSource, type FlowStepSource } from "./flow-procedure-source.js";
import { convertFlowProcedureToGraph } from "./procedure-flow-graph.js";
import type { LegacyRunSource, LegacyStep } from "./legacy-flow-run-source.js";

/**
 * Chooses the graph Procedure for one legacy flow Run and proves it has the semantics the Run was executed with.
 *
 * The Procedure converter is the only authority on how flow structure maps to graph: the Run's frozen step tree is
 * adapted to the converter's input model and converted, which yields the expected Action ids, their origins (the
 * stepId -> Action id mapping) and every dependency slot. The selected Procedure must match that expectation and the
 * frozen behaviour (instructions, actors, Artifacts, rules and Schemas) everywhere, executed or not.
 */

export type ProcedureIssue = { code: string; path?: string; detail?: string };
export type ProcedureSource = "file" | "snapshot" | "project";
export type SelectedProcedure = {
  source: ProcedureSource;
  procedure: GraphProcedureMemory;
  memoryRef: string;
  memories: NonNullable<Run["memorySnapshot"]>["memories"];
  schemaContracts: Record<string, FrozenSchemaContract>;
  /** flow step id (its position in the frozen tree) -> graph Action id. */
  actionOf: ReadonlyMap<string, string>;
  /** Action ids that are flow conditions (if/elseif/while). */
  conditions: ReadonlySet<string>;
  /** The frozen flow step behind each Action. */
  stepOf: ReadonlyMap<string, LegacyStep>;
};
export type ProcedureSelection = { ok: true; selected: SelectedProcedure } | { ok: false; issues: ProcedureIssue[] };

/** Read access to the current Project's Memory; undefined means not found. */
export type ProjectMemory = { read(reference: string, kind: "procedures" | "statements" | "schemas"): Promise<MemoryEntity | undefined> };
export type ProcedureInput = { file?: { path: string; text: string }; project?: ProjectMemory };

const FROZEN_SCHEMA = "schemas/frozen-run-schema";
const emptyTree = (channel: RuleChannel): EffectiveRuleTree => ({ channel, entries: [], sections: [] });

// ---------------------------------------------------------------------------
// The frozen step tree as converter input.
// ---------------------------------------------------------------------------

type Adapted = { procedure: FlowProcedureSource; steps: Map<string, LegacyStep>; issues: ProcedureIssue[] };

/**
 * Structure and Artifact contracts only: rules are compared as frozen trees, and a Schema is stood in for by a
 * named reference because its expanded content is compared separately.
 */
export function adaptFrozenTree(name: string, steps: LegacyStep[]): Adapted {
  const issues: ProcedureIssue[] = [];
  const byPath = new Map<string, LegacyStep>();
  const action = (step: LegacyStep, path: string): FlowActionSource => {
    byPath.set(path, step);
    return {
      kind: "action", path, description: step.instruction,
      ...(step.actor === "agent" || step.actor === "human" ? { actor: step.actor } : {}),
      artifact: {
        path: `${path}.artifact`, name: step.artifact ?? "", type: step.type ?? "string",
        format: { name: step.format?.name ?? "plain", ...(typeof step.format?.options?.layout === "string" ? { layout: step.format.options.layout } : {}) },
        ...(step.schema ? { schema: { kind: "named" as const, path: `${path}.artifact.schema`, reference: FROZEN_SCHEMA } } : {}),
        final: step.final === true,
        ...(step.reviewSlots?.length ? { review: [...step.reviewSlots] } : {}),
        ...(step.store ? { store: step.store } : {}), ...(step.model ? { model: step.model } : {})
      }
    };
  };
  const block = (items: LegacyStep[]): FlowStepSource[] => items.map((step): FlowStepSource => {
    if (step.kind === "call") {
      issues.push({ code: "call_unsupported", path: step.id, detail: `graph has no !call (${step.target ?? "called Procedure"}); a Run that calls another Procedure cannot be converted` });
      return { kind: "call", path: step.id, target: step.target ?? "" };
    }
    if (step.kind === "branch") {
      const branches: Array<{ condition: FlowActionSource; then: FlowStepSource[] }> = [];
      let current = step, otherwise: FlowStepSource[] | undefined;
      for (;;) {
        branches.push({ condition: action(current, `${current.id}.condition`), then: block(current.branches?.truthy ?? []) });
        const falsy = current.branches?.falsy ?? [];
        if (falsy.length === 1 && falsy[0].kind === "branch" && falsy[0].id === `${current.id}.elseif`) { current = falsy[0]; continue; }
        otherwise = falsy.length ? block(falsy) : undefined;
        break;
      }
      return { kind: "if", path: step.id, branches, ...(otherwise ? { otherwise } : {}) };
    }
    if (step.kind === "loop") return { kind: "while", path: step.id, condition: action(step, `${step.id}.condition`), body: block(step.loop?.body ?? []) };
    if (step.kind === "repeat") issues.push({ code: "invalid_run_record", path: step.id, detail: "A Schema Repeat step outside a Schema frame" });
    return action(step, step.id);
  });
  const procedure: FlowProcedureSource = { syntax: "memsphere-20260101-stable", identity: { names: [name] }, defines: [name], steps: block(steps) };
  return { procedure, steps: byPath, issues };
}

// ---------------------------------------------------------------------------
// Memory lookups: the Run's frozen Memory when it has one, otherwise the current Project.
// ---------------------------------------------------------------------------

type Lookup = (reference: string) => Promise<MemoryEntity | undefined>;

/**
 * The Run's Memory manifest decides which frozen files belong to it, as flow reads them (memory/run-provider.ts);
 * other files in the directory are ignored. A listed Statement or Schema that cannot be parsed blocks the Run with
 * its path and reason instead of being reported as missing.
 */
function frozenIndex(source: LegacyRunSource): { ok: true; lookup: Lookup; flowProcedures: Array<{ path: string; text: string }> } | { ok: false; issues: ProcedureIssue[] } {
  const run = source.run;
  const at = `${run.id}.json:memorySnapshot.files`;
  if (!Array.isArray(run.memorySnapshot?.files)) return { ok: false, issues: [{ code: "invalid_run_record", path: at, detail: "The Run froze its Memory without a file manifest; backfill it with scripts/backfill-run-memory-manifest.mjs first" }] };
  const entities = new Map<string, MemoryEntity>();
  const flowProcedures: Array<{ path: string; text: string }> = [];
  const issues: ProcedureIssue[] = [];
  const prefix = `${run.id}/`;
  for (const id of run.memorySnapshot!.files) {
    const path = id.startsWith(prefix) ? id.slice(prefix.length) : id;
    const match = /^memory\/(procedures|statements|schemas)\/.+\.ya?ml$/i.exec(path);
    if (!match) continue;
    const bytes = source.files.get(path);
    if (!bytes) { issues.push({ code: "invalid_run_record", path: id, detail: "A file of the Memory manifest is missing" }); continue; }
    const text = Buffer.from(bytes).toString("utf8");
    if (match[1] === "procedures") { flowProcedures.push({ path, text }); continue; }
    try {
      const entity = parseMemoryEntity(match[1] as "statements" | "schemas", parseMemoryYaml(text));
      for (const name of entity.names) if (!entities.has(`${match[1]}/${name}`)) entities.set(`${match[1]}/${name}`, entity);
    } catch (error) {
      issues.push({ code: "invalid_run_record", path: id, detail: `The frozen Memory file cannot be parsed: ${(error as Error)?.message ?? String(error)}` });
    }
  }
  if (issues.length) return { ok: false, issues };
  const lookup: Lookup = async reference => {
    const parsed = parseLogicalMemoryReference(reference);
    return parsed ? entities.get(`${parsed.kind}/${parsed.name}`) : undefined;
  };
  return { ok: true, lookup, flowProcedures };
}

function identityNames(procedure: FlowProcedureSource): string[] {
  const identity = procedure.identity as { names?: unknown; name?: unknown };
  const value = identity.names ?? identity.name;
  return (Array.isArray(value) ? value : [value]).filter((name): name is string => typeof name === "string");
}

// ---------------------------------------------------------------------------
// Selection.
// ---------------------------------------------------------------------------

type FrozenIndex = Extract<ReturnType<typeof frozenIndex>, { ok: true }>;
async function chooseProcedure(source: LegacyRunSource, input: ProcedureInput, frozen: FrozenIndex | undefined):
  Promise<{ ok: true; procedure: GraphProcedureMemory; source: ProcedureSource } | { ok: false; issues: ProcedureIssue[] }> {
  const name = source.run.procedureName;
  const graphOf = (text: string, path: string): { ok: true; procedure: GraphProcedureMemory } | { ok: false; issues: ProcedureIssue[] } => {
    try {
      const entity = parseMemoryEntity("procedures", parseMemoryYaml(text));
      if (entity.tag !== "!procedure" || entity.mode !== "graph") return { ok: false, issues: [{ code: "procedure_unavailable", path, detail: "Not a graph Procedure; convert it first with memsphere migrate procedure-flow-graph" }] };
      return { ok: true, procedure: entity as GraphProcedureMemory };
    } catch (error) { return { ok: false, issues: [{ code: "procedure_unavailable", path, detail: `Not a readable graph Procedure: ${(error as Error).message}` }] }; }
  };
  if (input.file) {
    const read = graphOf(input.file.text, input.file.path);
    return read.ok ? { ...read, source: "file" } : read;
  }
  if (frozen) {
    const candidates = frozen.flowProcedures.flatMap(file => {
      const read = readFlowProcedureSource(file.text);
      return read.status === "flow" && read.procedure && identityNames(read.procedure).includes(name) ? [file] : [];
    });
    if (candidates.length) {
      const file = candidates[0];
      const converted = convertFlowProcedureToGraph(file.text);
      if (converted.status === "blocked") return { ok: false, issues: converted.issues.map(issue => ({ code: issue.code, path: `${file.path}#${issue.path}`, ...(issue.detail ? { detail: issue.detail } : {}) })) };
      if (converted.status === "ready") {
        const read = graphOf(converted.outputText, file.path);
        return read.ok ? { ...read, source: "snapshot" } : read;
      }
    }
  }
  // A missing Procedure reads as undefined; any other read failure (for example an unreadable Project Memory) is
  // reported as it is, so it is not mistaken for a Procedure that still needs converting.
  let readFailure: string | undefined;
  const current = await input.project?.read(name, "procedures").catch((error: unknown) => { readFailure = (error as Error)?.message ?? String(error); return undefined; });
  if (current?.tag === "!procedure" && current.mode === "graph") return { ok: true, procedure: current as GraphProcedureMemory, source: "project" };
  return { ok: false, issues: [{ code: "procedure_unavailable", path: `procedures/${name}`,
    detail: readFailure ? `The Project Procedure ${name} cannot be read: ${readFailure}; fix the Project Memory (memsphere validate), or pass the graph Procedure this Run used with --procedure`
      : current ? `The Project Procedure ${name} is still a flow Procedure; convert the version this Run used with memsphere migrate procedure-flow-graph and pass it with --procedure`
      : `No graph Procedure ${name} was found; convert the flow Procedure this Run used with memsphere migrate procedure-flow-graph and pass it with --procedure` }] };
}

/** Freeze the Procedure and everything it references, exactly as a graph start would. */
async function freezeMemories(procedure: GraphProcedureMemory, lookup: Lookup): Promise<{ memories: SelectedProcedure["memories"]; missing: string[]; unreadable: Array<{ reference: string; message: string }> }> {
  const memoryRef = `procedures/${procedure.names[0]}`;
  const memories: SelectedProcedure["memories"] = {};
  const missing: string[] = [];
  // A read failure is not a missing Memory: it is reported as it is, never as a changed definition.
  const unreadable: Array<{ reference: string; message: string }> = [];
  const freeze = async (reference: string, entity?: MemoryEntity): Promise<void> => {
    if (memories[reference] || missing.includes(reference) || unreadable.some(item => item.reference === reference)) return;
    let value: MemoryEntity | undefined;
    try { value = entity ?? await lookup(reference); }
    catch (error) { unreadable.push({ reference, message: (error as Error)?.message ?? String(error) }); return; }
    if (!value) { missing.push(reference); return; }
    memories[reference] = { memoryRef: reference, payload: { contentType: "application/yaml", content: serializeMemoryYaml(value) } };
    for (const target of collectMemoryReferenceTargets(value)) await freeze(target);
  };
  await freeze(memoryRef, procedure as MemoryEntity);
  return { memories, missing, unreadable };
}

// ---------------------------------------------------------------------------
// Consistency.
// ---------------------------------------------------------------------------

/** The first path where two JSON values differ, for a readable mismatch detail. */
export function firstDifference(left: unknown, right: unknown, path = "$"): string | undefined {
  if (isDeepStrictEqual(left, right)) return undefined;
  if (left && right && typeof left === "object" && typeof right === "object" && Array.isArray(left) === Array.isArray(right)) {
    const keys = [...new Set([...Object.keys(left), ...Object.keys(right)])];
    for (const key of keys) {
      const found = firstDifference((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key], Array.isArray(left) ? `${path}[${key}]` : `${path}.${key}`);
      if (found) return found;
    }
  }
  return path;
}

const SCHEMA_META = new Set(["syntax", "reviewSource", "assertTree", "suggestTree"]);
function stripSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchema);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key, item]) => !SCHEMA_META.has(key) && item !== undefined).map(([key, item]) => [key, stripSchema(item)]));
}

type NodeRules = Record<string, { asserts: EffectiveRuleTree; suggests: EffectiveRuleTree }>;
/** Rule trees of every written Schema node, keyed like graph contract paths ("schema", "schema.fields[0]", ...). */
function frozenNodeRules(node: Record<string, unknown>, path = "schema", out: NodeRules = {}): NodeRules {
  const asserts = (node.assertTree as EffectiveRuleTree | undefined) ?? emptyTree("asserts"), suggests = (node.suggestTree as EffectiveRuleTree | undefined) ?? emptyTree("suggests");
  if (asserts.entries.length || asserts.sections.length || suggests.entries.length || suggests.sections.length) out[path] = { asserts, suggests };
  const child = (value: unknown, suffix: string) => { if (value && typeof value === "object" && (value as { tag?: string }).tag === "!schema") frozenNodeRules(value as Record<string, unknown>, `${path}.${suffix}`, out); };
  ((node.fields as unknown[] | undefined) ?? []).forEach((field, i) => {
    if (field && typeof field === "object" && (field as { tag?: string }).tag === "!repeat") ((field as { body: unknown[] }).body).forEach((body, j) => child(body, `fields[${i}].body[${j}]`));
    else child(field, `fields[${i}]`);
  });
  child(node.item, "item");
  ((node.items as unknown[] | undefined) ?? []).forEach((item, i) => child(item, `items[${i}]`));
  return out;
}
function contractNodeRules(contract: FrozenSchemaContract): NodeRules {
  const out: NodeRules = {};
  for (const [path, source] of Object.entries(contract.nodeSources)) {
    const asserts = source.asserts ?? emptyTree("asserts"), suggests = source.suggests ?? emptyTree("suggests");
    if (asserts.entries.length || asserts.sections.length || suggests.entries.length || suggests.sections.length) out[path] = { asserts, suggests };
  }
  return out;
}

/** The Schema contract the flow step validated with, as graph would compile it. */
function expectedSchema(step: LegacyStep): unknown {
  const node = stripSchema(step.schema?.node) as SchemaNode & { format?: { name: string; options?: Record<string, unknown> } };
  const layout = step.format?.options?.layout;
  // graph keeps an inline Schema's markdown layout on the Schema root (the Procedure converter moves it there).
  if (step.schema?.kind === "inline" && typeof layout === "string" && !node.format?.options?.layout)
    node.format = { name: node.format?.name ?? "markdown", options: { ...(node.format?.options ?? {}), layout } } as never;
  return node;
}

const normalizeDependencies = (action: GraphAction) => action.dependencies.map(dep => ({ from: dep.from, ...(dep.when !== undefined ? { when: dep.when } : {}) }));

export async function selectGraphProcedure(source: LegacyRunSource, input: ProcedureInput = {}): Promise<ProcedureSelection> {
  const run = source.run;
  const template = run.procedureSnapshots[run.procedureName];
  if (!template) return { ok: false, issues: [{ code: "invalid_run_record", path: `${run.id}.json:procedureSnapshots`, detail: `The frozen Procedure ${run.procedureName} is missing` }] };
  const adapted = adaptFrozenTree(run.procedureName, template.steps);
  if (adapted.issues.length) return { ok: false, issues: adapted.issues };
  const expectation = convertFlowProcedure(adapted.procedure);
  if (!expectation.procedure) return { ok: false, issues: expectation.issues.map(issue => ({ code: issue.code, path: issue.path, ...(issue.detail ? { detail: issue.detail } : {}) })) };

  const index = run.memorySnapshot ? frozenIndex(source) : undefined;
  if (index && !index.ok) return index;
  const frozen = index;
  const chosen = await chooseProcedure(source, input, frozen);
  if (!chosen.ok) return chosen;
  const procedure = chosen.procedure;
  const lookup: Lookup = frozen ? frozen.lookup : async reference => {
    const kind = reference.split("/", 1)[0];
    return kind === "statements" || kind === "schemas" || kind === "procedures" ? input.project?.read(reference, kind) : undefined;
  };
  const issues: ProcedureIssue[] = [];
  const mismatch = (path: string, detail: string) => issues.push({ code: "procedure_mismatch", path, detail });
  if (procedure.names[0] !== run.procedureName) mismatch("$.names", `The graph Procedure is ${procedure.names[0]}, the Run executed ${run.procedureName}`);

  const memoryRef = `procedures/${procedure.names[0]}`;
  const { memories, missing, unreadable } = await freezeMemories(procedure, lookup);
  if (unreadable.length) return { ok: false, issues: unreadable.map(({ reference, message }) => ({ code: "procedure_unavailable", path: reference,
    detail: `Referenced ${reference} cannot be read: ${message}; fix the Project Memory (memsphere validate) and rerun` })) };
  for (const reference of missing) mismatch(reference, `Referenced ${reference} is not in ${frozen ? "the Memory frozen with this Run" : "the current Project"}`);
  const statement = async (reference: string) => {
    const memory = memories[reference];
    if (!memory) throw new Error(`Statement not found: ${reference}`);
    const entity = parseMemoryEntity("statements", parseMemoryYaml(memory.payload.content));
    if (entity.tag !== "!statement") throw new Error(`Not a Statement: ${reference}`);
    return entity;
  };
  const rules = async (channel: RuleChannel, parts: GraphAction["asserts"]) => resolveRuleParts(channel, parts, statement);
  const compareRules = async (path: string, channel: RuleChannel, parts: GraphAction["asserts"], frozenTree: EffectiveRuleTree | undefined) => {
    try {
      const actual = await rules(channel, parts), expected = frozenTree ?? emptyTree(channel);
      const at = firstDifference(expected, actual);
      if (at) mismatch(path, `${channel} differ from the rules frozen with the Run (at ${at.replace(/^\$/, channel)}); a changed rule text or Statement is a different definition`);
    } catch (error) { mismatch(path, `${channel} cannot be resolved: ${(error as Error).message}`); }
  };
  if (!missing.length) await compareRules("$.asserts", "asserts", procedure.asserts, template.assertTree as EffectiveRuleTree | undefined);

  const origin = new Map(expectation.origins.map(item => [item.id, item.sourcePath]));
  const actual = new Map(procedure.actions.map(action => [action.id, action]));
  const actionOf = new Map<string, string>(), stepOf = new Map<string, LegacyStep>(), conditions = new Set<string>();
  const schemaContracts: Record<string, FrozenSchemaContract> = {};
  for (const extra of procedure.actions.filter(a => !origin.has(a.id))) mismatch(`actions[${extra.id}]`, "This Action has no counterpart in the flow definition the Run executed");
  for (const expected of expectation.procedure.actions) {
    const sourcePath = origin.get(expected.id)!;
    const isCondition = sourcePath.endsWith(".condition");
    const stepId = isCondition ? sourcePath.slice(0, -".condition".length) : sourcePath;
    const step = adapted.steps.get(sourcePath)!;
    const at = `${stepId} -> ${expected.id}`;
    actionOf.set(stepId, expected.id); stepOf.set(expected.id, step);
    if (isCondition) conditions.add(expected.id);
    const action = actual.get(expected.id);
    if (!action) { mismatch(at, "The graph Procedure has no such Action"); continue; }
    if (!isDeepStrictEqual(normalizeDependencies(action), normalizeDependencies(expected))) mismatch(at, `Dependencies differ (expected ${JSON.stringify(normalizeDependencies(expected))})`);
    if (action.description !== expected.description) mismatch(at, "The instruction text differs from the frozen flow step");
    if ((action.actor ?? "agent") !== (step.actor ?? "agent")) mismatch(at, `actor differs: ${action.actor ?? "agent"} vs ${step.actor ?? "agent"}`);
    if (!action.artifact || action.collect) { mismatch(at, "The Action does not produce an Artifact"); continue; }
    const want = expected.artifact as GraphArtifactSpec, have = action.artifact;
    if (have.name !== want.name) mismatch(at, `Artifact name differs: ${have.name} vs ${want.name}`);
    if (!isDeepStrictEqual(have.review ?? [], want.review ?? [])) mismatch(at, `Review Slots differ: ${JSON.stringify(have.review ?? [])} vs ${JSON.stringify(want.review ?? [])}`);
    if (!isDeepStrictEqual(have.store, want.store)) mismatch(at, `Store binding differs: ${JSON.stringify(have.store ?? null)} vs ${JSON.stringify(want.store ?? null)}`);
    if (have.payload.contentType !== want.payload.contentType) mismatch(at, `Content type differs: ${have.payload.contentType} vs ${want.payload.contentType}`);
    const schemaBound = want.model.definedBy === MEMSPHERE_SCHEMA_MODEL;
    if (schemaBound ? have.model.definedBy !== MEMSPHERE_SCHEMA_MODEL : !isDeepStrictEqual(have.model, want.model))
      mismatch(at, `Artifact model differs: ${JSON.stringify(have.model)} vs ${JSON.stringify(want.model)}`);
    else if (!schemaBound) {
      try { await validateGraphSpec(have); } catch (error) { mismatch(at, `Artifact model is invalid: ${(error as Error).message}`); }
    }
    if (missing.length) continue;
    await compareRules(at, "asserts", action.asserts, step.assertTree as EffectiveRuleTree | undefined);
    await compareRules(at, "suggests", action.suggests, step.suggestTree as EffectiveRuleTree | undefined);
    await compareRules(`${at} artifact`, "asserts", have.asserts, undefined);
    await compareRules(`${at} artifact`, "suggests", have.suggests, undefined);
    if (schemaBound && have.model.definedBy === MEMSPHERE_SCHEMA_MODEL) {
      const index = procedure.actions.indexOf(action);
      let contract: FrozenSchemaContract;
      try { contract = await freezeSchemaContract(have, memories, { kind: "step", memoryRef, path: `actions[${index}].artifact.model.definition` }); }
      catch (error) { mismatch(at, `The Schema cannot be compiled: ${(error as Error).message}`); continue; }
      schemaContracts[expected.id] = contract;
      const shape = firstDifference(expectedSchema(step), stripSchema(parseSchemaModel(contract.definition).node));
      if (shape) mismatch(at, `The Schema differs from the one frozen with the Run (at ${shape.replace(/^\$/, "schema")})`);
      else {
        const ruleAt = firstDifference(frozenNodeRules(step.schema!.node as Record<string, unknown>), contractNodeRules(contract));
        if (ruleAt) mismatch(at, `Schema rules differ from the rules frozen with the Run (at ${ruleAt.replace(/^\$/, "schema rules")})`);
      }
    }
  }
  if (issues.length) return { ok: false, issues };
  return { ok: true, selected: { source: chosen.source, procedure, memoryRef, memories, schemaContracts, actionOf, conditions, stepOf } };
}
