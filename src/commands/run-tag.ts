import { z } from "zod";
import { readConfig } from "../config.js";
import { failure, runNotFound } from "../context_control/errors.js";
import { locateRun, openRunArchive, setArchivedRunTags } from "../project/run-archive.js";
import { commandFacts } from "./output.js";
import { assertNotRetiredFlowRun, retiredFlowRoots } from "../run/retired-flow-run.js";

export type RunTagOptions = { run?: string; archived?: boolean; tag?: string[]; output?: "text" | "json" };

export const runTagSchema = z.object({ runId: z.string(), tags: z.array(z.string()), changed: z.boolean() }).strict();

/** Add or remove tags of one Store-backed Run (active, finished, or with --archived an archived one). */
async function changeTags(options: RunTagOptions, kind: "add" | "remove") {
  if (!options.run?.trim()) throw failure("INVALID_ARGUMENT", "--run is required");
  if (!options.tag?.length) throw failure("INVALID_ARGUMENT", "--tag is required");
  const config = await readConfig();
  await assertNotRetiredFlowRun(retiredFlowRoots(config.runsRoot, config.archiveRoot), options.run);
  const change = { [kind]: options.tag };
  const located = options.archived ? undefined : await locateRun(config.scopeRoot, options.run, false);
  if (!options.archived && !located) throw runNotFound(options.run);
  const result = located ? await located.service.setTags(options.run, change)
    : await setArchivedRunTags(await openRunArchive(config.scopeRoot), options.run, change);
  return commandFacts(() => runTagSchema.parse({ runId: result.run.id, tags: result.run.tags ?? [], changed: result.changed }), { locale: config.language });
}

export const runTagAddFacts = (options: RunTagOptions) => changeTags(options, "add");
export const runTagRemoveFacts = (options: RunTagOptions) => changeTags(options, "remove");
