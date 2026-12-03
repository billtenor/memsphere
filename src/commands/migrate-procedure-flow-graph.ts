import { randomUUID } from "node:crypto";
import { link, lstat, open, readFile, unlink } from "node:fs/promises";
import path, { isAbsolute } from "node:path";
import { validPublicCommand } from "../prompts/contracts/actions.js";
import { cliCommand, commandFacts, savedResult } from "./output.js";
import { convertFlowProcedureToGraph, type ProcedureFlowGraphNotice } from "../migration/procedure-flow-graph.js";
import type { ConversionIssue } from "../migration/flow-graph-conversion.js";

/**
 * `memsphere migrate procedure-flow-graph <input> --out <file>`: converts one flow Procedure YAML file into a
 * new graph Procedure YAML file. It needs no Project and never overwrites an existing path.
 *
 * Kept apart from commands/migrate.ts on purpose: that module loads the legacy flow migrations, which import
 * the flow runtime this command must not depend on.
 */

export type ProcedureFlowGraphOptions = { out?: string };

/** Test-only fault points; production callers never pass them. */
export type PublishHooks = {
  beforeWrite?: () => Promise<void> | void;
  beforeSync?: () => Promise<void> | void;
  /** Runs before the real close; a throw is reported as a close failure while the handle is still closed. */
  beforeClose?: () => Promise<void> | void;
  beforeLink?: (temporaryPath: string) => Promise<void> | void;
  link?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
};

/** Where publishing failed, exposed publicly together with the operating system's error code. */
export type PublishStage = "inspect" | "create" | "write" | "sync" | "close" | "link";
export type PublishFailureDetails = { stage?: PublishStage; cause?: string; temporaryPath?: string };

export type PublishOptions = { signal?: AbortSignal; hooks?: PublishHooks };

export class ProcedureFlowGraphError extends Error {
  constructor(readonly code: "INPUT_UNREADABLE" | "OUTPUT_EXISTS" | "OUTPUT_PUBLISH_UNSUPPORTED" | "OUTPUT_PUBLISH_FAILED",
    message: string, readonly details?: PublishFailureDetails, options?: { cause?: unknown }) {
    super(message, options);
  }
}

export async function migrateProcedureFlowGraphCommand(input: string, options: ProcedureFlowGraphOptions, publish: PublishOptions = {}) {
  const out = options.out;
  if (!out) throw Object.assign(new Error("required: --out"), { code: "INVALID_ARGUMENT", issues: [{ code: "required", path: ["--out"] }] });
  let sourceText: string;
  try {
    sourceText = await readFile(input, "utf8");
  } catch (error) {
    throw new ProcedureFlowGraphError("INPUT_UNREADABLE", `Cannot read ${input}`, { cause: errorCode(error) }, { cause: error });
  }
  await assertOutputAbsent(out);

  const result = convertFlowProcedureToGraph(sourceText);
  if (result.status === "blocked") {
    process.exitCode = 1;
    return commandFacts(() => blockedReceipt(result, input, out));
  }
  if (result.status === "skipped") {
    return commandFacts(() => ({
      status: "skipped", input, issueCount: 0, issues: [], noticeCount: result.notices.length, notices: result.notices.map(publicNotice)
    }));
  }

  const leftover = await publishNewFile(out, result.outputText, publish);
  const notices: ProcedureFlowGraphNotice[] = leftover
    ? [...result.notices, { code: "temporary_file_left", message: "The output was published, but this temporary file created by the command could not be removed; it is safe to delete.", paths: [leftover] }]
    : result.notices;
  return commandFacts(() => ({
    status: "ready", input, out, syntax: result.syntax, issueCount: 0, issues: [],
    noticeCount: notices.length, notices: notices.map(publicNotice)
  }), { saved: savedResult(out) });
}

async function assertOutputAbsent(out: string): Promise<void> {
  try {
    await lstat(out);
  } catch (error) {
    if (isCode(error, "ENOENT")) return;
    throw failure(error, "inspect", out);
  }
  throw new ProcedureFlowGraphError("OUTPUT_EXISTS", `${out} already exists; nothing was written`);
}

/**
 * Publishes `content` as a new file at `out` without ever replacing an existing directory entry.
 * The commit point is the hard link: before it nothing exists at `out`; after it the file is complete.
 *
 * Supported concurrency boundary: `out` is never overwritten (link is atomic and refuses existing entries)
 * and the temporary file is created exclusively under a random name. Deliberate tampering with that private
 * temporary file by another process during the command is outside this single-file command's threat model.
 *
 * Returns the temporary path when it could not be removed after a successful commit.
 */
/**
 * The temporary file's path: the target with only its final name replaced. The prefix stays exactly as written, so
 * "..", symbolic links and Windows drive-relative forms such as C:graph.yaml resolve to the target's own directory.
 * A fixed-length name keeps near-limit target names publishable.
 */
