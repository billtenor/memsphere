import { isAbsolute, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { validateMemoryRoot, validateMemoryStore, type ValidationIssue } from "../validation.js";
import type { RetiredFlowMemory } from "../memory/retired-flow.js";
import { nextAction } from "../prompts/cli-output.js";
import { standaloneCommand, cliCommand, commandFacts } from "./output.js";

export const memoryDiagnostic = z.object({
  code: z.enum(["INVALID_MEMORY", "MIGRATION_REQUIRED", "INVALID_STORE", "SCHEMA_OPTIONAL_INVALID", "REFERENCE_INVALID",
    "REFERENCE_KIND_MISMATCH", "REFERENCE_NOT_FOUND", "REFERENCE_RULES_MISSING", "REFERENCE_CYCLE", "FLOW_MEMORY_RETIRED", "START_SYNTAX_RETIRED"]),
  path: z.string().optional(),
  line: z.number().int().positive().optional(),
  column: z.number().int().positive().optional()
}).strict();

/** A path inside one of the roots, in `/` form; undefined outside them. */
function rootRelativePath(target: string, roots: (string | undefined)[]): string | undefined {
  const file = roots.filter((root): root is string => Boolean(root)).map(root => relative(resolve(root), resolve(target)))
    .find(candidate => candidate && !isAbsolute(candidate) && candidate !== ".." && !candidate.startsWith(".." + sep));
  return file && !isAbsolute(file) && file !== ".." && !file.startsWith(".." + sep)
    ? file.split(sep).join("/") : undefined;
}

/** Locations only: the full list of retired flow Memory belongs to validate and memory list, never to a receipt. */
export function retiredFlowLocations(retired: readonly RetiredFlowMemory[], ...roots: (string | undefined)[]): string[] {
  return retired.slice(0, 10).map(memory => (memory.path && rootRelativePath(memory.path, roots)) ?? memory.path ?? memory.names[0] ?? "");
}

export function summarizeMemoryIssues(issues: ValidationIssue[], ...roots: (string | undefined)[]) {
  return issues.slice(0, 10).map(issue => {
    const path = rootRelativePath(issue.path, roots);
    return {
      code: issue.code ?? (issue.migration ? "MIGRATION_REQUIRED" as const : path ? "INVALID_MEMORY" as const : "INVALID_STORE" as const),
      path, line: issue.line, column: issue.column
    };
  });
}

const validateResult = z.object({
  valid: z.boolean(),
  validationScope: z.enum(["memory-root", "project-store"]),
  changeSetEffect: z.literal("none"),
  issueCount: z.number().int().nonnegative(),
  issues: z.array(memoryDiagnostic).max(10),
  retiredFlowCount: z.number().int().nonnegative(),
  retiredFlowMemories: z.array(z.string()).max(10),
  nextAction
}).strict();

export const validateCommand = standaloneCommand("validate", validateFacts);

export async function validateFacts(options: { memoryRoot?: string; format?: "text" | "json"; output?: "text" | "json" } = {}) {
  const result = options.memoryRoot
    ? await validateMemoryRoot(resolve(options.memoryRoot))
    : await validateMemoryStore();
  const issueCount = result.issues.length;
  const canMigrate = !options.memoryRoot && result.issues.some(issue => issue.migration === "syntax");
  if (issueCount > 0) process.exitCode = 1;
  return commandFacts(() => validateResult.parse({
    valid: issueCount === 0,
    validationScope: options.memoryRoot ? "memory-root" : "project-store",
    changeSetEffect: "none",
    issueCount,
    issues: summarizeMemoryIssues(result.issues, result.memoryRoot),
    retiredFlowCount: result.retiredFlowMemories.length,
    retiredFlowMemories: retiredFlowLocations(result.retiredFlowMemories, result.memoryRoot),
    nextAction: canMigrate
      ? cliCommand(["migrate", "syntax", "--check"])
      : !options.memoryRoot && issueCount === 0 ? cliCommand(["memory", "change", "validate"]) : undefined
  }));
}
