import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm, writeFile as writeRawFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { currentMemorySyntax } from "../../../src/memory/syntax.js";
import { readRun, reportRun, startRun } from "../../../src/run/store.js";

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

test("concurrent reports serialize through the per-Run write lock", async () => {
  await withTempDir(async (dir) => {
    const memoryRoot = join(dir, "memory");
    const proceduresRoot = join(memoryRoot, "procedures");
    const runsRoot = join(dir, "runs");
    await mkdir(proceduresRoot, { recursive: true });
    await writeFile(join(proceduresRoot, "concurrent.yaml"), `!procedure
names: [concurrent-report]
flow:
  - !action
    action: Capture first.
    artifact: !artifact
      name: first
  - !action
    action: Capture second.
    artifact: !artifact
      name: second
`);
    const started = await startRun({ name: "Test run", memoryRoot, runsRoot, procedureName: "concurrent-report" });

    await Promise.all([
      reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: "A" } }),
      reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: "B" } })
    ]);

    const completed = await readRun(runsRoot, started.id);
    assert.equal(completed.status, "done");
    assert.equal(completed.events.length, 2);
    assert.deepEqual(new Set(completed.events.map((event) => event.artifact.value)), new Set(["A", "B"]));
  });
});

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

test("Run writes recover a lock left by a terminated process", async () => {
  await withTempDir(async (dir) => {
    const memoryRoot = join(dir, "memory");
    const proceduresRoot = join(memoryRoot, "procedures");
    const runsRoot = join(dir, "runs");
    await mkdir(proceduresRoot, { recursive: true });
    await writeFile(join(proceduresRoot, "stale-lock.yaml"), `!procedure
names: [stale-lock]
flow:
  - !action
    action: Capture result.
    artifact: !artifact
      name: result
`);
    const started = await startRun({ name: "Test run", memoryRoot, runsRoot, procedureName: "stale-lock" });
    const lockRoot = join(runsRoot, ".locks");
    const lockName = createHash("sha256").update(started.id).digest("hex");
    await mkdir(lockRoot, { recursive: true });
    await writeRawFile(join(lockRoot, `${lockName}.lock`), `${JSON.stringify({
      pid: 99_999_999,
      token: "terminated-owner",
      startedAt: "2026-01-01T00:00:00.000Z"
    })}\n`);

    let reviewChecks = 0;
    const completed = await reportRun({
      runsRoot,
      runId: started.id,
      artifact: { kind: "inline", value: "done" },
      beforeArtifactReview: async () => {
        reviewChecks += 1;
      }
    });
    assert.equal(reviewChecks, 0);
    assert.equal(completed.status, "done");
    assert.deepEqual(await readdir(lockRoot), []);
    assert.equal((await readdir(join(runsRoot, started.id))).some((name) => name.endsWith(".tmp")), false);
  });
});
