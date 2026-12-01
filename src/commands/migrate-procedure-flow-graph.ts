import { randomUUID } from "node:crypto";
import { link, lstat, open, readFile, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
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
  beforeLink?: (temporaryPath: string) => Promise<void> | void;
  link?: (from: string, to: string) => Promise<void>;
  unlink?: (path: string) => Promise<void>;
};

export type PublishOptions = { signal?: AbortSignal; hooks?: PublishHooks };

export class ProcedureFlowGraphError extends Error {
  constructor(readonly code: "INPUT_UNREADABLE" | "OUTPUT_EXISTS" | "OUTPUT_PUBLISH_UNSUPPORTED" | "OUTPUT_PUBLISH_FAILED",
    message: string, readonly details?: { temporaryPath?: string }, options?: { cause?: unknown }) {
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
    throw new ProcedureFlowGraphError("INPUT_UNREADABLE", `Cannot read ${input}`, undefined, { cause: error });
  }
  await assertOutputAbsent(out);

  const result = convertFlowProcedureToGraph(sourceText);
  if (result.status === "blocked") {
    process.exitCode = 1;
    const defect = result.issues.some(issue => issue.code === "conversion_defect");
    const rerun = defect ? undefined : rerunCommand(input, out);
    return commandFacts(() => ({
      status: "blocked", input, issueCount: result.issues.length, issues: result.issues.map(publicIssue),
      noticeCount: result.notices.length, notices: result.notices.map(publicNotice), ...(rerun ? { nextAction: rerun } : {})
    }));
  }
  if (result.status === "skipped") {
    return commandFacts(() => ({
      status: "skipped", input, issueCount: 0, issues: [], noticeCount: result.notices.length, notices: result.notices.map(publicNotice)
    }));
  }

  const leftover = await publishNewFile(out, result.outputText, publish);
  const notices: ProcedureFlowGraphNotice[] = leftover
    ? [...result.notices, { code: "temporary_file_left", paths: [leftover] }]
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
    throw new ProcedureFlowGraphError("OUTPUT_PUBLISH_FAILED", `Cannot inspect ${out}`, undefined, { cause: error });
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
export async function publishNewFile(out: string, content: string, options: PublishOptions = {}): Promise<string | undefined> {
  const hooks = options.hooks ?? {};
  // Fixed length, independent of the target name, so near-limit file names still publish.
  const temporaryPath = join(dirname(out), `.migrate-${randomUUID()}.tmp`);
  let created = false;
  let committed = false;
  try {
    const handle = await open(temporaryPath, "wx", 0o644).catch(error => {
      throw new ProcedureFlowGraphError("OUTPUT_PUBLISH_FAILED", `Cannot create a temporary file next to ${out}`, undefined, { cause: error });
    });
    created = true;
    try {
      await hooks.beforeWrite?.();
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await hooks.beforeLink?.(temporaryPath);
    options.signal?.throwIfAborted();
    try {
      await (hooks.link ?? link)(temporaryPath, out);
    } catch (error) {
      if (isCode(error, "EEXIST")) throw new ProcedureFlowGraphError("OUTPUT_EXISTS", `${out} appeared while publishing; it was left untouched`, undefined, { cause: error });
      if (isCode(error, "ENOTSUP") || isCode(error, "EOPNOTSUPP") || isCode(error, "ENOSYS")) {
        throw new ProcedureFlowGraphError("OUTPUT_PUBLISH_UNSUPPORTED", `The file system of ${dirname(out)} does not support hard links`, undefined, { cause: error });
      }
      throw new ProcedureFlowGraphError("OUTPUT_PUBLISH_FAILED", `Cannot publish ${out}: ${(error as Error).message}`, undefined, { cause: error });
    }
    committed = true;
  } catch (error) {
    if (created && !(await removeQuietly(temporaryPath, hooks))) {
      const failure = error instanceof ProcedureFlowGraphError ? error
        : new ProcedureFlowGraphError("OUTPUT_PUBLISH_FAILED", `Cannot publish ${out}: ${(error as Error).message}`, undefined, { cause: error });
      throw new ProcedureFlowGraphError(failure.code, failure.message, { temporaryPath }, { cause: failure.cause });
    }
    if (error instanceof ProcedureFlowGraphError) throw error;
    throw new ProcedureFlowGraphError("OUTPUT_PUBLISH_FAILED", `Cannot publish ${out}: ${(error as Error).message}`, undefined, { cause: error });
  }
  return committed && !(await removeQuietly(temporaryPath, hooks)) ? temporaryPath : undefined;
}

async function removeQuietly(path: string, hooks: PublishHooks): Promise<boolean> {
  try {
    await (hooks.unlink ?? unlink)(path);
    return true;
  } catch (error) {
    return isCode(error, "ENOENT");
  }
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
  return { code: notice.code, paths: [...notice.paths] };
}

function isCode(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === code);
}

