import { processGates } from "./fixtures/process-gates.mjs";
import { invokeCliModule } from "./helpers/cli-module.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { watch } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, readFile, writeFile, chmod } from "node:fs/promises";
import { delimiter, join, resolve } from "node:path";
import { businessFixture } from "./helpers/business-data.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";
import { ExplorationReviews, explorationReviewHandle } from "../src/context_control/exploration-review.js";
import { textContent } from "../src/context_control/types.js";
import { openContextControl } from "../src/project/context-control.js";
import { readProjectConfig } from "../src/config.js";
import { openCommandStates, requireCommandState } from "../src/home/command-state-store.js";
import type { GraphProcedureMemory } from "../src/memory/ast.js";
import { completeReview } from "./helpers/review-node-materials.js";
import { stripRunnerEnvironment } from "../src/runner/agent-types.js";

const exec = promisify(execFile);
const cli = resolve("dist/cli.js");
const notification = (reviewId: string) => `[Memsphere 自动消息]\n请执行命令以继续：\nmemsphere --project 'test-project' run review wait --review '${reviewId}'`;

async function writeTestCommand(command: string, source: string) {
  if (process.platform === "win32") {
    const script = `${command}.mjs`;
    await writeFile(script, source);
    await writeFile(`${command}.cmd`, `@"${process.execPath}" "${script}" %*\r\n`);
  } else {
    await writeFile(command, source);
    await chmod(command, 0o755);
  }
}

// Register before reading so a state change during the read cannot be missed.
// Filesystem events only wake observation; assertions always use persisted state.
async function observe<T>(t: TestContext, directory: string, read: () => Promise<T>, ready: (value: T) => boolean, signal = t.signal) {
  let wake = () => {};
  let failure: Error | undefined;
  let watcher:ReturnType<typeof watch>|undefined;
  try{watcher=watch(directory,()=>wake());}
  catch(error){if(!["EMFILE","ENOSPC"].includes((error as NodeJS.ErrnoException).code??""))throw error;}
  watcher?.on("error", error => { failure = error; wake(); });
  const abort = () => wake();
  signal.addEventListener("abort", abort);
  try {
    for (;;) {
      signal.throwIfAborted();
      if (failure) throw failure;
      // When the host has exhausted watchers, bounded state probes retain the same assertion.
      const changed = watcher ? new Promise<void>(resolve => { wake = resolve; }) : delay(25,undefined,{signal});
      const value = await read();
      if (ready(value)) return value;
      signal.throwIfAborted();
      if (failure) throw failure;
      await changed;
    }
  } finally {
    watcher?.close();
    signal.removeEventListener("abort", abort);
  }
}

