import assert from "node:assert/strict";
import test from "node:test";
import { reviewNodeInput } from "../src/commands/review-nodes.js";

// Content resolution for restricted Reviewer node commands. These cases moved
// down from the system layer: the source matrix is decided here, before any
// Review state is read. System tests keep one native launcher call per command
// and representative atomic failures for each entry.
const contentCommands = {
  report: { applicable: true, comments: [{ rulePath: "r", result: "undetermined", body: "Need evidence", severity: "risk" }] },
  update: { applicable: true, comments: [] },
  "comment-add": { body: "Need evidence", severity: "risk" },
  "comment-update": { body: "Updated explanation", severity: "suggestion" },
  submit: { vote: "approve", summary: "Reviewed" }
};
const files = (entries: Record<string, string>) => {
  const reads: string[] = [];
  const read = async (path: string) => {
    reads.push(path);
    if (!(path in entries)) throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" });
    return entries[path];
  };
  return { read, reads };
};
const invalid = (code: string) => ({ code: "INVALID_ARGUMENT", issues: [{ code, path: ["--artifact", "--artifact-file"] }] });

for (const [operation, body] of Object.entries(contentCommands)) {
  test(`${operation}: --artifact and --artifact-file resolve to the same content`, async () => {
    const json = JSON.stringify(body), fs = files({ "artifact.json": json });
    const fromString = await reviewNodeInput(operation, { artifact: json }, fs.read);
    assert.deepEqual(fs.reads, [], "an inline value never reads a file");
    const fromFile = await reviewNodeInput(operation, { artifactFile: "artifact.json" }, fs.read);
    assert.deepEqual(fs.reads, ["artifact.json"]);
    assert.deepEqual(fromString, body);
    assert.deepEqual(fromFile, fromString);
  });

  test(`${operation}: requires exactly one valid content source`, async () => {
    const fs = files({ "valid.json": "{}", "malformed.json": "not json" });
    await assert.rejects(reviewNodeInput(operation, {}, fs.read), invalid("exactly_one_required"));
    await assert.rejects(reviewNodeInput(operation, { artifact: "{}", artifactFile: "valid.json" }, fs.read), invalid("exactly_one_required"));
    assert.deepEqual(fs.reads, [], "conflicting or missing sources are rejected before reading");
    await assert.rejects(reviewNodeInput(operation, { artifact: "not json" }, fs.read), SyntaxError);
    await assert.rejects(reviewNodeInput(operation, { artifactFile: "malformed.json" }, fs.read), SyntaxError);
    await assert.rejects(reviewNodeInput(operation, { artifactFile: "missing.json" }, fs.read), { code: "ENOENT" });
  });
}

test("read-only node commands and comment deletion accept no content", async () => {
  const fs = files({ "valid.json": "{}" });
  for (const operation of ["show", "list", "comment-delete"]) {
    assert.equal(await reviewNodeInput(operation, {}, fs.read), undefined);
    await assert.rejects(reviewNodeInput(operation, { artifact: "{}" }, fs.read), invalid("not_allowed"));
    await assert.rejects(reviewNodeInput(operation, { artifactFile: "valid.json" }, fs.read), invalid("not_allowed"));
  }
  assert.deepEqual(fs.reads, []);
});
