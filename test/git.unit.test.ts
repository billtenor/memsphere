import assert from "node:assert/strict";
import test from "node:test";
import { missingGitMessage, parseCommittedFiles, parseWorkingTreeStatus } from "../src/git.js";


test("missing Git guidance keeps Windows CLI shells neutral", () => {
  const message = missingGitMessage("win32");

  assert.match(message, /Install Git for Windows/);
  assert.match(message, /PowerShell, CMD, or Git Bash/);
  assert.match(message, /available on PATH/);
  assert.doesNotMatch(message, /run Memsphere from Git Bash/);
});


test("missing Git guidance remains portable outside Windows", () => {
  assert.equal(
    missingGitMessage("linux"),
    "Git is required but was not found. Install Git and ensure it is available on PATH."
  );
});


const blob = "7898192261" + "3b2afb6025042ff6bd878ac1994e85";
const batch = (...parts: string[]) => Buffer.from(parts.join(""));

test("one cat-file batch returns each committed file exactly and in request order", () => {
  const output = batch(`${blob} blob 6\nfirst\n\n`, `${blob} blob 7\n二\nend`, "\n", `${blob} blob 0\n\n`);
  assert.deepEqual(parseCommittedFiles(output, ["HEAD:a.yaml", "HEAD:b c.yaml", "HEAD:empty.yaml"]), ["first\n", "二\nend", ""]);
  assert.deepEqual(parseCommittedFiles(Buffer.alloc(0), []), []);
});

test("one cat-file batch fails instead of returning partial or mismatched files", () => {
  const first = `${blob} blob 2\na\n\n`;
  for (const [output, error] of [
    [batch(first, "HEAD:missing.yaml missing\n"), /could not read file HEAD:missing\.yaml: HEAD:missing\.yaml missing/],
    [batch(first, `${blob} tree 30\n${"x".repeat(30)}\n`), /could not read file HEAD:missing\.yaml/],
    [batch(first), /no result for HEAD:missing\.yaml/],
    [batch(first, `${blob} blob 5\nab`), /incomplete content for HEAD:missing\.yaml/],
    [batch(first, `${blob} blob 1\nab`), /incomplete content for HEAD:missing\.yaml/]
  ] as const) assert.throws(() => parseCommittedFiles(output, ["HEAD:a.yaml", "HEAD:missing.yaml"]), error);
  assert.throws(() => parseCommittedFiles(batch(first, first), ["HEAD:a.yaml"]), /more results than requested/);
});

test("one porcelain v2 status reports branch, HEAD and every changed path", () => {
  const mode = "100644 100644 100644";
  const status = parseWorkingTreeStatus([
    `# branch.oid ${blob}`, "# branch.head master", "# branch.upstream origin/master", "# branch.ab +? -?",
    `1 .M N... ${mode} ${blob} ${blob} statements/a.yaml`,
    `1 M. N... ${mode} ${blob} ${blob} statements/with space.yaml`,
    `2 R. N... ${mode} ${blob} ${blob} R100 statements/new.yaml`, "statements/old.yaml",
    `u UU N... ${mode} 100644 ${blob} ${blob} ${blob} statements/conflict.yaml`,
    "? statements/untracked.yaml", ""
  ].join("\0"));
  assert.deepEqual(status, { branch: "master", head: blob, changedPaths: new Set([
    "statements/a.yaml", "statements/with space.yaml", "statements/new.yaml", "statements/old.yaml",
    "statements/conflict.yaml", "statements/untracked.yaml"
  ]) });
});

test("porcelain v2 status reports detached and unborn HEAD as empty identities", () => {
  assert.deepEqual(parseWorkingTreeStatus(`# branch.oid ${blob}\0# branch.head (detached)\0`), { branch: "", head: blob, changedPaths: new Set() });
  assert.deepEqual(parseWorkingTreeStatus("# branch.oid (initial)\0# branch.head master\0? new.yaml\0"),
    { branch: "master", head: "", changedPaths: new Set(["new.yaml"]) });
  assert.throws(() => parseWorkingTreeStatus("1 .M N...\0"), /invalid entry/);
});
