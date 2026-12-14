type Json = Record<string, any>;

/**
 * The review holding a participant's session, as the Run page names it: the holder Step's Artifact name or Action
 * description from the Run's graph work, and its round number when the work lists the Step's rounds. The Step ID
 * stands in when the Step is not on the page.
 */
export function sessionHolderName(work: Json[] | undefined, holder: { stepId: string; roundId: string }): { step: string; round?: number } {
  const step = (work || []).find(candidate => candidate?.id === holder.stepId);
  const index = (step?.reviewRounds || []).findIndex((round: Json) => round?.id === holder.roundId);
  return { step: step?.action?.artifact?.name || step?.action?.description || holder.stepId, ...(index >= 0 ? { round: index + 1 } : {}) };
}
