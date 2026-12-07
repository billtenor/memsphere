import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./helpers/project-upgrade.js";
import { systemMemoryRemovalDigest } from "../src/reserved/store.js";

type Historical = { path: string; reference: string; sha256: string; source: string };
const root = join(process.cwd(), "test/fixtures/legacy-general-task");
const historical = JSON.parse(await readFile(join(root, "manifest.json"), "utf8")) as Historical[];
// Identity/digest variants are exhaustively checked by the removal planner test
// (legacy-general-task-upgrade.integration). Exercise real Managed publication once
// per distinct destination path: the CRLF stock case below publishes the deletion of
// memsphere-general-task-execution, so the loop covers the remaining paths.
const crlfPublishedReference = "procedures/memsphere-general-task-execution";
const crlfPublishedPath = historical.find(row => row.reference === crlfPublishedReference)!.path;
const upgradeRepresentatives = [...new Map(historical.filter(entry => entry.path !== crlfPublishedPath).map(entry => [entry.path, entry])).values()];

async function seedManaged(f: Awaited<ReturnType<typeof fixture>>, name: string, entry: Historical, content: Buffer) {
  const project = f.create(name);
  const memory = join(project, "memory");
  await writeFile(join(memory, entry.path), content);
  f.git(["add", "."], memory);
  f.git(["commit", "-m", "Legacy general task"], memory);
  const configPath = join(project, "config.json");
  const config = JSON.parse(await readFile(configPath, "utf8"));
  config.store.published_revision = f.git(["rev-parse", "HEAD"], memory);
  await writeFile(configPath, JSON.stringify(config));
  return { project, memory };
}

test("Managed upgrade publishes deletion for each historical path", async () => {
  const f = await fixture();
  try {
    for (const [index, entry] of upgradeRepresentatives.entries()) {
      const content = await readFile(join(root, `${entry.sha256}.yaml`));
      assert.equal(systemMemoryRemovalDigest(content), entry.sha256);
      const name = `legacy-${index}`;
      const { project, memory } = await seedManaged(f, name, entry, content);
      const { result, value } = f.upgrade(name);
      assert.equal(result.status, 0, JSON.stringify(value));
      assert.equal(value.memory.deleted, 1);
      assert.equal(value.memory.changeSet.validation, "passed");
      const change = JSON.parse(await readFile(join(project, "changes", value.memory.changeSet.id, "change.json"), "utf8"));
      assert.equal(change.system_upgrade.targets.find((target: { operation: string }) => target.operation === "delete").approvedContentDigest, entry.sha256);
      assert(!((await readdir(join(memory, "procedures"))).includes(entry.path.split("/").at(-1)!)));
    }
  } finally { await f.cleanup(); }
});

test("Managed upgrade preserves a same-path customized Procedure and accepts CRLF stock", async () => {
  const f = await fixture();
  try {
    const entry = historical.find(row => row.reference === crlfPublishedReference)!;
    const original = await readFile(join(root, `${entry.sha256}.yaml`), "utf8");
    const customName = "customized";
    const { project, memory } = await seedManaged(f, customName, entry, Buffer.from(`${original}\n# user customization\n`));
    const changesBefore = await readdir(join(project, "changes"));
    const conflict = f.upgrade(customName);
    assert.equal(conflict.result.status, 1);
    assert.ok(conflict.value.failure.code);
    assert.match(await readFile(join(memory, entry.path), "utf8"), /user customization/);
    assert.deepEqual(await readdir(join(project, "changes")), changesBefore);

    const crlfName = "crlf-original";
    const crlf = await seedManaged(f, crlfName, entry, Buffer.from(original.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n")));
    const upgraded = f.upgrade(crlfName);
    assert.equal(upgraded.result.status, 0, JSON.stringify(upgraded.value));
    assert.equal(upgraded.value.memory.deleted, 1);
    assert.equal(upgraded.value.memory.changeSet.validation, "passed");
    assert(!((await readdir(join(crlf.memory, "procedures"))).includes(entry.path.split("/").at(-1)!)));
  } finally { await f.cleanup(); }
});

test("Managed repair deletes an issued historical original through an ordinary ChangeSet", async () => {
  const f = await fixture();
  try {
    const entry = historical.find(row => row.reference === "procedures/memsphere-general-task-execution")!;
    const content = await readFile(join(root, `${entry.sha256}.yaml`));
    const { project, memory } = await seedManaged(f, "legacy-repair", entry, content);
    const result = f.run(["project", "repair", "legacy-repair"]);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert(!(await readdir(join(memory, "procedures"))).includes(entry.path.split("/").at(-1)!));
    const changeIds = await readdir(join(project, "changes"));
    const deletes = await Promise.all(changeIds.map(async id => {
      const change = JSON.parse(await readFile(join(project, "changes", id, "change.json"), "utf8"));
      return change.targets.filter((target: { operation: string; path: string }) => target.operation === "delete" && target.path === entry.path)
        .map(() => change);
    }));
    assert.equal(deletes.flat().length, 1);
    assert.equal(deletes.flat()[0].status, "completed");
    assert.equal(deletes.flat()[0].system_upgrade, undefined, "repair uses an ordinary ChangeSet");
  } finally { await f.cleanup(); }
});

test("Managed repair preserves a customized historical Procedure before any ChangeSet write", async () => {
  const f = await fixture();
  try {
    const entry = historical.find(row => row.reference === "procedures/memsphere-general-task-execution")!;
    const original = await readFile(join(root, `${entry.sha256}.yaml`), "utf8");
    const custom = `${original}\n# user customization\n`;
    const { project, memory } = await seedManaged(f, "custom-repair", entry, Buffer.from(custom));
    const changesBefore = await readdir(join(project, "changes"));
    const result = f.run(["project", "repair", "custom-repair"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /MEMORY_REPAIR_CONFLICT/);
    assert.equal(result.stdout, "");
    assert.equal(await readFile(join(memory, entry.path), "utf8"), custom);
    assert.deepEqual(await readdir(join(project, "changes")), changesBefore);
  } finally { await f.cleanup(); }
});
