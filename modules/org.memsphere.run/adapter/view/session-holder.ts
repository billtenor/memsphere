type Json = Record<string, any>;

/**
 * The review holding a participant's session, as the Run page names it. The server names the holder (`stepName`,
 * `roundNumber`); without those, the Run's graph work on the page gives the Step's Artifact name or Action description
 * and the round's position. The Step ID stands in when neither knows the Step.
 */
export function sessionHolderName(work: Json[] | undefined, holder: { stepId: string; roundId: string; stepName?: string; roundNumber?: number }): { step: string; round?: number } {
  const step = (work || []).find(candidate => candidate?.id === holder.stepId);
  const index = (step?.reviewRounds || []).findIndex((round: Json) => round?.id === holder.roundId);
  const round = holder.roundNumber ?? (index >= 0 ? index + 1 : undefined);
  return { step: holder.stepName || step?.action?.artifact?.name || step?.action?.description || holder.stepId, ...(round ? { round } : {}) };
}
