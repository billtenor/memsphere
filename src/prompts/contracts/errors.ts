import { z } from "zod";
import { validPublicCommand } from "./actions.js";
import type { CliCommand } from "../cli-command.js";
import { cliCommandSchema, nextAction } from "../cli-output.js";

export const publicCodes = new Set(`BINDING_COMMIT_UNCONFIRMED CONFIRMATION_REQUIRED CONFIRMATION_STALE CONTEXT_CONTROL_INCOMPLETE CONTEXT_CONTROL_PARTIAL_RELOCATION CONTEXT_RECORDS_UPGRADE_REQUIRED CONTEXT_STORE_SET_INACTIVE
STORE_BINDING_CONFLICT STORE_BINDING_EDIT_FORBIDDEN STORE_BINDING_LEDGER_INVALID STORE_BINDINGS_UPGRADE_BLOCKED STORE_CREDENTIAL_CHANGED STORE_LOCATION_CHANGED STORE_PROVIDED_BY_STORE_SET
STORE_SET_ACTIVE STORE_SET_CONFLICT STORE_SET_INVALID STORE_SET_MIGRATION_REQUIRED STORE_SET_MODEL_CONVERSION_REQUIRED STORE_SET_NOT_ACTIVE STORE_SET_NOT_FOUND STORE_SET_PARAMETERS_MISSING STORE_SET_READ_ONLY STORE_SET_RENDER_FAILED STORE_SET_TEMPLATE_INVALID UNUSED_PARAMETER
ARCHIVE_MOVE_INCOMPLETE ARCHIVE_RUN_BUSY ARCHIVE_STORE_INACTIVE ARCHIVE_STORE_UNAVAILABLE STORE_SET_MIGRATE_INCOMPLETE STORE_SET_MIGRATE_UNSUPPORTED
AGENT_SESSION_REQUIRED ALREADY_EXISTS ALREADY_SUBMITTED AMBIGUOUS_REFERENCE AMBIGUOUS_RUN
APP_CONFIG_CONFLICT APP_CONFIG_REVISION_REQUIRED APP_DISABLED APP_MODEL_READ_ONLY APP_NOT_FOUND APP_OPERATION_FAILED APP_PROJECT_NOT_FOUND APP_READ_ONLY_SOURCE APP_SETTINGS_ERROR APP_SETTINGS_READ_ONLY
APP_ALREADY_INSTALLED APP_CONFIG_CHANGED APP_CONFIG_INVALID APP_DEPENDED_ON APP_ID_MISMATCH APP_INSTALL_PENDING APP_MEMORY_CONFLICT APP_MEMORY_INVALID APP_MODEL_CONFLICT APP_NOT_READY APP_PACKAGE_CONFLICT APP_PENDING_CONFLICT APP_UNCOMMITTED_CHANGES APP_VIEW_CONFLICT CLI_CONFLICT
ARTIFACT_CONTRACT_MISMATCH ARTIFACT_VALIDATION_FAILED BUSINESS_RECEIPT_SAVE_FAILED BUSINESS_WRITE_RECOVERY_REQUIRED BUSINESS_WRITE_UNCONFIRMED CHANGESET_WRITE_BUSY CHECKPOINT_CONFLICT MEMORY_CHECKPOINT_INVALID CONFLICT CONTENT_CHANGED CONTENT_INVALID CONTENT_TYPE_MISMATCH CONTENT_TYPE_UNSUPPORTED CONTROL_PLANE_REQUIRED DATA_DELETED DATA_VALIDATION_FAILED
DEPENDENCY_CYCLE EMBEDDED_CHANGE_AMBIGUOUS EMBEDDED_CLAIM_WRITE_FAILED EMBEDDED_CONTEXT_BUSY EXAMPLE_RELOCATION_CONFLICT EXAMPLE_RELOCATION_FAILED FLOW_MEMORY_RETIRED FLOW_RUN_RETIRED GRAPH_AUTOMATIC_LIMIT GRAPH_CONDITION_FAILED GRAPH_CONDITION_TYPE GRAPH_CONTEXT_CONFLICT GRAPH_INCOMPLETE GRAPH_SOURCE_UNAVAILABLE HUMAN_CONFIRMATION_REQUIRED INCOMPLETE_ARTIFACT INITIALIZATION_INCOMPLETE INPUT_INVALID INPUT_UNREADABLE
CONTEXT_CONTINUITY_UNSUPPORTED INTERNAL_ERROR INVALID_ARGUMENT INVALID_CURSOR INVALID_DATA INVALID_INPUT INVALID_REVIEWER INVALID_REVIEW_RULES INVALID_STATE LOCK_TIMEOUT MEMORY_CHANGED MEMORY_FROZEN MEMORY_PUBLISH_BUSY MEMORY_REPAIR_BUSY MEMORY_REPAIR_CONFLICT MODEL_ARTIFACT_TARGET_CHANGED MODEL_DEFINITION_HASH_MISMATCH MODEL_DEFINITION_INVALID MODEL_ID_INVALID
MODEL_IMPORT_CLEANUP_REQUIRED MODEL_INCOMPATIBLE MODEL_IN_USE MODEL_NOT_FOUND MODEL_NOT_REGISTERED MODEL_OPERATION_BUSY MODEL_OPERATION_CONFLICT MODEL_OPERATION_DAMAGED MODEL_OPERATION_PENDING MODEL_PACKAGE_CONFLICT MODEL_PACKAGE_NAME_CONFLICT MODEL_PACKAGE_NOT_FOUND MODEL_READ_CONFLICT MODEL_RECOVERY_REQUIRED MODEL_REFERENCE_INVALID MODEL_REFERENCE_UNSUPPORTED MODEL_REGISTRATION_INVALID MODEL_REGISTRATION_MIGRATION_REQUIRED MODEL_RUNTIME_UNSUPPORTED
NOTIFICATION_READ_RECEIPT_FAILED NOT_FOUND NO_TAG_MATCH OUTPUT_EXISTS OUTPUT_LIMIT_EXCEEDED OUTPUT_PIPE_CLOSED OUTPUT_PUBLISH_FAILED OUTPUT_PUBLISH_UNSUPPORTED OUTPUT_RENDER_FAILED PERMISSION_DENIED PROCESS_IDENTITY_CHANGED PROCESS_IDENTITY_UNAVAILABLE PROCESS_TERMINATION_PENDING PROJECT_PREPARATION_PENDING RECOVERY_CONFLICT RECOVERY_REQUIRED REVIEWER_REQUIRED REVIEW_CONFIGURATION_REQUIRED REVIEW_CONFLICT REVIEW_CONTEXT_INVALID REVIEW_IDENTITY_CONFLICT REVIEW_NOT_READY REVIEW_PROTOCOL_UNSUPPORTED REVIEW_RESOURCE_DENIED REVIEW_RULES_REQUIRED REVIEW_SESSION_DENIED REVIEW_SESSION_INVALID RUNNER_VOTE_IN_SELF_CHECK
INVALID_PATCH INVALID_PATH INVALID_STORE_METADATA MODEL_REFLECTION_UNSUPPORTED PATCH_TEST_FAILED SCHEMA_OPTIONAL_INVALID TOS_CREDENTIALS_ERROR VALUE_TOO_LARGE
RUN_CHANGING RUN_EXPORT_INVALID SNAPSHOT_CLAIM_CORRUPTED SNAPSHOT_CONTENT_REF_UNSUPPORTED SNAPSHOT_CUT_INVALID SNAPSHOT_NOT_A_SNAPSHOT SNAPSHOT_PROJECT_NOT_FOUND SNAPSHOT_REQUEST_CONFLICT SNAPSHOT_RESULT_UNKNOWN SNAPSHOT_SOURCE_CORRUPT SNAPSHOT_SOURCE_NOT_FOUND SNAPSHOT_STORE_SET_CHANGED SNAPSHOT_STORE_SET_INVALID
REVISION_CONFLICT REVISION_OVERFLOW REVISION_SUMMARY_REQUIRED RUN_FINISHED RUN_RUNNING SCHEMA_CONTRACT_VERSION_UNSUPPORTED SCHEMA_INCOMPLETE SCHEMA_POSITION_CHANGED SCHEMA_RECOVERY_REQUIRED SESSION_CONTEXT_CONFLICT SHARED_STORE_LOCK_REENTRY STEP_FINISHED STEP_NOT_RUNNING STEP_SUPERSEDED STORE_CHANGED STORE_CLEANUP_REQUIRED STORE_INCOMPATIBLE STORE_MODEL_MISMATCH STORE_NOT_FOUND STORE_PATH_CONFLICT SYSTEM_MODEL_CONFLICT SYSTEM_MODEL_READ_ONLY SYSTEM_STORE_FORBIDDEN TARGET_FINISHED UNAUTHORIZED UNSUPPORTED_CAPABILITY VIEW_UNAVAILABLE`.split(/\s+/));


