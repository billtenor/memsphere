import { z } from "zod";
import { nextAction } from "../prompts/cli-output.js";
import type { PromptLocale } from "../prompts/index.js";
import type { RunReviewPreflight } from "../procedure-steps/types.js";
import { cliCommand, commandFacts } from "./output.js";

const preflightSchema = z.object({
  status: z.literal("review_configuration_required"),
  reviews: z.array(z.object({ scope: z.string(), artifact: z.string(), slots: z.array(z.string()), policies: z.array(z.string()) }).strict()),
  slots: z.array(z.object({ key: z.string(), procedure: z.string(), name: z.string() }).strict()),
  actors: z.array(z.object({ id: z.string(), name: z.string(), kind: z.enum(["human", "agent", "runner"]), permissions: z.array(z.string()),
    contextContinuity: z.enum(["round", "review", "run", "unsupported"]).optional() }).strict()),
  example: z.object({
    reviews: z.record(z.object({ policy: z.string() }).strict()),
    slots: z.record(z.union([z.object({ actors: z.array(z.string()) }).strict(), z.object({ skip: z.literal(true) }).strict()]))
  }).strict(),
  nextAction
}).strict();

/** `run start` stops before creating a Run until every Review slot is configured. */
export function emitReviewPreflight(preflight: RunReviewPreflight, result: { project?: string; selector: string[]; name: string; locale?: PromptLocale }) {
  const { reviews, slots, actors, example } = preflight;
  return commandFacts(() => preflightSchema.parse({
    status: "review_configuration_required", reviews, slots, actors, example,
    nextAction: cliCommand([...(result.project ? ["--project", result.project] : []), "run", "start",
      ...result.selector, "--name", result.name, "--review-config", "<path>"])
  }), { locale: result.locale });
}
