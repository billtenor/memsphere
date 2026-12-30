import assert from "node:assert/strict";
import test from "node:test";
import { decodeArchivePosition, encodeArchivePosition, readArchivePage, type ArchivePosition } from "../src/project/archived-runs.js";

function candidates(rows: Array<[id: string, at: number, kept?: boolean]>) {
  const reads: string[] = [];
  return { reads, items: rows.map(([id, at, kept = true]) => ({ id, at, read: async () => { reads.push(id); return kept ? id : undefined; } })) };
}

test("pages follow the last change, newest first, and show every archived row exactly once", async () => {
  const rows: Array<[string, number, boolean?]> = [["b", 5], ["a", 5], ["old", 1], ["new", 9], ["active", 7, false], ["c", 5], ["deleted", 5, false]];
  for (const limit of [1, 2, 3, 10]) {
    const seen: string[] = []; let after: ArchivePosition | undefined;
    do {
      const page = await readArchivePage(candidates(rows).items, limit, after);
      assert.ok(page.rows.length <= limit); seen.push(...page.rows);
      after = page.next && decodeArchivePosition(encodeArchivePosition(page.next));
    } while (after);
    assert.deepEqual(seen, ["new", "a", "b", "c", "old"], `limit ${limit}`);
  }
});

test("a page reads its own rows and one more, however many are archived", async () => {
  for (const total of [50, 500]) {
    const { items, reads } = candidates(Array.from({ length: total }, (_, i): [string, number] => [`run-${i}`, i]));
    const page = await readArchivePage(items, 30);
    assert.equal(page.rows.length, 30); assert.equal(reads.length, 31); assert.ok(page.next);
  }
});

test("the last page has no continuation, even when only unarchived records follow", async () => {
  const page = await readArchivePage(candidates([["a", 3], ["b", 2], ["active", 1, false]]).items, 2);
  assert.deepEqual(page, { rows: ["a", "b"] });
});

test("a row changed while paging is not shown again", async () => {
  const first = await readArchivePage(candidates([["a", 3], ["b", 2], ["c", 1]]).items, 2);
  assert.deepEqual((await readArchivePage(candidates([["b", 9], ["a", 3], ["c", 1]]).items, 2, first.next)).rows, ["c"]);
});
