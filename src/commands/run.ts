import { invalidCliOptions, invalidInputField } from "./cli-errors.js";
import { parseRunClassification } from "../context_control/labels.js";
import { reviewerAssignment } from "./reviewer-output.js";
import { z } from "zod";
import { nextAction } from "../prompts/cli-output.js";
import { standaloneCommand, cliCommand, emitCliError, commandFacts } from "./output.js";
import { reviewReceipt } from "./review-output.js";
import { tryReviewerResource } from "../acp/reviewer-resources.js";
import { currentIdentity, readRunnerAgents, detectRunnerAgent, checkQueueCapability } from "../runner/identity.js";
import { currentCommandState, assertSessionTarget, releaseCommandTarget, type CommandStateRow } from "../home/command-state-store.js";
import { explorationReviewIdentity } from "../context_control/exploration-review.js";
import { failure } from "../context_control/errors.js";
import { inspectReview, notificationRound, reviewReady } from "../daemon/review.js";
import { ensureDaemon, ensureClaudeNotificationDaemon, daemonControl } from "../daemon/service.js";
import { registerTask, type DaemonTask } from "../daemon/tasks.js";
import { prepareClaudeReviewRecipient, readClaudeReviewCallback } from "../daemon/claude-review-callback.js";
import { tryContextCommand, startExploration, contextRunList, refuseNonGraphRun } from "./context-control.js";
import { graphCommand, startGraphRun, printGraphStart, printGraphReviewOutput } from "./procedure-graph.js";
import type { Snapshot as GraphSnapshot } from "../context_control/types.js";
import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { dispatchArtifactReviewAgents } from "../acp/dispatcher.js";
import { agentReviewAssignmentDetailPayload } from "../acp/review-session.js";
import { readConfig } from "../config.js";
import { createMemoryCatalogForConfig, createProjectMemoryCatalogs } from "../memory/factory.js";
import { withMemoryChangePreview } from "../memory/changeset.js";
import {
  type RunReviewConfiguration
} from "../control-plane/index.js";
import {
  findArtifactReview,
  readArtifactReviewForRunner,
  resolveArtifactReviewComment,
  retryArtifactReviewAgentAssignment,
  submitArtifactReviewRunnerVote,
  submitArtifactReviewHumanAssignmentForRunner,
  waitForArtifactReview
} from "../context_control/review-repository.js";
import {
  normalizeRunName,
  RunReviewConfigurationRequired,
  type ArtifactReviewDraftInput,
  type RunState
} from "../run/state.js";
import { emitReviewPreflight } from "./review-preflight-output.js";

type ReportOptions = {
  output?: "text" | "json";
  run?: string;
  step?: string;
  artifact?: string;
  artifactFile?: string;
  writeOptions?: string;
  revisionSummary?: string;
  revisionSummaryFile?: string;
};

type RunStartOptions = {
  file?: string;
  name?: string;
  reviewConfig?: string;
  change?: string;
  tag?: string[];
  output?: "text" | "json";
};

type ReviewWaitOptions = OutputOptions & { review?: string; notificationRound?: string; callback?: string; currentRoundOnly?: boolean; sessionRow?: CommandStateRow };

type ReviewVoteOptions = OutputOptions & {
  review?: string;
  round?: string;
  vote?: string;
  comment?: string;
  commentFile?: string;
};

type ReviewRetryOptions = OutputOptions & { review?: string; assignment?: string };

type ReviewSubmitForHumanOptions = OutputOptions & {
  run?: string;
  review?: string;
  round?: string;
  assignment?: string;
  vote?: string;
  commentsFile?: string;
  summary?: string;
  summaryFile?: string;
  authorizationNote?: string;
  authorizationNoteFile?: string;
};

type ReviewResolveOptions = OutputOptions & {
  review?: string;
  round?: string;
  comment?: string;
  disposition?: "accepted-fixed" | "accepted-followup" | "rejected-out-of-scope" | "rejected-not-blocking" | "rejected-invalid";
  note?: string;
  noteFile?: string;
  validationSummary?: string;
  validationSummaryFile?: string;
};

