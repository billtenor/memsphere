import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { abandonRun, currentArtifactReview, readRun, reportRun, startRun, submitArtifactReviewAssignment, submitArtifactReviewHumanAssignmentForRunner,
  submitArtifactReviewRunnerVote, updateArtifactReviewDraft } from "../../src/run/store.js";
import type { ControlPlaneConfig, RunReviewConfiguration } from "../../src/control-plane/index.js";
import { parseMemoryEntity } from "../../src/memory/store.js";
import { parseMemoryYaml } from "../../src/memory/yaml.js";
import type { MemoryEntity } from "../../src/memory/ast.js";
import { convertFlowProcedureToGraph } from "../../src/migration/procedure-flow-graph.js";
import type { ProjectMemory } from "../../src/migration/run-flow-graph-procedure.js";
import { contextModuleFixture } from "./module-context.js";
import { withCurrentMemorySyntax } from "./memory.js";

/**
 * Real finished flow Runs for migration tests. Only the test setup uses the flow runtime; the migration under test
 * reads the records it leaves on disk.
 */

export const controlPlane: ControlPlaneConfig = {
  runner: { permissions: ["artifact.read", "artifact.submit", "decision.decide"] }, acpProviders: {},
  actors: {
    alice: { kind: "human", name: "Alice", permissions: ["artifact.read", "decision.decide"] },
    bob: { kind: "human", name: "Bob", permissions: ["artifact.read", "decision.assess"] }
  }
} as ControlPlaneConfig;

/**
 * `projectRoot` runs the flow Runs inside an existing Project (for Store-bound Artifacts); otherwise a temp folder is
 * used. `roots` takes that Project's configured Memory, runs and archive folders (system tests use the real CLI on them).
 */
