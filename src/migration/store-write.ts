import { createHash } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MemsphereConfig } from "../config.js";

export type MigrationSourceFile = {
  path: string;
  absolutePath: string;
  sha256: string;
};

export async function withMemoryStoreMigrationLock<T>(
  config: MemsphereConfig,
  migration: string,
  work: () => Promise<T>
): Promise<T> {
  const lockPath = join(config.scopeRoot, "migrations", "memory-store.lock");
  await mkdir(dirname(lockPath), { recursive: true });
  const lock = await open(lockPath, "wx").catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "EEXIST") {
      throw Object.assign(new Error(`Another Memory migration is already running: ${lockPath}`), { code: "CONFLICT" });
    }
    throw error;
  });

  try {
    return await work();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Name the migration in the message but keep the public code and diagnostics of what refused it.
    const { code, issues, details } = (error && typeof error === "object" ? error : {}) as { code?: unknown; issues?: unknown; details?: unknown };
    throw Object.assign(new Error(`${migration}: ${message}`, { cause: error }), {
      ...(code !== undefined ? { code } : {}), ...(issues !== undefined ? { issues } : {}), ...(details !== undefined ? { details } : {})
    });
  } finally {
    await lock.close();
    await rm(lockPath, { force: true });
  }
}

export async function assertMigrationSourcesUnchanged(files: readonly MigrationSourceFile[]): Promise<void> {
  for (const file of files) {
    const current = await readFile(file.absolutePath);
    const actual = createHash("sha256").update(current).digest("hex");
    if (actual !== file.sha256) {
      throw Object.assign(new Error(`Memory changed while migration was being prepared: ${file.path}`), { code: "CONFLICT" });
    }
  }
}
