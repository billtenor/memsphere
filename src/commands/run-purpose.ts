import { readFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { z } from "zod";
import { readConfig } from "../config.js";
import { failure } from "../context_control/errors.js";
import { openContextControl } from "../project/context-control.js";
import { commandFacts } from "./output.js";

export type RunPurposeSetOptions = { run?: string; purpose?: string; reason?: string; reasonFile?: string; operatorNote?: string; output?: "text" | "json" };

export const runPurposeSetSchema = z.object({
  runId: z.string(),
  purpose: z.string(),
  previousPurpose: z.string().optional(),
  changed: z.boolean()
}).strict();

/** Local CLI operator: the host user name; it describes the source, not an authenticated identity. */
export function localOperator(): string {
  try { return userInfo().username || "unknown"; } catch { return "unknown"; }
}

export async function runPurposeSetFacts(options: RunPurposeSetOptions) {
  if (!options.run?.trim()) throw failure("INVALID_ARGUMENT", "--run is required");
  if (!options.purpose?.trim()) throw failure("INVALID_ARGUMENT", "--purpose is required");
  if ((options.reason === undefined) === (options.reasonFile === undefined)) throw failure("INVALID_ARGUMENT", "Provide exactly one of --reason or --reason-file");
  const reason = options.reason ?? await readFile(options.reasonFile!, "utf8");
  const config = await readConfig();
  const service = await openContextControl(config.scopeRoot);
  if (!service || !await service.findRun(options.run)) throw failure("NOT_FOUND", `Run not found in this Project's Run Stores: ${options.run}; legacy flow Runs have no purpose metadata`);
  const result = await service.setPurpose(options.run, {
    purpose: options.purpose, reason, entry: "cli", auth: "local", operator: localOperator(),
    ...(options.operatorNote !== undefined ? { note: options.operatorNote } : {})
  });
  return commandFacts(() => runPurposeSetSchema.parse({
    runId: result.run.id, purpose: result.run.purpose!,
    ...(result.previous !== undefined && result.previous !== result.run.purpose ? { previousPurpose: result.previous } : {}),
    changed: result.changed
  }), { locale: config.language });
}
