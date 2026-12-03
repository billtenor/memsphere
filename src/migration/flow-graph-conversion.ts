import { Document, isMap, isScalar, isSeq, Scalar, YAMLMap, visit } from "yaml";
import { builtInArtifactTypes, type GraphAction, type GraphArtifactSpec, type GraphDependency, type GraphProcedureNode, type RulePart, type SchemaField, type SchemaNode } from "../memory/ast.js";
import { inferSchemaType } from "../memory/schema.js";
import { MEMSPHERE_SCHEMA_MODEL, parseSchemaModel } from "../memory/schema-model.js";
import { graphMemorySyntax, graphStoreMemorySyntax } from "../memory/syntax.js";
import { schemaRuntime } from "../context_control/schema-contract.js";
import { createBuiltInArtifactValidatorRegistry } from "../artifact-validation.js";
import {
  flowSourceYamlTags,
  type FlowActionSource,
  type FlowArtifactSource,
  type FlowProcedureSource,
  type FlowRulePart,
  type FlowSourceIssue,
  type FlowStepSource
} from "./flow-procedure-source.js";

/**
 * Converts the converter-owned flow input model into a graph Procedure.
 *
 * Mapping principle (Human-confirmed): express everything in graph's native syntax and block what graph
 * cannot express, instead of choosing another representation to keep legacy flow behaviour.
 */

const DRAFT_07 = "json-schema/draft-07.json";

export type ConversionIssueCode = FlowSourceIssue["code"] | "contract_unmappable" | "conversion_defect";
export type ConversionIssue = { code: ConversionIssueCode; path: string; detail?: string };

export type ConversionNoticeCode =
  | "structural_conversion_only"
  | "upstream_reference"
  | "condition_boolean_strict"
  | "json_number_strict"
  | "json_boolean_strict"
  | "final_removed"
  | "flow_command_reference"
  | "store_binding_unchecked"
  | "schema_reference_unchecked"
  | "review_scope_changed";

/**
 * One record per code. `message` explains what changed and what to do; `paths` lists every affected location as
 * "<output id> <- <source path>[: detail]".
 */
export type ConversionNotice = { code: ConversionNoticeCode; message: string; paths: string[] };

/** The single source of each notice's meaning and handling, shared by the receipt and the documentation. */
export const conversionNoticeMessages: Record<ConversionNoticeCode, string> = {
  structural_conversion_only: "ready only means the structure converted; review the notices below before using the graph Procedure.",
  upstream_reference: "Each Action now sees only its direct dependencies; where its text relies on earlier material, read it through the graph causal chain, attach it with run report --run <run> --step <step> --depends-on artifact:<id>, or add a dependency.",
  condition_boolean_strict: "Condition Artifacts now accept only the JSON literals true or false; text such as 是 or yes is rejected.",
  json_number_strict: "Number Artifacts are now JSON numbers: 42 or -3.5 work, while +42, 0x1F, 042 and -0 are rejected.",
  json_boolean_strict: "Boolean Artifacts outside conditions now accept only the JSON literals true or false; text such as 是 or yes is rejected.",
  final_removed: "graph has no final; before finishing the Run check run outputs list and add the Artifact with run outputs update --add <artifact> when it is a deliverable.",
  flow_command_reference: "The text mentions flow-only commands or tags; rewrite it for graph Steps: run step enter --run <run> --step <step> starts a Step and run report --run <run> --step <step> submits its Artifact.",
  store_binding_unchecked: "The Store binding became upsert without checking the Project registration or model identity (graph checks only the root type); confirm the Store, and where a stable record ID matters report with run report --run <run> --step <step> --write-options '{\"data_id\":\"<record-id>\"}', because the default is now <runId>--<stepId>.",
  schema_reference_unchecked: "Referenced Schemas are not read during conversion; run start resolves them and checks the full contract, so start a Run to verify. A named Schema (schema: <name> or !ref) is not read here, and the declared type is not carried into the graph file: run start freezes the referenced Schema's own contract with the content type from the declared format, so compare the declared type and markdown layout listed here with the referenced Schema's root type and format.layout yourself; a successful run start does not show that the original layout was kept. If the referenced Schema lacks the layout, add it there, or create a separate Schema when other Procedures share it. For an inline Schema whose fields, item, items or Repeat body reference another Schema, the root type and format and the type of every locally written Schema node were checked; what the referenced Schemas contribute, required fields and layouts are checked by run start. Statement references in Schema rules were compiled locally as text; their targets are resolved by run start.",
  review_scope_changed: "Review policy scopes change to <procedure>#actions[<Action ID>]; regenerate the review config from the preflight shown by the first run start and pass it with run start --review-config <path>. Slot names are unchanged."
};