async function reviewFixture(t: TestContext, queueMode: "success" | "all-fail" = "success", includeAgent = true, processBoundary = false, runnerType: "codex" | "claude" = "codex", mode: "graph" | "exploration" = "graph", language: "en" | "zh-CN" = "zh-CN") {
  // Installation and Embedded worktree discovery are not part of daemon
  // delivery. Reuse installed models in separate Managed filesystem Stores.
  const f = await initializedContextFixture(t);
  const bin = join(f.directory, "bin"); await mkdir(bin);
  const runnerAgents = { [runnerType]: { identity_enabled: true, async_enabled: true } };
  const provider = join(bin, "codex-acp");
  await writeTestCommand(provider, `#!${process.execPath}\nif (process.argv.includes("--version")) console.log("controlled reviewer fixture"); else { console.error("ACP dispatch is outside this test boundary"); process.exitCode = 1; }\n`);
  const queue = join(f.directory, "queue.json");
  const queueLog = join(f.directory, "queue-attempts.ndjson");
  const fake = join(bin, "codex");
  await writeTestCommand(fake, `#!${process.execPath}\nimport('node:fs').then(fs => { const args=process.argv.slice(2); if(args[0]==='--version') console.log('codex test'); else if(args.includes('--help')) console.log('queue --thread --message'); else { fs.writeFileSync(${JSON.stringify(queue)},JSON.stringify(args)); fs.appendFileSync(${JSON.stringify(queueLog)},JSON.stringify(args)+"\\n"); if(${JSON.stringify(queueMode)}==="all-fail") process.exitCode=1; } });\n`);
  await exec("git", ["init", "-b", "master"], { cwd: f.root });
  const configPath = join(f.root, "config.json");
  const project = JSON.parse(await readFile(configPath, "utf8"));
  if (mode === "exploration") {
    // Statement resolution reads the Project's Memory through a real Workspace.
    await exec("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "Exploration fixture"], { cwd: f.root, signal: t.signal });
    project.store = { type: "embedded", repository_path: f.root, memory_path: "memory" };
  }
  await writeFile(configPath, JSON.stringify({ ...project, control_plane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { human: { kind: "human", permissions: ["artifact.read", "decision.decide"] }, ...(includeAgent ? { agent: { kind: "agent", permissions: ["artifact.read", "decision.assess"], agent: { provider: "codex" } } } : {}) } } }));
  await writeFile(join(f.home, "config.json"), JSON.stringify({ runner_agents: runnerAgents }));
  const env: NodeJS.ProcessEnv = { ...process.env, MEMSPHERE_HOME: f.home, PATH: `${bin}${delimiter}${process.env.PATH}` };
  stripRunnerEnvironment(env);
  env[runnerType === "claude" ? "CLAUDE_CODE_SESSION_ID" : "CODEX_THREAD_ID"] = "origin-session";
  // These commands still communicate with the real daemon process. Keep
  // native entry/exit and simultaneous registrations in dedicated scenarios.
  const cliLifetime = new AbortController();
  const cliSignal = AbortSignal.any([t.signal, cliLifetime.signal]);
  const cliClosures = new Set<Promise<void>>();
  const nativeCall = (commandEnv: NodeJS.ProcessEnv, ...args: string[]) => {
    cliSignal.throwIfAborted();
    const result = exec(process.execPath, [cli, "--project", "test-project", ...args], { cwd: f.root, env: commandEnv, signal: cliSignal });
    // An aborted execFile can reject before its child has released the streams.
    const closed = new Promise<void>(resolve => { result.child.once("close", () => resolve()); });
    cliClosures.add(closed);
    void closed.then(() => cliClosures.delete(closed));
    return result;
  };
  f.beforeCleanup(async () => {
    cliLifetime.abort();
    await Promise.all(cliClosures);
  });
  const call = (...args: string[]) => processBoundary
    ? nativeCall(env, ...args)
    : invokeCliModule(["--project", "test-project", ...args], f.root, env, cli, t.signal);
  const { daemonStatus, stopDaemon: stop } = await import("../src/daemon/service.js");
  let daemon: ReturnType<typeof spawn> | undefined;
  const startDaemon = async (preload?: string) => {
    assert.equal(daemon, undefined);
    await mkdir(join(f.home, ".runtime"), { recursive: true });
    const lifetime = new AbortController();
    const nodeArgs = preload ? ["--import", preload] : [];
    daemon = spawn(process.execPath, [...nodeArgs, cli, "daemon", "serve"], { cwd: f.root, env, stdio: "ignore" });
    daemon.once("error", error => lifetime.abort(error));
    daemon.once("exit", (code, signal) => lifetime.abort(new Error(`Fixture daemon exited: ${code ?? signal}`)));
    try {
      const signal=AbortSignal.any([t.signal,lifetime.signal,AbortSignal.timeout(10000)]);
      // Probe the actual control socket; no watcher resource or elapsed-time
      // guess is needed to establish readiness.
      while(!(await daemonStatus(f.home)).running){signal.throwIfAborted();await delay(25,undefined,{signal});}
    } catch (error) {
      if (daemon.exitCode === null && daemon.signalCode === null && daemon.pid) {
        const exited = once(daemon, "exit", { signal: AbortSignal.timeout(20000) });
        daemon.kill();
        await exited;
      }
      daemon = undefined;
      throw error;
    }
  };
  const stopDaemon = async () => {
    if (!daemon) return;
    const child = daemon;
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit", { signal: AbortSignal.timeout(20000) });
      try {
        await stop(f.home);
        await exited;
      } catch (error) {
        child.kill();
        throw error;
      }
    }
    daemon = undefined;
  };
  const interruptDaemon = async () => {
    assert.ok(daemon?.pid);
    const exited = once(daemon, "exit", { signal: t.signal });
    daemon.kill("SIGKILL");
    await exited;
    daemon = undefined;
  };
  f.beforeCleanup(stopDaemon);
  const waitForTask = async (status: string, id?: string) => {
    const { listTasks } = await import("../src/daemon/tasks.js");
    const rows = await observe(t, join(f.home, "data", "daemon-tasks"), () => listTasks(f.home), rows =>
      (id ? rows.find(row => row.id === id) : rows[0])?.value.status === status);
    return (id ? rows.find(row => row.id === id) : rows[0])!;
  };
  const { readArtifactReviewForRunner } = await import("../src/context_control/review-repository.js");
  // Run creation, candidate production and session binding are preconditions,
  // not the CLI boundary under test. Construct them through domain APIs/Stores.
  const config = await readProjectConfig("test-project", f.home);
  const service = (await openContextControl(f.root))!;
  const { runId, reviewId, target, otherReviewId } = mode === "exploration"
    ? await explorationReviewTarget(service, config)
    : await graphReviewTarget(service, config, includeAgent, language);
  const started = { runId };
  const stateId = `${runnerType}-origin-session`;
  await (await openCommandStates(true, f.home))!.create({}, stateId, {
    id: stateId, agentType: runnerType, sessionId: "origin-session", updatedAt: new Date().toISOString(),
    commandGroup: "run", groupId: runId, status: "active", parameters: { project: "test-project", ...target }, state: { reads: {} }
  });
  // Reuse this fixture's opened model service. Each query still reads current
  // records; reopening and revalidating all model bindings is not under test.
  const reviewInput = { runsRoot: join(f.root, "runs"), reviewId, service };
  const reviewState = () => readArtifactReviewForRunner(reviewInput);
  const api = await import("../src/context_control/review-repository.js");
  const agentInput = { ...reviewInput, roundId: (await reviewState()).round.id, actorId: "agent" };
  if (includeAgent) {
    // Most cases test wait/queue behavior, not ACP dispatch. Keep a controlled
    // pending assignment instead of repeating an entire Reviewer/tool process.
    // The Reviewer is a logical fixture, not an OS worker owned by this test.
    const claimed = await api.claimArtifactReviewAgentAssignment({ ...agentInput });
    assert.ok(claimed);
    await api.markArtifactReviewAgentCliReady({ ...agentInput, attemptId: claimed.attempt.id });
  }
  const completeAgent = async () => {
    if (!includeAgent) return;
    const assignment = (await reviewState()).round.assignments.find(a => a.actorId === "agent")!;
    if (assignment.status !== "submitted") {
      const bound = { ...agentInput, attemptId: assignment.attempts!.at(-1)!.id };
      await completeReview(bound);
      await api.submitArtifactReviewAgentAssignment({ ...bound, vote: "approve" });
    }
  };
  const voteHuman = async (vote: "approve" | "request_changes", complete = true) => {
    if (complete) await completeAgent();
    const { submitArtifactReviewHumanAssignmentForRunner } = await import("../src/context_control/review-repository.js");
    const current = await reviewState();
    return submitArtifactReviewHumanAssignmentForRunner({ ...reviewInput, runId: started.runId,
      roundId: current.round.id, assignmentId: "human", vote,
      comments: vote === "approve" ? [] : [{ body: "Test fixture requests revision", severity: "blocking" }],
      authorizationNote: "Isolated fixture vote" });
  };
  const setAsync = (enabled: boolean) => writeFile(join(f.home, "config.json"), JSON.stringify({ runner_agents: { [runnerType]: { identity_enabled: true, async_enabled: enabled } } }));
  return { ...f, call, nativeCall, env, queue, queueLog, queueCommand:fake, started, reviewId, otherReviewId, reviewState, service, voteHuman, setAsync, completeAgent, startDaemon, stopDaemon, interruptDaemon, waitForTask };
}