export function temporarySibling(out: string, name: string, paths: Pick<typeof path, "basename" | "sep"> = path): string {
  const base = paths.basename(out);
  return base && out.endsWith(base) ? `${out.slice(0, out.length - base.length)}${name}` : `${out}${paths.sep}${name}`;
}

export async function publishNewFile(out: string, content: string, options: PublishOptions = {}): Promise<string | undefined> {
  const hooks = options.hooks ?? {};
  const temporaryPath = temporarySibling(out, `.migrate-${randomUUID()}.tmp`);
  let created = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o644).catch(error => { throw failure(error, "create", out); });
    created = true;
    // The first failure is the one reported; a later close failure never hides it.
    let primary: ProcedureFlowGraphError | undefined;
    let stage: PublishStage = "write";
    try {
      await hooks.beforeWrite?.();
      await handle.writeFile(content, "utf8");
      stage = "sync";
      await hooks.beforeSync?.();
      await handle.sync();
    } catch (error) {
      primary = failure(error, stage, out);
    }
    try {
      try { await hooks.beforeClose?.(); } finally { await handle.close(); }
    } catch (error) {
      primary ??= failure(error, "close", out);
    }
    if (primary) throw primary;
    await hooks.beforeLink?.(temporaryPath);
    try {
      options.signal?.throwIfAborted();
      await (hooks.link ?? link)(temporaryPath, out);
    } catch (error) {
      throw failure(error, "link", out);
    }
  } catch (error) {
    const reported = error instanceof ProcedureFlowGraphError ? error : failure(error, "link", out);
    if (created && !(await removeQuietly(temporaryPath, hooks))) {
      throw new ProcedureFlowGraphError(reported.code, reported.message, { ...reported.details, temporaryPath }, { cause: reported.cause });
    }
    throw reported;
  }
  // Committed: a cleanup failure no longer changes the result.
  return (await removeQuietly(temporaryPath, hooks)) ? undefined : temporaryPath;
}

/** Maps an operating-system failure to its public code, keeping the stage and the system error code. */
function failure(error: unknown, stage: PublishStage, out: string): ProcedureFlowGraphError {
  const cause = errorCode(error);
  const details = { stage, cause };
  if (stage === "link" && cause === "EEXIST") return new ProcedureFlowGraphError("OUTPUT_EXISTS", `${out} appeared while publishing; it was left untouched`, details, { cause: error });
  if (stage === "link" && (cause === "ENOTSUP" || cause === "EOPNOTSUPP" || cause === "ENOSYS")) {
    return new ProcedureFlowGraphError("OUTPUT_PUBLISH_UNSUPPORTED", `The file system of ${path.dirname(out)} does not support hard links`, details, { cause: error });
  }
  return new ProcedureFlowGraphError("OUTPUT_PUBLISH_FAILED", `Cannot publish ${out} (${stage}: ${cause})`, details, { cause: error });
}

function errorCode(error: unknown): string {
  const code = error && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,39}$/.test(code)) return code;
  return error instanceof Error && error.name === "AbortError" ? "ABORT_ERR" : "UNKNOWN";
}

async function removeQuietly(path: string, hooks: PublishHooks): Promise<boolean> {
  try {
    await (hooks.unlink ?? unlink)(path);
    return true;
  } catch (error) {
    return isCode(error, "ENOENT");
  }
}

/**
 * The public receipt of a blocked conversion. Every issue is listed; the rerun action is offered only when fixing the
 * input can help (no converter defect) and it forms a valid public command.
 */
export function blockedReceipt(result: { issues: ConversionIssue[]; notices: ProcedureFlowGraphNotice[] }, input: string, out: string) {
  const defect = result.issues.some(issue => issue.code === "conversion_defect");
  const rerun = defect ? undefined : rerunCommand(input, out);
  return {
    status: "blocked", input, issueCount: result.issues.length, issues: result.issues.map(publicIssue),
    noticeCount: result.notices.length, notices: result.notices.map(publicNotice), ...(rerun ? { nextAction: rerun } : {})
  };
}

/** The rerun action is offered only when it is a valid public command; issues are listed regardless. */
function rerunCommand(input: string, out: string) {
  const command = cliCommand(["migrate", "procedure-flow-graph", optionSafe(input), "--out", optionSafe(out)]);
  return validPublicCommand(command) ? command : undefined;
}

function optionSafe(path: string): string {
  return !isAbsolute(path) && path.startsWith("-") ? `./${path}` : path;
}

function publicIssue(issue: ConversionIssue) {
  return { code: issue.code, path: issue.path, ...(issue.detail ? { detail: issue.detail } : {}) };
}

function publicNotice(notice: ProcedureFlowGraphNotice) {
  return { code: notice.code, message: notice.message, paths: [...notice.paths] };
}

function isCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code);
}