/** Where each generated Action came from, so graph validation failures can be attributed. */
export type ActionOrigin = { id: string; sourcePath: string; inlineSchemaPath?: string };

export type GraphProcedureDraft = GraphProcedureNode & { syntax: string };

export type FlowGraphConversion = {
  procedure?: GraphProcedureDraft;
  syntax: string;
  issues: ConversionIssue[];
  notices: ConversionNotice[];
  origins: ActionOrigin[];
};

const contentTypes: Record<string, string> = {
  plain: "text/plain",
  markdown: "text/markdown",
  json: "application/json",
  yaml: "application/yaml"
};

const upstreamKeywords = ["上一步", "前一步", "上一个", "之前", "已批准", "已确认", "已接纳", "根据", "按照", "依据", "previous", "approved", "earlier"];
const flowCommandPatterns = [/run report/, /run enter-schema/, /run repeat/, /run skip/, /!if\b/, /!while\b/, /!call\b/];

type Edge = { from: string; when?: string };

export function convertFlowProcedure(source: FlowProcedureSource): FlowGraphConversion {
  const converter = new Converter(source);
  return converter.run();
}

class Converter {
  private readonly actions: GraphAction[] = [];
  private readonly origins: ActionOrigin[] = [];
  private readonly issues: ConversionIssue[] = [];
  private readonly notices = new Map<ConversionNoticeCode, string[]>();
  private usesStore = false;
  private readonly procedureName: string;

  constructor(private readonly source: FlowProcedureSource) {
    const identity = source.identity as { names?: unknown; name?: unknown };
    const first = Array.isArray(identity.names) ? identity.names[0] : identity.name;
    this.procedureName = typeof first === "string" ? first : "<procedure>";
  }

  run(): FlowGraphConversion {
    this.compile(this.source.steps, "step", [{ from: "START" }]);
    const syntax = this.usesStore ? graphStoreMemorySyntax : graphMemorySyntax;
    const notices = this.collectNotices();
    if (this.issues.length) return { syntax, issues: this.issues, notices, origins: this.origins };
    const procedure: GraphProcedureDraft = {
      tag: "!procedure",
      syntax,
      mode: "graph",
      ...(this.source.identity as { names: string[] }),
      defines: this.source.defines as string[],
      ...(this.source.goals !== undefined ? { goals: this.source.goals as string[] } : { goals: [] }),
      ...(this.source.asserts ? { asserts: this.source.asserts.map(rulePart) } : {}),
      actions: this.actions
    } as GraphProcedureDraft;
    return { procedure, syntax, issues: [], notices, origins: this.origins };
  }

  private compile(steps: FlowStepSource[], prefix: string, incoming: Edge[]): Edge[] {
    let edges = incoming;
    steps.forEach((step, index) => { edges = this.node(step, `${prefix}_${index + 1}`, edges); });
    return edges;
  }

