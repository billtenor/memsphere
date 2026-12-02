import {
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  LineCounter,
  parseAllDocuments,
  visit,
  type CollectionTag,
  type Document,
  type YAMLMap
} from "yaml";

/**
 * Reads a legacy `mode: flow` Procedure into a converter-owned input model.
 *
 * This module deliberately does not use the shared Memory YAML tag table, the flow AST types or the
 * flow zod schemas: those disappear when flow is retired, while this reader must keep working.
 * It only checks the structure the conversion needs; everything else is left to graph validation.
 */

export type FlowSourcePath = string;

export type FlowSourceIssueCode =
  | "invalid_flow_input"
  | "legacy_syntax"
  | "empty_flow"
  | "empty_defines"
  | "call_unsupported";

export type FlowSourceIssue = { code: FlowSourceIssueCode; path: FlowSourcePath; detail?: string };

/** Rule entries are copied verbatim: plain text or `{ tag: "!ref", target }`. */
export type FlowRulePart = string | { tag: "!ref"; target: string };

export type FlowArtifactSchema =
  | { kind: "inline"; path: FlowSourcePath; node: YAMLMap; hasReferences: boolean }
  | { kind: "named"; path: FlowSourcePath; reference: string };

export type FlowArtifactSource = {
  path: FlowSourcePath;
  name: string;
  /** Flow defaults already applied: `string` and `plain`. */
  type: string;
  format: { name: string; layout?: string };
  schema?: FlowArtifactSchema;
  final: boolean;
  review?: string[];
  store?: string;
  model?: string;
};

export type FlowActionSource = {
  kind: "action";
  path: FlowSourcePath;
  description: string;
  actor?: "agent" | "human";
  asserts?: FlowRulePart[];
  suggests?: FlowRulePart[];
  artifact: FlowArtifactSource;
};

/** A missing condition means it was invalid (already reported); its branch is still read so its own problems surface. */
export type FlowBranchSource = { condition?: FlowActionSource; then: FlowStepSource[] };

export type FlowStepSource =
  | FlowActionSource
  | { kind: "if"; path: FlowSourcePath; branches: FlowBranchSource[]; otherwise?: FlowStepSource[] }
  | { kind: "while"; path: FlowSourcePath; condition?: FlowActionSource; body: FlowStepSource[] }
  | { kind: "call"; path: FlowSourcePath; target: string };

export type FlowProcedureSource = {
  syntax: string;
  /** Exactly the authored `names` or `name` value; graph validation decides its legality. */
  identity: { names: unknown } | { name: unknown };
  defines: unknown;
  goals?: unknown;
  asserts?: FlowRulePart[];
  steps: FlowStepSource[];
};

export type FlowSourceReadResult =
  | { status: "graph" }
  | { status: "flow"; procedure?: FlowProcedureSource; issues: FlowSourceIssue[] };

const flowTags = ["!procedure", "!action", "!artifact", "!if", "!while", "!call", "!schema", "!repeat", "!ref", "!dependency"];
const customTags: CollectionTag[] = flowTags.map(tag => ({ tag, collection: "map" }));
/** Tags understood by the converter, shared with the inline Schema re-serialisation. */
export const flowSourceYamlTags = customTags;

const syntaxPattern = /^memsphere-\d{8}-(?:stable|draft)$/;
const builtInTypes = new Set(["boolean", "number", "string", "object", "array"]);
const builtInFormats = new Set(["plain", "markdown", "json", "yaml"]);
const rootFields = new Set(["tag", "syntax", "name", "names", "defines", "asserts", "goals", "mode", "flow"]);
const actionFields = new Set(["tag", "action", "actor", "asserts", "suggests", "artifact"]);
const artifactFields = new Set(["tag", "name", "type", "format", "schema", "final", "review", "store", "model"]);
const ifFields = new Set(["tag", "condition", "then", "elseif", "else"]);
const whileFields = new Set(["tag", "condition", "do"]);
const callFields = new Set(["tag", "target"]);
const refFields = new Set(["target"]);

