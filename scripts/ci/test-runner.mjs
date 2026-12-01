import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { terminateTestProcesses } from "./test-processes.mjs";
import { parseTopLevelTests } from "./test-cost-report.mjs";

export async function runTestFiles({
  testDirectory, selected, fileCount, suite, title, concurrency = availableParallelism(),
  nodeArguments = [], resultsPath, cwd, build, executionProof, shard
}) {
  const testName = file => relative(testDirectory, file).split(sep).join("/");

  const started = performance.now();
  const testHome = await mkdtemp(join(tmpdir(), "memsphere-test-home-"));
  const results = [];
  let next = 0;
  let cancelled;
  let termination;
  const active = new Set();
  const cancel = signal => {
    if (cancelled) return;
    cancelled = signal;
    console.error(`Cancelling tests (${signal}); reclaiming owned process trees.`);
    termination = terminateTestProcesses(active, signal).catch(error => {
      // A failed OS tree query must be reported, but must not leave the runner
      // waiting forever for its direct children to close their output pipes.
      for (const child of active) {
        try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL"); }
        catch (killError) { if (killError.code !== "ESRCH") console.error(killError); }
      }
      throw error;
    });
    // Keep a rejection observed until the workers and final cleanup await it.
    void termination.catch(() => undefined);
  };
  const interrupt = () => cancel("SIGINT");
  const terminate = () => cancel("SIGTERM");
  const hangup = () => cancel("SIGHUP");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  process.on("SIGHUP", hangup);
  try {
    if (build && !cancelled) {
      const code = await new Promise((resolveBuild, rejectBuild) => {
        const child = spawn(process.execPath, build, {
          cwd, detached: process.platform !== "win32", stdio: "inherit"
        });
        active.add(child);
        child.on("error", rejectBuild);
        child.on("close", code => {
          active.delete(child);
          resolveBuild(code);
        });
      });
      if (code !== 0 && !cancelled) throw new Error("Build failed before the selected tests could run");
    }
    console.log(`Running ${selected.length}/${fileCount} files, suite ${title}, concurrency ${concurrency}`);
    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
      while (!cancelled && next < selected.length) {
        const file = selected[next++];
        console.log(`# Starting: ${testName(file)}`);
        const home = await mkdtemp(join(testHome, "file-"));
        if (cancelled) { await rm(home, { recursive: true, force: true }); break; }
        const fileStarted = performance.now();
        const proofPath = executionProof && join(home, "test-execution.json");
        const proofArguments = executionProof ? [
          "--experimental-test-isolation=none",
          "--test-reporter=tap", "--test-reporter-destination=stdout",
          `--test-reporter=${executionProof.reporter}`, `--test-reporter-destination=${proofPath}`
        ] : [];
        const result = await new Promise(resolveResult => {
          const child = spawn(process.execPath, ["--import", "tsx", "--test", "--test-concurrency=1",
            ...nodeArguments, ...proofArguments, file], {
            cwd,
            env: { ...process.env, MEMSPHERE_HOME: home },
            detached: process.platform !== "win32",
            stdio: ["ignore", "pipe", "pipe"]
          });
          active.add(child);
          const output = [];
          child.stdout.on("data", data => output.push(data));
          child.stderr.on("data", data => output.push(data));
          child.on("error", error => output.push(Buffer.from(`${error.stack}\n`)));
          child.on("close", (code, signal) => {
            active.delete(child);
            resolveResult({ code: code ?? 1, signal, output: Buffer.concat(output).toString() });
          });
        });
        if (termination) await termination;
        const seconds = (performance.now() - fileStarted) / 1000;
        // Keep each file's TAP intact even when files execute concurrently.
        console.log(`\n# File: ${testName(file)} (${seconds.toFixed(2)}s)`);
        process.stdout.write(result.output);
        const evidence = executionProof
          ? await executionProof.read(proofPath, { ...result, signal: result.signal ?? cancelled })
          : undefined;
        results.push({ file: testName(file), seconds, exitCode: result.code, signal: result.signal,
          ...(resultsPath ? { tests: parseTopLevelTests(result.output) } : {}),
          ...(evidence ? { execution: evidence } : {}) });
        await rm(home, { recursive: true, force: true });
      }
    }));
  } finally {
    if (active.size && !cancelled) cancel("SIGTERM");
    if (termination) await termination;
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
    await rm(testHome, { recursive: true, force: true });
    if (resultsPath) {
      const path = resolve(resultsPath);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, JSON.stringify({ platform: process.platform, suite, shard, title,
        seconds: (performance.now() - started) / 1000, planned: selected.map(testName), results }, null, 2) + "\n");
    }
  }
  const failures = results.filter(result => result.exitCode !== 0);
  console.log(`\nFiles: ${results.length}; failed: ${failures.length}; elapsed: ${((performance.now() - started) / 1000).toFixed(2)}s`);
  const exitCode = cancelled ? ({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[cancelled]) : failures.length ? 1 : 0;
  return { exitCode, ...(cancelled ? { cancelled } : {}), results };
}
