import { z } from "zod";
import { readConfig } from "../config.js";
import { failure } from "../context_control/errors.js";
import { openContextControl } from "../project/context-control.js";
import { commandFacts } from "./output.js";
import { assertNotRetiredFlowRun, retiredFlowRoots } from "../run/retired-flow-run.js";

export type RunTagOptions = { run?: string; tag?: string[]; output?: "text" | "json" };

export const runTagSchema = z.object({ runId: z.string(), tags: z.array(z.string()), changed: z.boolean() }).strict();

/** Add or remove tags of one Store-backed Run (active, finished or archived). */
async function changeTags(options: RunTagOptions, kind: "add" | "remove") {
  if (!options.run?.trim()) throw failure("INVALID_ARGUMENT", "--run is required");
  if (!options.tag?.length) throw failure("INVALID_ARGUMENT", "--tag is required");
  const config = await readConfig();
  await assertNotRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), options.run);
  const service = await openContextControl(config.scopeRoot);
  if (!service || !await service.findRun(options.run)) throw failure("NOT_FOUND", `Run not found in this Project's Run Stores: ${options.run}`);
  const result = await service.setTags(options.run, { [kind]: options.tag });
  return commandFacts(() => runTagSchema.parse({ runId: result.run.id, tags: result.run.tags ?? [], changed: result.changed }), { locale: config.language });
}

export const runTagAddFacts = (options: RunTagOptions) => changeTags(options, "add");
export const runTagRemoveFacts = (options: RunTagOptions) => changeTags(options, "remove");