  private node(step: FlowStepSource, id: string, incoming: Edge[]): Edge[] {
    switch (step.kind) {
      case "action":
        this.action(step, id, incoming, false);
        return [{ from: id }];
      case "call":
        return incoming;
      case "if": {
        const exits: Edge[] = [];
        let entry = incoming;
        let lastCondition = id;
        step.branches.forEach((branch, index) => {
          const conditionId = index === 0 ? id : `${id}_elseif_${index}`;
          // An invalid condition is already reported; its branch is still compiled so its own problems surface.
          if (branch.condition) this.action(branch.condition, conditionId, entry, true);
          const thenPrefix = index === 0 ? `${id}_then` : `${id}_elseif_${index}_then`;
          exits.push(...this.compile(branch.then, thenPrefix, [{ from: conditionId, when: whenTrue(conditionId) }]));
          entry = [{ from: conditionId, when: whenFalse(conditionId) }];
          lastCondition = conditionId;
        });
        const falseEdge = [{ from: lastCondition, when: whenFalse(lastCondition) }];
        exits.push(...(step.otherwise?.length ? this.compile(step.otherwise, `${id}_else`, falseEdge) : falseEdge));
        return exits;
      }
      case "while": {
        const condition = step.condition ? this.action(step.condition, id, incoming, true) : undefined;
        const bodyExits = this.compile(step.body, `${id}_do`, [{ from: id, when: whenTrue(id) }]);
        if (condition) condition.dependencies.push(...bodyExits.map(dependency));
        if (step.condition) this.notice("upstream_reference", `${id} <- ${step.condition.path}: loop back-edges from ${bodyExits.map(edge => edge.from).join(", ")}`);
        return [{ from: id, when: whenFalse(id) }];
      }
    }
  }

  private action(source: FlowActionSource, id: string, incoming: Edge[], condition: boolean): GraphAction | undefined {
    this.origins.push({ id, sourcePath: source.path, ...(source.artifact.schema?.kind === "inline" ? { inlineSchemaPath: source.artifact.schema.path } : {}) });
    const artifact = this.artifact(source.artifact, id, condition);
    this.describe(source, id, incoming);
    if (!artifact) return undefined;
    const action = {
      tag: "!action",
      id,
      description: source.description,
      ...(source.actor ? { actor: source.actor } : {}),
      dependencies: incoming.map(dependency),
      ...(source.asserts ? { asserts: source.asserts.map(rulePart) } : {}),
      ...(source.suggests ? { suggests: source.suggests.map(rulePart) } : {}),
      artifact
    } as GraphAction;
    this.actions.push(action);
    return action;
  }

  private describe(source: FlowActionSource, id: string, incoming: Edge[]): void {
    const texts = [source.description, ...ruleTexts(source.asserts), ...ruleTexts(source.suggests)];
    const hits = upstreamKeywords.filter(keyword => texts.some(text => text.includes(keyword)));
    const from = incoming.map(edge => edge.when ? `${edge.from} (${edge.when})` : edge.from).join(", ");
    const start = incoming.some(edge => edge.from === "START") ? "; START provides no upstream Artifact" : "";
    this.notice("upstream_reference", `${id} <- ${source.path}: depends on ${from}${start}${hits.length ? `; mentions ${hits.join(", ")}` : ""}`);
    const commands = flowCommandPatterns.filter(pattern => texts.some(text => pattern.test(text))).map(pattern => pattern.source.replace(/\\b/g, ""));
    if (commands.length) this.notice("flow_command_reference", `${id} <- ${source.path}: ${commands.join(", ")}`);
    if (source.artifact.final) this.notice("final_removed", `${id} <- ${source.artifact.path}.final: check with run outputs list; add with run outputs update --add <artifact>`);
    if (source.artifact.review) {
      const flowStepId = source.path.endsWith(".condition") ? source.path.slice(0, -".condition".length) : source.path;
      this.notice("review_scope_changed", `${id} <- ${source.path}: ${this.procedureName}#${flowStepId} -> ${this.procedureName}#actions[${id}]`);
    }
  }