const id = z.string().min(1);
const optional = id.optional();
const count = z.number().int().nonnegative();
const run = z.object({ runId: id, stepId: optional, artifactId: optional }).strict();
const dataConflict = z.object({ id: optional, expectedRevision: optional, actualRevision: optional }).strict();
const model = z.object({ modelRef: optional, path: optional }).strict();
const change = z.object({ changeId: id }).strict();
const idList = z.array(id).max(10);
const publishFailure = z.object({
  stage: z.enum(["inspect", "create", "write", "sync", "close", "link"]).optional(),
  cause: optional, temporaryPath: optional
}).strict();
const memoryPaths = z.object({ paths: z.array(id).max(10) }).strict();
const appOperation = z.object({ app: id, operation: z.enum(["install", "upgrade", "uninstall"]) }).strict();
const diagnostics = z.array(z.object({ code: id, path: z.array(id).optional() }).strict()).max(10);
const detailsByCode: Record<string, z.ZodTypeAny> = {
  ALREADY_EXISTS: run, STEP_SUPERSEDED: run, STEP_FINISHED: run,
  REVISION_CONFLICT: z.union([run, dataConflict]),
  DATA_DELETED: z.object({ revision: id }).strict(),
  MODEL_DEFINITION_INVALID: model, MODEL_RUNTIME_UNSUPPORTED: model,
  MODEL_IN_USE: z.object({ storeIds: idList }).strict(),
  SYSTEM_MODEL_CONFLICT: z.object({ systemModelConflicts: z.array(z.object({ model: id, file: id }).strict()).max(10) }).strict(),
  DATA_VALIDATION_FAILED: z.object({ data: z.array(z.object({
    storeId: id, checked: count, failureCount: count, failures: z.array(z.object({ id }).strict()).max(10)
  }).strict()).max(10) }).strict(),
  INVALID_ARGUMENT: z.union([z.object({ protocol: z.literal("graph") }).strict(), z.object({ diagnostics }).strict()]),
  ARTIFACT_VALIDATION_FAILED: z.object({ correctable: z.boolean(), issueCount: count,
    diagnostics: z.array(z.object({ code: id, field: optional }).strict()).max(10) }).strict(),
  HUMAN_CONFIRMATION_REQUIRED: z.object({ runId: id }).strict(),
  AMBIGUOUS_REFERENCE: z.object({ candidateReferences: idList }).strict(),
  EMBEDDED_CHANGE_AMBIGUOUS: z.object({ candidateIds: idList }).strict(),
  CHECKPOINT_CONFLICT: change, MEMORY_CHECKPOINT_INVALID: change,
  BUSINESS_RECEIPT_SAVE_FAILED: run, BUSINESS_WRITE_RECOVERY_REQUIRED: run, BUSINESS_WRITE_UNCONFIRMED: run,
  SCHEMA_RECOVERY_REQUIRED: run, EMBEDDED_CLAIM_WRITE_FAILED: change.extend({ checkpointDigest: optional }),
  OUTPUT_RENDER_FAILED: z.object({ savedId: id }).strict(),
  // The failing publish stage, the OS error code, and the command's own temporary file when its removal failed.
  OUTPUT_PUBLISH_FAILED: publishFailure, OUTPUT_PUBLISH_UNSUPPORTED: publishFailure, OUTPUT_EXISTS: publishFailure,
  INPUT_UNREADABLE: z.object({ cause: optional }).strict(),
  NOT_FOUND: z.object({ runId: id }).strict(),
  RUNNER_VOTE_IN_SELF_CHECK: run,
  ARCHIVE_MOVE_INCOMPLETE: z.object({ runId: id, operation: z.enum(["archive", "restore", "migrate"]), reason: id }).strict(),
  STORE_SET_MIGRATE_UNSUPPORTED: z.object({ reason: id }).strict(),
  STORE_SET_MIGRATE_INCOMPLETE: z.object({ from: id, to: id, reason: id, stores: z.array(z.object({
    storeId: id, copied: count, existing: count, conflicts: count, conflictIds: z.array(id).max(20).optional() }).strict()) }).strict(),
  // The template picks the single next step: an App's Memory names the App, a Project file its location.
  FLOW_MEMORY_RETIRED: z.object({ reference: optional, path: optional, app: optional }).strict(),
  FLOW_RUN_RETIRED: z.object({ runId: id, state: z.enum(["running", "finished", "archived"]) }).strict(),
  // App operations: the unfinished operation to retry, the Apps that depend on this one, the Memory files involved.
  APP_INSTALL_PENDING: appOperation, APP_PENDING_CONFLICT: appOperation,
  APP_ALREADY_INSTALLED: z.object({ app: id }).strict(), APP_ID_MISMATCH: z.object({ app: id }).strict(),
  APP_DEPENDED_ON: z.object({ apps: idList }).strict(),
  APP_MEMORY_CONFLICT: z.object({ path: id }).strict(), APP_MEMORY_INVALID: memoryPaths, APP_UNCOMMITTED_CHANGES: memoryPaths
};
const recoveryCodes = new Set(["OUTPUT_RENDER_FAILED", "ALREADY_EXISTS", "STEP_SUPERSEDED", "STEP_FINISHED", "REVISION_CONFLICT",
  "BUSINESS_RECEIPT_SAVE_FAILED", "BUSINESS_WRITE_RECOVERY_REQUIRED", "BUSINESS_WRITE_UNCONFIRMED", "SCHEMA_RECOVERY_REQUIRED", "EMBEDDED_CLAIM_WRITE_FAILED", "NOT_FOUND", "RUNNER_VOTE_IN_SELF_CHECK", "ARCHIVE_MOVE_INCOMPLETE"]);
