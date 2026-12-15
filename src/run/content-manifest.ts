import { z } from "zod";
import { agentActivityIds } from "../acp/activity.js";
import { memoryKinds, type MemoryKind } from "../memory/kinds.js";
import type { RunDataKind } from "../project/run-data.js";

export type RunContentRef = { kind: RunDataKind; id: string; required: boolean };

/**
 * The fields of a retired flow Run record that archiving needs: status, Worker PIDs and content identities.
 * Records missing any of them are refused with a clear error instead of being repaired.
 */
const artifactRef = z.object({ storage: z.string().optional(), path: z.string().optional() }).passthrough();
const flowRunRecordSchema = z.object({
  id: z.string(),
  status: z.string(),
  events: z.array(z.object({ artifact: artifactRef }).passthrough()),
  schemaDrafts: z.record(z.object({ path: z.string() }).passthrough()).optional(),
  memorySnapshot: z.object({ files: z.array(z.string()) }).passthrough().optional(),
  artifactReviews: z.array(z.object({
    id: z.string(),
    submissions: z.array(z.object({
      artifact: artifactRef,
      contextArtifacts: z.array(z.object({ artifact: artifactRef }).passthrough())
    }).passthrough()),
    rounds: z.array(z.object({
      id: z.string(),
      assignments: z.array(z.object({
        id: z.string().optional(),
        actorId: z.string(),
        attempts: z.array(z.object({ id: z.string(), workerPid: z.number().optional() }).passthrough()).optional()
      }).passthrough())
    }).passthrough())
  }).passthrough()).optional()
}).passthrough();

export type FlowRunRecord = z.infer<typeof flowRunRecordSchema>;

export function parseFlowRunRecord(value: unknown, id: string): FlowRunRecord {
  const parsed = flowRunRecordSchema.safeParse(value);
  if (!parsed.success) {
    const fields = [...new Set(parsed.error.issues.map(issue => issue.path.join(".") || "(root)"))].slice(0, 5).join(", ");
    throw new Error(`Flow Run ${id} record lacks fields needed to archive or restore it: ${fields}`);
  }
  if (parsed.data.id !== id) throw new Error(`Flow Run record id does not match its location: ${id}`);
  return parsed.data;
}

function memoryFiles(run: FlowRunRecord): readonly string[] {
  const prefix = `${run.id}/memory/`;
  const seen = new Set<string>();
  for (const id of run.memorySnapshot?.files ?? []) {
    const tail = id.slice(prefix.length);
    if (!id.startsWith(prefix) || !tail || tail.includes("\\") || tail.split("/").some((part) => !part || part === "." || part === "..") || !memoryKinds.includes(tail.split("/")[0] as MemoryKind)) {
      throw new Error(`Invalid Run Memory file identity: ${id}`);
    }
    if (seen.has(id)) throw new Error(`Duplicate Run Memory file identity: ${id}`);
    seen.add(id);
  }
  return run.memorySnapshot?.files ?? [];
}

/** Business-owned identity inventory; never enumerate a Store's mixed root. */
export function runContentManifest(run: FlowRunRecord): RunContentRef[] {
  const refs = new Map<string, RunContentRef>();
  const add = (kind: RunDataKind, id: string, required: boolean) => {
    const segment = kind === "artifact" ? "artifacts" : kind === "memory" ? "memory" : "agent-activity";
    if (!id.startsWith(`${run.id}/${segment}/`) || id.includes("\\") || id.split("/").some((part) => !part || part === "." || part === "..")) throw new Error(`Run content identity escapes its owner: ${id}`);
    refs.set(`${kind}:${id}`, { kind, id, required });
  };
  const artifact = (value: z.infer<typeof artifactRef>) => {
    if (value.storage === "file" && value.path) add("artifact", value.path, true);
  };
  for (const event of run.events) artifact(event.artifact);
  for (const draft of Object.values(run.schemaDrafts ?? {})) add("artifact", draft.path, true);
  for (const id of memoryFiles(run)) add("memory", id, true);
  for (const review of run.artifactReviews ?? []) {
    for (const submission of review.submissions) {
      artifact(submission.artifact);
      for (const context of submission.contextArtifacts) artifact(context.artifact);
    }
    for (const round of review.rounds) for (const assignment of round.assignments) for (const attempt of assignment.attempts ?? []) {
      const ids = agentActivityIds({ runsRoot: ".", runId: run.id, reviewId: review.id, roundId: round.id, assignmentId: assignment.id ?? assignment.actorId, attemptId: attempt.id });
      add("activityLog", ids.log, false);
      add("activitySnapshot", ids.snapshot, false);
    }
  }
  return [...refs.values()];
}
