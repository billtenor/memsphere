import { invalidInputField } from "./cli-errors.js";
import { z } from "zod";
import { nextAction } from "../prompts/cli-output.js";
import { savedResult, cliCommand, commandFacts } from "./output.js";
import { readConfig } from "../config.js";
import {
  checkMemorySyntaxMigration,
  writeMemorySyntaxMigration
} from "../migration/memory-syntax.js";

const migrationResult = z.object({
  mode: z.enum(["check", "write"]),
  migration: z.literal("memory-syntax"),
  status: z.enum(["ready", "blocked"]),
  target: z.string().optional(),
  affectedFiles: z.number().int().nonnegative(),
  issueCount: z.number().int().nonnegative(),
  issues: z.array(z.object({ code: z.string(), file: z.string(), path: z.string() }).strict()).max(10),
  retiredFlowCount: z.number().int().nonnegative().optional(),
  retiredFlowMemories: z.array(z.string()).max(10).optional(),
  backupPath: z.string().optional(),
  nextAction
}).strict();

type Manifest = {
  migration: z.infer<typeof migrationResult>["migration"];
  status: "ready" | "blocked";
  target?: string;
  files: { changed: boolean }[];
  issues: { code: string; file: string; path: string }[];
  retiredFlowMemories?: string[];
  backupRoot?: string;
};

function requireMigrationMode(options: { check?: boolean; write?: boolean }): void {
  if (Boolean(options.check) === Boolean(options.write)) {
    throw Object.assign(new Error("Choose exactly one of --check or --write"), {
      code: "INVALID_ARGUMENT", issues: [{ code: "exactly_one_required", path: ["--check", "--write"] }]
    });
  }
}

/**
 * After a blocked migration the next step is a fresh check once the issues are fixed. Memory without a declared syntax
 * can only be upgraded by an older release, so when it is the only issue a re-check changes nothing and the receipt
 * explains that step instead.
 */
export function migrationNextAction(manifest: Pick<Manifest, "status" | "issues">, options: { write?: boolean; to?: string }) {
  if (manifest.status === "blocked") {
    if (manifest.issues.every(issue => issue.code === "migration.syntax.start_retired")) return undefined;
    return cliCommand(["migrate", "syntax", "--check", ...(options.to ? ["--to", options.to] : [])]);
  }
  return options.write ? cliCommand(["validate"]) : undefined;
}

function emitMigration(manifest: Manifest, options: { write?: boolean; to?: string }) {
  const issues = manifest.issues.slice(0, 10).map(({ code, file, path }) => ({ code, file, path }));
  if (manifest.status === "blocked") process.exitCode = 1;
  return commandFacts(() => migrationResult.parse({
    mode: options.write ? "write" : "check",
    migration: manifest.migration,
    status: manifest.status,
    target: manifest.target,
    affectedFiles: manifest.files.filter(file => file.changed).length,
    issueCount: manifest.issues.length,
    issues,
    retiredFlowCount: manifest.retiredFlowMemories?.length,
    retiredFlowMemories: manifest.retiredFlowMemories?.slice(0, 10),
    backupPath: manifest.backupRoot,
    nextAction: migrationNextAction(manifest, options)
  }), { saved: options.write && manifest.status === "ready" && manifest.files.some(file => file.changed) ? savedResult(manifest.target ?? manifest.migration) : undefined });
}

export async function migrateMemorySyntaxCommand(options: {
  check?: boolean;
  write?: boolean;
  to?: string;
}) {
  requireMigrationMode(options);
  const config = await readConfig();
  assertMigrationWriteAllowed(config, options.write);
  const manifest = options.write
    ? await writeMemorySyntaxMigration(config, options.to)
    : (await checkMemorySyntaxMigration(config, options.to)).manifest;
  return emitMigration(manifest, options);
}

function assertMigrationWriteAllowed(
  config: Awaited<ReturnType<typeof readConfig>>,
  write: boolean | undefined
): void {
  if (write && config.project?.store?.type === "managed") {
    throw invalidInputField("Migration --write cannot modify a Managed Memory Store directly; apply the migration through a ChangeSet.", "not_allowed", ["--write"]);
  }
}
