import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { initializedContextFixture } from "./initialized-context.js";
import type { FixtureContext } from "./business-data.js";
import { openContextControl } from "../../src/project/context-control.js";
import { openBusinessStore } from "../../src/project/business-stores.js";
import { bytesContent } from "../../src/data/extensions/shared/payload.js";
import { graphMemorySyntax, graphStoreMemorySyntax } from "../../src/memory/syntax.js";
import type { GraphAction, GraphProcedureMemory } from "../../src/memory/ast.js";
import * as reviews from "../../src/context_control/review-repository.js";
import { runGit, gitOutput } from "../../src/git.js";
import { currentReviewNode } from "../../src/review-nodes.js";

const spec = { name: "Result", model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/markdown" } };
const action = (id: string, from = "START", review = false): GraphAction => ({ tag: "!action", id, description: id, dependencies: [{ tag: "!dependency", from }], artifact: { ...spec, ...(review ? { review: ["test"] } : {}) } });

/**
 * A persisted graph Review whose candidate C has fixed Artifact (A, B) and
 * External (inline and contentRef) inputs, an accepted upstream with Human
 * confirmations, and unrelated Step/External records. The Agent Assignment is
 * claimed without an OS Worker. `session` holds only the restricted Session
 * variables, so callers choose a process or in-process boundary.
 */
export async function reviewerEvidenceFixture(t: FixtureContext, businessBody?: string, extraSources: string[] = []) {
  const f = await initializedContextFixture(t, { "text.json": { type: "string" } }), service = (await openContextControl(f.root))!;
  await mkdir(join(f.root, "memory", "concepts"), { recursive: true });
  await writeFile(join(f.root, "memory", "concepts", "live-evidence.yaml"), `!concept\nsyntax: ${graphMemorySyntax}\nnames: [live-evidence]\ndefines: [Current Project auxiliary evidence.]\n`);
  for (const kind of ["statements", "procedures", "schemas"]) await mkdir(join(f.root, "memory", kind), { recursive: true });
  await runGit(["init", "-b", "master"], { cwd: join(f.root,"memory") });
  await runGit(["add", "."], { cwd: join(f.root,"memory") });
  await runGit(["-c","user.name=Test","-c","user.email=test@example.com","commit","-qm","Memory fixture"], { cwd: join(f.root,"memory") });
  const configFile=join(f.root,"config.json"), cfg=JSON.parse(await readFile(configFile,"utf8"));
  cfg.store.published_revision=await gitOutput(["rev-parse","HEAD"],join(f.root,"memory")); await writeFile(configFile,JSON.stringify(cfg));
  const procedure: GraphProcedureMemory = { tag: "!procedure", syntax: graphMemorySyntax, mode: "graph", names: ["reviewer-evidence"], defines: ["Evidence"], asserts: ["Global frozen rule"], actions: [{ ...action("A"), artifact: { ...spec, review: ["source"] } }, action("U"), action("B", "A"), action("C", "B", true), { ...action("V", "START", true), artifact: { ...spec, payload: { contentType: "text/plain" }, review: ["test"] } }] };
  if (businessBody !== undefined) {
    await f.createStore("records", "text.json");
    procedure.syntax = graphStoreMemorySyntax;
    procedure.actions[0].artifact!.store = { store_id: "records", operation: "upsert" };
  }
  if (extraSources.length) procedure.actions.find(a => a.id === "B")!.artifact!.review = ["source"];
  const start = await service.withGraph(g => g.start({ name: "Evidence", procedure, controlPlane: { runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, actors: { owner: { kind: "human", name: "Owner", permissions: ["artifact.read", "decision.decide"] }, tester: { kind: "agent", name: "Tester", permissions: ["artifact.read", "decision.assess"], agent: { provider: "test", providerType: "traex", command: "unused", args: [], env: {}, startupTimeoutMs: 10000, idleTimeoutMs: null, maxRuntimeMs: null } } }, acpProviders: {} }, reviewConfiguration: { reviews: { ...(extraSources.length ? { "reviewer-evidence#actions[B]": { policy: "artifact_acceptance.unanimous" as const } } : {}), "reviewer-evidence#actions[A]": { policy: "artifact_acceptance.unanimous" }, "reviewer-evidence#actions[C]": { policy: "artifact_acceptance.unanimous" }, "reviewer-evidence#actions[V]": { policy: "artifact_acceptance.unanimous" } }, slots: { "reviewer-evidence::source": { actorIds: ["owner"] }, "reviewer-evidence::test": { actorIds: ["tester", "owner"] } } } }));
  const runId = start.run.id;
  const produce = async (id: string, text: string, dependencies?: Array<{kind:"artifact"|"external";id:string}>) => service.withGraph(async g => {
    const s = (await g.snapshot(runId)).steps.find(s => s.source?.actionId === id)!;
    await g.enter(runId, s.id); return g.report(runId, s.id, { text, ...(dependencies ? { dependencies } : {}) });
  });
  const a = await produce("A", businessBody ?? "fixed requirements");
  await service.withGraph(async g=>{const round=a.step.reviewRounds![0];await g.submitReview(runId,a.step.id,round.id,"owner","approve");await g.submitReview(runId,a.step.id,round.id,"runner","approve");});
  const u = await produce("U", "UNRELATED_SECRET");
  const plan = await produce("B", "fixed plan");
  if (extraSources.length) {
    const round = plan.step.reviewRounds![0];
    await service.withGraph(async g => {
      await g.submitReview(runId, plan.step.id, round.id, "owner", "approve");
      await g.submitReview(runId, plan.step.id, round.id, "runner", "approve");
    });
  }
  const bytes = Buffer.from(("中文完整证据\n".repeat(160)));
  await f.createStore("sources", "text.json", "data");
  const opened = await openBusinessStore({}, f.root, "sources"); assert.equal(opened.store.kind, "DataStore");
  if (opened.store.kind !== "DataStore") throw new Error("Expected source DataStore");
  await opened.store.create({}, { id: "source.txt", model: "text.json", payload: { contentType: "text/plain", content: bytesContent(bytes) } });
  const eRef = await service.addExternal(runId, "fixed-content-ref", { contentRef: { storeId: "sources", dataId: "source.txt", sha256: createHash("sha256").update(bytes).digest("hex") } });
  const e = await service.addExternal(runId, "fixed-source", { content: { model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/plain", content: bytes.toString() } } });
  const outside = await service.addExternal(runId, "outside", { content: { model: { definedBy: "raw.json", definition: "{}" }, payload: { contentType: "text/plain", content: "EXTERNAL_SECRET" } } });
  await service.withGraph(async g => {
    const v=(await g.snapshot(runId)).steps.find(s=>s.source?.actionId==="V")!;await g.enter(runId,v.id);
    await g.report(runId,v.id,{contentRef:{storeId:"sources",dataId:"source.txt",sha256:createHash("sha256").update(bytes).digest("hex")}});
  });
  const dependencies: Array<{kind: "artifact" | "external"; id: string}> = [
    { kind: "artifact", id: a.artifact.id }, { kind: "external", id: e.id }, { kind: "external", id: eRef.id }
  ];
  for (const source of extraSources) {
    const external = await service.addExternal(runId, source, { content: { model: spec.model, payload: { contentType: "text/plain", content: "authorized input" } } });
    dependencies.push({ kind: "external", id: external.id });
  }
  const c = await produce("C", "candidate", dependencies);
  assert.equal(c.artifact.dependencies.filter(r => r.kind === "artifact").length, dependencies.filter(r => r.kind === "artifact").length + 1, "mandatory B and explicit inputs remain fixed");
  const input = { service, runsRoot: join(f.root, "runs"), reviewId: reviews.graphReviewHandle(runId, c.step.id), roundId: c.step.reviewRounds![0].id, actorId: "tester" };
  const first = (await reviews.claimArtifactReviewAgentAssignment({ ...input }))!;
  const attempt = join(f.directory, "attempt"); await mkdir(attempt);
  const session: Record<string, string> = { MEMSPHERE_HOME: f.home, MEMSPHERE_CONFIG_PATH: join(f.root, "config.json"), MEMSPHERE_REVIEW_RUN_ID: runId, MEMSPHERE_REVIEW_MEMORY_RUN_ID: runId, MEMSPHERE_REVIEW_ASSIGNMENT_ID: first.assignment.id!, MEMSPHERE_REVIEW_ATTEMPT_ID: first.attempt.id, MEMSPHERE_WORKSPACE_ROOT: attempt, MEMSPHERE_REVIEW_SOURCE_WORKSPACE: f.cwd };
  return { f, service, runId, a, u, plan, e, eRef, outside, c, input, first, attempt, session, bytes, opened };
}

/** Submit the first Assignment, request changes and claim the revised round. */
export async function reviseEvidence(f: Awaited<ReturnType<typeof reviewerEvidenceFixture>>) {
  const { input, first, service, runId, c } = f;
  await reviews.markArtifactReviewAgentCliReady({ ...input, attemptId: first.attempt.id });
  let context = await reviews.readArtifactReviewForActor(input);
  while (currentReviewNode(context.assignment)) context = await reviews.mutateArtifactReviewNodes({ ...input, attemptId: first.attempt.id, mutation: { operation: 'report', expectedNodeId: currentReviewNode(context.assignment)!.nodeId, artifact: { applicable: true } } });
  await reviews.submitArtifactReviewAgentAssignment({ ...input, attemptId: first.attempt.id, vote: 'approve' });
  await reviews.submitArtifactReviewRunnerVote({ ...input, vote: 'request_changes', comment: 'Revise evidence' });
  const next = await service.withGraph(g => g.report(runId, c.step.id, { text: 'revised candidate', revisionSummary: 'New fixed candidate' }));
  const claim = (await reviews.claimArtifactReviewAgentAssignment({ ...input, roundId: next.step.reviewRounds!.at(-1)!.id }))!;
  return { next, claim, changes: { MEMSPHERE_REVIEW_ASSIGNMENT_ID: claim.assignment.id!, MEMSPHERE_REVIEW_ATTEMPT_ID: claim.attempt.id } };
}