export function readFlowProcedureSource(sourceText: string): FlowSourceReadResult {
  const issues: FlowSourceIssue[] = [];
  const lines = new LineCounter();
  const documents = parseAllDocuments(sourceText, { customTags, prettyErrors: false, uniqueKeys: true, lineCounter: lines });
  if (!Array.isArray(documents) || documents.length !== 1) {
    return blocked(issues, "$", "Expected exactly one YAML document");
  }
  const document = documents[0];
  for (const error of [...document.errors, ...document.warnings]) {
    issues.push({ code: "invalid_flow_input", path: position(lines, error.pos?.[0]), detail: error.message });
  }
  if (issues.length) return { status: "flow", issues };
  const root = document.contents;
  if (!isMap(root) || root.tag !== "!procedure") return blocked(issues, "$", "The document root must be a !procedure mapping");

  // An explicit mode must be a known value; only an absent key means the flow default.
  if (root.has("mode")) {
    const mode = scalarText(root.get("mode", true));
    if (mode === "graph") return { status: "graph" };
    if (mode !== "flow") return blocked(issues, "mode", `mode must be flow or graph, got ${JSON.stringify(toPlain(root.get("mode", true)) ?? null)}`);
  }

  const reuse = rejectReuse(document, lines);
  if (reuse.length) return { status: "flow", issues: reuse };

  const reader = new SourceReader(issues);
  reader.checkFields(root, rootFields, "");
  const syntax = root.get("syntax", true);
  let syntaxText = "";
  if (syntax === undefined) issues.push({ code: "legacy_syntax", path: "syntax", detail: "The Procedure declares no syntax; add one such as memsphere-20261027-stable and convert again" });
  else if (!isScalar(syntax) || typeof syntax.value !== "string" || !syntaxPattern.test(syntax.value)) {
    issues.push({ code: "invalid_flow_input", path: "syntax", detail: "syntax must look like memsphere-YYYYMMDD-stable" });
  } else syntaxText = syntax.value;

  const defines = toPlain(root.get("defines", true));
  if (defines === undefined || (Array.isArray(defines) && defines.length === 0)) {
    issues.push({ code: "empty_defines", path: "defines", detail: "graph requires a non-empty defines list" });
  }
  const flow = root.get("flow", true);
  let steps: FlowStepSource[] = [];
  if (flow === undefined || (isSeq(flow) && flow.items.length === 0)) {
    issues.push({ code: "empty_flow", path: "flow", detail: "graph requires at least one Action" });
  } else if (!isSeq(flow)) {
    issues.push({ code: "invalid_flow_input", path: "flow", detail: "flow must be a sequence" });
  } else steps = reader.steps(flow.items, "flow");

  // The converter must not pick one of two conflicting identities for the author.
  if (root.has("names") && root.has("name")) issues.push({ code: "invalid_flow_input", path: "name", detail: "Declare either name or names, not both" });
  const identity = root.has("names") ? { names: toPlain(root.get("names", true)) } : { name: toPlain(root.get("name", true)) };
  const procedure: FlowProcedureSource = {
    syntax: syntaxText,
    identity,
    defines,
    ...(root.has("goals") ? { goals: toPlain(root.get("goals", true)) } : {}),
    ...(root.has("asserts") ? { asserts: reader.rules(root.get("asserts", true), "asserts") } : {}),
    steps
  };
  return { status: "flow", procedure, issues };
}

class SourceReader {
  constructor(private readonly issues: FlowSourceIssue[]) {}

  steps(items: unknown[], path: string): FlowStepSource[] {
    return items.flatMap((item, index) => {
      const step = this.step(item, `${path}[${index + 1}]`);
      return step ? [step] : [];
    });
  }

  private step(node: unknown, path: string): FlowStepSource | undefined {
    if (!isMap(node)) return this.invalid(path, "A flow step must be a tagged mapping");
    switch (node.tag) {
      case "!action": return this.action(node, path);
      case "!if": return this.conditional(node, path);
      case "!while": {
        this.checkFields(node, whileFields, path);
        const condition = this.condition(node.get("condition", true), `${path}.condition`);
        const body = this.block(node.get("do", true), `${path}.do`, false);
        return { kind: "while", path, ...(condition ? { condition } : {}), body };
      }
      case "!call": {
        this.checkFields(node, callFields, path);
        const target = scalarText(node.get("target", true)) ?? "";
        this.issues.push({ code: "call_unsupported", path, detail: `graph has no !call; inline or rewrite ${target || "the called Procedure"}` });
        return { kind: "call", path, target };
      }
      default: return this.invalid(path, `Unknown flow step tag: ${node.tag ?? "(none)"}`);
    }
  }