// Saved operations may only point to a known inspection. Options that publish a
// file, change state or select a private implementation never belong here.
function readOnlyRecovery(command: CliCommand): boolean {
  const words: string[] = [];
  const flags = new Set<string>();
  const valued = new Set(["--project", "--store", "--output", "--run", "--step", "--review",
    "--round", "--artifact", "--assignment", "--checkpoint", "--part", "--memory-root", "--query", "--app", "--external", "--comment"]);
  for (let i = 0; i < command.args.length; i++) {
    const arg = command.args[i];
    if (!arg.startsWith("-")) { words.push(arg); continue; }
    if (flags.has(arg)) return false;
    flags.add(arg);
    if (arg === "--all" || arg === "--metadata-only") continue;
    if (!valued.has(arg) || !command.args[i + 1] || command.args[++i].startsWith("-")) return false;
  }
  if (!validPublicCommand(command)) return false;
  const route = words.join(" ");
  if (["run show", "run step show", "run review show", "run artifact show", "run schema show", "run review wait status",
    "run external show", "run binding show", "run review assignment show", "continue show", "continue schema show", "continue review show", "continue step show"].includes(route)) return true;
  if (["daemon status", "view status", "archive list", "data store list", "data store-set list", "model list", "project list"].includes(route)) return true;
  if (words.length === 4 && words.slice(0, 3).join(" ") === "data store-set read") return true;
  if (words.length === 4 && words.slice(0, 3).join(" ") === "data store read") return true;
  if (words.length === 3 && ["cli show", "model read"].includes(words.slice(0, 2).join(" "))) return true;
  if (route === "validate") return flags.has("--memory-root");
  if (words.length === 3 && ["project show", "app show", "data has"].includes(words.slice(0, 2).join(" "))) return true;
  if (words.length === 3 && words[0] === "data" && words[1] === "read") return flags.has("--metadata-only");
  return words.length === 4 && words.slice(0, 3).join(" ") === "memory change show" && flags.has("--checkpoint");
}

export function acceptsPublicError(input: { code: string; details?: unknown; nextAction?: unknown }): boolean {
  if (!publicCodes.has(input.code) || Object.keys(input).some(key => !["code", "details", "nextAction"].includes(key))) return false;
  if (input.details !== undefined && !detailsByCode[input.code]?.safeParse(input.details).success) return false;
  if (input.nextAction === undefined) return true;
  if (!input.details) return false;
  if (input.code === "HUMAN_CONFIRMATION_REQUIRED") {
    const checked = nextAction.safeParse(input.nextAction);
    return checked.success && checked.data?.kind === "human_confirmation" && (!checked.data.resume || validPublicCommand(checked.data.resume));
  }
  const command = cliCommandSchema.safeParse(input.nextAction);
  if (!recoveryCodes.has(input.code) || !command.success || !validPublicCommand(command.data)) return false;
  return !["OUTPUT_RENDER_FAILED", "NOT_FOUND", "RUNNER_VOTE_IN_SELF_CHECK"].includes(input.code) || readOnlyRecovery(command.data);
}
