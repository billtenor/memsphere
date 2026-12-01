import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { blockedAttribution } from "../../scripts/ci/check-commit-attribution.mjs";

test("Checks both identity names and email addresses", () => {
  for (const identity of [
    "Codex <person@example.com>",
    "Claude Code <person@example.com>",
    "OpenAI Codex[bot] <person@example.com>",
    "Person <codex@openai.com>",
    "Person <123+OPENAI_CODEX[bot]@users.noreply.github.com>",
    "Person <123+claude[bot]@users.noreply.github.com>",
    "Person <noreply@anthropic.com>",
    "Google Antigravity <person@example.com>",
    "Antigravity[bot] <person@example.com>",
    "Person <antigravity@google.com>",
    "Person <123+google-antigravity[bot]@users.noreply.github.com>"
  ]) assert.equal(blockedAttribution(identity), true, identity);
  for (const identity of [
    "Jean Claude <person@example.com>", "Person <person@example.com>",
    "GitHub <noreply@github.com>", "Person <person@google.com>"
  ]) {
    assert.equal(blockedAttribution(identity), false, identity);
  }
});

test("The workflow CLI checks every introduced commit and reports the offending fields", t => {
  const cwd = mkdtempSync(join(tmpdir(), "memsphere-attribution-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const human = { name: "Person", email: "person@example.com" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const commit = (message: string, author = human, committer = human) => {
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", message], {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email,
        GIT_COMMITTER_NAME: committer.name, GIT_COMMITTER_EMAIL: committer.email }
    });
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  const base = commit("Existing history", { name: "Codex", email: "codex@openai.com" });
  const clean = commit("Document the Codex and Claude policy\n\nCo-authored-by: Teammate <teammate@example.com>");
  const forbidden = commit("Change\n\nco-authored-by: Person <noreply@anthropic.com>",
    { ...human, name: "Codex" }, { ...human, email: "claude@example.com" });
  const head = commit("Follow-up");

  const script = fileURLToPath(new URL("../../scripts/ci/check-commit-attribution.mjs", import.meta.url));
  const eventPath = join(cwd, "event.json");
  const check = (eventName: string, event: object) => {
    writeFileSync(eventPath, JSON.stringify(event));
    return spawnSync(process.execPath, [script], { cwd, encoding: "utf8",
      env: { ...process.env, GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath } });
  };
  const cleanCheck = check("pull_request", { pull_request: { base: { sha: base }, head: { sha: clean } } });
  assert.equal(cleanCheck.status, 0, cleanCheck.stderr);
  for (const result of [
    check("push", { before: base, after: head }),
    check("pull_request", { pull_request: { base: { sha: base }, head: { sha: head } } })
  ]) {
    assert.equal(result.status, 1, result.stderr);
    const [explanation, ...details] = result.stderr.trim().split("\n");
    assert.match(explanation, /未向中国开发者开放/);
    assert.deepEqual(details, ["author", "committer", "Co-authored-by"]
      .map(field => `${forbidden} 的 ${field} 字段命中署名黑名单`));
  }
});