  private conditional(node: YAMLMap, path: string): FlowStepSource | undefined {
    this.checkFields(node, ifFields, path);
    const branches: FlowBranchSource[] = [];
    let current: YAMLMap | undefined = node;
    let currentPath = path;
    while (current) {
      const condition = this.condition(current.get("condition", true), `${currentPath}.condition`);
      const then = this.block(current.get("then", true), `${currentPath}.then`, false);
      branches.push({ ...(condition ? { condition } : {}), then });
      const next: unknown = current.get("elseif", true);
      if (next === undefined) break;
      const nextPath = `${currentPath}.elseif`;
      if (!isMap(next) || next.tag !== "!if") {
        this.invalid(nextPath, "elseif must be an !if mapping");
        break;
      }
      this.checkFields(next, ifFields, nextPath);
      if (next.has("else")) this.invalid(`${nextPath}.else`, "else is only allowed on the root !if of an elseif chain");
      current = next;
      currentPath = nextPath;
    }
    const otherwise = node.has("else") ? this.block(node.get("else", true), `${path}.else`, true) : undefined;
    return { kind: "if", path, branches, ...(otherwise ? { otherwise } : {}) };
  }

  private block(node: unknown, path: string, allowEmpty: boolean): FlowStepSource[] {
    if (!isSeq(node)) {
      this.invalid(path, "Expected a sequence of flow steps");
      return [];
    }
    if (!allowEmpty && node.items.length === 0) this.invalid(path, "Expected at least one flow step");
    return this.steps(node.items, path);
  }

  private condition(node: unknown, path: string): FlowActionSource | undefined {
    if (!isMap(node) || node.tag !== "!action") return this.invalid(path, "condition must be an !action mapping");
    const action = this.action(node, path);
    if (!action) return undefined;
    if (action.artifact.type !== "boolean") this.invalid(`${path}.artifact.type`, "A condition Artifact must be boolean");
    if (action.artifact.store !== undefined || action.artifact.model !== undefined) {
      this.invalid(`${path}.artifact.store`, "A condition Artifact cannot write business data");
    }
    return action;
  }

  private action(node: YAMLMap, path: string): FlowActionSource | undefined {
    this.checkFields(node, actionFields, path);
    const description = scalarText(node.get("action", true));
    if (!description) this.invalid(`${path}.action`, "action must be non-empty text");
    const actor = scalarText(node.get("actor", true));
    if (node.has("actor") && actor !== "agent" && actor !== "human") this.invalid(`${path}.actor`, "actor must be agent or human");
    // Rules and the Artifact are read even when the description is invalid, so every problem of the
    // Action - including its contract mapping - is reported in the same pass.
    const asserts = node.has("asserts") ? this.rules(node.get("asserts", true), `${path}.asserts`) : undefined;
    const suggests = node.has("suggests") ? this.rules(node.get("suggests", true), `${path}.suggests`) : undefined;
    const artifactNode = node.get("artifact", true);
    const artifact = isMap(artifactNode) && artifactNode.tag === "!artifact"
      ? this.artifact(artifactNode, `${path}.artifact`)
      : this.invalid(`${path}.artifact`, "artifact must be an !artifact mapping");
    if (!artifact) return undefined;
    return {
      kind: "action", path, description: description ?? "",
      ...(actor === "agent" || actor === "human" ? { actor } : {}),
      ...(asserts ? { asserts } : {}),
      ...(suggests ? { suggests } : {}),
      artifact
    };
  }

  private artifact(node: YAMLMap, path: string): FlowArtifactSource | undefined {
    this.checkFields(node, artifactFields, path);
    // Every field is checked independently so that one call reports all of an Artifact's problems.
    const name = scalarText(node.get("name", true));
    if (!name) this.invalid(`${path}.name`, "Artifact name must be non-empty text");
    const type = node.has("type") ? scalarText(node.get("type", true)) : "string";
    const typeValid = Boolean(type && builtInTypes.has(type));
    if (!typeValid) this.invalid(`${path}.type`, `Unsupported Artifact type: ${type ?? "(none)"}`);
    const format = this.format(node.get("format", true), `${path}.format`);
    const schema = this.schema(node.get("schema", true), `${path}.schema`);
    const finalNode = node.get("final", true);
    if (finalNode !== undefined && !(isScalar(finalNode) && typeof finalNode.value === "boolean")) this.invalid(`${path}.final`, "final must be a boolean");
    const review = node.has("review") ? toPlain(node.get("review", true)) : undefined;
    if (review !== undefined && !(Array.isArray(review) && review.length > 0 && review.every(item => typeof item === "string" && item.trim()))) {
      this.invalid(`${path}.review`, "review must be a non-empty list of Slot names");
    }
    const store = node.has("store") ? scalarText(node.get("store", true)) : undefined;
    const model = node.has("model") ? scalarText(node.get("model", true)) : undefined;
    if (node.has("store") && !store) this.invalid(`${path}.store`, "store must be a Store ID");
    if (node.has("model") && !model) this.invalid(`${path}.model`, "model must be a model ID");
    if (model !== undefined && store === undefined) this.invalid(`${path}.model`, "model requires store");
    if (store !== undefined && schema !== undefined) this.invalid(`${path}.store`, "A Store-bound Artifact cannot declare a schema");
    if (typeValid && format && type) this.checkCombination(type, format, schema !== undefined, store !== undefined, path);
    // An invalid name is already reported; the contract is still returned so its mapping problems surface too.
    if (!typeValid || !format || !type) return undefined;
    return {
      path, name: name ?? "", type, format,
      ...(schema ? { schema } : {}),
      final: isScalar(finalNode) && finalNode.value === true,
      ...(Array.isArray(review) ? { review: review as string[] } : {}),
      ...(store !== undefined ? { store } : {}),
      ...(model !== undefined ? { model } : {})
    };
  }

