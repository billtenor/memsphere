// A review worker in its own process, as the real dispatcher starts one: the input file names the review and the fake
// ACP Provider launch (script, mode, extra arguments and environment). Exits non-zero when the worker throws.
import { readFile } from 'node:fs/promises';
import { runArtifactReviewAgentWorker } from '../../dist/acp/review-worker.js';

import { codex } from "../../dist/acp/providers/codex.js";
const input = JSON.parse(await readFile(process.argv[2], 'utf8'));
await runArtifactReviewAgentWorker({
  config: input.config, review: input.review, round: input.round, assignment: input.assignment, workspaceRoot: input.workspaceRoot,
  nodeExecutable: process.execPath, cliEntrypoint: input.cliEntrypoint,
  providerResolver: () => ({ id: 'claude', buildLaunch: ({ workspaceRoot, sessionEnv }) => ({
    provider: input.providerEnv.FAKE_ACP_ARCHIVE ? "codex" : "fake-test-provider",
    command: input.providerEnv.FAKE_ACP_ARCHIVE ? "codex-acp" : process.execPath,
    args: input.providerEnv.FAKE_ACP_ARCHIVE ? input.providerArgs.slice(1) : input.providerArgs, cwd: workspaceRoot,
    env: { ...process.env, ...sessionEnv, ...input.providerEnv },
    startupTimeoutMs: 10000, idleTimeoutMs: input.idleTimeoutMs, maxRuntimeMs: null, runtime: input.providerEnv.FAKE_ACP_ARCHIVE ? codex : { permissionControl: 'unrestricted' }
  }) })
});
