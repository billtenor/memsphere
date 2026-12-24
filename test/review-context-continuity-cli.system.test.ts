import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { ownTestProcess } from "./helpers/owned-process.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";
import { openContextControl } from "../src/project/context-control.js";

// Participant context continuity through the real CLI and the View API: the Project default, a Run override at
// start, every rejection, the adjustment command in both languages, and the View binding endpoint.
const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

async function fixture(t: test.TestContext, language: "zh-CN" | "en") {
  const f = await initializedContextFixture(t);
  await writeFile(join(f.home, "config.json"), JSON.stringify({ language, runner_agents: { codex: { identity_enabled: true, async_enabled: false } } }));
  const memory = join(f.root, "memory");
  await exec("git", ["init", "-b", "master"], { cwd: f.root });
  await exec("git", ["init", "-b", "master"], { cwd: memory });
  await exec("git", ["-c", "user.name=Graph Test", "-c", "user.email=graph@example.invalid", "commit", "--allow-empty", "-m", "Fixture baseline"], { cwd: memory });
  const config = JSON.parse(await readFile(join(f.root, "config.json"), "utf8"));
  config.store = { type: "managed", branch: "master", published_revision: (await exec("git", ["rev-parse", "HEAD"], { cwd: memory })).stdout.trim() };
  config.control_plane = { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: {
    claude: { kind: "agent", name: "Claude", permissions: ["artifact.read", "decision.assess"], agent: { provider: "claude", context_continuity: "review" } },
    codex: { kind: "agent", name: "Codex", permissions: ["artifact.read", "decision.assess"], agent: { provider: "codex" } },
    traex: { kind: "agent", name: "Traex", permissions: ["artifact.read", "decision.assess"], agent: { provider: "traex" } },
    human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } } };
  await writeFile(join(f.root, "config.json"), JSON.stringify(config));
  const procedure = join(f.directory, "graph.yaml");
  await writeFile(procedure, `!procedure\nsyntax: memsphere-20261027-stable\nnames: [continuity]\ndefines: [Continuity]\nmode: graph\nactions:\n  - !action\n    id: A\n    description: Produce A\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: A output\n      model: {definedBy: raw.json, definition: '{}'}\n      review: [approval]\n      payload: {contentType: text/plain}\n`);
  const env = { ...process.env, MEMSPHERE_HOME: f.home, XDG_RUNTIME_DIR: f.directory, CODEX_THREAD_ID: "continuity-session", TRAECLI_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
  const run = async (args: string[], ok = true) => {
    t.signal.throwIfAborted();
    const pending = exec(process.execPath, [cli, "--project", "test-project", ...args], { cwd: f.root, env });
    ownTestProcess(pending.child, t.signal, f.beforeCleanup);
    try {
      const result = await pending;
      assert.ok(ok, `expected failure: ${args.join(" ")}\n${result.stdout}`);
      return { status: 0, stdout: result.stdout, stderr: result.stderr };
    } catch (error) {
      const failed = error as { code?: number; stdout?: string; stderr?: string; message: string };
      if (ok) throw new Error(`${failed.message}\nstdout: ${failed.stdout}\nstderr: ${failed.stderr}`);
      return { status: failed.code ?? 1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
    }
  };
  const call = async (...args: string[]) => JSON.parse((await run([...args, "--output", "json"])).stdout);
  const reviewConfig = async (participants?: object) => {
    const file = join(f.directory, `review-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(file, JSON.stringify({ reviews: { "continuity#actions[A]": { policy: "artifact_acceptance.unanimous" } },
      slots: { "continuity::approval": { actors: ["claude", "codex", "traex", "human"] } }, ...(participants ? { participants } : {}) }));
    return file;
  };
  return { ...f, procedure, run, call, reviewConfig };
}

test("Run details hide frozen fallback eligibility while bindings reflect an explicit choice of the default mode", async t => {
  const f = await fixture(t, "en");
  const { runId } = await f.call("run", "start", "--file", f.procedure, "--name", "Details", "--review-config", await f.reviewConfig());
  const service = (await openContextControl(f.root))!;
  const createReview = service.stores.review.create.bind(service.stores.review);
  service.stores.review.create = async () => {
    service.stores.review.create = createReview;
    throw Error("review interrupted");
  };
  await service.withGraph(async graph => {
    const step = (await graph.snapshot(runId)).steps[0];
    await graph.enter(runId, step.id);
    await assert.rejects(graph.report(runId, step.id, { text: "first" }), /review interrupted/);
  });
  const server = createViewServer(await readProjectConfig("test-project", f.home));
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => { server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/test-project/runs/${runId}`;
  const pending = (await service.inspect(runId)).steps[0];
  const round = pending.frames![0].submissionFrame.round!;
  assert.equal(round.reviewConfig.reviewers.traex.contextContinuityDefaulted, true);
  assert.equal(round.reviewConfig.reviewers.claude.contextContinuityDefaulted, false);
  const interrupted = await fetch(url);
  assert.equal(interrupted.status, 200);
  assert.equal((await interrupted.text()).includes('"contextContinuityDefaulted"'), false);
  assert.deepEqual((await service.inspect(runId)).steps[0], pending);
  const recovered = await service.withGraph(graph => graph.advance(runId));
  assert.equal(recovered.steps[0].status, "awaiting_review");
  assert.deepEqual(recovered.steps[0].reviewRounds, [round]);
  const bindings = async () => (await fetch(url + "/bindings")).json() as Promise<{ defaultParticipants: string[]; participants: Record<string, string> }>;
  const before = await bindings();
  assert.equal(before.participants.traex, "review");
  assert.ok(before.defaultParticipants.includes("traex"));
  const saved = await fetch(url + "/bindings", { method: "POST", headers: { "content-type": "application/json", origin: new URL(url).origin },
    body: JSON.stringify({ participant: "traex", contextContinuity: "review" }) });
  assert.equal(saved.status, 200);
  const after = await bindings();
  assert.equal(after.participants.traex, "review");
  assert.deepEqual(after.defaultParticipants, ["codex"]);
  for (const query of ["", "?representation=action&action=A", "?representation=artifacts", "?representation=overview"]) {
    const response = await fetch(url + query);
    assert.equal(response.status, 200, query);
    const body = await response.text();
    assert.equal(body.includes('"contextContinuityDefaulted"'), false, query || "full");
    const { context } = JSON.parse(body).run;
    if (!query.endsWith("overview")) for (const [step] of [context.steps, context.graph.work]) {
      const reviewers = step.reviewRounds[0].reviewConfig.reviewers;
      assert.equal(reviewers.traex.contextContinuity, "review");
      assert.equal(reviewers.claude.contextContinuity, "review");
    }
  }
  const frozen = (await service.inspect(runId)).steps[0].reviewRounds![0].reviewConfig.reviewers;
  assert.equal(frozen.traex.contextContinuityDefaulted, true);
  assert.equal(frozen.claude.contextContinuityDefaulted, false);
  const facts = await service.withGraph(graph => graph.reviewContinuityFacts(runId, pending.id, round.id, "traex", "retry"));
  assert.equal(facts.defaulted, true);
});

for (const language of ["zh-CN", "en"] as const) test(`participant context continuity is set at start, adjusted by command and through the View in ${language}`, { timeout: 180000 }, async t => {
  const f = await fixture(t, language);
  const preflight = await f.call("run", "start", "--file", f.procedure, "--name", "Preflight");
  assert.equal(preflight.status, "review_configuration_required");
  const actors = Object.fromEntries(preflight.actors.map((a: { id: string; contextContinuity?: string }) => [a.id, a.contextContinuity]));
  assert.deepEqual(actors, { runner: undefined, claude: "review", codex: "review", traex: "review", human: undefined });

  for (const [participants, code] of [
    [{ traex: { context_continuity: "invalid" } }, "INVALID_ARGUMENT"],
    [{ human: { context_continuity: "run" } }, "INVALID_ARGUMENT"],
    [{ runner: { context_continuity: "run" } }, "INVALID_ARGUMENT"],
    [{ missing: { context_continuity: "run" } }, "INVALID_ARGUMENT"],
    [{ codex: { context_continuity: "forever" } }, "INVALID_ARGUMENT"]
  ] as const) {
    // JSON errors carry the public code only; the per-entry reasons are covered by the module test.
    const rejected = await f.run(["run", "start", "--file", f.procedure, "--name", "Rejected", "--review-config", await f.reviewConfig(participants), "--output", "json"], false);
    assert.notEqual(rejected.status, 0);
    assert.equal(JSON.parse(rejected.stderr).error.code, code, rejected.stderr);
  }

  const start = await f.call("run", "start", "--file", f.procedure, "--name", "Continuity", "--review-config", await f.reviewConfig({ codex: { context_continuity: "run" }, traex: { context_continuity: "review" } }));
  const shown = await f.call("run", "binding", "show", "--run", start.runId);
  assert.deepEqual(shown.participants, { claude: "review", codex: "run", traex: "review" });
  const adjusted = await f.call("run", "binding", "continuity", "--run", start.runId, "--actor", "claude", "--mode", "round");
  assert.equal(adjusted.participants.claude, "round");
  const text = await f.run(["run", "binding", "continuity", "--run", start.runId, "--actor", "claude", "--mode", "run"]);
  assert.match(text.stdout, /claude/);
  const traex = await f.call("run", "binding", "continuity", "--run", start.runId, "--actor", "traex", "--mode", "run");
  assert.equal(traex.participants.traex, "run");
  const human = await f.run(["run", "binding", "continuity", "--run", start.runId, "--actor", "human", "--mode", "run", "--output", "json"], false);
  assert.match(human.stderr, /NOT_FOUND/);

  const config = await readProjectConfig("test-project", f.home), server = createViewServer(config);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/test-project`;
  try {
    const endpoint = `${api}/runs/${start.runId}/bindings`;
    const read = await (await fetch(endpoint)).json() as { participants: object };
    assert.deepEqual(read.participants, { claude: "run", codex: "run", traex: "run" });
    const post = (body: object) => fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", origin: new URL(endpoint).origin }, body: JSON.stringify(body) });
    const saved = await post({ participant: "codex", contextContinuity: "review" });
    assert.equal(saved.status, 200, await saved.clone().text());
    assert.equal(((await saved.json()) as { bindings: { participants: Record<string, string> } }).bindings.participants.codex, "review");
    assert.equal((await post({ participant: "traex", contextContinuity: "review" })).status, 200);
    const refused = await post({ participant: "traex", contextContinuity: "invalid" });
    assert.equal(refused.status, 400);
    assert.deepEqual(((await (await fetch(endpoint)).json()) as { participants: object }).participants, { claude: "run", codex: "review", traex: "review" });
  } finally {
    server.close();
  }
});