type FixtureService = NonNullable<Awaited<ReturnType<typeof openContextControl>>>;
type FixtureConfig = Awaited<ReturnType<typeof readProjectConfig>>;

async function graphReviewTarget(service: FixtureService, config: FixtureConfig, includeAgent: boolean, language: "en" | "zh-CN") {
  const procedure: GraphProcedureMemory = {
    tag: "!procedure", syntax: "memsphere-20261027-stable", names: ["async-test"], defines: ["Async test"], mode: "graph",
    actions: [{ tag: "!action", id: "work", description: "Produce", dependencies: [{ tag: "!dependency", from: "START" }],
      artifact: { name: "Candidate", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/plain" }, review: ["approval"] } }]
  };
  return service.withGraph(async graph => {
    const initial = await graph.start({ name: "Async", language, procedure, controlPlane: config.controlPlane,
      reviewConfiguration: { reviews: { "async-test#actions[work]": { policy: "artifact_acceptance.unanimous" } },
        slots: { "async-test::approval": { actorIds: includeAgent ? ["human", "agent"] : ["human"] } } } });
    const runId = initial.run.id, step = initial.steps[0].id;
    await graph.enter(runId, step);
    await graph.report(runId, step, { text: "candidate" });
    return { runId, reviewId: `graph-review-${runId}__${step}`, target: { step }, otherReviewId: undefined };
  });
}

async function explorationReviewTarget(service: FixtureService, config: FixtureConfig) {
  const statements = join(config.memoryRoot, "statements");
  await mkdir(statements, { recursive: true });
  await writeFile(join(statements, "candidate.yaml"), withCurrentMemorySyntax("!statement\nnames: [candidate]\nasserts: [Review the candidate]\n"));
  const run = await service.start("Async exploration", "zh-CN");
  const repository = new ExplorationReviews(service);
  const prepare = async (name: string, reviewer: string) => {
    const { artifact, step } = await service.report(run.id, { name, content: textContent("Candidate") });
    await service.configureExplorationStep(run.id, step.id, { asserts: ["statements/candidate"], reviewer });
    const review = await repository.start(config, run.id, artifact.id);
    return explorationReviewHandle(run.id, review.id);
  };
  const reviewId = await prepare("Notified candidate", "project:agent");
  const otherReviewId = await prepare("Other candidate", "runner");
  return { runId: run.id, reviewId, target: { review: reviewId }, otherReviewId };
}

test("a delayed notification reads its original candidate while Continue follows the new round", async t => {
  const f = await reviewFixture(t, "success", false, true);
  const first = await f.reviewState();
  await f.voteHuman("request_changes", false);
  await f.service.withGraph(g => g.report(first.run.id, first.review.stepId, {
    text: "second candidate", revisionSummary: "Review the revised version"
  }));
  const second = await f.reviewState();
  assert.notEqual(second.round.id, first.round.id);
  const binding = await requireCommandState("codex-origin-session", f.home);
  const assertCandidate = async (receipt: { details: unknown; roundId: string }, roundId: string, candidateId: string) => {
    assert.equal(receipt.roundId, roundId);
    assert.equal(Object.hasOwn(receipt, "candidateId"), false);
    const args = ["run", "review", "show", "--review", f.reviewId, "--round", roundId, "--all"];
    assert.deepEqual(receipt.details, {
      kind: "command", launcher: "memsphere", args: ["--project", "test-project", ...args]
    });
    const detail = JSON.parse((await f.call(...args, "--output", "json")).stdout);
    assert.equal(detail.roundId, roundId);
    assert.equal(detail.candidateId, candidateId);
  };
  const notice = ["run", "review", "wait", "--review", f.reviewId, "--notification-round", first.round.id];
  const original = JSON.parse((await f.call(...notice, "--output", "json")).stdout);
  await assertCandidate(original, first.round.id, first.round.submissionId);
  assert.equal(original.roundStatus, "changes_requested");
  assert.deepEqual(original.nextAction, original.details);
  assert.ok((await f.call(...notice)).stdout.includes(first.round.id));
  await assert.rejects(f.call("continue", "review", "wait", "--notification-round", first.round.id, "--output", "json"), /INVALID_ARGUMENT/);
  assert.deepEqual(await f.reviewState(), second);
  assert.deepEqual(await requireCommandState("codex-origin-session", f.home), binding);
  const current = JSON.parse((await f.call("continue", "review", "wait", "--output", "json")).stdout);
  await assertCandidate(current, second.round.id, second.round.submissionId);
});

test("Continue refuses missing, ambiguous, disabled and invalid session identities without creating state", { timeout: 30000 }, async t => {
  const f = await businessFixture(t, {});
  const { snapshotTree } = await import("./helpers/business-data.js");
  for (const [enabled, code, trae] of [[true, "", ""], [true, "one", "two"], [false, "one", ""], [true, "../bad", ""]] as const) {
    await writeFile(join(f.home, "config.json"), JSON.stringify({ runner_agents: { codex: { identity_enabled: enabled } } }));
    const before = await snapshotTree(f.home);
    await assert.rejects(exec(process.execPath, [cli, "continue", "report", "--artifact", "must not be written"], { cwd: f.cwd, env: { ...process.env, MEMSPHERE_HOME: f.home, CODEX_THREAD_ID: code, TRAECLI_THREAD_ID: trae } }));
    assert.deepEqual(await snapshotTree(f.home), before);
  }
});

test("task registration deduplicates active waits while preserving terminal history", async t => {
  const f = await businessFixture(t, {});
  const { registerTask, listTasks, updateTask } = await import("../src/daemon/tasks.js");
  const input = { input: { project: "p", runId: "r", reviewId: "v", roundId: "one", configPath: "/config", cwd: "/work" }, recipient: { agentType: "codex" as const, sessionId: "one", agentCommand: "/codex" } };
  let previous = await registerTask(input, f.home);
  for (const status of ["failed", "cancelled", "completed"] as const) {
    const row = (await listTasks(f.home)).find(r => r.id === previous.id)!;
    await updateTask(row, { status, error: status === "failed" ? { stage: "send", code: "queue_failed", message: "Failed" } : status === "cancelled" ? { stage: "cancel", code: "round_changed", message: "Changed" } : undefined }, f.home);
    const results = await Promise.all([registerTask(input, f.home), registerTask(input, f.home)]);
    assert.equal(results[0].id, results[1].id);
    assert.notEqual(results[0].id, previous.id);
    assert.equal((await listTasks(f.home)).find(r => r.id === previous.id)!.value.status, status);
    previous = results[0];
  }
  assert.equal((await listTasks(f.home)).length, 4);
  assert.equal((await listTasks(f.home)).filter(r => ["queued", "running"].includes(r.value.status)).length, 1);
});

test("a Runner without artifact.read cannot reach asynchronous review registration", { timeout: 30000 }, async t => {
  const f = await businessFixture(t, {});
  await exec("git", ["init", "-b", "master"], { cwd: f.root });
  await writeFile(join(f.root, "config.json"), JSON.stringify({ store: { type: "embedded", repository_path: f.root, memory_path: "memory" }, control_plane: { runner: { permissions: ["artifact.submit", "decision.decide"] }, actors: { human: { kind: "human", permissions: ["artifact.read", "decision.decide"] } } } }));
  await writeFile(join(f.home, "config.json"), JSON.stringify({ runner_agents: { codex: { identity_enabled: true, async_enabled: true } } }));
  const env = { ...process.env, MEMSPHERE_HOME: f.home, CODEX_THREAD_ID: "denied-session", TRAECLI_THREAD_ID: "" };
  const call = (...args: string[]) => exec(process.execPath, [cli, "--project", "test-project", ...args], { cwd: f.root, env });
  const procedure = join(f.directory, "denied.yaml");
  await writeFile(procedure, `!procedure\nsyntax: memsphere-20261027-stable\nnames: [denied-test]\ndefines: [Read permission test]\nmode: graph\nactions:\n  - !action\n    id: work\n    description: Produce\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: Candidate\n      model: {definedBy: raw.json, definition: '{}'}\n      payload: {contentType: text/plain}\n      review: [approval]\n`);
  const bindings = join(f.directory, "bindings.json");
  await writeFile(bindings, JSON.stringify({ reviews: { "denied-test#actions[work]": { policy: "artifact_acceptance.unanimous" } }, slots: { "denied-test::approval": { actors: ["human"] } } }));
  await assert.rejects(call("run", "start", "--file", procedure, "--name", "Denied", "--review-config", bindings, "--output", "json"), (error: unknown) => {
    const { stdout, stderr } = error as { stdout: string; stderr: string };
    assert.equal(stdout, "");
    assert.deepEqual(JSON.parse(stderr), { error: { code: "PERMISSION_DENIED" } });
    return true;
  });
  const { listTasks } = await import("../src/daemon/tasks.js");
  const { daemonStatus } = await import("../src/daemon/service.js");
  assert.deepEqual(await listTasks(f.home), []);
  assert.equal((await daemonStatus(f.home)).running, false);
});

test("unusable identity rejects Continue while native synchronous review remains available", { timeout: 90000 }, async t => {
  const f = await reviewFixture(t);
  await f.voteHuman("approve");
  const { requireCommandState } = await import("../src/home/command-state-store.js");
  const before = await requireCommandState("codex-origin-session", f.home);
  for (const [codex, traex] of [["one", "two"], ["../unsafe", ""]]) {
    const env = { ...f.env, CODEX_THREAD_ID: codex, TRAECLI_THREAD_ID: traex };
    const call = (...args: string[]) => exec(process.execPath, [cli, "--project", "test-project", ...args], { cwd: f.root, env });
    await assert.rejects(call("continue", "review", "wait"));
    const native = await call("run", "review", "wait", "--review", f.reviewId);
    assert.ok(native.stdout.includes(f.reviewId));
  }
  assert.deepEqual(await requireCommandState("codex-origin-session", f.home), before);
  await assert.rejects(readFile(f.queue), { code: "ENOENT" });
  const { listTasks } = await import("../src/daemon/tasks.js");
  assert.deepEqual(await listTasks(f.home), []);
});

for (const state of ["passed", "awaiting_revision"] as const) {
  test(`already-returnable ${state} result bypasses daemon and task registration`, { timeout: 90000 }, async t => {
    const f = await reviewFixture(t);
    await f.voteHuman(state === "passed" ? "approve" : "request_changes");
    if ((await f.reviewState()).review.status === "awaiting_runner_vote") {
      const { submitArtifactReviewRunnerVote } = await import("../src/context_control/review-repository.js");
      await submitArtifactReviewRunnerVote({ runsRoot: join(f.root, "runs"), reviewId: f.reviewId,
        roundId: (await f.reviewState()).round.id, vote: state === "passed" ? "approve" : "request_changes", comment: "Fixture decision" });
    }
    assert.equal((await f.reviewState()).review.status, state);
    const sync = await f.call("run", "review", "wait", "--review", f.reviewId);
    const ready = await f.call("run", "review", "wait", "--review", f.reviewId);
    assert.equal(ready.stdout, sync.stdout);
    assert.ok(!ready.stdout.startsWith("[Memsphere 自动消息]"));
    const { listTasks } = await import("../src/daemon/tasks.js");
    const { daemonStatus } = await import("../src/daemon/service.js");
    assert.deepEqual(await listTasks(f.home), []);
    assert.equal((await daemonStatus(f.home)).running, false);
    await assert.rejects(readFile(f.queue), { code: "ENOENT" });
  });
}

test("native report refuses another session binding until the caller explicitly enters its target", { timeout: 90000 }, async t => {
  const f = await reviewFixture(t, "success", true, true);
  const { openContextControl } = await import("../src/project/context-control.js");
  const service = (await openContextControl(f.root))!;
  // The fixture session is already bound to a different (graph) Run.
  const a = await service.start("Report target");
  const before = await service.snapshot(a.id);
  await assert.rejects(f.call("run", "report", "--run", a.id, "--name", "Candidate", "--artifact", "must not be written", "--output", "json"), /SESSION_CONTEXT_CONFLICT/);
  assert.deepEqual(await service.snapshot(a.id), before);
  await f.call("run", "enter", "--run", a.id);
  await f.call("run", "report", "--run", a.id, "--name", "Candidate", "--artifact", "accepted after explicit enter");
  assert.equal((await service.snapshot(a.id)).artifacts.length, 1);
});

for (const async of [false, true]) test(`Human-only wait returns immediately with async=${async} and never registers a task`, { timeout: 30000 }, async t => {
  const f = await reviewFixture(t, "success", false);
  await f.setAsync(async);
  const result = await f.call("continue", "review", "wait");
  assert.doesNotMatch(result.stdout, /已登记/);
  assert.match(result.stdout, /run review vote/);
  assert.equal((await f.reviewState()).round.assignments[0].status, "draft");
  const { listTasks } = await import("../src/daemon/tasks.js");
  assert.deepEqual(await listTasks(f.home), []);
});

test("explicit task retry and fresh registration share the active-task deduplication lock", async t => {
  const f = await businessFixture(t, {});
  const { registerTask, retryFailedTask, listTasks, updateTask } = await import("../src/daemon/tasks.js");
  const input = { input: { project: "p", runId: "r", reviewId: "v", roundId: "one", configPath: "/config", cwd: "/work" }, recipient: { agentType: "codex" as const, sessionId: "one", agentCommand: "/codex" } };
  const first = await registerTask(input, f.home);
  await updateTask((await listTasks(f.home))[0], { status: "failed", error: { stage: "send", code: "fixture", message: "Failed" } }, f.home);
  const [retry, registration] = await Promise.all([retryFailedTask(first.id, f.home), registerTask(input, f.home)]);
  assert.equal(retry.id, registration.id);
  assert.equal((await listTasks(f.home)).filter(r => ["queued", "running"].includes(r.value.status)).length, 1);
});

test("synchronous CLI wait observes pending Agent work and returns its completed result without queue registration",{timeout:30000},async t=>{
 const f=await reviewFixture(t),gates=await processGates(t.signal);t.after(()=>gates.close());
 await f.setAsync(false);
 const child=spawn(process.execPath,["--import",new URL("./fixtures/review-wait-barrier.mjs",import.meta.url).href,cli,"--project","test-project","continue","review","wait"],{cwd:f.root,env:{...f.env,REVIEW_WAIT_GATES:String(gates.endpoint)},stdio:["ignore","pipe","pipe"]});
 let stdout="",stderr="";child.stdout.on("data",data=>stdout+=data);child.stderr.on("data",data=>stderr+=data);
 const exited=once(child,"exit",{signal:t.signal});
 f.beforeCleanup(async()=>{gates.publish("release-poll");if(child.exitCode===null&&child.signalCode===null){const done=once(child,"exit",{signal:AbortSignal.timeout(10000)});child.kill();await done;}});
 await Promise.race([gates.wait("pending-poll"),exited.then(()=>{throw Error(`wait exited before observing pending work: ${stderr}`);})]);
 assert.equal((await f.reviewState()).round.assignments.find(a=>a.actorId==="agent")!.status,"running");
 await f.completeAgent();gates.publish("release-poll");
 const [code]=await exited;assert.equal(code,0,stderr);assert.ok(stdout.includes(f.reviewId));assert.doesNotMatch(stdout,/已登记异步等待/);
 const {listTasks}=await import("../src/daemon/tasks.js");assert.deepEqual(await listTasks(f.home),[]);
});
