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
import { openContextControl } from "../src/project/context-control.js";
import { readProjectConfig } from "../src/config.js";
import { createViewServer } from "../src/commands/view.js";

// The Runner bound as a graph reviewer through the real CLI: preflight,
// start, report receipt, self-check node commands, the rejected vote,
// Continue, rebinding and the View binding API and review projection.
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
  config.control_plane = { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
    actors: { reviewer: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } } };
  await writeFile(join(f.root, "config.json"), JSON.stringify(config));
  const procedure = join(f.directory, "graph.yaml");
  await writeFile(procedure, `!procedure\nsyntax: memsphere-20261027-stable\nnames: [self-check]\ndefines: [Self-check]\nmode: graph\nactions:\n  - !action\n    id: A\n    description: Produce A\n    dependencies: [!dependency {from: START}]\n    artifact:\n      name: A output\n      model: {definedBy: raw.json, definition: '{}'}\n      review: [approval]\n      payload: {contentType: text/plain}\n`);
  const env = { ...process.env, MEMSPHERE_HOME: f.home, XDG_RUNTIME_DIR: f.directory, CODEX_THREAD_ID: "self-check-session", TRAECLI_THREAD_ID: "", CLAUDE_CODE_SESSION_ID: "" };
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
  const binding = join(f.directory, "review.json");
  const bind = (actors: string[]) => writeFile(binding, JSON.stringify({ reviews: { "self-check#actions[A]": { policy: "artifact_acceptance.unanimous" } }, slots: { "self-check::approval": { actors } } }));
  return { ...f, procedure, run, call, binding, bind, inspect: async (runId: string) => (await openContextControl(f.root))!.inspect(runId) };
}

for (const language of ["zh-CN", "en"] as const) test(`CLI Runner self-check decides a graph round in ${language}`, { timeout: 180000 }, async t => {
  const f = await fixture(t, language);
  const preflight = await f.call("run", "start", "--file", f.procedure, "--name", "Preflight");
  assert.equal(preflight.status, "review_configuration_required");
  assert.deepEqual(preflight.actors.find((a: { id: string }) => a.id === "runner"), { id: "runner", name: "Runner", kind: "runner", permissions: ["artifact.read", "artifact.submit", "decision.decide"] });

  await f.bind(["runner"]);
  const start = await f.call("run", "start", "--file", f.procedure, "--review-config", f.binding, "--name", "Self-check");
  const report = await f.call("continue", "report", "--artifact", "candidate");
  assert.equal(report.status, "awaiting_review");
  assert.deepEqual(report.nextAction.args, ["continue", "review", "show"]);
  const snapshot = await f.inspect(start.runId), step = snapshot.steps[0], round = step.reviewRounds![0];
  const handle = `graph-review-${start.runId}__${step.id}`;
  const target = ["--run", start.runId, "--review", handle];
  assert.equal(snapshot.reviews.filter((r: { reviewer: { role: string } }) => r.reviewer.role === "runner").length, 1);

  // The receipt's next action is executable as returned, by the same bound identity.
  const shown = await f.call("continue", "review", "show");
  assert.equal(shown.progress.phase, "reviewing");
  // Continue delegates to the native self-check command, whose next action names the Run and Review explicitly.
  assert.deepEqual(shown.nextAction.args.slice(0, 5), ["--project", "test-project", "run", "review", "report"]);
  assert.deepEqual(shown.nextAction.args.slice(-4), target);
  const native = await f.call("run", "review", "show", ...target);
  assert.ok(native.node, JSON.stringify(native));
  // Opening the self-check explains it in the Run language, including the strongly advised context-inheriting sub-agent.
  const subAgent = language === "en" ? /sub-agent/ : /子 Agent/;
  assert.match(shown.guidance, subAgent);
  assert.match((await f.run(["run", "review", "show", ...target])).stdout, subAgent);
  // The Runner lists its node tree like a reviewer, with or without --run.
  for (const listed of [await f.call("run", "review", "list", ...target), await f.call("run", "review", "list", "--review", handle)]) {
    assert.equal(listed.reviewId, handle);
    assert.equal(listed.progress.phase, "reviewing");
    assert.ok(listed.tree.children.length > 0, JSON.stringify(listed));
  }
  const outside = await f.run(["run", "review", "list", "--run", "run-other", "--review", handle, "--output", "json"], false);
  assert.equal(JSON.parse(outside.stderr).error.code, "NOT_FOUND");
  const exploration = await f.run(["run", "review", "list", "--run", start.runId, "--review", "exploration-review-x", "--output", "json"], false);
  assert.equal(JSON.parse(exploration.stderr).error.code, "INVALID_ARGUMENT");

  const rejected = await f.run(["run", "review", "vote", "--review", handle, "--round", round.id, "--vote", "approve", "--output", "json"], false);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /RUNNER_VOTE_IN_SELF_CHECK/);
  assert.deepEqual(JSON.parse(rejected.stderr).error.nextAction.args, ["--project", "test-project", "run", "review", "show", ...target]);
  const text = await f.run(["run", "review", "vote", "--review", handle, "--round", round.id, "--vote", "approve"], false);
  assert.match(text.stderr, language === "en" ? /run review submit/ : /随自检提交/);

  for (let current = native; current.node; current = await f.call("run", "review", "show", ...target)) {
    const saved = await f.call("run", "review", "report", ...target, "--artifact", JSON.stringify({ applicable: true }));
    assert.equal(saved.savedNodeId, current.node.nodeId);
    // Guidance opens the self-check only; once a node is reported the next show omits it.
    if (current.node.kind !== "open_review") assert.equal((await f.call("run", "review", "show", ...target)).guidance, undefined);
  }
  assert.equal((await f.call("run", "review", "show", ...target, "--all")).guidance, undefined);
  const submitted = await f.call("run", "review", "submit", ...target, "--artifact", JSON.stringify({ vote: "approve", summary: "Checked" }));
  assert.equal(submitted.decisionVote, "included");
  assert.equal(submitted.vote, "approve");
  assert.equal(submitted.outcome, "passed");
  const summary = await f.call("run", "review", "show", "--review", handle);
  assert.deepEqual(summary.assignments.map((a: { kind: string; status: string; vote?: string }) => [a.kind, a.status, a.vote]), [["runner", "submitted", "approve"]]);
  assert.equal(summary.assignmentCount, 1);
  const again = await f.run(["run", "review", "vote", "--review", handle, "--round", round.id, "--vote", "approve", "--output", "json"], false);
  assert.match(again.stderr, /RUNNER_VOTE_IN_SELF_CHECK/);
});

