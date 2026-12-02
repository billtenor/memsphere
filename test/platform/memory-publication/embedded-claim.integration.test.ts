import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { claimMemoryChange, readMemoryChange } from "../../../src/memory/changeset.js";
import { concept, fixture, claimFixture } from "../../helpers/embedded-continuation.js";

test("process exit after claim metadata leaves complete bindings and releases native admission", async () => fixture(async f => claimFixture(f, async (id, root) => {
  const worker = join(f.home, "after-claim.mts");
  await writeFile(worker, `import {claimMemoryChange} from ${JSON.stringify(new URL("../../../src/memory/changeset.ts", import.meta.url).href)};
    await claimMemoryChange({changeId:${JSON.stringify(id)},afterMetadataCommit:async()=>{process.exit(24)}});`);
  await assert.rejects(promisify(execFile)(process.execPath, ["--import", import.meta.resolve("tsx"), worker], { cwd: root, env: process.env }), { code: 24 });
  const saved = await readMemoryChange({ home: f.home, project: "embedded", changeId: id });
  assert(saved.claim); assert.equal(saved.bindings?.worktrees.length, 2);
  await writeFile(join(root, "memory/concepts/example.yaml"), concept("Later user edit"));
  assert((await claimMemoryChange({ changeId: id })).change.claim);
  assert.equal(await readFile(join(root, "memory/concepts/example.yaml"), "utf8"), concept("Later user edit"));
})));
