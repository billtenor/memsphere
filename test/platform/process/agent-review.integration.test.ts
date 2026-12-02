import { createAgentReviewCliRuntime } from "../../../src/acp/cli-runtime.js";
import { realpath } from "node:fs/promises";
import { assertWindowsPrerequisites } from "../../../src/windows-prerequisites.js";
import assert from "node:assert/strict";
import crossSpawn from "cross-spawn";
import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { type AgentReviewProviderLaunch } from "../../../src/acp/provider.js";
import { runAgentReviewAcpSession } from "../../../src/acp/client.js";

const testDirectory = fileURLToPath(new URL("../../", import.meta.url));
const fakeReviewer = join(testDirectory, "fixtures", "fake-acp-reviewer.mjs");
const fakeArgsCli = join(testDirectory, "fixtures", "fake-args-cli.mjs");

/** Keep fake launchers independent of the ACP Session running this test suite. */
function launcherEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (name.toUpperCase().startsWith("MEMSPHERE_")) delete env[name];
  return { ...env, ...overrides };
}

test("ACP Client reports a missing Provider executable as a process startup failure", async () => {
  await assert.rejects(runAgentReviewAcpSession({
    launch: {
      provider: "traex",
      command: join(tmpdir(), `missing-acp-${Date.now()}`),
      args: [],
      cwd: tmpdir(),
      env: launcherEnv(),
      startupTimeoutMs: 2_000,
      idleTimeoutMs: 2_000,
      maxRuntimeMs: 2_000,
      promptVersion: "artifact-review-v1"
    },
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), /agent_process_spawn/);
});

test("ACP Client preserves Provider stderr when a Session request fails", async () => {
  await assert.rejects(runAgentReviewAcpSession({
    launch: {
      provider: "fake-test-provider",
      command: process.execPath,
      args: [fakeReviewer, "internal-error"],
      cwd: tmpdir(),
      env: launcherEnv(),
      startupTimeoutMs: 2_000,
      idleTimeoutMs: 2_000,
      maxRuntimeMs: 2_000,
      promptVersion: "artifact-review-v1"
    },
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), (error: unknown) => {
    assert(error instanceof Error);
    assert.match(error.message, /Internal error/);
    assert.match(error.message, /Agent stderr:\nprovider diagnostic: reconnecting/);
    return true;
  });
});

test("ACP Client separates startup, idle, and maximum runtime timeouts", async () => {
  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("slow-start", {
      startupTimeoutMs: 500,
      idleTimeoutMs: 1_000,
      maxRuntimeMs: null
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), /agent_startup_timeout: startup exceeded 500ms/);

  let idleSessionReady = false;
  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("silent-prompt", {
      startupTimeoutMs: 10_000,
      idleTimeoutMs: 500,
      maxRuntimeMs: null
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => { idleSessionReady = true; }
  }), /agent_idle_timeout: no ACP activity for 500ms/);
  assert.equal(idleSessionReady, true, "idle expiration follows the completed ACP handshake");

  const progressUpdates: string[] = [];
  const activeWithoutMaximum = await runAgentReviewAcpSession({
    launch: fakeClientLaunch("progress", {
      startupTimeoutMs: 10_000,
      idleTimeoutMs: 500,
      maxRuntimeMs: null
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => true,
    onSession: async () => undefined,
    onUpdate: (update) => progressUpdates.push(update.sessionUpdate)
  });
  assert.equal(activeWithoutMaximum.stopReason, "end_turn");
  assert.equal(progressUpdates.length, 8);
  assert.equal(progressUpdates.every((update) => update === "agent_message_chunk"), true);

  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("progress-hang", {
      startupTimeoutMs: 1_000,
      idleTimeoutMs: 500,
      maxRuntimeMs: 100
    }),
    prompt: "Review",
    reminder: "Submit",
    workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => undefined
  }), /agent_max_runtime_timeout: total runtime exceeded 100ms/);
});