test("graph rebinding to the Runner affects the next round and the View shows the self-check", { timeout: 180000 }, async t => {
  const f = await fixture(t, "zh-CN");
  await f.bind(["reviewer"]);
  const start = await f.call("run", "start", "--file", f.procedure, "--review-config", f.binding, "--name", "Rebind");
  await f.call("continue", "report", "--artifact", "candidate");
  const updated = await f.call("run", "binding", "update", "--run", start.runId, "--slot", "self-check::approval", "--actor", "runner");
  assert.deepEqual(updated.nextRound["self-check::approval"], { actorIds: ["runner"], skipped: false });
  const first = (await f.inspect(start.runId)).steps[0];
  const handle = `graph-review-${start.runId}__${first.id}`;
  const blocked = await f.run(["run", "review", "submit", "--run", start.runId, "--review", handle, "--artifact", JSON.stringify({ vote: "approve" }), "--output", "json"], false);
  assert.match(blocked.stderr, /REVIEW_CONFLICT/);

  const config = await readProjectConfig("test-project", f.home), server = createViewServer(config);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects/test-project`;
  try {
    const endpoint = `${api}/runs/${start.runId}/bindings`;
    const posted = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json", origin: new URL(endpoint).origin }, body: JSON.stringify({ slot: "self-check::approval", actorIds: ["runner", "reviewer"] }) });
    assert.equal(posted.status, 200, await posted.clone().text());
    const comments = join(f.directory, "comments.json"); await writeFile(comments, JSON.stringify([{ body: "Revise" }]));
    // A wrong severity in the comments file is a caller error naming the field and its allowed values.
    const badComments = join(f.directory, "bad-comments.json"); await writeFile(badComments, JSON.stringify([{ body: "Revise", severity: "major" }]));
    const invalid = await f.run(["continue", "review", "submit-for-human", "--assignment", "reviewer", "--vote", "request_changes", "--comments-file", badComments, "--authorization-note", "Isolated fixture authorization", "--output", "json"], false);
    assert.deepEqual(JSON.parse(invalid.stderr).error, { code: "INVALID_ARGUMENT", details: { diagnostics: [
      { code: "invalid_enum_value", path: ["comments", "0", "severity"], allowed: ["blocking", "risk", "suggestion"] }] } });
    await f.call("continue", "review", "submit-for-human", "--assignment", "reviewer", "--vote", "request_changes", "--comments-file", comments, "--authorization-note", "Isolated fixture authorization");
    // The revision's next step names the summary it requires, and leaving it out says which options supply it.
    const enter = (await f.call("run", "status", "--run", start.runId)).nextAction.args;
    assert.deepEqual(enter.slice(2, 5), ["run", "step", "enter"]);
    assert.deepEqual((await f.call(...enter)).nextAction.args.slice(-4), ["--artifact-file", "<file>", "--revision-summary-file", "<revision-summary>"]);
    const unsummarized = await f.run(["continue", "report", "--artifact", "revised", "--output", "json"], false);
    assert.deepEqual(JSON.parse(unsummarized.stderr).error, { code: "REVISION_SUMMARY_REQUIRED", details: { diagnostics: [
      { code: "exactly_one_required", path: ["--revision-summary", "--revision-summary-file"] }] } });
    await f.call("continue", "report", "--artifact", "revised", "--revision-summary", "Revised");
    const step = (await f.inspect(start.runId)).steps[0], round = step.reviewRounds!.at(-1)!;
    assert.notEqual(round.id, first.reviewRounds![0].id);
    const response = await fetch(`${api}/runs/${start.runId}/artifact-reviews/${encodeURIComponent(handle)}/rounds/${round.id}?actor_id=reviewer`);
    assert.equal(response.status, 200, await response.clone().text());
    const context = await response.json();
    assert.equal(context.review.round.runner.status, "running");
    assert.deepEqual(context.review.round.runner.slotNames, ["approval"]);
    assert.equal(context.review.round.runner.reviewProgress.phase, "reviewing");
    // The self-check counts as one of the round's reviewers next to the Human Assignment.
    assert.deepEqual([context.review.round.submitted, context.review.round.total, context.review.round.decisionReady], [0, 2, false]);
    assert.equal(context.rounds.at(-1).runnerSelfCheck.status, "running");
  } finally {
    server.close();
  }
});
