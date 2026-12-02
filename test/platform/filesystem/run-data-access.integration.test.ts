import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseControlPlaneConfig } from "../../../src/control-plane/index.js";
import { exportRunArtifact } from "../../../src/commands/run.js";
import { currentMemorySyntax } from "../../../src/memory/syntax.js";
import { prepareRunData, readRunContent, saveRunContent } from "../../../src/project/run-data.js";
import { currentArtifactReview, readRun, reportRun, startRun, submitArtifactReviewHumanAssignmentForRunner, type RunState } from "../../../src/run/store.js";
import { opaqueRunData } from "../../helpers/run-data.js";
import { reviewConfiguration } from "../../helpers/review.js";

function state(): RunState {
  return { contractVersion: 3, id: "run-access", name: "Access", status: "running", procedureName: "test", memoryRoot: "/memory", createdAt: "2026-01-01", updatedAt: "2026-01-01", procedureSnapshots: {}, events: [], stack: [{ type: "procedure", memoryName: "test", index: 0, steps: [{ id: "flow[1]", kind: "action", instruction: "write", artifact: "report", type: "string", format: { name: "markdown", options: {} } }] }] };
}

test("Review candidate and frozen context use portable DataIds and preserve readable files and export bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-review-portable-data-"));
  try {
    const memoryRoot = join(root, "memory");
    const runsRoot = join(root, "runs");
    await mkdir(join(memoryRoot, "procedures"), { recursive: true });
    await writeFile(join(memoryRoot, "procedures", "probe.yaml"), `!procedure\nsyntax: ${currentMemorySyntax}\nnames: [probe]\nflow:\n  - !action\n    action: Record source.\n    artifact: !artifact\n      name: source\n      format: markdown\n  - !action\n    action: Review report.\n    artifact: !artifact\n      name: reviewed\n      format: markdown\n      review: [reviewer]\n`);
    prepareRunData({ runsRoot, archiveRoot: join(root, "archives") });
    const started = await startRun({
      name: "Portable Review content", memoryRoot, runsRoot, procedureName: "probe",
      controlPlane: parseControlPlaneConfig({
        runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
        actors: { human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } }
      }),
      reviewConfiguration: reviewConfiguration({ procedure: "probe", flowIndexes: [2], slots: { reviewer: ["human"] } })
    });
    const source = "# Source\n\nOriginal context bytes.\n";
    const candidate = "# Candidate\n\nReadable Review bytes.\n";
    await reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: source } });
    const reported = await reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: candidate } });
    const review = currentArtifactReview(reported)!;
    assert(review);
    const submission = review.submissions[0];
    const prefix = `${started.id}/artifacts/reviews/${review.id}/${submission.id}`;
    assert.equal(submission.artifact.path, `${prefix}/reviewed.md`);
    assert.equal(submission.contextArtifacts.length, 1);
    assert.equal(submission.contextArtifacts[0].artifact.path, `${prefix}/context/001-source.md`);
    for (const [id, expected] of [[submission.artifact.path, candidate], [submission.contextArtifacts[0].artifact.path, source]]) {
      assert(id);
      assert.doesNotMatch(id, /\\/);
      assert.equal((await readRunContent(runsRoot, "artifact", id))?.toString(), expected);
      assert.equal(await readFile(join(runsRoot, id), "utf8"), expected);
    }
    const exported = join(root, "candidate-copy.md");
    await exportRunArtifact(runsRoot, reported, "probe#flow[2]", exported);
    assert.equal(await readFile(exported, "utf8"), candidate);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("delegated Human vote preserves the storage failure and pending opinion when Run status cannot be committed", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-delegated-store-failure-"));
  try {
    const memoryRoot = join(root, "memory");
    const runsRoot = join(root, "runs");
    await mkdir(join(memoryRoot, "procedures"), { recursive: true });
    await writeFile(join(memoryRoot, "procedures", "probe.yaml"), `!procedure\nsyntax: ${currentMemorySyntax}\nnames: [probe]\nflow:\n  - !action\n    action: Review report.\n    artifact: !artifact\n      name: report\n      format: markdown\n      review: [reviewer]\n`);
    const data = opaqueRunData();
    prepareRunData({ runsRoot, archiveRoot: join(root, "archive"), manager: data.manager });
    const started = await startRun({
      name: "Delegated storage failure", memoryRoot, runsRoot, procedureName: "probe",
      controlPlane: parseControlPlaneConfig({
        runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] },
        actors: { human: { kind: "human", name: "Human", permissions: ["artifact.read", "decision.decide"] } }
      }),
      reviewConfiguration: reviewConfiguration({ procedure: "probe", slots: { reviewer: ["human"] } })
    });
    const candidate = await reportRun({ runsRoot, runId: started.id, artifact: { kind: "inline", value: "# Candidate\n" } });
    const review = currentArtifactReview(candidate)!;
    // A readable legacy status plus a directory at the new status target makes
    // the final rename fail deterministically, without permissions or timing.
    const target = join(runsRoot, started.id, `${started.id}.json`);
    const legacy = join(runsRoot, `${started.id}.json`);
    await rename(target, legacy);
    await mkdir(target);
    const before = await readFile(legacy, "utf8");
    const recordsBefore = [...data.records.keys()];
    await assert.rejects(submitArtifactReviewHumanAssignmentForRunner({
      runsRoot, runId: started.id, reviewId: review.id, roundId: review.currentRoundId,
      assignmentId: "human", vote: "approve", comments: [], authorizationNote: "Human explicitly approved."
    }), (error: unknown) => {
      assert(error && typeof error === "object" && "code" in error);
      assert(["EISDIR", "EEXIST", "EACCES", "EPERM", "ENOTEMPTY"].includes(String(error.code)));
      return true;
    });
    assert.equal(await readFile(legacy, "utf8"), before);
    assert.deepEqual([...data.records.keys()], recordsBefore);
    const assignment = currentArtifactReview(await readRun(runsRoot, started.id))!.rounds[0]!.assignments[0]!;
    assert.equal(assignment.status, "draft");
    assert.equal(assignment.submitted, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Artifact export selects the existing event, protects managed roots and force replaces a hard-linked working copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-run-export-"));
  try {
    const runsRoot = join(root, "runs");
    const data = opaqueRunData();
    prepareRunData({ runsRoot, archiveRoot: join(root, "archives"), manager: data.manager });
    const run = state();
    const id = `${run.id}/artifacts/report.md`;
    run.events.push({ at: "2026-01-01", frame: "test", stepId: "flow[1]", artifact: { name: "report", type: "string", format: { name: "markdown", options: {} }, storage: "file", path: id } });
    await saveRunContent(runsRoot, "artifact", id, "text/markdown", Buffer.from("fresh candidate\n"));
    const before = JSON.stringify(run);
    const target = join(root, "copy.md");
    await exportRunArtifact(runsRoot, run, "test#flow[1]", target);
    assert.equal(await readFile(target, "utf8"), "fresh candidate\n");
    await assert.rejects(exportRunArtifact(runsRoot, run, "test#flow[1]", target), { code: "EEXIST" });
    const frozen = join(root, "frozen.md");
    await writeFile(frozen, "immutable\n");
    await rm(target);
    await link(frozen, target);
    await exportRunArtifact(runsRoot, run, "test#flow[1]", target, true);
    assert.equal(await readFile(frozen, "utf8"), "immutable\n");
    assert.equal(await readFile(target, "utf8"), "fresh candidate\n");
    await mkdir(runsRoot);
    await assert.rejects(exportRunArtifact(runsRoot, run, "test#flow[1]", join(runsRoot, "copy.md")), /outside managed/);
    assert.equal(JSON.stringify(run), before);
  } finally { await rm(root, { recursive: true, force: true }); }
});
