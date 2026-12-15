import { z } from "zod";
import { cliCommand, commandFacts, previewText } from "../commands/output.js";
import { authoredArtifact } from "../commands/reviewer-output.js";
import { destination, fixedCandidate, fixedConfirmation, fixedConfirmationList, fixedMaterial,
  fixedReviewContract, fixedRunSummary, ownEarlierRound, publicConfirmation } from "../commands/reviewer-output.js";
import { createHash } from "node:crypto";
import { explorationArtifactDto, graphArtifactDto } from "../context_control/review-repository.js";
import { buildReviewContract } from "./review-contract.js";
import { dirname, resolve, relative, isAbsolute, basename, join } from "node:path";
import { open, realpath, lstat, mkdtemp, link, rm } from "node:fs/promises";
import { readConfig } from "../config.js";
import { boundAgentReviewSession } from "./review-session.js";
import { inReviewerSession } from "./reviewer-commands.js";
import { failure } from "../context_control/errors.js";
import type { Artifact, External, Review, Step } from "../context_control/types.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../memory/schema-model.js";
import { resolvedArtifact } from "../context_control/schema-contract.js";
import { ExplorationReviews, explorationReviewIdentity } from "../context_control/exploration-review.js";

const denied = (id: string) => failure("REVIEW_RESOURCE_DENIED", `Object is outside this Review's fixed context: ${id}`);
export async function reviewerResources() {
  const binding = await boundAgentReviewSession();
  const config = await readConfig(process.env.MEMSPHERE_CONFIG_PATH);
  const service = binding.service;
  const runId = process.env.MEMSPHERE_REVIEW_RUN_ID!;
  const run = service && await service.findRun(runId);
  // A bound Session always targets a graph or free exploration Run; flow Runs are refused while binding.
  if (!service || !run) throw failure("REVIEW_CONTEXT_INVALID", "Review Run is unavailable");
  const exploration = explorationReviewIdentity(binding.reviewId);
  if (exploration) {
    const repository = new ExplorationReviews(service);
    const { row, artifact: candidate } = await repository.locate(runId, exploration.recordId);
    const scope = await repository.materials(runId, row.value);
    return { binding, config, service, run, own: row.value, candidate, ...scope, confirmations: [] as Review[] };
  }
  if (!run.frames?.some(f => f.type === "graph")) throw failure("REVIEW_CONTEXT_INVALID", "Review Run is unavailable");
  return service.withGraph(async g => {
    const own = (await g.records.require<Review>("review", runId, binding.assignmentId)).value;
    const candidate = (await g.records.require<Artifact>("artifact", runId, own.artifactId)).value;
    const artifacts = [candidate, ...await Promise.all(candidate.dependencies.filter(r => r.kind === "artifact").map(async r => (await g.records.require<Artifact>("artifact", runId, r.id)).value))];
    const steps = await Promise.all([...new Set(artifacts.map(a => a.stepId))].map(async id => (await g.records.require<Step>("step", runId, id)).value));
    for (const a of artifacts.filter(a => a.id !== candidate.id)) {
      const source = steps.find(s => s.id === a.stepId);
      if (source?.status !== "done" || source.artifact?.mode !== "produce" || source.artifact.id !== a.id) throw failure("REVIEW_CONTEXT_INVALID", `Context Artifact was not accepted: ${a.id}`);
    }
    const externals = await Promise.all([...new Set(artifacts.flatMap(a => a.dependencies.filter(r => r.kind === "external").map(r => r.id)))].map(async id => (await g.records.require<External>("external", runId, id)).value));
    if (externals.some(e => e.runId !== runId)) throw failure("REVIEW_CONTEXT_INVALID", "External Run mismatch");
    const confirmations: Review[] = [];
    for (const a of artifacts.filter(a => a.id !== candidate.id)) {
      const rounds = steps.find(s => s.id === a.stepId)!.reviewRounds?.filter(r => r.artifactId === a.id) ?? [];
      if (rounds.length > 1) throw failure("REVIEW_CONTEXT_INVALID", "Ambiguous acceptance Round");
      for (const round of rounds) for (const actor of [...Object.keys(round.reviewConfig.reviewers), "runner"]) {
        const { graphReviewId } = await import("../context_control/graph-review.js");
        const row = await g.records.get<Review>("review", runId, graphReviewId(round.id, actor));
        if (!row || row.value.artifactId !== a.id || row.value.roundId !== round.id) throw failure("REVIEW_CONTEXT_INVALID", "Acceptance Review is missing or inconsistent");
        if (row.value.status === "submitted") confirmations.push({ ...row.value, reviewer: { ...row.value.reviewer, ...(actor !== "runner" ? { source: round.reviewConfig.reviewers[actor]!.kind } : {}) } });
      }
    }
    return { binding, config, service, run, own, candidate, artifacts, steps, externals, confirmations, bodies: undefined };
  });
}

