import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { memoryChangePart } from "../src/commands/memory-change-show.js";

type Detail = Parameters<typeof memoryChangePart>[0];

// Body and diff material read the materialized base/candidate files and use
// Git's no-index diff, so they are verified against the real filesystem and Git.
async function materialized(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "memsphere-change-material-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "base"), candidate = join(root, "candidate");
  await mkdir(join(base, "concepts"), { recursive: true });
  await mkdir(join(candidate, "concepts"), { recursive: true });
  const write = async (side: string, name: string, body: string) => {
    await writeFile(join(side, "concepts", name), body);
    return join(side, "concepts", name);
  };
  const files = [
    { reference: "concepts/created", label: "concepts/created.yaml", operation: "create",
      candidatePath: await write(candidate, "created.yaml", "names: [created]\ndefines: [Pinned content.]\n") },
    { reference: "concepts/updated", label: "concepts/updated.yaml", operation: "update",
      basePath: await write(base, "updated.yaml", "names: [updated]\ndefines: []\n"),
      candidatePath: await write(candidate, "updated.yaml", "names: [updated]\ndefines: [Updated content.]\n") },
    { reference: "concepts/deleted", label: "concepts/deleted.yaml", operation: "delete",
      basePath: await write(base, "deleted.yaml", "names: [deleted]\n") },
    { reference: "concepts/new-name", label: "concepts/old-name.yaml -> concepts/new-name.yaml", operation: "rename",
      basePath: await write(base, "old-name.yaml", "names: [old-name]\n"),
      candidatePath: await write(candidate, "new-name.yaml", "names: [new-name]\n") },
    { reference: "concepts/kept", label: "concepts/kept.yaml", operation: "unchanged",
      basePath: await write(base, "kept.yaml", "names: [kept]\n"), candidatePath: await write(candidate, "kept.yaml", "names: [kept]\n") }
  ];
  const change = { id: "change-1", project: "project", status: "active",
    checkpoint: { digest: "d".repeat(64), base_revision: "base-1", valid: true, created_at: "2026-12-01T00:00:00.000Z", issues: [] } };
  return { change, files } as unknown as Detail;
}

test("body reads return each side of create, update, delete and rename, with null for an absent side", async t => {
  const detail = await materialized(t);
  const body = async (reference: string, side: "before" | "after") =>
    (await memoryChangePart(detail, { part: "memory", reference, side })) as { reference: string; side: string; operation: string; content: string | null };
  assert.equal((await body("concepts/created", "after")).content, "names: [created]\ndefines: [Pinned content.]\n");
  assert.equal((await body("concepts/created", "before")).content, null);
  assert.equal((await body("concepts/updated", "before")).content, "names: [updated]\ndefines: []\n");
  assert.equal((await body("concepts/updated", "after")).content, "names: [updated]\ndefines: [Updated content.]\n");
  assert.equal((await body("concepts/deleted", "after")).content, null);
  assert.equal((await body("concepts/deleted", "before")).content, "names: [deleted]\n");
  assert.equal((await body("concepts/new-name", "before")).content, "names: [old-name]\n");
  const renamed = await body("concepts/new-name", "after");
  assert.deepEqual(renamed, { changeId: "change-1", project: "project", checkpointDigest: "d".repeat(64),
    reference: "concepts/new-name", side: "after", operation: "rename", content: "names: [new-name]\n" });
});

test("diff covers every changed file, skips unchanged ones and filters by exact reference", async t => {
  const detail = await materialized(t);
  type Diff = { files: Array<{ reference: string; path: string; operation: string; diff: string }> };
  const all = (await memoryChangePart(detail, { part: "diff", side: "after" })) as Diff;
  assert.deepEqual(all.files.map(file => [file.reference, file.operation]),
    [["concepts/created", "create"], ["concepts/updated", "update"], ["concepts/deleted", "delete"], ["concepts/new-name", "rename"]]);
  assert.ok(all.files.every(file => file.diff.includes("@@")));
  const byReference = Object.fromEntries(all.files.map(file => [file.reference, file.diff]));
  assert.match(byReference["concepts/created"]!, /^\+defines: \[Pinned content\.\]$/m);
  assert.match(byReference["concepts/updated"]!, /^-defines: \[\]$/m);
  assert.match(byReference["concepts/updated"]!, /^\+defines: \[Updated content\.\]$/m);
  assert.match(byReference["concepts/deleted"]!, /^-names: \[deleted\]$/m);
  assert.match(byReference["concepts/new-name"]!, /^-names: \[old-name\]$/m);
  assert.match(byReference["concepts/new-name"]!, /^\+names: \[new-name\]$/m);
  assert.doesNotMatch(JSON.stringify(all), /memsphere-change-material-/, "diff receipts must not expose materialized paths");
  const single = (await memoryChangePart(detail, { part: "diff", side: "after", reference: "concepts/updated" })) as Diff;
  assert.deepEqual(single.files.map(file => file.reference), ["concepts/updated"]);
  const unchanged = (await memoryChangePart(detail, { part: "diff", side: "after", reference: "concepts/kept" })) as Diff;
  assert.deepEqual(unchanged.files, []);
});
