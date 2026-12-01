import { isDeepStrictEqual } from "node:util";
import type { ZodIssue } from "zod";
import type { MemoryEntity } from "../memory/ast.js";
import { memorySyntaxRegistry } from "../memory/schema.js";
import { serializeMemoryYaml } from "../memory/serializer.js";
import { parseMemoryYaml } from "../memory/yaml.js";
import { readFlowProcedureSource } from "./flow-procedure-source.js";
import {
  convertFlowProcedure,
  type ActionOrigin,
  type ConversionIssue,
  type ConversionNotice,
  type GraphProcedureDraft
} from "./flow-graph-conversion.js";

/**
 * Single-file use case behind `memsphere migrate procedure-flow-graph`: flow YAML text in, graph YAML text out.
 * It performs no IO; where the YAML comes from and where it goes is the caller's responsibility.
 */

export type ProcedureFlowGraphNotice =
  | ConversionNotice
  | { code: "already_graph" | "graph_validation_skipped" | "temporary_file_left"; message: string; paths: string[] };

export type ProcedureFlowGraphResult =
  | { status: "ready"; syntax: string; outputText: string; issues: []; notices: ProcedureFlowGraphNotice[] }
  | { status: "blocked"; issues: ConversionIssue[]; notices: ProcedureFlowGraphNotice[] }
  | { status: "skipped"; issues: []; notices: ProcedureFlowGraphNotice[] };

export function convertFlowProcedureToGraph(sourceText: string): ProcedureFlowGraphResult {
  const read = readFlowProcedureSource(sourceText);
  if (read.status === "graph") return { status: "skipped", issues: [], notices: [{ code: "already_graph", message: "The input is already a graph Procedure; nothing was converted or written.", paths: ["$"] }] };
  if (!read.procedure) return { status: "blocked", issues: read.issues, notices: [validationSkipped()] };

  const conversion = convertFlowProcedure(read.procedure);
  const issues = [...read.issues, ...conversion.issues];
  if (issues.length || !conversion.procedure) {
    return { status: "blocked", issues, notices: [...conversion.notices.filter(notice => notice.code !== "structural_conversion_only"), validationSkipped()] };
  }

  const outputText = serializeMemoryYaml(conversion.procedure as unknown as MemoryEntity);
  const validation = validateGraphOutput(outputText, conversion.syntax, conversion.procedure, conversion.origins);
  if (validation.length) return { status: "blocked", issues: validation, notices: conversion.notices.filter(notice => notice.code !== "structural_conversion_only") };
  return { status: "ready", syntax: conversion.syntax, outputText, issues: [], notices: conversion.notices };
}

/** Graph checks that need a complete AST are skipped while earlier problems remain; the receipt says so. */
function validationSkipped(): ProcedureFlowGraphNotice {
  return { code: "graph_validation_skipped", message: "graph syntax validation runs only after the issues above are fixed, so more issues may appear on the next run.", paths: ["$"] };
}

/** Validates the serialized bytes through the public graph read path, then checks the round trip. */
export function validateGraphOutput(outputText: string, syntax: string, expected: GraphProcedureDraft, origins: ActionOrigin[]): ConversionIssue[] {
  let parsed: unknown;
  try {
    parsed = parseMemoryYaml(outputText);
  } catch (error) {
    return [{ code: "conversion_defect", path: "$", detail: `Serialized graph YAML cannot be read: ${message(error)}` }];
  }
  const result = memorySyntaxRegistry.require(syntax).schemas.procedures.safeParse(parsed);
  if (!result.success) return attributeGraphIssues(result.error.issues, expected, origins);
  if (!isDeepStrictEqual(parsed, JSON.parse(JSON.stringify(expected)))) {
    return [{ code: "conversion_defect", path: "$", detail: "Serialized graph YAML does not round-trip to the generated Procedure" }];
  }
  return [];
}

const sourceCarriedActionFields: Record<string, string> = { description: "action", actor: "actor", asserts: "asserts", suggests: "suggests" };
const sourceCarriedRootFields = new Set(["names", "name", "defines", "goals", "asserts"]);

/**
 * Attributes graph validation failures: fields copied from the flow source are input problems,
 * fields the converter generated are converter defects. Union failures are resolved through the
 * producing-Action branch; anything that cannot be attributed is reported as a converter defect.
 */
export function attributeGraphIssues(issues: ZodIssue[], expected: GraphProcedureDraft, origins: ActionOrigin[]): ConversionIssue[] {
  const byId = new Map(origins.map(origin => [origin.id, origin]));
  return issues.flatMap(leafIssues).map(issue => {
    const path = issue.path;
    const detail = `${issue.message} (graph path ${path.join(".") || "$"})`;
    if (path[0] === "actions" && typeof path[1] === "number") {
      const origin = byId.get(expected.actions[path[1]]?.id ?? "");
      const source = origin ? attributeActionPath(path.slice(2), origin) : undefined;
      return source ? { code: "invalid_flow_input" as const, path: source, detail } : { code: "conversion_defect" as const, path: path.join("."), detail };
    }
    if (typeof path[0] === "string" && sourceCarriedRootFields.has(path[0])) {
      return { code: "invalid_flow_input" as const, path: path.map(String).join("."), detail };
    }
    return { code: "conversion_defect" as const, path: path.join(".") || "$", detail };
  });
}

function leafIssues(issue: ZodIssue): ZodIssue[] {
  if (issue.code === "invalid_union" && issue.unionErrors.length) {
    // The producing-Action branch is declared first in the graph Action union.
    return issue.unionErrors[0].issues.flatMap(leafIssues);
  }
  return [issue];
}

function attributeActionPath(path: (string | number)[], origin: ActionOrigin): string | undefined {
  const [field, sub, leaf] = path;
  if (typeof field === "string" && field in sourceCarriedActionFields) return `${origin.sourcePath}.${sourceCarriedActionFields[field]}`;
  if (field !== "artifact") return undefined;
  if (sub === "name" || sub === "review") return `${origin.sourcePath}.artifact.${sub}`;
  if (sub === "store" && leaf === "store_id") return `${origin.sourcePath}.artifact.store`;
  if (sub === "model" && leaf === "ref") return `${origin.sourcePath}.artifact.schema`;
  if (sub === "model" && leaf === "definition" && origin.inlineSchemaPath) return origin.inlineSchemaPath;
  return undefined;
}

function message(error: unknown): string {
  return error && typeof error === "object" && "message" in error ? String(error.message) : String(error);
}