function contained(root: string, path: string) {
  const r = relative(root, path);
  return r === "" || !isAbsolute(r) && r !== ".." && !r.startsWith("../") && !r.startsWith("..\\");
}
export async function exportReviewerBody(file: string, bytes: Uint8Array) {
  const root = await realpath(process.env.MEMSPHERE_WORKSPACE_ROOT!);
  const target = resolve(file), parent = await realpath(dirname(target));
  // Authorize the canonical parent: Windows short paths and workspace aliases
  // can name the same directory without sharing the root's lexical spelling.
  if (!contained(root, parent)) throw denied(file);
  const canonical = join(parent, basename(target));
  // Complete the body privately on the same filesystem. Publishing a hard
  // link is exclusive: a failed write never creates a partial target, and a
  // concurrent destination is neither overwritten nor removed during cleanup.
  const temporary = await mkdtemp(join(parent, ".memsphere-export-"));
  const staged = join(temporary, "body");
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let failed = false;
  try {
    handle = await open(staged, "wx", 0o600);
    const identity = await handle.stat();
    const verify = async (path: string) => {
      if (await realpath(dirname(target)) !== parent) throw denied(file);
      let current;
      try { current = await lstat(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") throw denied(file); throw error; }
      if (!current.isFile() || current.dev !== identity.dev || current.ino !== identity.ino) throw denied(file);
    };
    await verify(staged);
    await handle.writeFile(bytes);
    await handle.close();
    handle = undefined;
    await verify(staged);
    await link(staged, canonical);
    await verify(canonical);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { await handle?.close(); }
    catch (error) { if (!failed) throw error; }
    finally {
      // Never unlink the public target, including after a post-publication
      // identity failure. Preserve the original error if private cleanup fails.
      await rm(temporary, { recursive: true, force: true }).catch(error => { if (!failed) throw error; });
    }
  }
  return relative(root, canonical);
}

type Options = { run?: string; assignment?: string; artifact?: string | string[]; external?: string; review?: string; round?: string; step?: string; out?: string; output?: "text" | "json" };
export async function tryReviewerResource(operation: string, o: Options) {
  if (!inReviewerSession()) return false;
  for (const key of ["artifact", "external", "review", "round", "step", "out"] as const) {
    const value = o[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim())) throw failure("INVALID_ARGUMENT", `${key} must be a nonblank value`);
  }
  const scope = await reviewerResources();
  const { service, run, own, candidate, artifacts, steps, externals, confirmations, bodies } = scope;
  if (o.run && o.run !== run.id || o.assignment && o.assignment !== own.id) throw failure("REVIEW_IDENTITY_CONFLICT", "Session identity conflicts with explicit target");
  const display = { locale: run.language };
  const selectArtifact = () => {
    if (o.artifact && typeof o.artifact !== "string") throw failure("INVALID_ARGUMENT", "Provide one Artifact ID");
    const matches = artifacts.filter(a => (!o.artifact || a.id === o.artifact) && (!o.step || a.stepId === o.step));
    if (!o.artifact && !o.step) return candidate;
    if (!matches.length) throw denied(String(o.artifact ?? o.step));
    if (matches.length !== 1) throw failure("INVALID_ARGUMENT", "Step has multiple allowed versions; use --artifact");
    return matches[0]!;
  };
  if (operation === "artifact-show" && !o.artifact && !o.step && !o.out) {
    return commandFacts(fixedCandidate.parse({
      artifactId: candidate.id, artifact: await expanded(candidate),
      contextArtifacts: await Promise.all(artifacts.filter(a => a.id !== candidate.id).map(async a => ({
        artifactId: a.id, stepId: a.stepId, artifact: await expanded(a)
      }))),
      contextExternals: externals.map(e => ({ externalId: e.id, source: e.source,
        viaArtifactIds: artifacts.filter(a => a.dependencies.some(r => r.kind === "external" && r.id === e.id)).map(a => a.id)
      })),
      confirmations: confirmations.map(publicConfirmation),
      revisionSummary: candidate.revisedSummary ? {
        body: candidate.revisedSummary, digest: createHash("sha256").update(candidate.revisedSummary).digest("hex"),
        createdAt: own.exploration ? own.createdAt : steps.find(s => s.id === candidate.stepId)!.reviewRounds!.find(r => r.id === own.roundId)!.createdAt,
        previousSubmissionId: candidate.revisedFrom
      } : undefined
    }), display);
  } else if (["artifact-show", "external-show"].includes(operation)) {
    const item = operation === "artifact-show" ? selectArtifact() : externals.find(e => e.id === o.external);
    if (!item) throw denied(String(o.external));
    const body = bodies?.get(item.id) ?? await service.body(item);
    const stored = "business" in item ? item.business : undefined;
    const kind = operation === "artifact-show" ? "artifact" : "external";
    const action = cliCommand(["run", kind, "show", "--run", run.id, "--" + kind, item.id, "--out", "<file>"], "reviewer");
    const out = o.out === undefined ? undefined : await exportReviewerBody(o.out, body.bytes);
    const text = /^(text\/|application\/(?:json|yaml|x-yaml|xml|javascript))/.test(body.contentType);
    const preview = text && o.out === undefined ? previewText(Buffer.from(body.bytes).toString("utf8"), 200) : undefined;
    const value = stored && o.out === undefined ? previewText(stored.valueJson, 200) : undefined;
    return commandFacts(() => fixedMaterial.parse({
      runId: run.id, id: item.id, contentType: body.contentType, out,
      content: preview?.text, truncated: preview?.truncated,
      source: "source" in item ? previewText(item.source, 256).text : undefined,
      viaArtifactIds: "source" in item ? artifacts.filter(a => a.dependencies.some(r => r.kind === "external" && r.id === item.id)).map(a => a.id) : undefined,
      dependencies: "dependencies" in item ? visibleDependencies(item) : undefined,
      business: stored && o.out === undefined ? { destination: publicDestination(stored.destination), valuePreview: value?.text, valueTruncated: value?.truncated } : undefined,
      nextAction: o.out === undefined && (!preview || preview.truncated) ? action : undefined
    }), { ...display, saved: out === undefined ? undefined : { id: out, inspect: cliCommand(["run", kind, "show", "--" + kind, item.id], "reviewer") } });
  } else if (operation === "artifact-contract") {
    const a = selectArtifact(), step = steps.find(s => s.id === a.stepId)!;
    if (own.exploration) {
      const dto = await expanded(a);
      const contract = buildReviewContract({ procedureName: "", procedureRules: [], artifactName: a.name,
        step: { instruction: a.name, artifact: a.name, type: dto.type, format: dto.format && { name: dto.format.name, options: dto.format.options ?? {} } } });
      contract.artifact.schema = a.schemaContract;
      return commandFacts(() => fixedReviewContract.parse(contract), display);
    } else return commandFacts(fixedReviewContract.parse(await service.withGraph(async g => {
      const action = g.action(run, step), rules = await g.rules(run, action), dto = await expanded(a);
      const contract = buildReviewContract({ procedureName: run.memoryRef!.slice("procedures/".length), procedureRules: [rules.procedure], artifactName: a.name,
        step: { instruction: action.description, artifact: a.name, type: dto.type, format: dto.format && { name: dto.format.name, options: dto.format.options ?? {} },
          assertTree: rules.asserts, suggestTree: rules.suggests, reviewPolicy: step.reviewRounds?.find(r => r.artifactId === a.id)?.reviewConfig.policy.id,
          details: [JSON.stringify(action.artifact?.model), JSON.stringify({ artifactAsserts: rules.artifactAsserts, artifactSuggests: rules.artifactSuggests })] } });
      if (action.artifact?.model.definedBy === MEMSPHERE_SCHEMA_MODEL) {
        // Use only this authorized Artifact's frozen Action contract. Reuse
        // the runtime's version check; never reread current Project Schema or
        // expose the Run's other Schema contracts.
        resolvedArtifact(run, action.id, action.artifact);
        contract.artifact.schema = structuredClone(run.schemaContracts![action.id]);
      }
      return contract;
    })), display);
  } else if (operation === "run-show" || operation === "step-show") {
    if (o.step && !steps.some(s => s.id === o.step)) throw denied(o.step);
    return commandFacts(() => fixedRunSummary.parse({
      id: run.id, name: run.name, status: run.status,
      steps: steps.filter(s => !o.step || s.id === o.step).map(s => ({
        id: s.id, actionId: s.source?.actionId, status: s.status, artifactIds: artifacts.filter(a => a.stepId === s.id).map(a => a.id)
      }))
    }), display);
  } else if (operation === "review-show" && o.round && !o.review && !o.artifact && !own.exploration) {
    // The participant's own earlier round of this review (same Step, earlier than the bound round), with dispositions.
    const actorId = own.reviewer.actorId, boundRound = own.roundId;
    if (!actorId || !boundRound) throw denied(o.round);
    const earlier = await service.withGraph(g => g.ownEarlierRound(run.id, candidate.stepId, o.round!, actorId, boundRound));
    const { current: _current, ...visible } = earlier;
    return commandFacts(() => ownEarlierRound.parse(visible), display);
  } else if (operation === "review-show" || operation === "review-list") {
    if (!o.review && !o.artifact) return false;
    if (o.artifact && !artifacts.some(a => a.id === o.artifact && a.id !== candidate.id)) throw denied(String(o.artifact));
    const records = confirmations.filter(r => (!o.review || r.id === o.review) && (!o.artifact || r.artifactId === o.artifact) && (!o.round || r.roundId === o.round));
    if (o.review && !records.length) throw denied(o.review);
    if (operation === "review-show") {
      if (!records.length) throw denied(String(o.review ?? o.artifact));
      return commandFacts(() => fixedConfirmation.parse(publicConfirmation(records[0]!)), display);
    } else return commandFacts(() => fixedConfirmationList.parse({ items: records.map(publicConfirmation) }), display);
  } else return false;

  function visibleDependencies(a: Artifact) { return bodies ? a.dependencies.filter(ref => bodies.has(ref.id)) : a.dependencies; }
  async function expanded(a: Artifact) {
    const dto = bodies ? explorationArtifactDto(a, bodies.get(a.id)!) : await graphArtifactDto(service, a);
    return { ...authoredArtifact(dto)!, dependencies: visibleDependencies(a),
      business: a.business ? { destination: publicDestination(a.business.destination), value: JSON.parse(a.business.valueJson) } : undefined };
  }
}

function publicDestination({ storeId, dataId, modelRef, operation }: z.input<typeof destination>) {
  return { storeId, dataId, modelRef, operation };
}
