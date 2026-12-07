import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runGit } from "../../../src/git.js";
import { createGhTransport, discoverPullRequests } from "../../../src/memory/embedded-context.js";
import { fixture } from "../../helpers/embedded-continuation.js";

test("gh real transport propagates nonzero, malformed output and bounded timeout as unknown discovery", async () => fixture(async f => {
  await runGit(["switch", "-c", "feature"]); await runGit(["remote", "add", "origin", "git@github.com:owner/repo.git"]); await runGit(["config", "push.default", "current"]);
  const script = join(f.home, "bad-gh.cjs");
  for (const body of ["process.exit(7)", "process.stdout.write('malformed')"]) {
    await writeFile(script, body);
    assert.equal((await discoverPullRequests(f.linked, "refs/heads/feature", [], createGhTransport(process.execPath, [script]))).discovery.status, "unknown");
  }
  await writeFile(script, "setTimeout(()=>process.stdout.write('{}'),10000)");
  const transport = createGhTransport(process.execPath, [script]);
  await assert.rejects(transport([], f.linked, 40), error => Boolean((error as { killed?: boolean }).killed));
  const bounded = (args: string[], cwd: string) => transport(args, cwd, 40);
  assert.equal((await discoverPullRequests(f.linked, "refs/heads/feature", [], bounded)).discovery.status, "unknown");
}));
