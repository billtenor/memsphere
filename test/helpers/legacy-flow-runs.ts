import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { TestContext } from "node:test";
import { parseMemoryEntity } from "../../src/memory/store.js";
import { parseMemoryYaml } from "../../src/memory/yaml.js";
import type { MemoryEntity } from "../../src/memory/ast.js";
import { convertFlowProcedureToGraph } from "../../src/migration/procedure-flow-graph.js";
import type { ProjectMemory } from "../../src/migration/run-flow-graph-procedure.js";
import { contextModuleFixture } from "./module-context.js";
import { withCurrentMemorySyntax } from "./memory.js";

/**
 * Finished flow Runs for migration tests. The flow runtime is retired, so the Runs are golden records it left on disk
 * (test/fixtures/legacy-flow-runs, produced by memsphere 0.1.5 / e519edf with the actors below): `restore` copies one
 * recorded scenario into the runs folder. The migration under test only reads these records.
 *
 * Recorded actors: the Runner (artifact.read, artifact.submit, decision.decide), alice (human, decide) and bob
 * (human, assess).
 */
const FIXTURES = join(import.meta.dirname, "..", "fixtures", "legacy-flow-runs");
export type LegacyRun = { id: string; name?: string };

/**
 * `projectRoot` restores the flow Runs inside an existing Project (for Store-bound Artifacts); otherwise a temp folder is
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

  /**
   * Copy a recorded scenario under the Project. `select` keeps only some of its Runs: the first `count`, or those
   * with the given names. Paths recorded as {{root}}, {{memoryRoot}}, {{runsRoot}} and {{archiveRoot}} are rewritten.
   */
  const restore = async (scenario: string, select: { count?: number; names?: string[] } = {}): Promise<LegacyRun[]> => {
    const manifest = JSON.parse(await readFile(join(FIXTURES, scenario, "manifest.json"), "utf8")) as { runsRoot: string; runs: LegacyRun[] };
    const runs = select.names ? select.names.map(name => manifest.runs.find(run => run.name === name)!)
      : manifest.runs.slice(0, select.count ?? manifest.runs.length);
    const kept = new Set(runs.map(run => run.id)), all = new Set(manifest.runs.map(run => run.id));
    const tokens: Record<string, string> = { root, memoryRoot, runsRoot, archiveRoot };
    const files = join(FIXTURES, scenario, "files");
    const copy = async (directory: string) => {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const source = join(directory, entry.name);
        const path = relative(files, source).split(sep);
        if (path[0] === manifest.runsRoot && path[1]) {
          const id = path[1].replace(/\.json$/, "");
          if (all.has(id) && !kept.has(id)) continue;
        }
        if (entry.isDirectory()) { await copy(source); continue; }
        const base = path[0] === manifest.runsRoot ? runsRoot : root;
        const target = join(base, ...(path[0] === manifest.runsRoot ? path.slice(1) : path));
        await mkdir(dirname(target), { recursive: true });
        // Inside JSON a path is a string literal: Windows separators must be escaped there.
        const json = entry.name.endsWith(".json");
        const text = (await readFile(source, "utf8")).replace(/\{\{(root|memoryRoot|runsRoot|archiveRoot)\}\}/g,
          (_, key: string) => json ? JSON.stringify(tokens[key]).slice(1, -1) : tokens[key]);
        await writeFile(target, text);
      }
    };
    await copy(files);
    return runs;
  };
  /** Graph Stores standing in for the Project's active StoreSet. */
  const graph = await contextModuleFixture(t);
  return { root, memoryRoot, runsRoot, archiveRoot, write, project, restore, graph,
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
