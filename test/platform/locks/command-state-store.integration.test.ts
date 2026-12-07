import assert from "node:assert/strict";
import test from "node:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { businessFixture } from "../../helpers/business-data.js";
import { createCommandState } from "../../../src/home/command-state-store.js";

async function sessionProcesses(t: import("node:test").TestContext) {
  const f = await businessFixture(t, {});
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { pathToFileURL } = await import("node:url");
  const { resolve } = await import("node:path");
  const source = pathToFileURL(resolve("src/home/command-state-store.ts")).href;
  const exec = promisify(execFile);
  await writeFile(join(f.home, "config.json"), JSON.stringify({ runner_agents: { codex: { identity_enabled: true } } }));
  const run = async (session: string, project = "project-a", runId = "run-a", before = "") => {
    const script = `import {createCommandState,openCommandStates} from ${JSON.stringify(source)}; ${before}; console.log(JSON.stringify(await createCommandState(${JSON.stringify(project)},${JSON.stringify(runId)})));`;
    const result = await exec(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], {
      env: { ...process.env, MEMSPHERE_HOME: f.home, CODEX_THREAD_ID: session, TRAECLI_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" }, timeout: 8000
    });
    return JSON.parse(result.stdout);
  };
  return { ...f, run };
}

test("same-session concurrent creation is idempotent through ValueStore and preserves reads", { timeout: 20000 }, async t => {
  const f = await sessionProcesses(t);
  const states = await Promise.all(Array.from({ length: 4 }, () => f.run("same-session")));
  assert.ok(states.every(s => s.id === "codex-same-session" && s.groupId === "run-a"));
  const { openCommandStates } = await import("../../../src/home/command-state-store.js");
  const store = (await openCommandStates(false, f.home))!;
  const row = (await store.get({}, "codex-same-session"))!;
  assert.equal(row.revision, "1", "concurrent duplicate creation must not rewrite the winning record");
  const value = row.value as import("../../../src/home/command-state-store.js").CommandState;
  await store.update({}, row.id, { ...value, state: { reads: { "artifact:A": { readAt: new Date().toISOString() } } } }, { expectedRevision: row.revision });
  await Promise.all([f.run("same-session"), f.run("same-session")]);
  const current = (await store.get({}, row.id))!;
  assert.equal(current.revision, "2");
  assert.deepEqual(Object.keys((current.value as typeof value).state.reads!), ["artifact:A"]);
  const { stat } = await import("node:fs/promises");
  await assert.rejects(stat(join(f.home, ".runtime", "runner-sessions.lock")), { code: "ENOENT" });
});
