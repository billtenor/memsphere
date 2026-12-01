import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { createAgentReviewCliRuntime, type AgentReviewCliRuntime } from "../../src/acp/cli-runtime.js";

/**
 * A restricted Reviewer launcher depends only on its Node executable and CLI
 * entrypoint; Review identity travels in each invocation's environment. Tests
 * that use the launcher as setup share one per file instead of creating one per
 * case, because every creation preflights a full CLI cold start (`--version`).
 * The first use in each file still runs that real preflight. Launcher creation
 * and preflight failure contracts are covered by agent-review integration tests.
 */
const runtimes = new Map<string, Promise<AgentReviewCliRuntime>>();
after(async () => {
  const created = await Promise.allSettled(runtimes.values());
  runtimes.clear();
  for (const result of created) if (result.status === "fulfilled") await result.value.cleanup();
});

export const defaultCliEntrypoint = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

/** The file-scoped launcher. Its `cleanup` is a no-op; the file's `after` hook removes it. */
export async function sharedAgentReviewCliRuntime(cliEntrypoint = defaultCliEntrypoint): Promise<AgentReviewCliRuntime> {
  const descriptor = { nodeExecutable: process.execPath, cliEntrypoint };
  const key = JSON.stringify(descriptor);
  let runtime = runtimes.get(key);
  if (!runtime) {
    runtime = createAgentReviewCliRuntime(descriptor);
    runtimes.set(key, runtime);
    // A failed creation must not be cached for later cases in the same file.
    runtime.catch(() => { if (runtimes.get(key) === runtime) runtimes.delete(key); });
  }
  return { ...(await runtime), cleanup: async () => undefined };
}
