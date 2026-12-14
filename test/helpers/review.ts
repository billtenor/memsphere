import type { RunReviewConfiguration } from "../../src/control-plane/index.js";

/** Review configuration for a graph Procedure: one Review per reviewed Action id, Slots keyed by Procedure. */
export function reviewConfiguration(input: {
  procedure: string;
  actions: string[];
  slots: Record<string, string[] | "skip">;
  policy?: string;
}): RunReviewConfiguration {
  const policy = input.policy ?? "artifact_acceptance.unanimous";
  return {
    reviews: Object.fromEntries(input.actions.map((id) => [
      `${input.procedure}#actions[${id}]`,
      { policy }
    ])),
    slots: Object.fromEntries(Object.entries(input.slots).map(([slot, actors]) => [
      `${input.procedure}::${slot}`,
      actors === "skip" ? { skip: true } : { actorIds: actors }
    ]))
  };
}
