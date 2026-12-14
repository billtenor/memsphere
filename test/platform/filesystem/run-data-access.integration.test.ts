import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportArtifactBytes } from "../../../src/commands/run.js";

test("Artifact export protects managed roots and force replaces a hard-linked working copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-run-export-"));
  try {
    const runsRoot = join(root, "runs");
    const bytes = Buffer.from("fresh candidate\n");
    const target = join(root, "copy.md");
    await exportArtifactBytes(bytes, target, false, [runsRoot]);
    assert.equal(await readFile(target, "utf8"), "fresh candidate\n");
    await assert.rejects(exportArtifactBytes(bytes, target, false, [runsRoot]), { code: "EEXIST" });
    const frozen = join(root, "frozen.md");
    await writeFile(frozen, "immutable\n");
    await rm(target);
    await link(frozen, target);
    await exportArtifactBytes(bytes, target, true, [runsRoot]);
    assert.equal(await readFile(frozen, "utf8"), "immutable\n");
    assert.equal(await readFile(target, "utf8"), "fresh candidate\n");
    await mkdir(runsRoot);
    await assert.rejects(exportArtifactBytes(bytes, join(runsRoot, "copy.md"), false, [runsRoot]), /outside managed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