test("ACP Client permits silent work with both timeouts disabled and detects transport failures", { timeout: 15_000 }, async () => {
  const input = (mode: string) => ({
    launch: fakeClientLaunch(mode, { startupTimeoutMs: 3_000, idleTimeoutMs: null, maxRuntimeMs: null }),
    prompt: "Review", reminder: "Submit", workspaceRoot: tmpdir(),
    isSubmitted: async () => true, onSession: async () => undefined
  });
  const result = await runAgentReviewAcpSession(input("idle"));
  assert.equal(result.stopReason, "end_turn");
  for (const mode of ["exit-zero", "exit-error", "exit-signal", "disconnect", "stream-error"]) {
    const before = Date.now();
    let provider: ChildProcessWithoutNullStreams | undefined;
    const breakPipe = mode === "disconnect" || mode === "stream-error";
    await assert.rejects(runAgentReviewAcpSession({
      ...input(breakPipe ? "progress-hang" : mode),
      isSubmitted: async () => false,
      onSession: async () => {
        if (breakPipe) {
          assert.equal(provider!.exitCode, null, "the provider must still be alive when its ACP pipe breaks");
          provider!.stdout.destroy(mode === "stream-error" ? new Error("Test disconnected the ACP pipe") : undefined);
        }
      }
    }, {
      spawn: launch => provider = crossSpawn(launch.command, launch.args, {
        cwd: launch.cwd, env: launch.env, stdio: "pipe"
      }) as ChildProcessWithoutNullStreams
    }),
      breakPipe ? /agent_connection_closed:/ : /agent_process_exit:|agent_connection_closed:/);
    assert.ok(Date.now() - before < 5_000, `${mode}: transport failure must not wait for a configured timeout`);
  }
});

function fakeClientLaunch(
  mode: string,
  timeouts: Pick<AgentReviewProviderLaunch, "startupTimeoutMs" | "idleTimeoutMs" | "maxRuntimeMs">
): AgentReviewProviderLaunch {
  return {
    provider: "fake-test-provider",
    command: process.execPath,
    args: [fakeReviewer, mode],
    cwd: tmpdir(),
    env: launcherEnv(),
    promptVersion: "artifact-review-v1",
    ...timeouts
  };
}

test("Windows queue passes complete multiline messages through direct and npm Node shims", { skip: process.platform !== "win32" }, async t => {
  const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { checkQueueCapability } = await import("../../../src/runner/identity.js");
  const { sendQueue } = await import("../../../src/daemon/service.js");
  const directory = await mkdtemp(join(tmpdir(), "queue $& shim "));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = join(directory, "queue.mjs"), output = join(directory, "args.json"), shim = join(directory, "codex.cmd");
  await writeFile(script, `import { writeFileSync } from 'node:fs'; if (process.argv.includes('--help')) console.log('queue --thread --message'); else writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`);
  const { reviewResumeNotification } = await import("../../../src/daemon/review.js");
  const message = reviewResumeNotification("test-project", 'review "quoted" %percent% & | ^ !', { roundId: 'round-1' }, 'zh-CN');
  const expected = '[Memsphere 自动消息]\n请执行命令以继续：\nmemsphere --project \'test-project\' run review wait --review \'review "quoted" %percent% & | ^ !\' --notification-round \'round-1\'';
  for (const source of [
    `@"${process.execPath}" "${script}" %*\r\n`,
    'SET "_prog=%dp0%\\node.exe"\r\nSET "_prog=node"\r\nendLocal & "%_prog%" "%dp0%\\queue.mjs" %*\r\n'
  ]) {
    await writeFile(shim, source);
    await checkQueueCapability(shim);
    await sendQueue(shim, "session", message, directory);
    assert.deepEqual(JSON.parse(await readFile(output, "utf8")), ["queue", "--thread", "session", "--message", expected]);
  }
  await writeFile(shim, '@echo unknown %*\r\n');
  await assert.rejects(checkQueueCapability(shim), /QUEUE_BATCH_UNSUPPORTED/);
});

// Session authorization is exercised against real persisted Assignments in
// reviewer-session-integration.test.ts, rather than an argv-recording fake CLI.
test("Agent Review launcher preserves CLI arguments without injecting a second protocol", async () => {
  const runtime = await createAgentReviewCliRuntime({ nodeExecutable: process.execPath, cliEntrypoint: fakeArgsCli });
  try {
    for (const args of [
      ["--project", "bound", "run", "artifact", "show", "--run", "R", "--artifact", "A", "--out", "copy.md"],
      ["memory", "list", "--output=json"],
      ["memory", "read", "p", "--run=R", "--project=bound"],
      ["memory", "list", "--", "--project", "literal-name"]
    ]) {
      const result = crossSpawn.sync(runtime.launcherPath, args, { encoding: "utf8", env: launcherEnv({ MEMSPHERE_REVIEW_ASSIGNMENT_ID: "A" }) });
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), args);
    }
  } finally { await runtime.cleanup(); }
});

