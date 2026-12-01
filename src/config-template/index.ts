/**
 * ConfigTemplate: a minimal, pure JSON template renderer shared by configuration features
 * such as StoreSet. It performs no IO and knows nothing about Stores or activation.
 *
 * Syntax: `{{name}}` inside JSON string values only (never in object keys).
 * - A string that is exactly one placeholder is replaced by the variable's own JSON type.
 * - A placeholder embedded in other text requires a string or number variable.
 * - `\{{` is a literal `{{`. Names match `[A-Za-z_][A-Za-z0-9_]*`.
 * No expressions, filters, conditionals or loops.
 */

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type Vars = Record<string, JsonValue>;
export type JsonPath = string;

export type TemplateErrorCode = "SYNTAX" | "UNDEFINED" | "TYPE" | "KEY_PLACEHOLDER" | "RESERVED_VAR" | "INVALID_JSON";

export class TemplateError extends Error {
  readonly code: TemplateErrorCode;
  readonly path: JsonPath;
  readonly variable?: string;
  constructor(code: TemplateErrorCode, path: JsonPath, message: string, variable?: string) {
    super(`${message} at ${path || "$"}`);
    this.name = "TemplateError";
    this.code = code;
    this.path = path || "$";
    if (variable !== undefined) this.variable = variable;
  }
}

/** A scope either overrides earlier values or only fills names that are still unassigned. */
export type Scope = { vars: Vars; mode: "override" | "fill" };

type Segment = { kind: "text"; text: string } | { kind: "var"; name: string };
type Node =
  | { kind: "literal"; value: null | boolean | number }
  | { kind: "string"; segments: Segment[] }
  | { kind: "array"; items: Node[] }
  | { kind: "object"; entries: Array<[string, Node]> };

export interface Template {
  readonly root: Node;
}

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function childPath(path: JsonPath, key: string | number): JsonPath {
  if (typeof key === "number") return `${path || "$"}[${key}]`;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `${path || "$"}.${key}` : `${path || "$"}[${JSON.stringify(key)}]`;
}

function parseString(text: string, path: JsonPath): Segment[] {
  const segments: Segment[] = [];
  let buffer = "";
  for (let i = 0; i < text.length;) {
    if (text.startsWith("\\{{", i)) { buffer += "{{"; i += 3; continue; }
    if (text.startsWith("{{", i)) {
      const end = text.indexOf("}}", i + 2);
      if (end < 0) throw new TemplateError("SYNTAX", path, "Unclosed placeholder");
      const name = text.slice(i + 2, end);
      if (!NAME.test(name)) throw new TemplateError("SYNTAX", path, `Invalid placeholder name ${JSON.stringify(name)}`);
      if (buffer) { segments.push({ kind: "text", text: buffer }); buffer = ""; }
      segments.push({ kind: "var", name });
      i = end + 2;
      continue;
    }
    buffer += text[i];
    i += 1;
  }
  if (buffer || segments.length === 0) segments.push({ kind: "text", text: buffer });
  return segments;
}

function parseNode(value: unknown, path: JsonPath): Node {
  if (value === null || typeof value === "boolean") return { kind: "literal", value };
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TemplateError("INVALID_JSON", path, "Non-finite number");
    return { kind: "literal", value };
  }
  if (typeof value === "string") return { kind: "string", segments: parseString(value, path) };
  if (Array.isArray(value)) return { kind: "array", items: value.map((item, index) => parseNode(item, childPath(path, index))) };
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const entries: Array<[string, Node]> = [];
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key.includes("{{")) throw new TemplateError("KEY_PLACEHOLDER", childPath(path, key), "Placeholders are not allowed in object keys");
      entries.push([key, parseNode(item, childPath(path, key))]);
    }
    return { kind: "object", entries };
  }
  throw new TemplateError("INVALID_JSON", path, "Template must be plain JSON");
}

export function parseTemplate(value: unknown): Template {
  return { root: parseNode(value, "") };
}

export function references(template: Template): Array<{ name: string; path: JsonPath }> {
  const found: Array<{ name: string; path: JsonPath }> = [];
  const walk = (node: Node, path: JsonPath) => {
    if (node.kind === "string") for (const segment of node.segments) { if (segment.kind === "var") found.push({ name: segment.name, path: path || "$" }); }
    else if (node.kind === "array") node.items.forEach((item, index) => walk(item, childPath(path, index)));
    else if (node.kind === "object") for (const [key, item] of node.entries) walk(item, childPath(path, key));
  };
  walk(template.root, "");
  return found;
}