type RunIdOptions = {
  run?: string;
  output?: "text" | "json";
};

type RunAbandonOptions = RunIdOptions & {
  reason?: string;
  reasonFile?: string;
  actor?: string;
};

type OutputOptions = { output?: "json" | "text" };

type RunShowOptions = RunIdOptions & OutputOptions & { limit?: string; cursor?: string };

type RunStepShowOptions = RunShowOptions & { step?: string; candidates?: boolean };

type RunSchemaShowOptions = RunShowOptions;

type RunBindingShowOptions = RunShowOptions;

type RunBindingUpdateOptions = RunShowOptions & {
  slot?: string;
  actor?: string[];
  skip?: boolean;
};

type RunArtifactShowOptions = RunShowOptions & {
  artifact?: string;
  out?: string;
  assignment?: string;
  step?: string;
};

type AgentReviewAssignmentOptions = OutputOptions & { assignment?: string };

export const runStartCommand = standaloneCommand("run start", runStartFacts);

export async function runStartFacts(procedureName: string | undefined, options: RunStartOptions = {}) {
  const procedure = procedureName?.trim();
  const procedureFile = options.file?.trim();
  const changeId = options.change?.trim();
  const classification = parseRunClassification({ tags: options.tag });
  if (!procedure && !procedureFile) { return startExploration({ ...options, classification }); }
  if (procedure && procedureFile) throw invalidInputField("use either a procedure name or --file <path>, not both", "mutually_exclusive", ["procedure", "--file"]);
  if (changeId && procedureFile) throw invalidInputField("--change cannot be used with --file", "mutually_exclusive", ["--change", "--file"]);
  const runName = normalizeRunName(options.name);

  const config = await readConfig();
  const reviewConfiguration = options.reviewConfig
    ? parseRunReviewConfiguration(JSON.parse(await readFile(options.reviewConfig, "utf8")))
    : undefined;
  const start = async (source?: {
    memoryRoot: string;
    revision: string;
    provider?: import("../memory/provider.js").MemoryProvider;
    ownership?: import("../app/ownership.js").AppOwnership;
    memorySource: NonNullable<RunState["memorySource"]>;
  }): Promise<GraphSnapshot> => {
    // A flow Procedure is refused while it is read (FLOW_MEMORY_RETIRED); every Procedure that starts is graph.
    return startGraphRun({ catalog: createMemoryCatalogForConfig(config, source), projectCatalogs: createProjectMemoryCatalogs(config, source), memoryRoot: config.memoryRoot, procedure, file: procedureFile, root: config.scopeRoot, name: runName, language: config.language, controlPlane: config.controlPlane, reviewConfiguration, memorySource: source?.memorySource, classification });
  };
  let run: GraphSnapshot;
  try {
    if (!changeId) {
      run = await start();
    } else {
      if (!config.project) throw invalidInputField("--change requires a Project-backed Memory store", "not_allowed", ["--change"]);
      run = await withMemoryChangePreview({
        home: config.homeRoot,
        project: config.project.name,
        changeId,
        use: async (preview) => {
          if (preview.change.status !== "active") {
            throw failure("INVALID_STATE", `ChangeSet ${changeId} is not active`);
          }
          if (!preview.change.checkpoint?.valid) {
            throw failure("INVALID_STATE", `ChangeSet ${changeId} does not have a valid checkpoint`);
          }
          const revision = `changeset:${changeId}@${preview.change.checkpoint.digest}`;
          const ownership = structuredClone(preview.change.app_ownership);
          // Provenance comes from the checkpoint; current disable intent still gates new Runs.
          if (ownership) {
            const project = await (await import("../app/composition.js")).appProjectFromRoot(dirname(config.configPath), config.memoryRoot);
            const state = project ? await (await import("../app/state.js")).readAppState(project) : undefined;
            for (const owner of Object.values(ownership)) owner.enabled = owner.enabled && Boolean(state?.installations[owner.id]?.enabled);
          }
          return start({
            memoryRoot: preview.memoryRoot,
            provider: new (await import("../app/ownership.js")).AppSnapshotMemoryProvider(preview.memoryRoot, ownership),
            ownership: preview.change.app_ownership,
            revision,
            memorySource: {
              kind: "changeset",
              project: preview.change.project,
              changeId,
              checkpointDigest: preview.change.checkpoint.digest,
              baseRevision: preview.change.checkpoint.base_revision
            }
          });
        }
      });
    }
  } catch (error) {
    if (!(error instanceof RunReviewConfigurationRequired)) throw error;
    return emitReviewPreflight(error.preflight, {
      project: config.project?.name, name: runName, locale: config.language,
      selector: [...(procedureFile ? ["--file", procedureFile] : [procedure!]), ...(changeId ? ["--change", changeId] : [])]
    });
  }
  return printGraphStart(run);
}