  /** The flow type/format combinations; anything else could never run in flow and has no graph mapping. */
  private checkCombination(type: string, format: FlowArtifactSource["format"], hasSchema: boolean, hasStore: boolean, path: string): void {
    const scalar = type === "boolean" || type === "number" || type === "string";
    const valid = (scalar && format.name === "plain")
      || (type === "string" && format.name === "markdown")
      || (!scalar && (format.name === "json" || format.name === "yaml" || format.name === "markdown"))
      || (hasStore && scalar && (format.name === "json" || format.name === "yaml"));
    if (!valid) this.invalid(`${path}.format`, `Artifact type ${type} does not support format ${format.name}`);
    if (scalar && hasSchema) this.invalid(`${path}.schema`, `A ${type} Artifact cannot declare a schema`);
  }

  private format(node: unknown, path: string): FlowArtifactSource["format"] | undefined {
    if (node === undefined) return { name: "plain" };
    const name = isScalar(node) ? scalarText(node) : isMap(node) ? scalarText(node.get("name", true)) : undefined;
    if (!name || !builtInFormats.has(name)) return this.invalid(path, `Unsupported Artifact format: ${name ?? "(none)"}`);
    if (!isMap(node)) return { name };
    for (const item of node.items) {
      const key = isScalar(item.key) ? item.key.value : undefined;
      if (key !== "name" && key !== "layout") this.invalid(`${path}.${String(key)}`, `Unknown format option: ${String(key)}`);
    }
    const layout = node.has("layout") ? scalarText(node.get("layout", true)) : undefined;
    if (node.has("layout") && (name !== "markdown" || (layout !== "outline" && layout !== "table"))) {
      return this.invalid(`${path}.layout`, "layout must be outline or table and is only allowed for markdown");
    }
    return layout ? { name, layout } : { name };
  }

  private schema(node: unknown, path: string): FlowArtifactSchema | undefined {
    if (node === undefined) return undefined;
    if (isScalar(node) && typeof node.value === "string" && node.value.trim()) {
      return { kind: "named", path, reference: `schemas/${node.value}` };
    }
    if (isMap(node) && node.tag === "!ref") {
      const target = this.reference(node, path);
      return target === undefined ? undefined : { kind: "named", path, reference: target };
    }
    if (isMap(node) && node.tag === "!schema") {
      // References nested in an inline Schema follow the same boundary as every other !ref.
      // A tag field is never an identity inside a Schema: a mapping that spells one out would be read as a node of
      // that kind by the graph YAML reader, so only real YAML tags may declare references or nested Schemas.
      visit(node, { Map: (_key, value, ancestors) => {
        const at = `${path}${nodePath(node, ancestors, value)}`;
        if (value.has("tag")) this.invalid(`${at}.tag`, "Write Schema node kinds as YAML tags (!schema, !ref, !repeat), not as a tag field");
        if (value.tag === "!ref") this.reference(value, at);
      } });
      return { kind: "inline", path, node, hasReferences: containsReference(node) };
    }
    return this.invalid(path, "schema must be a Schema name, !ref or inline !schema");
  }

  /** A rule list read from the YAML nodes themselves: only a real !ref tag is a reference, never a look-alike mapping. */
  rules(node: unknown, path: string): FlowRulePart[] {
    if (!isSeq(node) || node.items.length === 0) {
      this.invalid(path, "Expected a non-empty list of rules");
      return [];
    }
    return node.items.flatMap((item, index): FlowRulePart[] => {
      const at = `${path}[${index + 1}]`;
      if (isScalar(item) && typeof item.value === "string" && item.value.trim()) return [item.value];
      if (isMap(item) && item.tag === "!ref") {
        const target = this.reference(item, at);
        return target === undefined ? [] : [{ tag: "!ref", target }];
      }
      this.invalid(at, "A rule must be text or !ref");
      return [];
    });
  }

