import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { BrowserServer } from "playwright";
import { processTable, terminateTestProcesses } from "../../../../scripts/ci/test-processes.mjs";
import { processGates } from "../../../fixtures/process-gates.mjs";

// BrowserServer.process() supplies the real browser PID through the controlled
// fixture handshake. No sleep or guessed output interval establishes readiness.
type Ready = { worker: number; wrapper: number; browser: NonNullable<ReturnType<BrowserServer["process"]>["pid"]>; stubborn?: number; home: string };
for (const signal of [undefined, "SIGINT", "SIGTERM"] as const) {
  test(`test runner ${signal ? `cancellation (${signal}) reclaims tests and browsers` : "normal completion closes its processes"}`, { timeout: 60000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "memsphere-runner-lifecycle-"));
    const events: string[] = [], ready: Ready[] = [];
    const barriers: Array<import("node:http").ServerResponse> = [];
    let notify = () => {};
    const count = signal === "SIGTERM" ? 2 : 1;
    const server = createServer(async (request, response) => {
      let body = ""; for await (const data of request) body += data;
      events.push(request.url!);
      if (request.url === "/ready") { ready.push(JSON.parse(body)); barriers.push(response); }
      else response.end();
      notify();
    });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    let runner: ReturnType<typeof spawn> | undefined;
    let verified = false, stage = "setup", output = "";
    let observed: Awaited<ReturnType<typeof processTable>> | undefined;
    t.after(async () => {
      const cleanupSignal = AbortSignal.timeout(10000);
      let failure: unknown;
      try {
        if (!verified) {
          t.diagnostic(`Runner lifecycle incomplete at ${stage}; child output: ${output}`);
          const roots = ready.flatMap(fixture => [fixture.wrapper, fixture.worker, fixture.browser, fixture.stubborn])
            .filter((pid): pid is number => pid !== undefined).map(pid => ({ pid }));
          if (runner?.pid) roots.push({ pid: runner.pid });
          const live = new Map((await processTable({ signal: cleanupSignal })).map(row => [row.pid, row.started]));
          const originals = new Map(observed?.map(row => [row.pid, row.started]));
          await terminateTestProcesses(new Set(roots.filter(({ pid }) => !observed ||
            (originals.has(pid) && live.get(pid) === originals.get(pid)))), "SIGTERM", { signal: cleanupSignal });
        }
      } catch (error) {
        failure = error;
        t.diagnostic(`Runner fixture cleanup failed: ${String(error)}`);
        // The ChildProcess handle is owned even if the OS snapshot failed.
        if (runner && runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
      } finally {
        for (const response of barriers) response.destroy();
        const serverClosed = once(server, "close", { signal: cleanupSignal });
        server.close(); server.closeAllConnections();
        try { await serverClosed; await rm(directory, { recursive: true, force: true }); }
        catch (error) { failure ??= error; t.diagnostic(`Runner fixture finalization failed: ${String(error)}`); }
        if (failure && runner) {
          if (runner.connected) runner.disconnect();
          runner.stdout?.destroy(); runner.stderr?.destroy(); runner.unref();
        }
      }
      if (failure) throw failure;
    }, { timeout: 15000 });
    await mkdir(join(directory, "scripts/ci"), { recursive: true }); await mkdir(join(directory, "test"));
    // Run the actual runner against a tiny isolated suite. The linked entry
    // exercises temporary directories reached through an alias, as on macOS.
    for (const file of ["run-tests.mjs", "test-processes.mjs", "test-plan.mjs", "test-runner.mjs", "test-cost-report.mjs"]) {
      await copyFile(resolve("scripts/ci", file), join(directory, "scripts/ci", file));
    }
    const runnerAlias = join(directory, "runner-alias");
    await symlink(join(directory, "scripts/ci"), runnerAlias, "junction");
    for (let i = 0; i < count; i++) await copyFile(resolve("test/fixtures/runner-process-tree.mjs"), join(directory, "test", `a-${i}.test.ts`));
    if (signal) await writeFile(join(directory, "test/z-queued.test.ts"),
      'import test from "node:test";test("must stay queued",()=>fetch(process.env.RUNNER_PROBE+"/unexpected",{method:"POST"}));');
    // Windows cannot deliver POSIX signals with child.kill(). Dispatch the same
    // signal event over a controlled preload IPC bridge there; production runner
    // signal handling and native Windows tree cleanup remain the real code.
    const bridge = join(directory, "signal.mjs");
    await writeFile(bridge, 'process.on("message", signal=>process.emit(signal));process.channel?.unref();');
    const env = { ...process.env, RUNNER_PROBE: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
      RUNNER_BROWSER_MODULE: pathToFileURL(resolve("node_modules/playwright/index.mjs")).href,
      RUNNER_STUBBORN: signal === "SIGTERM" ? "yes" : "no", CI_TEST_RESULTS: join(directory, "results.json") };
    // This subprocess is a new runner invocation, not the current node:test worker.
    delete env.NODE_TEST_CONTEXT;
    runner = spawn(process.execPath, ["--import", pathToFileURL(bridge).href, join(runnerAlias, "run-tests.mjs"), `--test-concurrency=${count}`], {
      env,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    runner.stdout!.on("data", data => { output += data; }); runner.stderr!.on("data", data => { output += data; });
    const closed = once(runner, "close", { signal: t.signal });
    const allReady = async () => {
      while (ready.length < count) {
        t.signal.throwIfAborted();
        await new Promise<void>((done, reject) => {
          const abort = () => { notify = () => {}; reject(t.signal.reason); };
          notify = () => { t.signal.removeEventListener("abort", abort); notify = () => {}; done(); };
          t.signal.addEventListener("abort", abort, { once: true });
        });
      }
    };
    stage = "fixture readiness";
    await Promise.race([allReady(), closed.then(() => { throw new Error(`Runner exited before fixture ready: ${output}`); })]);
    stage = "process snapshot";
    const actual = await processTable({ signal: t.signal });
    observed = actual;
    // Synthetic ancestry belongs only to expectation calculation, never cleanup.
    const before = signal ? actual : [...actual,
      { pid: -1, parent: -2, started: "synthetic cycle" }, { pid: -2, parent: -1, started: "synthetic cycle" }];
    stage = "expected ancestry";
    const parents = new Map(before.map(row => [row.pid, row.parent]));
    const expected = before.filter(row => {
      let pid = row.pid;
      const visited = new Set();
      while (pid && parents.has(pid) && pid !== runner!.pid && !visited.has(pid)) {
        visited.add(pid); pid = parents.get(pid)!;
      }
      return pid === runner!.pid;
    });
    assert.ok(expected.every(row => row.pid > 0), "unrelated parent cycles are not owned descendants");
    for (const fixture of ready) {
      for (const pid of [fixture.worker, fixture.wrapper, fixture.browser, fixture.stubborn].filter(Boolean)) {
        assert.ok(expected.some(row => row.pid === pid), `snapshot includes fixture process ${pid}`);
      }
    }
    for (const response of barriers) response.end(signal ? "hold" : "finish");
    if (signal) {
      if (process.platform === "win32") runner.send!(signal);
      else runner.kill(signal);
    }
    stage = "runner exit";
    const [code, exitSignal] = await closed;
    assert.equal(exitSignal, null, output);
    assert.equal(code, signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : 0, output);
    assert.ok(!events.includes("/unexpected"), "cancellation must stop scheduling queued tests");
    if (!signal) assert.equal(events.filter(event => event === "/cleanup").length, count);
    stage = "exit snapshot";
    const live = new Map((await processTable({ signal: t.signal })).filter(row => !row.zombie).map(row => [row.pid, row]));
    // Windows can reuse a terminated process's PID before this second snapshot.
    // Check the recorded process's birth identity, as the runner itself does.
    for (const original of expected) assert.notEqual(live.get(original.pid)?.started, original.started,
      `runner returned with descendant ${original.pid} still alive (started ${original.started})`);
    for (const fixture of ready) {
      await assert.rejects(stat(fixture.home), { code: "ENOENT" });
    }
    const results = JSON.parse(await readFile(join(directory, "results.json"), "utf8"));
    assert.equal(results.results.length, count);
    assert.ok(results.results.every((result: { exitCode: number }) => signal ? result.exitCode !== 0 : result.exitCode === 0));
    verified = true;
  });
}

test("cancelling a selected file reports cancellation and releases its isolated Home", { timeout: 30000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "memsphere-selected-cancel-"));
  let gates: Awaited<ReturnType<typeof processGates>> | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let closed: Promise<unknown[]> | undefined;
  t.after(async () => {
    gates?.publish("release");
    try {
      if (child && child.exitCode === null && child.signalCode === null) {
        await terminateTestProcesses(new Set([child]), "SIGTERM");
        await closed;
      }
    } finally {
      await gates?.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, { timeout: 10000 });
  gates = await processGates(t.signal);
  const testDirectory = join(directory, "test");
  await mkdir(testDirectory);
  const file = join(testDirectory, "selected.system.test.ts");
  const os = { linux: "ubuntu-24.04", darwin: "macos-latest", win32: "windows-latest" }[process.platform];
  const gateModule = new URL("../../../fixtures/process-gates.mjs", import.meta.url).href;
  await writeFile(file, `
    import test from "node:test";
    import { processGate } from ${JSON.stringify(gateModule)};
    test("wait for explicit release", async () => {
      await processGate(${gates.endpoint}, "publish", "selected-started", process.env.MEMSPHERE_HOME);
      await processGate(${gates.endpoint}, "wait", "release");
    });
  `);
  const runner = pathToFileURL(resolve("scripts/ci/changed-test-results.mjs")).href;
  const entry = join(directory, "run.mjs");
  await writeFile(entry, `
    import { runChangedTestJob } from ${JSON.stringify(runner)};
    process.on("message", signal => process.emit(signal));
    process.channel?.unref();
    const report = await runChangedTestJob(${JSON.stringify({ root: directory, fileCount: 1, base: "base", candidate: "candidate" })},
      ${JSON.stringify({ os, suite: "system", title: "Selected system", files: [{ path: "selected.system.test.ts" }] })});
    console.log(JSON.stringify(report));
    process.exitCode = report.exitCode;
  `);
  await copyFile(resolve("package.json"), join(directory, "package.json"));
  await symlink(resolve("node_modules"), join(directory, "node_modules"), "junction");
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  child = spawn(process.execPath, [entry], { env, detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe", "ipc"] });
  closed = once(child, "close");
  let stdout = "", stderr = "";
  child.stdout!.on("data", data => { stdout += data; });
  child.stderr!.on("data", data => { stderr += data; });
  const home = await Promise.race([gates.wait("selected-started"),
    closed.then(() => assert.fail(stdout + stderr))]);
  if (process.platform === "win32") child.send("SIGTERM");
  else child.kill("SIGTERM");
  const [code, signal] = await closed;
  assert.equal(signal, null, stdout + stderr);
  assert.equal(code, 143, stdout + stderr);
  const report = JSON.parse(stdout.trimEnd().split("\n").at(-1)!);
  assert.equal(report.status, "cancelled");
  assert.equal(report.files[0].execution.status, "cancelled");
  await assert.rejects(stat(home), { code: "ENOENT" });
});
