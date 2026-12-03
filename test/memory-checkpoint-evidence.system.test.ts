import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { addMemoryChangeScope, editMemories, publishMemoryChange, renameMemory, validateMemoryChange } from "../src/memory/changeset.js";
import { currentMemorySyntax } from "../src/memory/syntax.js";
import { assertChangeShowRejected, changeShowFixture } from "./helpers/change-show.js";

test("Checkpoint evidence stays fixed across unvalidated body, scope and target edits until revalidation", async t => {
  const f = await changeShowFixture(t);
  const original = await f.snapshot();
  // Each group observes all four views once: candidate body/scope edits, then
  // target-set edits. Any leaked edit would remain visible in the group's view.
  await writeFile(f.candidate, (await readFile(f.candidate, "utf8")).replace("Pinned content", "Unvalidated content"));
  await addMemoryChangeScope({ home: f.home, project: "project", changeId: f.edit.change.id, reference: "concepts/scope-only" });
  assert.deepEqual(await f.snapshot(), original);
  assertChangeShowRejected(f.invoke(["--part", "memory", "--reference", "concepts/scope-only"]), 1, /NOT_FOUND/);
  await editMemories({ references: ["concepts/later-target"], changeId: f.edit.change.id });
  await editMemories({ references: ["concepts/late-delete"], operation: "delete", changeId: f.edit.change.id });
  await renameMemory({ reference: "concepts/late-rename", newName: "late-renamed", changeId: f.edit.change.id });
  assert.deepEqual(await f.snapshot(), original);
  const newer = await validateMemoryChange(f.edit.change.id);
  assert.notEqual(newer.checkpointDigest, f.checkpoint.checkpointDigest);
  assertChangeShowRejected(f.invoke(), 1, /CHECKPOINT_CONFLICT/);
  f.setDigest(newer.checkpointDigest);
  assert.ok((await f.readMaterial()).files.some((file: { reference: string }) => file.reference === "concepts/later-target"));
});

test("Checkpoint validation identity changes with a non-target dependency and preserves identical revalidation", async t => {
  const f = await changeShowFixture(t);
  const added = await editMemories({ references: ["statements/uses-dependency"], changeId: f.edit.change.id });
  await writeFile(join(added.candidateRoot, "statements/uses-dependency.yaml"), `!statement\nsyntax: ${currentMemorySyntax}\nnames: [uses-dependency]\nasserts:\n  - !ref\n    target: statements/dependency\n`);
  const first = await validateMemoryChange(f.edit.change.id); assert.deepEqual(first.issues, []);
  f.setDigest(first.checkpointDigest);
  const before = await f.snapshot();
  const identical = await validateMemoryChange(f.edit.change.id);
  assert.equal(identical.checkpointDigest, first.checkpointDigest);
  assert.deepEqual(await f.snapshot(), before);
  const other = await editMemories({ references: ["statements/dependency"], operation: "delete" });
  await publishMemoryChange(other.change.id);
  assert.deepEqual(await f.snapshot(), before);
  const failed = await validateMemoryChange(f.edit.change.id);
  assert.ok(failed.issues.length > 0);
  assert.notEqual(failed.checkpointDigest, first.checkpointDigest);
  assertChangeShowRejected(f.invoke(), 1, /CHECKPOINT_CONFLICT/);
  f.setDigest(failed.checkpointDigest);
  const validation = (await f.readMaterial(["--part", "validation"])).validation;
  assert.equal(validation.valid, false); assert.ok(validation.issues.length > 0);
  const repeated = await validateMemoryChange(f.edit.change.id);
  assert.equal(repeated.checkpointDigest, failed.checkpointDigest);
  assert.deepEqual((await f.readMaterial(["--part", "validation"])).validation, validation);
});