export function parseRunReviewConfiguration(value: unknown): RunReviewConfiguration {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw invalidInputField("Review configuration must be a JSON object", "invalid_type", []);
  }
  const input = value as Record<string, unknown>;
  const reviewInput = input.reviews;
  const slotInput = input.slots;
  if (!reviewInput || typeof reviewInput !== "object" || Array.isArray(reviewInput)) {
    throw invalidInputField("Review configuration reviews must be an object", "invalid_type", ["reviews"]);
  }
  if (!slotInput || typeof slotInput !== "object" || Array.isArray(slotInput)) {
    throw invalidInputField("Review configuration slots must be an object", "invalid_type", ["slots"]);
  }
  const reviews: RunReviewConfiguration["reviews"] = {};
  for (const [scope, raw] of Object.entries(reviewInput as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidInputField(`reviews.${scope} must be an object`, "invalid_type", ["reviews", scope]);
    const entry = raw as Record<string, unknown>;
    if (typeof entry.policy !== "string" || !entry.policy.trim()) throw invalidInputField(`reviews.${scope}.policy is required`, "required", ["reviews", scope, "policy"]);
    reviews[scope] = {
      policy: entry.policy
    };
  }
  const slots: RunReviewConfiguration["slots"] = {};
  for (const [key, raw] of Object.entries(slotInput as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidInputField(`slots.${key} must be an object`, "invalid_type", ["slots", key]);
    const entry = raw as Record<string, unknown>;
    if (entry.skip === true) {
      slots[key] = { skip: true };
      continue;
    }
    if (!Array.isArray(entry.actors) || entry.actors.some((actor) => typeof actor !== "string")) {
      throw invalidInputField(`slots.${key}.actors must be a string array or skip must be true`, "invalid_type", ["slots", key, "actors"]);
    }
    slots[key] = { actorIds: entry.actors as string[] };
  }
  const participantInput = input.participants;
  if (participantInput === undefined) return { reviews, slots };
  if (!participantInput || typeof participantInput !== "object" || Array.isArray(participantInput)) {
    throw invalidInputField("Review configuration participants must be an object", "invalid_type", ["participants"]);
  }
  const participants: NonNullable<RunReviewConfiguration["participants"]> = {};
  for (const [actorId, raw] of Object.entries(participantInput as Record<string, unknown>)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidInputField(`participants.${actorId} must be an object`, "invalid_type", ["participants", actorId]);
    const entry = raw as Record<string, unknown>;
    if (typeof entry.context_continuity !== "string") throw invalidInputField(`participants.${actorId}.context_continuity is required`, "required", ["participants", actorId, "context_continuity"]);
    // The value itself is checked with the rest of the configuration, so every problem is reported at once.
    participants[actorId] = { contextContinuity: entry.context_continuity as never };
  }
  return { reviews, slots, participants };
}

export async function runReportCommand(options: ReportOptions) {
  return await tryContextCommand("report", options) || missingRun();
}

export async function runReviewWaitCommand(options: ReviewWaitOptions) {
  const reviewId = options.review?.trim();
  if (!reviewId) throw invalidInputField("--review <id> is required", "required", ["--review"]);
  const config = await readConfig();
  if (options.callback !== undefined || options.notificationRound !== undefined) {
    if (options.callback !== undefined && options.notificationRound !== undefined) {
      throw failure("INVALID_ARGUMENT", "Choose a notification reference or a round");
    }
    const delivery = options.callback === undefined ? undefined :
      await readClaudeReviewCallback(config, reviewId, options.callback);
    const context = delivery?.context ?? notificationRound(
      await readArtifactReviewForRunner({ runsRoot: config.runsRoot, reviewId }), options.notificationRound!);
    const historical = context.review.currentRoundId !== context.round.id;
    if (historical && options.currentRoundOnly) throw failure("REVIEW_CONFLICT", "Continue follows the current round");
    const graph = !historical && await printGraphReviewOutput("run review wait", context.review, context.round, context.run.id,
      { readOnly: true, enter: false, output: options.output });
    const receipt = graph || reviewReceipt("run review wait", { project: config.project?.name, ...context, statusOnly: historical });
    if (!delivery) return receipt;
    return { ...receipt, afterDelivery: async () => {
      try { await delivery.acknowledge(); }
      catch { await emitCliError({ code: "NOTIFICATION_READ_RECEIPT_FAILED" }, { nonfatal: true }); }
    } };
  }
  const exploration = explorationReviewIdentity(reviewId), session = exploration ? options.sessionRow ?? await currentCommandState() : undefined;
  const located = await readArtifactReviewForRunner({ runsRoot: config.runsRoot, reviewId });
  if (exploration && !located.round.assignments.length) throw failure("INVALID_STATE", "Use run review show for a Runner Review");
  if (!exploration) {
    const project = config.project!.name;
    const graph = reviewId.startsWith("graph-review-");
    const active = (await currentCommandState())?.value;
    const staleStep = graph && ["passed", "cancelled"].includes(located.review.status)
      && active?.status === "active" && active.parameters.project === project
      && active.groupId === located.run.id && active.parameters.step !== located.review.stepId;
    if (staleStep) {
      if (options.currentRoundOnly) throw failure("SESSION_CONTEXT_CONFLICT", "Continue target has changed");
      return reviewReceipt("run review wait", {
        ...located, project, statusOnly: true
      });
    }
    await assertSessionTarget(project, located.run.id, graph ? located.review.stepId : undefined);
  }
  const finish = async (result: typeof located, enter: boolean) => {
    if (exploration && result.round.assignments.every(a => a.status === "submitted")) {
      await releaseCommandTarget(session, config.project!.name, exploration.runId, { review: reviewId }).catch(() => undefined);
    }
    const graphResult = await printGraphReviewOutput("run review wait", result.review, result.round, result.run.id, { enter, output: options.output });
    if (graphResult) return graphResult;
    return reviewReceipt("run review wait", { project: config.project?.name, ...result });
  };
  await dispatchArtifactReviewAgents({ config, run: located.run });
  const identity = await currentIdentity();
  const context = await inspectReview(config, reviewId);
  if (reviewReady(context)) {
    return finish(context, !identity);
  }
  const runner = identity && (await readRunnerAgents())[identity.agentType];
  if (identity && runner?.async_enabled) {
    const taskInput: DaemonTask["input"] = {
      project: config.project!.name, runId: context.run.id,
      ...(reviewId.startsWith("graph-review-") ? { stepId: context.review.stepId } : {}),
      reviewId, roundId: context.round.id, configPath: config.configPath, cwd: process.cwd()
    };
    let recipient: DaemonTask["recipient"];
    if (identity.agentType === "claude") {
      recipient = await prepareClaudeReviewRecipient(identity.sessionId, taskInput);
      await ensureClaudeNotificationDaemon();
    } else {
      const detected = await detectRunnerAgent(identity.agentType);
      if (!detected.path || detected.status !== "installed") throw new Error("RUNNER_UNAVAILABLE: install the Runner Agent or disable asynchronous execution in settings");
      await checkQueueCapability(detected.path);
      await ensureDaemon();
      recipient = { agentType: identity.agentType, sessionId: identity.sessionId, agentCommand: detected.path };
    }
    const task = await registerTask({ input: taskInput, recipient });
    await daemonControl("notify");
    return reviewReceipt("run review wait", { project: config.project?.name, ...context, taskId: task.id });
  }
  const result = await waitForArtifactReview({ runsRoot: config.runsRoot, reviewId });
  return finish(result, !identity);
}

export async function runReviewVoteCommand(options: ReviewVoteOptions) {
  const reviewId = options.review?.trim();
  const roundId = options.round?.trim();
  if (!reviewId) throw invalidCliOptions("required", "--review");
  if (!roundId) throw invalidCliOptions("required", "--round");
  if (options.vote !== "approve" && options.vote !== "request_changes") {
    throw invalidCliOptions("invalid_value", "--vote");
  }
  if (options.comment !== undefined && options.commentFile !== undefined) {
    throw invalidCliOptions("mutually_exclusive", "--comment", "--comment-file");
  }
  const comment = options.commentFile
    ? await readFile(options.commentFile, "utf8")
    : options.comment;
  const config = await readConfig();
  const target = await inspectReview(config, reviewId);
  await assertSessionTarget(config.project!.name, target.run.id, reviewId.startsWith("graph-review-") ? target.review.stepId : undefined);
  const context = await submitArtifactReviewRunnerVote({
    runsRoot: config.runsRoot,
    reviewId,
    roundId,
    vote: options.vote,
    comment
  });
  const graphResult = await printGraphReviewOutput("run review vote", context.review, context.round, context.run.id,
    { vote: options.vote, output: options.output });
  if (graphResult) return graphResult;
  return reviewReceipt("run review vote", { project: config.project?.name, ...context, vote: options.vote });
}

export async function runReviewRetryCommand(options: ReviewRetryOptions) {
  const reviewId = options.review?.trim();
  if (!reviewId) throw invalidCliOptions("required", "--review");
  const exploration = explorationReviewIdentity(reviewId);
  if (!exploration && !options.assignment?.trim()) throw invalidCliOptions("required", "--assignment");
  if (exploration && options.assignment !== undefined) throw invalidCliOptions("not_allowed", "--assignment");
  const config = await readConfig();
  const located = await findArtifactReview({ runsRoot: config.runsRoot, reviewId });
  const assignment = exploration ? located.review.rounds[0]?.assignments[0]?.actorId : options.assignment?.trim();
  if (!assignment) throw failure("INVALID_STATE", "This Review does not have a delegated Agent assignment");
  const context = await retryArtifactReviewAgentAssignment({
    runsRoot: config.runsRoot,
    reviewId,
    roundId: located.review.currentRoundId,
    actorId: assignment
  });
  await dispatchArtifactReviewAgents({ config, run: context.run });
  return reviewReceipt("run review retry", { project: config.project?.name, ...context,
    assignmentId: context.assignment.id ?? context.assignment.actorId });
}


export async function runReviewSubmitForHumanFacts(options: ReviewSubmitForHumanOptions) {
  const runId = requireRunId(options.run);
  const reviewId = options.review?.trim();
  const roundId = options.round?.trim();
  const assignmentId = options.assignment?.trim();
  if (!reviewId) throw invalidCliOptions("required", "--review");
  if (!roundId) throw invalidCliOptions("required", "--round");
  if (!assignmentId) throw invalidCliOptions("required", "--assignment");
  if (!options.vote || !["approve", "request_changes", "abstain"].includes(options.vote)) {
    throw invalidCliOptions("invalid_value", "--vote");
  }
  if (!options.commentsFile) throw invalidCliOptions("required", "--comments-file");
  if (options.summary !== undefined && options.summaryFile !== undefined) {
    throw invalidCliOptions("mutually_exclusive", "--summary", "--summary-file");
  }
  if ((options.authorizationNote === undefined) === (options.authorizationNoteFile === undefined)) {
    throw invalidCliOptions("exactly_one_required", "--authorization-note", "--authorization-note-file");
  }
  const comments = parseRunnerDelegatedComments(JSON.parse(await readFile(options.commentsFile, "utf8")));
  const summary = options.summaryFile ? await readFile(options.summaryFile, "utf8") : options.summary;
  const authorizationNote = options.authorizationNoteFile
    ? await readFile(options.authorizationNoteFile, "utf8")
    : options.authorizationNote!;
  const config = await readConfig();
  const context = await submitArtifactReviewHumanAssignmentForRunner({
    runsRoot: config.runsRoot,
    runId,
    reviewId,
    roundId,
    assignmentId,
    vote: options.vote as "approve" | "request_changes" | "abstain",
    comments,
    summary,
    authorizationNote
  });
  const receipt = { assignmentId: context.assignment.id ?? context.assignment.actorId,
    vote: context.assignment.submitted?.vote, output: options.output };
  const graphResult = context.review.status === "awaiting_revision"
    && await printGraphReviewOutput("run review submit-for-human", context.review, context.round, context.run.id, receipt);
  if (graphResult) return graphResult;
  return reviewReceipt("run review submit-for-human", { project: config.project?.name, ...context,
    assignmentId: receipt.assignmentId, vote: receipt.vote });
}

export function parseRunnerDelegatedComments(value: unknown): ArtifactReviewDraftInput["comments"] {
  if (!Array.isArray(value)) throw invalidInputField("--comments-file must contain a JSON array", "invalid_type", ["comments"]);
  return value.map((item, index) => {
    const at = ["comments", index] as const;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw invalidInputField(`comments[${index}] must be an object`, "invalid_type", at);
    }
    const record = item as Record<string, unknown>;
    assertOnlyKeys(record, ["body", "severity", "anchor"], at);
    if (typeof record.body !== "string" || !record.body.trim()) {
      throw invalidInputField(`comments[${index}].body must be a non-empty string`, "invalid_value", [...at, "body"]);
    }
    if (record.severity !== undefined && !reviewSeverities.includes(String(record.severity))) {
      throw invalidInputField(`comments[${index}].severity is invalid`, "invalid_enum_value", [...at, "severity"], reviewSeverities);
    }
    let anchor: ArtifactReviewDraftInput["comments"][number]["anchor"];
    if (record.anchor !== undefined) {
      if (!record.anchor || typeof record.anchor !== "object" || Array.isArray(record.anchor)) {
        throw invalidInputField(`comments[${index}].anchor must be an object`, "invalid_type", [...at, "anchor"]);
      }
      const raw = record.anchor as Record<string, unknown>;
      assertOnlyKeys(raw, ["submissionId", "target", "location", "sourceHash", "context"], [...at, "anchor"]);
      for (const key of ["submissionId", "target", "sourceHash"] as const) {
        if (typeof raw[key] !== "string" || !raw[key].trim()) {
          throw invalidInputField(`comments[${index}].anchor.${key} must be a non-empty string`, "invalid_value", [...at, "anchor", key]);
        }
      }
      for (const key of ["location", "context"] as const) {
        if (raw[key] !== undefined && typeof raw[key] !== "string") {
          throw invalidInputField(`comments[${index}].anchor.${key} must be a string`, "invalid_type", [...at, "anchor", key]);
        }
      }
      anchor = {
        submissionId: raw.submissionId as string,
        target: raw.target as string,
        location: raw.location as string | undefined,
        sourceHash: raw.sourceHash as string,
        context: raw.context as string | undefined
      };
    }
    return {
      body: record.body,
      severity: record.severity as ArtifactReviewDraftInput["comments"][number]["severity"],
      anchor
    };
  });
}

