import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { MemsphereConfig } from "../src/config.js";
import { memoryKinds } from "../src/memory/kinds.js";

import { checkMemorySyntaxMigration, writeMemorySyntaxMigration } from "../src/migration/memory-syntax.js";

import { writeArtifactContractV2Migration } from "../src/migration/artifact-contract-v2.js";
import { writeSchemaContractV2Migration } from "../src/migration/schema-contract-v2.js";
import { assertMigrationSourcesUnchanged } from "../src/migration/store-write.js";

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "memsphere-syntax-test-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("Memory syntax migration rejects an unregistered target in an empty store", async () => {
  await withTempDir(async (dir) => {
    const memoryRoot = join(dir, "memory");
    for (const kind of memoryKinds) await mkdir(join(memoryRoot, kind), { recursive: true });
    const config: MemsphereConfig = {
      configPath: join(dir, "config.json"), scopeRoot: dir, memoryRoot,
      reviewsRoot: join(dir, "reviews"), runsRoot: join(dir, "runs"), archiveRoot: join(dir, "archives"),
      view: { host: "127.0.0.1", port: 0 }
    };
    await assert.rejects(
      checkMemorySyntaxMigration(config, "memsphere-20990101-stable"),
      /Unsupported Memory syntax/
    );
  });
});

test("Memory migration writers share one store lock", async () => {
  await withTempDir(async (dir) => {
    const memoryRoot = join(dir, "memory");
    for (const kind of memoryKinds) await mkdir(join(memoryRoot, kind), { recursive: true });
    const config: MemsphereConfig = {
      configPath: join(dir, "config.json"), scopeRoot: dir, memoryRoot,
      reviewsRoot: join(dir, "reviews"), runsRoot: join(dir, "runs"), archiveRoot: join(dir, "archives"),
      view: { host: "127.0.0.1", port: 0 }
    };
    const lockPath = join(dir, "migrations", "memory-store.lock");
    await mkdir(join(dir, "migrations"), { recursive: true });
    await writeFile(lockPath, "held");

    await assert.rejects(writeMemorySyntaxMigration(config), /Another Memory migration/);
    await assert.rejects(writeArtifactContractV2Migration(config), /Another Memory migration/);
    await assert.rejects(writeSchemaContractV2Migration(config), /Another Memory migration/);
  });
});

test("Migration source hashes detect edits made after preparation", async () => {
  await withTempDir(async (dir) => {
    const memoryRoot = join(dir, "memory");
    for (const kind of memoryKinds) await mkdir(join(memoryRoot, kind), { recursive: true });
    const path = join(memoryRoot, "concepts", "legacy.yaml");
    await writeFile(path, `!concept\nname: Legacy\ndefines: [Legacy syntax.]\n`);
    const config: MemsphereConfig = {
      configPath: join(dir, "config.json"), scopeRoot: dir, memoryRoot,
      reviewsRoot: join(dir, "reviews"), runsRoot: join(dir, "runs"), archiveRoot: join(dir, "archives"),
      view: { host: "127.0.0.1", port: 0 }
    };
    const checked = await checkMemorySyntaxMigration(config);
    await writeFile(path, `!concept\nname: Edited\ndefines: [Edited concurrently.]\n`);
    await assert.rejects(assertMigrationSourcesUnchanged(checked.prepared), /Memory changed while migration/);
  });
});

test("default syntax migration preserves an explicit newer graph Store Procedure", async () => {
  await withTempDir(async dir => {
    const memoryRoot = join(dir, "memory");
    for (const kind of memoryKinds) await mkdir(join(memoryRoot, kind), { recursive: true });
    const path = join(memoryRoot, "procedures", "store-graph.yaml");
    const source = `!procedure
syntax: memsphere-20261118-stable
mode: graph
names: [store-graph]
defines: [Write a value]
actions:
  - !action
    id: write
    description: Write
    dependencies: [!dependency {from: START}]
    artifact:
      name: Result
      model: {definedBy: raw.json, definition: '{}'}
      payload: {contentType: application/json}
      store: {store_id: records, operation: upsert}
`;
    await writeFile(path, source);
    const config: MemsphereConfig = {
      configPath: join(dir, "config.json"), scopeRoot: dir, memoryRoot, reviewsRoot: join(dir, "reviews"),
      runsRoot: join(dir, "runs"), archiveRoot: join(dir, "archives"), view: { host: "127.0.0.1", port: 0 }
    };
    const result = await checkMemorySyntaxMigration(config);
    assert.equal(result.manifest.status, "ready");
    assert.equal(result.manifest.files[0].changed, false);
    assert.equal(result.manifest.files[0].to, "memsphere-20261118-stable");
    assert.equal(await readFile(path, "utf8"), source);
  });
});
