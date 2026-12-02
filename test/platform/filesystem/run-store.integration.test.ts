import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { mkdtemp, mkdir, readdir, rm, writeFile as writeRawFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentMemorySyntax } from "../../../src/memory/syntax.js";
import { reportRun, startRun } from "../../../src/run/store.js";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-test-"));

  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFile(path: string, data: string): Promise<void> {
  const versioned = /\.ya?ml$/.test(path) && /^!(?:concept|statement|schema|procedure)\n/.test(data)
    ? data.replace(/^(!(?:concept|statement|schema|procedure))\n/, `$1\nsyntax: ${currentMemorySyntax}\n`)
    : data;
  await writeRawFile(path, versioned);
}

test("Windows Run reporting recovers transient sharing violations when opening its lock", {
  skip: process.platform !== "win32" ? "Windows filesystem sharing semantics" : false
}, async (t) => {
  await withTempDir(async (dir) => {
    const memoryRoot = join(dir, "memory");
    const runsRoot = join(dir, "runs");
    await mkdir(join(memoryRoot, "procedures"), { recursive: true });
    await writeFile(join(memoryRoot, "procedures", "lock-sharing.yaml"), `!procedure
names: [lock-sharing]
flow:
  - !action
    action: Capture the result.
    artifact: !artifact
      name: result
`);
    const started = await startRun({ name: "Sharing violation", memoryRoot, runsRoot, procedureName: "lock-sharing" });
    const originalWrite = fs.writeFile;
    let denied = 0;
    const mockWrite = t.mock.method(fs, "writeFile", async (...args: Parameters<typeof fs.writeFile>) => {
      if (String(args[0]).endsWith(".lock") && denied < 2) {
        denied += 1;
        throw Object.assign(new Error("Transient lock sharing violation"), { code: "EPERM" });
      }
      return originalWrite(...args);
    });
    syncBuiltinESMExports();
    try {
      const completed = await reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: "saved" } });
      assert.equal(denied, 2);
      assert.equal(completed.status, "done");
      assert.equal(completed.events.length, 1);
      assert.equal(completed.events[0]!.artifact.value, "saved");
      assert.deepEqual(await readdir(join(runsRoot, ".locks")), []);
    } finally {
      mockWrite.mock.restore();
      syncBuiltinESMExports();
    }
  });
});