const reviewSeverities = ["blocking", "risk", "suggestion"];

function assertOnlyKeys(record: Record<string, unknown>, allowed: readonly string[], path: readonly (string | number)[]): void {
  const unknown = Object.keys(record).find((key) => !allowed.includes(key));
  if (unknown) throw invalidInputField(`${path.join(".")}.${unknown} is not allowed`, "unrecognized_keys", path);
}

const reviewDisposition = z.object({
  runId: z.string(), reviewId: z.string(), roundId: z.string(), commentId: z.string(), disposition: z.string(), nextAction
}).strict();

export async function runReviewResolveCommand(options: ReviewResolveOptions) {
  const reviewId = options.review?.trim();
  const roundId = options.round?.trim();
  const commentId = options.comment?.trim();
  if (!reviewId) throw invalidInputField("--review <id> is required", "required", ["--review"]);
  if (!roundId) throw invalidInputField("--round <id> is required", "required", ["--round"]);
  if (!commentId) throw invalidInputField("--comment <id> is required", "required", ["--comment"]);
  if (!options.disposition) throw invalidInputField("--disposition is required", "required", ["--disposition"]);
  if (options.note !== undefined && options.noteFile !== undefined) throw invalidInputField("use only one of --note or --note-file", "mutually_exclusive", ["--note", "--note-file"]);
  if (options.validationSummary !== undefined && options.validationSummaryFile !== undefined) {
    throw invalidInputField("use only one of --validation-summary or --validation-summary-file", "mutually_exclusive", ["--validation-summary", "--validation-summary-file"]);
  }
  const note = options.noteFile ? await readFile(options.noteFile, "utf8") : options.note;
  const validationSummary = options.validationSummaryFile
    ? await readFile(options.validationSummaryFile, "utf8")
    : options.validationSummary;
  const config = await readConfig();
  const context = await resolveArtifactReviewComment({
    runsRoot: config.runsRoot,
    reviewId,
    roundId,
    commentId,
    disposition: options.disposition,
    note,
    validationSummary
  });
  return commandFacts(() => reviewDisposition.parse({
    runId: context.run.id, reviewId, roundId, commentId, disposition: options.disposition,
    nextAction: cliCommand(["--project", config.project!.name, "run", "review", "wait", "--review", reviewId])
  }), { saved: { id: commentId, inspect: cliCommand(["--project", config.project!.name, "run", "review", "show", "--review", reviewId, "--round", roundId]) } });
}

