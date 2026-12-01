import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { parse } from "yaml";

test("the observation workflow's Ubuntu shell gate verifies the live candidate identity", {
  skip: process.platform !== "linux" && "The production shell step runs on Ubuntu"
}, async t => {
  const workflow = parse(await readFile(".github/workflows/changed-full-tests.yml", "utf8"));
  const step = workflow.jobs["observation-result"].steps.find(step => step.name === "Confirm candidate is still current");
  assert.equal(typeof step.run, "string");
  const bin = await mkdtemp(join(tmpdir(), "memsphere-observation-gh-"));
  t.after(() => rm(bin, { recursive: true, force: true }));
  await writeFile(join(bin, "gh"), [
    "#!/bin/sh",
    'test "$#" -eq 2 && test "$1" = api && test "$2" = repos/fixture/memsphere/pulls/42 || exit 64',
    'printf "%s\\n" "$FIXTURE_GH_RESPONSE"',
    ""
  ].join("\n"), { mode: 0o700 });
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const candidate = "c".repeat(40);
  const changed = "d".repeat(40);
  const current = {
    state: "open", mergeable: true, base: { ref: "master", sha: base }, head: { sha: head }, merge_commit_sha: candidate
  };
  const run = (overrides: Partial<typeof current> | { mergeable: null }) => {
    const result = spawnSync("bash", ["--noprofile", "--norc", "-c", step.run], {
      encoding: "utf8",
      env: {
        PATH: bin + delimiter + process.env.PATH,
        GITHUB_REPOSITORY: "fixture/memsphere",
        PR_NUMBER: "42",
        BASE: base,
        HEAD: head,
        CANDIDATE: candidate,
        FIXTURE_GH_RESPONSE: JSON.stringify({ ...current, ...overrides })
      }
    });
    if (result.error) throw result.error;
    return result;
  };
  await t.test("matching base, head and candidate are accepted", () => {
    const { status, stdout, stderr } = run({});
    assert.equal(status, 0, stdout + stderr);
    assert.equal(stdout, "");
    assert.equal(stderr, "");
  });
  for (const [reason, overrides] of [
    ["base changed", { base: { ref: "master", sha: changed } }],
    ["base branch changed without changing SHA", { base: { ref: "release", sha: base } }],
    ["head changed", { head: { sha: changed } }],
    ["candidate changed", { merge_commit_sha: changed }],
    ["PR is not mergeable", { mergeable: false }],
    ["PR mergeability is pending", { mergeable: null }],
    ["PR is closed", { state: "closed" }]
  ] as const) {
    await t.test(`rejects when ${reason}`, () => {
      const { status, stdout, stderr } = run(overrides);
      assert.equal(status, 1);
      assert.match(stdout, /Observation incomplete/);
      assert.equal(stderr, "");
    });
  }
});
