import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { BrowserServer } from "playwright";
import { processTable, terminateTestProcesses, windowsProcessAlive } from "../../../../scripts/ci/test-processes.mjs";

// BrowserServer.process() supplies the real browser PID through the controlled
// fixture handshake. No sleep or guessed output interval establishes readiness.
type Ready = { worker: number; wrapper: number; browser: NonNullable<ReturnType<BrowserServer["process"]>["pid"]>; stubborn?: number; home: string };
// POSIX verifies the complete owned ancestry from OS snapshots. Windows has no
// cheap process table: it verifies the processes each fixture reported itself.
const windows = process.platform === "win32";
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
          if (windows) await terminateTestProcesses(new Set(roots), "SIGTERM", { signal: cleanupSignal });
          else {
            const live = new Map((await processTable({ signal: cleanupSignal })).map(row => [row.pid, row.started]));
            const originals = new Map(observed?.map(row => [row.pid, row.started]));
            await terminateTestProcesses(new Set(roots.filter(({ pid }) => !observed ||
              (originals.has(pid) && live.get(pid) === originals.get(pid)))), "SIGTERM", { signal: cleanupSignal });
          }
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
    // Run the actual runner code against a tiny isolated suite, never the whole
    // repository recursively. The runner and its modules are copied without modification.
    for (const file of ["run-tests.mjs", "test-processes.mjs", "test-plan.mjs", "test-cost-report.mjs"]) {
      await copyFile(resolve("scripts/ci", file), join(directory, "scripts/ci", file));
    }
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
    runner = spawn(process.execPath, ["--import", pathToFileURL(bridge).href, join(directory, "scripts/ci/run-tests.mjs"), `--test-concurrency=${count}`], {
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
    const reported = ready.flatMap(fixture => [fixture.worker, fixture.wrapper, fixture.browser, fixture.stubborn]).filter((pid): pid is number => Boolean(pid));
    const actual = windows ? reported.map(pid => ({ pid, parent: 0, started: "reported" })) : await processTable({ signal: t.signal });
    observed = windows ? undefined : actual;
    // Synthetic ancestry belongs only to expectation calculation, never cleanup.
    const before = signal ? actual : [...actual,
      { pid: -1, parent: -2, started: "synthetic cycle" }, { pid: -2, parent: -1, started: "synthetic cycle" }];
    stage = "expected ancestry";
    const parents = new Map(before.map(row => [row.pid, row.parent]));
    const expected = windows ? actual : before.filter(row => {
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
    if (windows) {
      // Terminated Windows processes can stay addressable briefly while the OS
      // releases them; bound that teardown instead of sampling it once.
      const deadline = performance.now() + 5000;
      let alive = expected.filter(row => windowsProcessAlive(row.pid));
      while (alive.length && performance.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        alive = alive.filter(row => windowsProcessAlive(row.pid));
      }
      assert.deepEqual(alive.map(row => row.pid), [], "runner returned with a reported fixture process still alive");
    } else {
      const live = new Map((await processTable({ signal: t.signal })).filter(row => !row.zombie).map(row => [row.pid, row]));
      for (const original of expected) assert.notEqual(live.get(original.pid)?.started, original.started,
        `runner returned with descendant ${original.pid} still alive (started ${original.started})`);
    }
    for (const fixture of ready) {
      await assert.rejects(stat(fixture.home), { code: "ENOENT" });
    }
    const results = JSON.parse(await readFile(join(directory, "results.json"), "utf8"));
    assert.equal(results.results.length, count);
    assert.ok(results.results.every((result: { exitCode: number }) => signal ? result.exitCode !== 0 : result.exitCode === 0));
    if (!signal) assert.ok(results.results.every((result: { tests: Array<{ name: string; seconds: number }> }) =>
      result.tests.length > 0 && result.tests.every(entry => entry.name && entry.seconds >= 0)), "completed files record their per-case durations");
    verified = true;
  });
}