export async function runShowCommand(options: RunShowOptions) {
  const resourceResult = await tryReviewerResource("run-show", options);
  if (resourceResult) return resourceResult;
  return await tryContextCommand("show", options) || missingRun();
}

export async function runBindingShowCommand(options: RunBindingShowOptions) {
  return await graphCommand("binding-show", options) || refuseNonGraphRun(requireRunId(options.run));
}

export async function runBindingUpdateCommand(options: RunBindingUpdateOptions) {
  return await graphCommand("binding-update", options) || refuseNonGraphRun(requireRunId(options.run));
}

type RunBindingContinuityOptions = RunShowOptions & { actor?: string; mode?: string };

export async function runBindingContinuityCommand(options: RunBindingContinuityOptions) {
  return await graphCommand("binding-continuity", options) || refuseNonGraphRun(requireRunId(options.run));
}

export async function runStepShowCommand(options: RunStepShowOptions) {
  if (options.candidates && process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID) {
    throw failure("REVIEW_RESOURCE_DENIED", "Candidate lists belong to the reporting session");
  }
  const resourceResult = await tryReviewerResource("step-show", options);
  if (resourceResult) return resourceResult;
  return await tryContextCommand("step-show", options) || missingRun();
}

export async function runArtifactShowCommand(options: RunArtifactShowOptions) {
  const resourceResult = await tryReviewerResource("artifact-show", options);
  if (resourceResult) return resourceResult;
  return await tryContextCommand("artifact-show", options) || missingRun();
}

