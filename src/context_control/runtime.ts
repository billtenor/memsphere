import { captureProcessGroup, captureProcessIdentity, stopRewindWorker } from "./review-process.js";
import { terminateProcessTree } from "../platform-process.js";

/** Business orchestration consumes lifecycle observations; native adapters prove OS identity. */
export type WorkerRuntime = {
  readonly pid: number;
  readonly platform: NodeJS.Platform;
  captureIdentity: typeof captureProcessIdentity;
  captureGroup: typeof captureProcessGroup;
  stop: typeof stopRewindWorker;
  terminate: (pid: number) => Promise<void>;
};
/** The Run's state as continuous Reviewer sessions need it, read after the state change was committed. */
export type ReviewSessionSweepState = {
  runRunning: boolean;
  /** Effective Steps whose review has not passed yet. */
  openStepIds: string[];
  /** When each ended Review Attempt of the Run ended. */
  attemptEndedAt: Record<string, string>;
  /** In-memory provenance from the same Run snapshot. Never copied into the local registry. */
  owners?: {
    runId: string;
    actors: NonNullable<import("./types.js").Run["permissionConfig"]>["actors"];
    attempts: Map<string, { actorId: string; stepId: string; roundId: string; attempt: import("./types.js").ReviewAttempt }>;
  };
};
/** Local continuous Reviewer sessions; provided by the ACP layer, absent where no Reviewer runs. */
export type ReviewSessionRuntime = {
  /** Settles the Run's local sessions; `state` is read only when the Run has local sessions at all. */
  sweep(runId: string, state: () => Promise<ReviewSessionSweepState>): Promise<void>;
};
export type ContextRuntime = {
  now: () => string;
  workers: WorkerRuntime;
  reviewSessions?: ReviewSessionRuntime;
};
export const systemContextRuntime: ContextRuntime = {
  now: () => new Date().toISOString(),
  workers: {
    get pid() { return process.pid; },
    get platform() { return process.platform; },
    captureIdentity: captureProcessIdentity,
    captureGroup: captureProcessGroup,
    stop: stopRewindWorker,
    terminate: pid => terminateProcessTree(pid)
  }
};