  private artifact(source: FlowArtifactSource, id: string, condition: boolean): GraphArtifactSpec | undefined {
    const contract = this.contract(source, id, condition);
    if (!contract) return undefined;
    return {
      name: source.name,
      model: contract.model,
      payload: { contentType: contract.contentType },
      ...(source.store ? { store: { store_id: source.store, operation: "upsert" as const } } : {}),
      ...(source.review ? { review: [...source.review] } : {})
    } as GraphArtifactSpec;
  }

  private contract(source: FlowArtifactSource, id: string, condition: boolean): { model: GraphArtifactSpec["model"]; contentType: string } | undefined {
    const { type, format } = source;
    const at = `${id} <- ${source.path}`;
    if (condition) {
      if (type !== "boolean" || format.name !== "plain") return this.invalid(source.path, "A condition Artifact must be boolean plain text");
      if (source.schema) return this.unmappable(source.schema.path, "A graph condition is a JSON boolean and cannot keep a Schema; remove the schema from the condition Artifact and convert again");
      this.notice("condition_boolean_strict", at);
      return draft07("boolean", "application/json");
    }
    if (source.store) {
      this.usesStore = true;
      this.notice("store_binding_unchecked", `${at}: store ${source.store}${source.model ? `, removed model assertion ${source.model}` : ""}; default record ID becomes <runId>--<stepId>`);
      if (type === "array") return this.unmappable(source.path, "A Store-bound array without element type cannot be expressed in graph draft-07. Remove store and add a schema with item in the flow file, convert, then in the graph file add store: {store_id, operation: upsert} back to this Artifact and set syntax: memsphere-20261118-stable");
      if (format.name === "plain") {
        if (type === "string") return draft07("string", "text/plain");
        if (type === "number" || type === "boolean") {
          this.notice(type === "number" ? "json_number_strict" : "json_boolean_strict", at);
          return draft07(type, "application/json");
        }
      }
      if ((format.name === "json" || format.name === "yaml") && type !== "array") return draft07(type, contentTypes[format.name]);
      return this.invalid(`${source.path}.format`, `Unsupported Store-bound Artifact: ${type}/${format.name}`);
    }
    if (source.schema) return this.schemaContract(source, at);
    if (type === "array") return this.unmappable(source.path, "An array without element type cannot be expressed in graph draft-07; add a schema with item and convert again");
    if (format.name === "markdown" && format.layout) return this.unmappable(source.path, `A markdown ${format.layout} layout without a schema cannot be expressed in graph draft-07; add a schema to this Artifact in the flow file and convert again`);
    if (type === "string" && (format.name === "plain" || format.name === "markdown")) return draft07("string", contentTypes[format.name]);
    if (type === "boolean" && format.name === "plain") {
      this.notice("json_boolean_strict", at);
      return draft07("boolean", "application/json");
    }
    if (type === "number" && format.name === "plain") {
      this.notice("json_number_strict", at);
      return draft07("number", "application/json");
    }
    if (type === "object" && (format.name === "json" || format.name === "yaml")) return draft07("object", contentTypes[format.name]);
    return this.invalid(`${source.path}.format`, `Unsupported Artifact contract without schema: ${type}/${format.name}${format.layout ? `/${format.layout}` : ""}`);
  }

