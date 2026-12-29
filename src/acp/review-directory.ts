import { createHash } from "node:crypto";
import { lstat, mkdtemp, realpath, rm } from "node:fs/promises";

/** The directory component of a local session ID is independent of the Provider installation. */
export async function directoryIdentity(directory: string): Promise<string> {
  const info = await lstat(directory, { bigint: true });
  if (!info.isDirectory() || !info.ino || await realpath(directory) !== directory) throw new Error("directory unverified");
  return createHash("sha256").update(JSON.stringify([directory, String(info.dev), String(info.ino), String(info.birthtimeNs)])).digest("hex");
}

export async function createReviewDirectory(prefix: string) {
  const directory = await realpath(await mkdtemp(prefix));
  return { directory, identity: await directoryIdentity(directory) };
}

/** Older, opaque IDs provide no evidence that the directory still belongs to us. */
export function workspaceId(localId: string) {
  return /^([a-f0-9]{64}):/.exec(localId)?.[1];
}

/** Return the verified identity even if removal failed. A missing path needs no cleanup. */
export async function removeReviewDirectory(directory: string, identity?: string): Promise<{ identity?: string; error?: string }> {
  try {
    if (await directoryIdentity(directory) !== identity) return { error: "directory unverified" };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : { error: "directory unverified" };
  }
  try {
    await rm(directory, { recursive: true, force: true });
    return { identity };
  } catch (error) {
    return { identity, error: (error as NodeJS.ErrnoException).code ?? "removal failed" };
  }
}
