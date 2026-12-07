import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type GitResult = { stdout: string; stderr: string };

export async function runGit(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean; preserveStdout?: boolean } = {}
): Promise<GitResult> {
  try {
    const result = await execFileAsync("git", args, {
      cwd: options.cwd,
      env: options.env,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    });
    return { stdout: options.preserveStdout ? result.stdout : result.stdout.trimEnd(), stderr: result.stderr.trim() };
  } catch (error) {
    if (isExecError(error) && "code" in error && error.code === "ENOENT") throw missingGitError(error);
    if (options.allowFailure && isExecError(error)) {
      return { stdout: String(error.stdout ?? "").trimEnd(), stderr: String(error.stderr ?? "").trim() };
    }
    const detail = isExecError(error) ? String(error.stderr || error.message).trim() : String(error);
    throw new Error(`git ${args[0] ?? "command"} failed${detail ? `: ${detail}` : ""}`, { cause: error });
  }
}

export async function gitHashObject(source: Uint8Array, cwd?: string, path?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile("git", ["hash-object", ...(path ? [`--path=${path}`] : []), "--stdin"], {
      cwd,
      encoding: "utf8",
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout.trimEnd());
        return;
      }
      if (error.code === "ENOENT") {
        reject(missingGitError(error));
        return;
      }
      const detail = String(stderr || error.message).trim();
      reject(new Error(`git hash-object failed${detail ? `: ${detail}` : ""}`, { cause: error }));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(Buffer.from(source));
  });
}

export function missingGitMessage(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32"
    ? "Git is required but was not found. Install Git for Windows, reopen PowerShell, CMD, or Git Bash, and ensure git is available on PATH."
    : "Git is required but was not found. Install Git and ensure it is available on PATH.";
}

export async function gitOutput(args: string[], cwd?: string): Promise<string> {
  return (await runGit(args, { cwd })).stdout;
}

export async function gitOutputRaw(args: string[], cwd?: string): Promise<string> {
  return (await runGit(args, { cwd, preserveStdout: true })).stdout;
}

function isExecError(error: unknown): error is Error & { code?: string; stdout?: string; stderr?: string } {
  return error instanceof Error;
}

function missingGitError(error: unknown): Error {
  return new Error(missingGitMessage(), { cause: error });
}

/** Read committed files through one Git process instead of one process per file.
 * Each object is `<revision>:<path>`; contents keep the request order and are
 * returned exactly as committed. Any missing or non-file object fails the read. */
export async function gitReadCommittedFiles(objects: readonly string[], cwd?: string): Promise<string[]> {
  if (objects.length === 0) return [];
  const invalid = objects.find((object) => /[\r\n]/.test(object));
  if (invalid !== undefined) throw new Error(`git cat-file cannot read an object name containing a line break: ${JSON.stringify(invalid)}`);
  const output = await new Promise<Buffer>((resolve, reject) => {
    const child = execFile("git", ["cat-file", "--batch"], {
      cwd,
      encoding: "buffer",
      // Keep the previous per-file output bound for each requested file.
      maxBuffer: 10 * 1024 * 1024 * objects.length,
      windowsHide: true
    }, (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout);
        return;
      }
      if ("code" in error && error.code === "ENOENT") {
        reject(missingGitError(error));
        return;
      }
      const detail = String(stderr || error.message).trim();
      reject(new Error(`git cat-file failed${detail ? `: ${detail}` : ""}`, { cause: error }));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(objects.map((object) => `${object}\n`).join(""));
  });
  return parseCommittedFiles(output, objects);
}

/** Parse `git cat-file --batch` output for the requested objects, in order. */
export function parseCommittedFiles(output: Buffer, objects: readonly string[]): string[] {
  const contents: string[] = [];
  let offset = 0;
  for (const object of objects) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) throw new Error(`git cat-file returned no result for ${object}`);
    const header = output.toString("utf8", offset, headerEnd);
    const match = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!match) throw new Error(`git cat-file could not read file ${object}: ${header}`);
    const start = headerEnd + 1, end = start + Number(match[1]);
    if (end >= output.length || output[end] !== 0x0a) throw new Error(`git cat-file returned incomplete content for ${object}`);
    contents.push(output.toString("utf8", start, end));
    offset = end + 1;
  }
  if (offset !== output.length) throw new Error("git cat-file returned more results than requested");
  return contents;
}

export type GitWorkingTreeStatus = {
  /** Current branch name, or empty when HEAD is detached (as `git branch --show-current`). */
  branch: string;
  /** Current commit, or empty before the first commit. */
  head: string;
  /** Paths with staged, unstaged, unmerged or untracked changes, including both sides of a rename. */
  changedPaths: Set<string>;
};

/** Read branch, HEAD and working tree changes through one Git process. */
export async function gitWorkingTreeStatus(cwd?: string): Promise<GitWorkingTreeStatus> {
  return parseWorkingTreeStatus(await gitOutputRaw(["status", "--porcelain=v2", "--branch", "--no-ahead-behind", "-z"], cwd));
}

/** Parse `git status --porcelain=v2 --branch -z`. */
export function parseWorkingTreeStatus(output: string): GitWorkingTreeStatus {
  const status: GitWorkingTreeStatus = { branch: "", head: "", changedPaths: new Set() };
  const records = output.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.startsWith("# branch.head ")) {
      const branch = record.slice("# branch.head ".length);
      status.branch = branch === "(detached)" ? "" : branch;
    } else if (record.startsWith("# branch.oid ")) {
      const head = record.slice("# branch.oid ".length);
      status.head = head === "(initial)" ? "" : head;
    } else if (record.startsWith("1 ")) {
      status.changedPaths.add(fieldsAfter(record, 8));
    } else if (record.startsWith("2 ")) {
      status.changedPaths.add(fieldsAfter(record, 9));
      // A rename or copy is followed by its original path as a separate record.
      status.changedPaths.add(records[++index] ?? "");
    } else if (record.startsWith("u ")) {
      status.changedPaths.add(fieldsAfter(record, 10));
    } else if (record.startsWith("? ")) {
      status.changedPaths.add(record.slice(2));
    }
  }
  status.changedPaths.delete("");
  return status;
}

function fieldsAfter(record: string, count: number): string {
  let offset = 0;
  for (let field = 0; field < count; field++) {
    offset = record.indexOf(" ", offset) + 1;
    if (offset === 0) throw new Error(`git status returned an invalid entry: ${record}`);
  }
  return record.slice(offset);
}