  private schemaContract(source: FlowArtifactSource, at: string): { model: GraphArtifactSpec["model"]; contentType: string } | undefined {
    const schema = source.schema!;
    const contentType = contentTypes[source.format.name];
    if (schema.kind === "named") {
      this.notice("schema_reference_unchecked", `${at}: ${schema.reference} (declared ${source.type}/${source.format.name}${source.format.layout ? `/${source.format.layout}` : ""})`);
      return { model: { definedBy: MEMSPHERE_SCHEMA_MODEL, ref: schema.reference }, contentType };
    }
    // A Schema definition carries its own syntax, independent of the Procedure syntax.
    // graph keeps a markdown layout on the Schema root, so the Artifact's layout moves there.
    const layout = source.format.layout;
    const rootLayout = schemaRootLayout(schema.node);
    if (layout && rootLayout && rootLayout !== layout) return this.unmappable(schema.path, `Schema root layout ${rootLayout} conflicts with the Artifact layout ${layout}`);
    const definition = inlineSchemaDefinition(schema.node, graphMemorySyntax, layout);
    let parsed: SchemaNode;
    try {
      parsed = parseSchemaModel(definition).node;
    } catch (error) {
      return this.unmappable(schema.path, `Schema definition rejected while parsing: ${message(error)}`);
    }
    // Rule references (asserts/suggests) only add guidance text, so the local check reads them as their target text
    // and still compiles the whole Schema. Structural references (fields, item, items, Repeat bodies) define shape
    // that only the referenced Schema knows, so the whole contract cannot be compiled here; what is written locally
    // is still checked: the root type and format and the type of every local Schema node.
    const local = ruleReferencesAsText(schema.node);
    if (containsStructuralReference(local)) {
      const rootType = inferSchemaType(parsed);
      if (rootType !== source.type) return this.unmappable(schema.path, `Schema root type ${rootType} differs from declared ${source.type}`);
      const rootFormatName = parsed.format?.name;
      if (rootFormatName !== undefined && rootFormatName !== source.format.name) return this.unmappable(schema.path, `Schema root format ${rootFormatName} conflicts with ${contentType}`);
      const unsupported = unsupportedLocalTypes(parsed, schema.path);
      if (unsupported.length) {
        for (const [path, type] of unsupported) this.unmappable(path, `Schema type ${type} has no validator in graph; use one of ${builtInArtifactTypes.join(", ")}`);
        return undefined;
      }
      this.notice("schema_reference_unchecked", `${at}: inline Schema with Schema references; the root and local Schema node types were checked`);
    } else {
      try {
        const compiled = schemaRuntime(inlineSchemaDefinition(local, graphMemorySyntax, layout)).contract(contentType);
        createBuiltInArtifactValidatorRegistry().resolvePlan(compiled);
        if (compiled.type !== source.type) return this.unmappable(schema.path, `Schema root type ${compiled.type} differs from declared ${source.type}`);
      } catch (error) {
        return this.unmappable(schema.path, `Schema contract rejected while compiling: ${message(error)}`);
      }
      if (local !== schema.node) this.notice("schema_reference_unchecked", `${at}: Statement references in the inline Schema rules`);
    }
    return { model: { definedBy: MEMSPHERE_SCHEMA_MODEL, definition }, contentType };
  }

  private notice(code: ConversionNoticeCode, path: string): void {
    const paths = this.notices.get(code) ?? [];
    paths.push(path);
    this.notices.set(code, paths);
  }

  private collectNotices(): ConversionNotice[] {
    const ordered: ConversionNoticeCode[] = [
      "structural_conversion_only", "upstream_reference", "condition_boolean_strict", "json_number_strict", "json_boolean_strict",
      "final_removed", "flow_command_reference", "store_binding_unchecked", "schema_reference_unchecked", "review_scope_changed"
    ];
    if (!this.issues.length) this.notices.set("structural_conversion_only", ["$"]);
    return ordered.filter(code => this.notices.has(code)).map(code => ({ code, message: conversionNoticeMessages[code], paths: this.notices.get(code)! }));
  }

  private invalid(path: string, detail: string): undefined {
    this.issues.push({ code: "invalid_flow_input", path, detail });
    return undefined;
  }

  private unmappable(path: string, detail: string): undefined {
    this.issues.push({ code: "contract_unmappable", path, detail });
    return undefined;
  }
}

function draft07(type: string, contentType: string): { model: GraphArtifactSpec["model"]; contentType: string } {
  return { model: { definedBy: DRAFT_07, definition: JSON.stringify({ type }) }, contentType };
}

function dependency(edge: Edge): GraphDependency {
  return { tag: "!dependency", from: edge.from, ...(edge.when ? { when: edge.when } : {}) };
}

