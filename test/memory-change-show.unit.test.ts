import assert from "node:assert/strict";
import test from "node:test";
import { memoryChangePart } from "../src/commands/memory-change-show.js";

type Detail = Parameters<typeof memoryChangePart>[0];

// Summary, validation and selector failures are decided from checkpoint
// metadata alone; none of these branches may read candidate or base files.
function detail(issues: Array<{ path: string; line?: number; column?: number; migration?: string }> = []): Detail {
  const change = {
    id: "change-1", project: "project", status: "active",
    checkpoint: { digest: "d".repeat(64), base_revision: "base-1", valid: issues.length === 0, created_at: "2026-12-01T00:00:00.000Z", issues }
  };
  const missing = "/nonexistent/memsphere-change-show-unit";
  const files = [
    { reference: "concepts/created", label: "concepts/created.yaml", operation: "create", candidatePath: `${missing}/a` },
    { reference: "concepts/updated", label: "concepts/updated.yaml", operation: "update", basePath: `${missing}/b`, candidatePath: `${missing}/c` },
    { reference: "concepts/kept", label: "concepts/kept.yaml", operation: "unchanged", basePath: `${missing}/d`, candidatePath: `${missing}/e` }
  ];
  return { change, files } as unknown as Detail;
}
const identity = { changeId: "change-1", project: "project", checkpointDigest: "d".repeat(64) };
type Summary = { files: Array<{ reference: string; path: string; operation: string }> };
type Validation = { validation: { valid: boolean; issueCount: number; issues: Array<{ path?: string; code: string }> } };

test("summary lists every file with its public label and operation, without storage paths", async () => {
  const summary = await memoryChangePart(detail(), { part: "summary", side: "after" });
  assert.deepEqual(summary, { ...identity, status: "active", baseRevision: "base-1", files: [
    { reference: "concepts/created", path: "concepts/created.yaml", operation: "create" },
    { reference: "concepts/updated", path: "concepts/updated.yaml", operation: "update" },
    { reference: "concepts/kept", path: "concepts/kept.yaml", operation: "unchanged" }
  ] });
  assert.doesNotMatch(JSON.stringify(summary), /nonexistent|candidatePath|basePath/);
});

test("an exact reference filters summary to that file only", async () => {
  const summary = await memoryChangePart(detail(), { part: "summary", side: "after", reference: "concepts/updated" }) as Summary;
  assert.deepEqual(summary.files, [{ reference: "concepts/updated", path: "concepts/updated.yaml", operation: "update" }]);
  assert.equal((summary as { content?: unknown }).content, undefined);
});

test("references outside the change, path-like or partial, are not found for every part", async () => {
  for (const reference of ["../../config.json", "concepts/missing", "concepts", "concepts/updated.yaml", "Concepts/updated"]) {
    for (const part of ["summary", "validation", "memory", "diff"]) {
      await assert.rejects(memoryChangePart(detail(), { part, side: "after", reference }), { code: "NOT_FOUND" }, `${part} ${reference}`);
    }
  }
});

test("an ambiguous reference is rejected instead of selecting one candidate", async () => {
  const ambiguous = detail();
  ambiguous.files.push({ ...ambiguous.files[0]! });
  await assert.rejects(memoryChangePart(ambiguous, { part: "memory", side: "after", reference: "concepts/created" }), { code: "NOT_FOUND" });
});

test("body reads require an explicit reference and unknown parts are rejected as arguments", async () => {
  await assert.rejects(memoryChangePart(detail(), { part: "memory", side: "after" }), TypeError);
  await assert.rejects(memoryChangePart(detail(), { part: "content", side: "after" }), TypeError);
});

test("validation receipt reports the checkpoint result and classifies each issue", async () => {
  const valid = await memoryChangePart(detail(), { part: "validation", side: "after" });
  assert.deepEqual(valid, { ...identity, validation: { valid: true, baseRevision: "base-1", createdAt: "2026-12-01T00:00:00.000Z", issueCount: 0, issues: [] } });
  const invalid = await memoryChangePart(detail([
    { path: "concepts/updated.yaml", line: 2, column: 3 },
    { path: "schemas/legacy.yaml", migration: "syntax" }
  ]), { part: "validation", side: "after" }) as Validation;
  assert.deepEqual(invalid.validation, { valid: false, baseRevision: "base-1", createdAt: "2026-12-01T00:00:00.000Z", issueCount: 2, issues: [
    { path: "concepts/updated.yaml", code: "INVALID_MEMORY", line: 2, column: 3 },
    { path: "schemas/legacy.yaml", code: "MIGRATION_REQUIRED", line: undefined, column: undefined }
  ] });
});

test("validation receipt hides absolute POSIX and Windows issue paths but keeps their count", async () => {
  const receipt = await memoryChangePart(detail([
    { path: "/home/user/.memsphere/projects/project/changes/change-1/candidate/concepts/a.yaml" },
    { path: "C:\\Users\\user\\candidate\\concepts\\b.yaml" },
    { path: "D:/candidate/concepts/c.yaml" }
  ]), { part: "validation", side: "after" }) as Validation;
  assert.equal(receipt.validation.issueCount, 3);
  assert.deepEqual(receipt.validation.issues.map(issue => issue.path), [undefined, undefined, undefined]);
});