export async function runArtifactExportCommand(options: { run: string; step: string; file: string; force?: boolean }) {
  return await tryContextCommand("schema-export", options) || missingRun();
}

export async function exportArtifactBytes(bytes: Uint8Array, file: string, force: boolean, managedRoots: string[]): Promise<void> {
  const target = resolve(file);
  const parent = await realpath(dirname(target));
  try {
    if ((await lstat(target)).isSymbolicLink()) throw invalidInputField(`Artifact export target must not be a symbolic link: ${target}`, "symbolic_link", ["--file"]);
  } catch (error) {
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  for (const root of managedRoots) {
    const contained = (path: string, boundary: string) => {
      const child = relative(resolve(boundary), path);
      return !child || (!isAbsolute(child) && child !== ".." && !child.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`));
    };
    let resolvedRoot = resolve(root);
    try { resolvedRoot = await realpath(root); } catch (error) {
      if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
    }
    if (contained(target, root) || contained(join(parent, basename(target)), resolvedRoot)) throw invalidInputField("Export to a local working copy outside managed Run storage", "managed_path", ["--file"]);
  }
  if (!force) await writeFile(target, bytes, { flag: "wx" });
  else {
    // Replace the working-copy entry, not a possibly hard-linked managed inode.
    const temporary = join(parent, `.artifact-export.${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, bytes, { flag: "wx" });
      await rename(temporary, target);
    } finally { await rm(temporary, { force: true }); }
  }
}

export async function runArtifactContractShowCommand(options: RunArtifactShowOptions) {
  const resourceResult = await tryReviewerResource("artifact-contract", options);
  if (resourceResult) return resourceResult;
  return await graphCommand("contract-show", options) || refuseNonGraphRun(requireRunId(options.run));
}

export async function runReviewAssignmentShowCommand(options: AgentReviewAssignmentOptions) {
  requireBoundAssignment(options.assignment);
  const value = await agentReviewAssignmentDetailPayload() as z.input<typeof reviewerAssignment>;
  return commandFacts(() => reviewerAssignment.parse(value));
}

export async function runEnterSchemaCommand(schemaName: string | undefined, options: RunIdOptions) {
  return await tryContextCommand("schema-enter", { ...options, schemaName }) || missingRun();
}

export async function runSchemaShowCommand(options: RunSchemaShowOptions) {
  return await tryContextCommand("schema-show", options) || missingRun();
}

export async function runRepeatCommand(countValue: string, options: RunIdOptions) {
  return await tryContextCommand("schema-repeat", { ...options, count: countValue }) || missingRun();
}

export async function runSkipCommand(options: RunIdOptions) {
  return await tryContextCommand("schema-skip", options) || missingRun();
}

export async function runAbandonCommand(options: RunAbandonOptions) {
  return await tryContextCommand("abandon", options) || missingRun();
}

export async function runStatusCommand(options: RunIdOptions) {
  if (!options.run) return contextRunList(options);
  return await tryContextCommand("status", options) || missingRun();
}

function requireRunId(value: string | undefined): string {
  const runId = value?.trim();
  if (!runId) {
    throw invalidInputField("--run <id> is required", "required", ["--run"]);
  }
  return runId;
}

function missingRun(): never {
  throw invalidInputField("--run <id> is required", "required", ["--run"]);
}

function requireBoundAssignment(value: string | undefined): string {
  const assignmentId = value?.trim();
  if (!assignmentId) throw invalidInputField("--assignment <id> is required", "required", ["--assignment"]);
  const bound = process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID;
  if (!bound) throw failure("REVIEW_SESSION_INVALID", "Agent Review CLI requires an active ACP Review Session");
  if (assignmentId !== bound) throw failure("REVIEW_SESSION_INVALID", "review assignment does not match this Session");
  return assignmentId;
}

export async function runSchemaReportCommand(options: object) {
  const result = await tryContextCommand("schema-report", options);
  if (!result) throw invalidInputField("schema report requires a graph or free exploration Step", "required", ["--run"]);
  return result;
}