/**
 * Merge scopes in order. A name counts as assigned when its key exists, so `false`, `0`,
 * `null` and `""` are assigned values. `filled` lists names supplied by fill scopes.
 */
export function resolveVars(scopes: readonly Scope[]): { vars: Vars; filled: string[] } {
  const vars: Vars = {};
  const filled: string[] = [];
  for (const scope of scopes) {
    for (const [name, value] of Object.entries(scope.vars)) {
      if (!NAME.test(name)) throw new TemplateError("SYNTAX", "$", `Invalid variable name ${JSON.stringify(name)}`, name);
      const assigned = Object.hasOwn(vars, name);
      if (scope.mode === "override" || !assigned) {
        vars[name] = cloneJson(value, "$");
        if (scope.mode === "fill" && !assigned) filled.push(name);
      }
    }
  }
  return { vars, filled };
}

export function missing(template: Template, vars: Vars): string[] {
  return [...new Set(references(template).map(ref => ref.name).filter(name => !Object.hasOwn(vars, name)))];
}

function cloneJson(value: unknown, path: JsonPath): JsonValue {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TemplateError("INVALID_JSON", path, "Non-finite number");
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => cloneJson(item, childPath(path, index)));
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const out: { [key: string]: JsonValue } = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = cloneJson(item, childPath(path, key));
    return out;
  }
  throw new TemplateError("INVALID_JSON", path, "Variable values must be plain JSON");
}

function renderNode(node: Node, vars: Vars, path: JsonPath): JsonValue {
  switch (node.kind) {
    case "literal": return node.value;
    case "array": return node.items.map((item, index) => renderNode(item, vars, childPath(path, index)));
    case "object": {
      const out: { [key: string]: JsonValue } = {};
      for (const [key, item] of node.entries) out[key] = renderNode(item, vars, childPath(path, key));
      return out;
    }
    case "string": {
      const lookup = (name: string) => {
        if (!Object.hasOwn(vars, name)) throw new TemplateError("UNDEFINED", path, `Undefined variable ${name}`, name);
        return vars[name];
      };
      if (node.segments.length === 1 && node.segments[0].kind === "var") return cloneJson(lookup(node.segments[0].name), path);
      let text = "";
      for (const segment of node.segments) {
        if (segment.kind === "text") { text += segment.text; continue; }
        const value = lookup(segment.name);
        if (typeof value !== "string" && typeof value !== "number")
          throw new TemplateError("TYPE", path, `Variable ${segment.name} must be a string or number when embedded in text`, segment.name);
        text += String(value);
      }
      return text;
    }
  }
}

export function render(template: Template, vars: Vars): JsonValue {
  return renderNode(template.root, vars, "");
}

export type EntryResult = { value?: JsonValue; missing: string[]; error?: TemplateError };

/**
 * Render one template per entry. Each entry gets shared scopes, then its own scopes, then
 * builtins (highest priority). User variables may not reuse builtin names.
 */
export function renderEntries(
  template: Template,
  shared: readonly Scope[],
  entries: Readonly<Record<string, readonly Scope[]>>,
  builtins: (key: string) => Vars = () => ({})
): Record<string, EntryResult> {
  const results: Record<string, EntryResult> = {};
  for (const [key, scopes] of Object.entries(entries)) {
    try {
      const injected = builtins(key);
      for (const scope of [...shared, ...scopes]) {
        for (const name of Object.keys(scope.vars)) {
          if (Object.hasOwn(injected, name)) throw new TemplateError("RESERVED_VAR", "$", `Variable ${name} is reserved`, name);
        }
      }
      const { vars } = resolveVars([...shared, ...scopes, { vars: injected, mode: "override" }]);
      const absent = missing(template, vars);
      results[key] = absent.length ? { missing: absent } : { value: render(template, vars), missing: [] };
    } catch (error) {
      if (!(error instanceof TemplateError)) throw error;
      results[key] = { missing: [], error };
    }
  }
  return results;
}
