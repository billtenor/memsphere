import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runGit } from "../src/git.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

// Journey scope: the built CLI in an isolated Home shared by a source and a consumer Project; the consumer reads the
// source Stores through its own registrations and continues the snapshot in its own Run Stores.
const builtCliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const entities = ["run", "step", "artifact", "external", "review"] as const;
const own = { run: "context_control/runs", step: "context_control/steps", artifact: "context_control/artifacts", external: "context_control/externals", review: "context_control/reviews" };

const artifact = (name: string) => `    artifact:
      name: ${name}
      model:
        definedBy: json-schema/draft-07.json
        definition: '{"type":"string"}'
      payload:
        contentType: application/json`;

test("three tiers of one start point open as ordinary Runs, continue through the normal entry, and re-export the same initial package", { timeout: 120000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-snapshot-journey-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home"); await mkdir(home, { recursive: true });
  const dirs: Record<string, string> = {};
  for (const name of ["source", "consumer"]) {
    const dir = join(root, name); dirs[name] = dir;
    await mkdir(join(dir, "memory", "procedures"), { recursive: true });
    await runGit(["init", "-b", "master"], { cwd: dir });
    await writeFile(join(dir, "project.json"), JSON.stringify({ format_version: 1, name, created_at: new Date().toISOString() }) + "\n");
    await writeFile(join(dir, "config.json"), JSON.stringify({ store: { type: "embedded", repository_path: dir, memory_path: "memory" } }) + "\n");
  }
  await writeFile(join(home, "registry.json"), JSON.stringify({ format_version: 1, projects: { source: { root: dirs.source }, consumer: { root: dirs.consumer } }, workspaces: {} }) + "\n");
  await writeFile(join(dirs.source, "memory", "procedures", "chain.yaml"), withCurrentMemorySyntax(`!procedure
names: [journey-chain]
defines: [A three-step graph for the snapshot journey.]
mode: graph
actions:
  - !action
    id: A
    description: Produce A.
    dependencies:
      - !dependency
        from: START
    actor: agent
${artifact("A result")}
  - !action
    id: B
    description: Produce B.
    dependencies:
      - !dependency
        from: A
    actor: agent
${artifact("B result")}
  - !action
    id: C
    description: Produce C.
    dependencies:
      - !dependency
        from: B
    actor: agent
${artifact("C result")}
`));
  const cli = (project: string, args: string[]) => {
    const result = spawnSync(process.execPath, [builtCliPath, ...args], { cwd: dirs[project], env: { ...process.env, MEMSPHERE_HOME: home, MEMSPHERE_PROJECT: project }, encoding: "utf8", timeout: 30000, killSignal: "SIGKILL" });
    if (result.error) throw result.error;
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, json: () => JSON.parse(result.stdout) };
  };
  const ok = (project: string, args: string[]) => { const r = cli(project, args); assert.equal(r.status, 0, `${args.join(" ")}\n${r.stderr}`); return r; };

  // Source: A and B done, C not started.
  const runId = ok("source", ["run", "start", "journey-chain", "--name", "business run", "--purpose", "business", "--output", "json"]).json().runId as string;
  const steps = (project: string, id: string) => ok(project, ["run", "show", "--run", id, "--output", "json"]).json().steps as Array<{ id: string; actionId: string; status: string }>;
  for (const action of ["A", "B"]) {
    const step = steps("source", runId).find(s => s.actionId === action && s.status !== "done")!;
    ok("source", ["run", "step", "enter", "--run", runId, "--step", step.id]);
    ok("source", ["run", "report", "--run", runId, "--step", step.id, "--artifact", JSON.stringify(`${action}-body`)]);
  }
  const stepC = steps("source", runId).find(s => s.actionId === "C")!.id;

  // Consumer: own Run Stores as targets, source Stores registered as ordinary Stores.
  ok("consumer", ["run", "start", "--name", "consumer workspace", "--output", "json"]);
  for (const entity of entities) {
    const config = join(root, `src-${entity}.json`);
    await writeFile(config, JSON.stringify({ directory: join(dirs.source, "data", "context_control", own[entity].split("/")[1]) }));
    ok("consumer", ["data", "store", "create", `src/${entity}`, "--model", `memsphere/context_control/${entity}.json`, "--kind", "value", "--factory", "memsphere/filesystem-json", "--config-file", config]);
  }
  const locator = join(root, "at.json");
  await writeFile(locator, JSON.stringify({ kind: "step", stepId: stepC, attempt: "first" }));
  const create = (tier: string) => {
    const ref = join(root, `ref-${tier}.json`);
    const created = ok("consumer", ["run", "snapshot", "create", ...entities.flatMap(e => ["--source-store", `${e}=src/${e}`]), ...entities.flatMap(e => ["--target-store", `${e}=${own[e]}`]),
      "--source-run", runId, "--at-file", locator, "--tier", tier, "--request-id", `journey-${tier}`, "--purpose", "eval-replay", "--ref-out", ref, "--output", "json"]).json();
    return { ...created, refFile: ref };
  };
  const full = create("full"), noReview = create("no-review"), structure = create("structure");
  assert.deepEqual([full.completeness, noReview.completeness, structure.completeness], ["complete", "complete", "trimmed_only"]);

  // Tiers differ only by whole records.
  const shown = (s: { refFile: string }) => ok("consumer", ["run", "snapshot", "show", "--ref-file", s.refFile, "--output", "json"]).json();
  assert.equal(shown(full).trimmed, 0);
  assert.ok(shown(structure).trimmed > 0);
  assert.deepEqual(steps("consumer", structure.runId).map(s => [s.actionId, s.status]), [["A", "pending"]]);
  assert.deepEqual(steps("consumer", full.runId).filter(s => s.status === "done").map(s => s.actionId).sort(), ["A", "B"]);

  // Export the initial package, continue the full snapshot, then export again.
  const exportPkg = (s: { refFile: string }, name: string, state?: string) => {
    const out = join(root, name);
    ok("consumer", ["run", "snapshot", "export", "--ref-file", s.refFile, "--out", out, ...(state ? ["--state", state] : []), "--output", "json"]);
    ok("consumer", ["run", "snapshot", "verify", "--dir", out]);
    return readFile(join(out, "manifest.json"), "utf8");
  };
  const before = await exportPkg(full, "initial-before");
  ok("consumer", ["run", "step", "enter", "--run", full.runId, "--step", stepC]);
  ok("consumer", ["run", "report", "--run", full.runId, "--step", stepC, "--artifact", '"C from replay"']);
  assert.equal(steps("consumer", full.runId).find(s => s.id === stepC)!.status, "done");
  assert.equal(await exportPkg(full, "initial-after"), before, "the initial package is byte-identical after continuing");
  const current = JSON.parse(await exportPkg(full, "current", "current"));
  assert.equal(current.state, "current");
  assert.ok(current.records.artifacts.some((a: { stepId: string }) => a.stepId === stepC), "the current package holds the continued result");

  // The source Run is untouched and keeps its purpose.
  assert.notEqual(steps("source", runId).find(s => s.id === stepC)!.status, "done");
  assert.equal(ok("source", ["run", "status", "--purpose", "business", "--output", "json"]).json().total, 1);
});