  /** The single !ref boundary for rules, Artifact schemas and references inside inline Schemas: exactly a target. */
  private reference(node: YAMLMap, path: string): string | undefined {
    this.checkFields(node, refFields, path);
    const target = scalarText(node.get("target", true));
    if (!target) return this.invalid(`${path}.target`, "!ref requires a target");
    return target;
  }

  checkFields(node: YAMLMap, allowed: Set<string>, path: string): void {
    // A spelled-out tag field may only repeat the node's real YAML tag; a different one is a conflicting identity.
    if (node.tag && allowed.has("tag") && node.has("tag")) {
      const spelled = node.get("tag", true);
      if (!isScalar(spelled) || spelled.value !== node.tag) {
        this.invalid(path ? `${path}.tag` : "tag", `tag ${JSON.stringify(toPlain(spelled))} conflicts with the node's ${node.tag} tag`);
      }
    }
    for (const item of node.items) {
      const key = isScalar(item.key) ? item.key.value : undefined;
      if (typeof key !== "string" || !allowed.has(key)) {
        this.invalid(path ? `${path}.${String(key)}` : String(key), `Unknown field: ${String(key)}`);
      }
    }
  }

  private invalid(path: string, detail: string): undefined {
    this.issues.push({ code: "invalid_flow_input", path, detail });
    return undefined;
  }
}

/** Aliases and merge keys make one value appear at several source paths; plain anchors are harmless. */
function rejectReuse(document: Document.Parsed, lines: LineCounter): FlowSourceIssue[] {
  const issues: FlowSourceIssue[] = [];
  visit(document, {
    Alias(_key, node) {
      issues.push({ code: "invalid_flow_input", path: position(lines, node.range?.[0]), detail: "YAML aliases are not supported" });
    },
    Pair(_key, pair) {
      if (isScalar(pair.key) && pair.key.value === "<<") {
        issues.push({ code: "invalid_flow_input", path: position(lines, pair.key.range?.[0]), detail: "YAML merge keys are not supported" });
      }
    }
  });
  return issues;
}

/** Source path of a node nested in an inline Schema, in the same dotted/1-based form as the rest of the reader. */
function nodePath(root: YAMLMap, ancestors: readonly unknown[], target: unknown): string {
  const chain = [...ancestors.filter(node => isMap(node) || isSeq(node)), target];
  let path = "";
  for (let index = chain.indexOf(root); index >= 0 && index < chain.length - 1; index++) {
    const parent = chain[index]; const child = chain[index + 1];
    if (isSeq(parent)) path += `[${parent.items.indexOf(child as never) + 1}]`;
    else if (isMap(parent)) {
      const pair = parent.items.find(item => item.value === child);
      if (pair && isScalar(pair.key)) path += `.${String(pair.key.value)}`;
    }
  }
  return path;
}

function containsReference(node: YAMLMap): boolean {
  let found = false;
  visit(node, { Map(_key, value) { if (value.tag === "!ref") { found = true; return visit.BREAK; } return undefined; } });
  return found;
}

function blocked(issues: FlowSourceIssue[], path: string, detail: string): FlowSourceReadResult {
  issues.push({ code: "invalid_flow_input", path, detail });
  return { status: "flow", issues };
}

function scalarText(node: unknown): string | undefined {
  return isScalar(node) && typeof node.value === "string" && node.value.trim() ? node.value : undefined;
}

/** Plain JS value with tagged mappings kept as `{ tag, ...fields }`; anchors are ignored. */
export function toPlain(node: unknown): unknown {
  if (node === undefined || node === null) return undefined;
  if (isMap(node)) {
    const value: Record<string, unknown> = {};
    if (node.tag?.startsWith("!")) value.tag = node.tag;
    for (const item of node.items) {
      if (!isPair(item) || !isScalar(item.key)) continue;
      value[String(item.key.value)] = toPlain(item.value);
    }
    return value;
  }
  if (isSeq(node)) return node.items.map(toPlain);
  if (isScalar(node)) return node.value;
  if (isAlias(node)) return undefined;
  return undefined;
}

function position(lines: LineCounter, offset: number | undefined): string {
  if (offset === undefined) return "$";
  const { line, col } = lines.linePos(offset);
  return `line ${line}, column ${col}`;
}
