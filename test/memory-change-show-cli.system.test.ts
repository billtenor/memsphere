import { openContextControl } from "../src/project/context-control.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";



import { assertChangeShowRejected, changeShowFixture } from "./helpers/change-show.js";

// Selector, body-side and diff matrices belong to memory-change-show unit and
// integration tests. These cases keep the command-tree defaults, role access,
// pinned-checkpoint wiring and representative restricted-launcher failures.
test("Reviewer ChangeSet material receipts", async t => {
  const f = await changeShowFixture(t);
  const reference = ["--reference", "concepts/review-evidence"];
  await t.test("omitted part and side select summary and after through the command tree", async () => {
    assert.deepEqual(await f.readMaterial(), await f.readMaterial(["--part", "summary"]));
    const filtered = await f.readMaterial(reference);
    assert.deepEqual(filtered, await f.readMaterial([...reference, "--part", "summary"]));
    assert.equal(filtered.files.length, 1);
    assert.equal(filtered.content, undefined);
    assert.deepEqual(await f.readMaterial([...reference, "--part", "memory"]), await f.readMaterial([...reference, "--part", "memory", "--side", "after"]));
  });
  await t.test("the Runner and the assigned Reviewer independently retrieve the same four checkpoint materials", async () => {
    for (const part of ["summary", "validation", "memory", "diff"]) {
      const args = ["--part", part, ...(part === "memory" ? reference : [])];
      const material = await f.readMaterial(args, "runner");
      assert.equal(material.checkpointDigest, f.checkpoint.checkpointDigest);
      assert.deepEqual(material, await f.readMaterial(args));
    }
  });
  await t.test("pinned material reflects the ChangeSet's create, update, delete and rename", async () => {
    const summary = await f.readMaterial();
    assert.deepEqual(summary.files.map((file: { operation: string }) => file.operation).sort(), ["create", "delete", "rename", "update"]);
    const body = async (side: string) => (await f.readMaterial(["--part", "memory", "--reference", "concepts/existing", "--side", side])).content;
    assert.match(await body("before"), /defines: \[\]/);
    assert.match(await body("after"), /Updated existing content/);
    assert.equal((await f.readMaterial(["--part", "diff"])).files.length, 4);
    assert.equal((await f.readMaterial(["--part", "validation"])).validation.valid, true);
  });
});

test("Reviewer ChangeSet read boundary", async t => {
  const f = await changeShowFixture(t);
  await t.test("reading material preserves the ChangeSet metadata", async () => {
    const original = await readFile(f.metadata, "utf8");
    await f.snapshot();
    assert.equal(await readFile(f.metadata, "utf8"), original);
  });
  await t.test("material receipts omit internal storage paths", async () => {
    assert.doesNotMatch(JSON.stringify(await f.snapshot()), /candidateRoot|source_worktree|memoryRoot/);
  });
  await t.test("body reads require an explicit reference", () => {
    assertChangeShowRejected(f.invoke(["--part", "memory"]), 1, /INVALID_ARGUMENT/);
  });
  await t.test("pinned reads require an explicit checkpoint", () => {
    assertChangeShowRejected(f.command(["memory", "change", "show", f.edit.change.id]), 1, /INVALID_ARGUMENT/);
  });
  await t.test("unknown references do not resolve outside the change", () => {
    assertChangeShowRejected(f.invoke(["--reference", "../../config.json"]), 1, /NOT_FOUND/);
  });
  // Identity-occurrence and allowed-command matrices: reviewer-command-policy unit tests.
  await t.test("a later conflicting cross-Project selector is denied", () => {
    assertChangeShowRejected(f.invoke(["--project", "project", "--project=other"]), 1, /REVIEW_IDENTITY_CONFLICT/);
  });
  await t.test("Reviewer cannot mutate a ChangeSet", () => {
    assertChangeShowRejected(f.command(["memory", "change", "validate", "--change", f.edit.change.id]), 1, /REVIEW_SESSION_DENIED/);
  });
});


test("Reviewer current Project checkpoint queries do not require Artifact External dependencies", { timeout: 180000 }, async t => {
  const f = await changeShowFixture(t);
  const service = (await openContextControl(f.projectRoot))!;
  const snapshot = await service.snapshot(f.env.MEMSPHERE_REVIEW_RUN_ID);
  const own = snapshot.reviews.find(review => review.id === f.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID)!;
  assert.deepEqual(snapshot.artifacts.find(artifact => artifact.id === own.artifactId)!.dependencies, []);
  assert.deepEqual(snapshot.externals, []);
  const body = f.read(["--part", "memory", "--reference", "concepts/existing"]);
  assert.equal(body.project, "project");
  assert.equal(body.checkpointDigest, f.checkpoint.checkpointDigest);
  assert.match(body.content, /Updated existing content/);
});