function whenTrue(id: string): string { return `artifacts.${id} = true`; }
function whenFalse(id: string): string { return `artifacts.${id} = false`; }

function rulePart(part: FlowRulePart): RulePart {
  return typeof part === "string" ? part : { tag: "!ref", target: part.target };
}

function ruleTexts(rules: FlowRulePart[] | undefined): string[] {
  return (rules ?? []).filter((rule): rule is string => typeof rule === "string");
}

/** Every locally written Schema node whose (inferred) type has no graph validator, with its source path. */
function unsupportedLocalTypes(node: SchemaNode, path: string): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  const visitNode = (current: SchemaNode, at: string): void => {
    const type = inferSchemaType(current);
    if (!(builtInArtifactTypes as readonly string[]).includes(type)) found.push([`${at}.type`, type]);
    (current.fields ?? []).forEach((field, index) => visitField(field, `${at}.fields[${index + 1}]`));
    if (current.item?.tag === "!schema") visitNode(current.item, `${at}.item`);
    (current.items ?? []).forEach((item, index) => { if (item.tag === "!schema") visitNode(item, `${at}.items[${index + 1}]`); });
  };
  const visitField = (field: SchemaField, at: string): void => {
    if (typeof field !== "object") return;
    if (field.tag === "!schema") visitNode(field, at);
    else if (field.tag === "!repeat") field.body.forEach((member, index) => visitField(member, `${at}.body[${index + 1}]`));
  };
  visitNode(node, path);
  return found;
}

/** Re-serialises the authored inline `!schema` with an explicit syntax, dropping harmless anchors. */
const ruleKeys = new Set(["asserts", "suggests"]);

/** A copy in which every !ref listed under asserts/suggests becomes its target text; the input is returned when there is none. */
function ruleReferencesAsText(node: YAMLMap): YAMLMap {
  let found = false;
  const copy = node.clone() as YAMLMap;
  visit(copy, {
    Pair(_key, pair) {
      if (!isScalar(pair.key) || !ruleKeys.has(String(pair.key.value)) || !isSeq(pair.value)) return;
      pair.value.items = pair.value.items.map(item => {
        if (!isMap(item) || item.tag !== "!ref") return item;
        found = true;
        return new Scalar(String(item.get("target")));
      });
    }
  });
  return found ? copy : node;
}

function containsStructuralReference(node: YAMLMap): boolean {
  let found = false;
  visit(node, { Map(_key, value) { if (value.tag === "!ref") { found = true; return visit.BREAK; } return undefined; } });
  return found;
}

function schemaRootLayout(node: YAMLMap): string | undefined {
  const format = node.get("format");
  return format instanceof YAMLMap && format.has("layout") ? String(format.get("layout")) : undefined;
}

export function inlineSchemaDefinition(node: YAMLMap, syntax: string, layout?: string): string {
  const document = new Document(undefined, { customTags: flowSourceYamlTags });
  const copy = node.clone() as YAMLMap;
  visit(copy, { Node(_key, value) { if ("anchor" in value) (value as { anchor?: string }).anchor = undefined; } });
  copy.items = copy.items.filter(item => String((item.key as { value?: unknown })?.value ?? item.key) !== "syntax");
  // The root format keeps any other options it declares; only the layout is added.
  if (layout) {
    const format = copy.get("format");
    if (format instanceof YAMLMap) format.set("layout", layout);
    // A different root format name is left in place for the contract compile to reject.
    else if (format === undefined || format === "markdown") {
      copy.items = copy.items.filter(item => String((item.key as { value?: unknown })?.value ?? item.key) !== "format");
      copy.items.unshift(document.createPair("format", { name: "markdown", layout }));
    }
  }
  copy.items.unshift(document.createPair("syntax", syntax));
  copy.tag = "!schema";
  document.contents = copy;
  return document.toString({ lineWidth: 0 });
}

function message(error: unknown): string {
  return error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
}