test("Agent Review launcher runs the fixed CLI in one Node process and preserves its identity and exit code", async t => {
  const directory = await mkdtemp(join(tmpdir(), "memsphere-cli identity % # -"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entrypoint = join(directory, "fixed cli.mjs");
  await writeFile(entrypoint, `if (!process.argv.includes("--version")) {
    console.log(JSON.stringify({ pid: process.pid, parent: process.ppid, entrypoint: process.argv[1], module: import.meta.url, args: process.argv.slice(2), cwd: process.cwd(), token: process.env.MEMSPHERE_TEST_LAUNCH_TOKEN }));
    process.exitCode = 23;
  }`);
  const runtime = await createAgentReviewCliRuntime({ nodeExecutable: process.execPath, cliEntrypoint: entrypoint });
  t.after(() => runtime.cleanup());
  const args = ["--project", "bound", "run", "artifact", "show", "--", "literal argument"];
  const result = crossSpawn.sync(runtime.launcherPath, args, { cwd: directory, encoding: "utf8", env: launcherEnv({ MEMSPHERE_TEST_LAUNCH_TOKEN: "kept" }) });
  assert.ifError(result.error);
  assert.equal(result.status, 23, result.stderr);
  const actual = JSON.parse(result.stdout);
  assert.equal(process.platform === "win32" ? actual.parent : actual.pid, result.pid);
  assert.equal(await realpath(actual.entrypoint), await realpath(entrypoint));
  assert.equal(await realpath(fileURLToPath(actual.module)), await realpath(entrypoint));
  assert.equal(await realpath(actual.cwd), await realpath(directory));
  assert.deepEqual(actual.args, args);
  assert.equal(actual.token, "kept");
});

test("Windows PowerShell, CMD, and Git Bash execute Agent Review read, comment, and vote commands", {
  skip: process.platform !== "win32"
}, async () => {
  const prerequisites = await assertWindowsPrerequisites();
  assert(prerequisites);
  const runtime = await createAgentReviewCliRuntime({ nodeExecutable: process.execPath, cliEntrypoint: fakeArgsCli });
  const env = launcherEnv({
    PATH: `${runtime.directory};${process.env.PATH ?? ""}`,
    MEMSPHERE_REVIEW_RUN_ID: "bound-run",
    MEMSPHERE_REVIEW_ASSIGNMENT_ID: "bound-assignment"
  });
  try {
    const reviewCommands = [
      "memsphere run artifact show --output json",
      "memsphere run artifact contract show --output json",
      "memsphere run review assignment show --output json",
      "memsphere run review comment --severity suggestion --body shell-smoke --output json",
      "memsphere run review submit --vote approve --summary shell-smoke --output json"
    ];
    for (const [command, prefix] of [
      ["powershell.exe", ["-NoProfile", "-Command"]],
      ["pwsh.exe", ["-NoProfile", "-Command"]],
      ["cmd.exe", ["/d", "/s", "/c"]],
      [prerequisites.gitBashPath, ["-lc"]]
    ] as const) {
      for (const reviewCommand of reviewCommands) {
        const result = crossSpawn.sync(command, [...prefix, reviewCommand], { encoding: "utf8", env });
        assert.equal(result.status, 0, `${command}: ${result.stderr || result.stdout}`);
        assert.deepEqual(JSON.parse(result.stdout), reviewCommand.split(" ").slice(1));
      }
    }
  } finally {
    await runtime.cleanup();
  }
});
test("caller cancellation captures the live Provider and waits for its shutdown", { timeout: 15000 }, async t => {
  const controller = new AbortController();
  let provider: ChildProcessWithoutNullStreams | undefined;
  let captured = 0;
  await assert.rejects(runAgentReviewAcpSession({
    launch: fakeClientLaunch("progress-hang", { startupTimeoutMs: 3000, idleTimeoutMs: null, maxRuntimeMs: null }),
    signal: AbortSignal.any([controller.signal, t.signal]),
    prompt: "Review", reminder: "Submit", workspaceRoot: tmpdir(),
    isSubmitted: async () => false,
    onSession: async () => { controller.abort(new Error("fixture canceled")); },
    onPrompt: () => assert.fail("a canceled Session cannot advance to its prompt"),
    onBeforeStop: async pid => {
      captured++;
      assert.equal(pid, provider!.pid);
      assert.equal(provider!.exitCode, null, "capture ownership before requesting termination");
    }
  }, { spawn: launch => provider = crossSpawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: "pipe" }) as ChildProcessWithoutNullStreams }), /fixture canceled/);
  assert.equal(captured, 1);
  assert.ok(provider!.exitCode !== null || provider!.signalCode !== null, "owned Provider exits before fixture reclamation");
});