export async function legacyProject(t: TestContext, options: { projectRoot?: string; roots?: { memoryRoot: string; runsRoot: string; archiveRoot: string } } = {}) {
  const root = options.projectRoot ?? await mkdtemp(join(tmpdir(), "memsphere-run-flow-graph-"));
  if (!options.projectRoot) t.after(() => rm(root, { recursive: true, force: true }));
  const { memoryRoot, runsRoot, archiveRoot } = options.roots ?? { memoryRoot: join(root, "memory"), runsRoot: join(root, "runs"), archiveRoot: join(root, "archives") };
  for (const kind of ["procedures", "statements", "schemas"]) await mkdir(join(memoryRoot, kind), { recursive: true });
  const write = async (kind: string, file: string, yaml: string) => writeFile(join(memoryRoot, kind, `${file}.yaml`), withCurrentMemorySyntax(yaml));

  /** The current Project Memory: Statements and Schemas as they are, flow Procedures converted to graph. */
  const project: ProjectMemory = {
    async read(reference, kind) {
      const name = reference.includes("/") ? reference.slice(reference.indexOf("/") + 1) : reference;
      for (const file of await readdir(join(memoryRoot, kind))) {
        const text = await readFile(join(memoryRoot, kind, file), "utf8");
        if (kind === "procedures") {
          const converted = convertFlowProcedureToGraph(text);
          const graph = converted.status === "ready" ? converted.outputText : converted.status === "skipped" ? text : undefined;
          if (!graph) continue;
          const entity = parseMemoryEntity("procedures", parseMemoryYaml(graph));
          if (entity.names.includes(name)) return entity;
          continue;
        }
        const entity = parseMemoryEntity(kind, parseMemoryYaml(text)) as MemoryEntity;
        if (entity.names.includes(name)) return entity;
      }
      return undefined;
    }
  };

  const projectRoot = options.projectRoot;
  /** `frozenMemory` freezes the whole Memory tree with the Run, as `run start --change` does. */
  const start = async (procedureName: string, options: { name?: string; review?: RunReviewConfiguration; language?: "en" | "zh-CN"; frozenMemory?: boolean } = {}) => startRun({
    name: options.name ?? `${procedureName} run`, memoryRoot, runsRoot, procedureName, language: options.language ?? "en",
    ...(options.frozenMemory ? { memorySnapshotRoot: memoryRoot } : {}),
    ...(projectRoot ? { projectRoot } : {}),
    controlPlane, ...(options.review ? { reviewConfiguration: options.review } : {})
  });
  const report = (runId: string, value: string, revisionSummary?: string) => reportRun({ runsRoot, runId, artifact: { kind: "inline", value }, ...(revisionSummary ? { revisionSummary } : {}) });
  /** Vote on the current Round as one Human; a request for changes carries one comment. */
  const vote = async (runId: string, actorId: string, value: "approve" | "request_changes", comment?: string) => {
    const review = currentArtifactReview(await readRun(runsRoot, runId))!;
    const round = review.rounds.at(-1)!;
    const drafted = await updateArtifactReviewDraft({ runsRoot, reviewId: review.id, roundId: round.id, actorId, expectedRevision: round.revision,
      draft: { vote: value, comments: comment ? [{ body: comment }] : [] } });
    await submitArtifactReviewAssignment({ runsRoot, reviewId: review.id, roundId: round.id, actorId, expectedRevision: drafted.round.revision });
  };
  const delegatedVote = async (runId: string, actorId: string, value: "approve" | "request_changes", note: string) => {
    const review = currentArtifactReview(await readRun(runsRoot, runId))!;
    const round = review.rounds.at(-1)!;
    const assignment = round.assignments.find(a => a.actorId === actorId)!;
    await submitArtifactReviewHumanAssignmentForRunner({ runsRoot, runId, reviewId: review.id, roundId: round.id, assignmentId: assignment.id ?? actorId, vote: value, comments: [], authorizationNote: note });
  };
  const runnerVote = async (runId: string, value: "approve" | "request_changes") => {
    const review = currentArtifactReview(await readRun(runsRoot, runId))!;
    await submitArtifactReviewRunnerVote({ runsRoot, reviewId: review.id, roundId: review.rounds.at(-1)!.id, vote: value });
  };
  const abandon = (runId: string, reason?: string) => abandonRun({ runsRoot, runId, source: "cli", ...(reason ? { reason } : {}) });
  /** Graph Stores standing in for the Project's active StoreSet. */
  const graph = await contextModuleFixture(t);
  return { root, memoryRoot, runsRoot, archiveRoot, write, project, start, report, vote, delegatedVote, runnerVote, abandon, graph,
    target: { baseline: "store-set", open: async () => graph.stores, fingerprint: async () => "store-set" } };
}

/**
 * Digest of every path and file content under a folder (missing folder: empty), to prove a tree was not written.
 * Top-level entries named in `skip` (such as the CLI's `.runtime` folder) are left out.
 */
export async function treeDigest(root: string, skip: string[] = []): Promise<string> {
  const hash = createHash("sha256");
  const visit = async (directory: string, prefix: string) => {
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names.sort()) {
      if (!prefix && skip.includes(name)) continue;
      const path = join(directory, name), relative = `${prefix}${name}`;
      if ((await lstat(path)).isDirectory()) { hash.update(`d:${relative}\n`); await visit(path, `${relative}/`); }
      else hash.update(`f:${relative}:${createHash("sha256").update(await readFile(path)).digest("hex")}\n`);
    }
  };
  await visit(root, "");
  return hash.digest("hex");
}

export function reviewFor(procedure: string, steps: string[], slots: Record<string, string[]>): RunReviewConfiguration {
  return {
    reviews: Object.fromEntries(steps.map(step => [`${procedure}#${step}`, { policy: "artifact_acceptance.unanimous" }])),
    slots: Object.fromEntries(Object.entries(slots).map(([slot, actors]) => [`${procedure}::${slot}`, { actorIds: actors }]))
  };
}
