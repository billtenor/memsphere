import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { gitOutput } from "../git.js";

export type WorkspaceIdentity = {
  key: string;
  instanceKey: string;
  path: string;
  kind: "git" | "directory";
};

export async function resolveWorkspaceIdentity(cwd = process.cwd()): Promise<WorkspaceIdentity> {
  const path = await realpath(resolve(cwd));
  try {
    // Most commands resolve the workspace, often more than once. One Git process
    // answers all three questions in argument order; outside a work tree it fails
    // as a whole, like the first of the separate calls did.
    const output = await gitOutput(["rev-parse", "--show-toplevel", "--git-common-dir", "--git-dir"], path);
    const [topLevel, commonDirOutput, gitDirOutput] = output.split(/\r?\n/).map((line) => line.trimEnd());
    if (!topLevel || !commonDirOutput || !gitDirOutput) throw new Error(`git rev-parse returned an incomplete workspace identity: ${JSON.stringify(output)}`);
    const commonDir = await realpath(isAbsolute(commonDirOutput) ? commonDirOutput : resolve(path, commonDirOutput));
    const gitDir = await realpath(isAbsolute(gitDirOutput) ? gitDirOutput : resolve(path, gitDirOutput));
    return {
      key: `git:${normalizeKey(commonDir)}`,
      instanceKey: `git-worktree:${normalizeKey(gitDir)}`,
      path: await realpath(topLevel),
      kind: "git"
    };
  } catch {
    const key = `dir:${normalizeKey(path)}`;
    return { key, instanceKey: key, path, kind: "directory" };
  }
}

export async function resolveMainWorkspacePath(directory: string | WorkspaceIdentity = process.cwd()): Promise<string> {
  const workspace = typeof directory === "string" ? await resolveWorkspaceIdentity(directory) : directory;
  if (workspace.kind !== "git") throw new Error("Git main worktree is only available inside a Git repository");
  const output = await gitOutput(["worktree", "list", "--porcelain"], workspace.path);
  const first = output.split(/\r?\n/).find((line) => line.startsWith("worktree "));
  if (!first) throw new Error("Git did not report a main worktree");
  return realpath(first.slice("worktree ".length));
}

function normalizeKey(path: string): string {
  const normalized = resolve(path);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
