import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";
import { ownTestProcess } from "./helpers/owned-process.js";
import { memorySyntaxRegistry } from "../src/memory/schema.js";
import { parseMemoryYaml } from "../src/memory/yaml.js";

/**
 * Real assembled CLI in a child process, with no Project anywhere: a fresh MEMSPHERE_HOME and working directory,
 * no --project and no inherited MEMSPHERE_* variables. The shared cli() helper always passes --project and runs
 * synchronously, so this file owns a small asynchronous driver instead.
 */
const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

type Run = { code: number | null; stdout: string; stderr: string };

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "flow-graph-cli-"));
  const cleanups: (() => Promise<void>)[] = [];
  t.after(async () => {
    for (const cleanup of cleanups) await cleanup();
    await rm(root, { recursive: true, force: true });
  });
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MEMSPHERE_")));
  const home = join(root, "home");
  env.MEMSPHERE_HOME = home;
  const cli = (args: string[], stdout: "pipe" | number = "pipe"): Promise<Run> => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: root, env, stdio: ["ignore", stdout, "pipe"] });
    ownTestProcess(child, t.signal, cleanup => cleanups.push(cleanup));
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout?.on("data", chunk => out.push(chunk));
    child.stderr?.on("data", chunk => err.push(chunk));
    child.once("error", reject);
    // "close" waits for both streams, unlike "exit".
    child.once("close", code => resolve({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
  });
  return { root, home, cli, file: (name: string) => join(root, name) };
}

const flow = (names = "[cli-flow]", body = `  - !action { action: Draft, artifact: !artifact { name: draft, review: [qa] } }\n`) => `!procedure
syntax: memsphere-20261027-stable
names: ${names}
defines: [Converted by the CLI]
flow:
${body}`;

const graph = `!procedure
syntax: memsphere-20261027-stable
mode: graph
names: [already-graph]
defines: [Graph]
actions:
  - !action
    id: a
    description: A
    dependencies:
      - !dependency
        from: START
    artifact: { name: A, model: { definedBy: raw.json, definition: "{}" }, payload: { contentType: text/plain } }
`;


/** Strictly "no directory entry": anything other than ENOENT (a directory, a permission error) fails. */
async function assertAbsent(path: string) {
  await assert.rejects(lstat(path), (error: NodeJS.ErrnoException) => error.code === "ENOENT");
}

const pathFields = new Set(["input", "out"]);

/** Only the input and output paths may appear as path facts in a receipt. */
function assertNoOtherPaths(receipt: Record<string, unknown>, root: string) {
  for (const [key, value] of Object.entries(receipt)) {
    if (pathFields.has(key)) continue;
    assert.ok(!JSON.stringify(value).includes(root), `${key} leaks a filesystem path`);
  }
}

test("ready: the converted file is written, reads back as graph, and the receipt lists every notice group", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  await writeFile(w.file("flow.yaml"), flow());
  const before = await readFile(w.file("flow.yaml"), "utf8");
  const run = await w.cli(["migrate", "procedure-flow-graph", "flow.yaml", "--out", "graph.yaml", "--output", "json"]);
  assert.equal(run.code, 0, run.stderr);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.status, "ready");
  assert.equal(receipt.out, "graph.yaml");
  assert.deepEqual(receipt.notices.map((notice: { code: string }) => notice.code), ["structural_conversion_only", "upstream_reference", "review_scope_changed"]);
  assert.match(receipt.notices[1].paths[0], /START provides no upstream Artifact/);
  assertNoOtherPaths(receipt, w.root);
  assert.equal(await readFile(w.file("flow.yaml"), "utf8"), before);
  const written = parseMemoryYaml(await readFile(w.file("graph.yaml"), "utf8"));
  assert.ok(memorySyntaxRegistry.require(receipt.syntax).schemas.procedures.safeParse(written).success);
});

test("blocked: exit 1, no file, every issue listed, and the rerun action works once the input is fixed", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  await writeFile(w.file("-flow.yaml"), flow("[Bad Name]", "  - !call { target: other }\n"));
  const run = await w.cli(["migrate", "procedure-flow-graph", "--out", "graph.yaml", "--output", "json", "--", "-flow.yaml"]);
  assert.equal(run.code, 1, run.stderr);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.status, "blocked");
  assert.deepEqual(receipt.issues.map((issue: { code: string; path: string }) => [issue.code, issue.path]), [["call_unsupported", "flow[1]"]]);
  assert.ok(receipt.notices.some((notice: { code: string }) => notice.code === "graph_validation_skipped"));
  await assertAbsent(w.file("graph.yaml"));
  // A dash-prefixed file name is offered back in an option-safe form.
  assert.deepEqual(receipt.nextAction.args, ["migrate", "procedure-flow-graph", "./-flow.yaml", "--out", "graph.yaml"]);
  await writeFile(w.file("-flow.yaml"), flow());
  const rerun = await w.cli([...receipt.nextAction.args, "--output", "json"]);
  assert.equal(rerun.code, 0, rerun.stderr);
  assert.equal(JSON.parse(rerun.stdout).status, "ready");
});

test("skipped: a graph input exits 0 and creates nothing", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  await writeFile(w.file("graph-in.yaml"), graph);
  const run = await w.cli(["migrate", "procedure-flow-graph", "graph-in.yaml", "--out", "out.yaml", "--output", "json"]);
  assert.equal(run.code, 0, run.stderr);
  const receipt = JSON.parse(run.stdout);
  assert.deepEqual({ status: receipt.status, input: receipt.input, issueCount: receipt.issueCount, noticeCount: receipt.noticeCount }, { status: "skipped", input: "graph-in.yaml", issueCount: 0, noticeCount: 1 });
  assert.deepEqual(receipt.notices.map((notice: { code: string; paths: string[] }) => [notice.code, notice.paths]), [["already_graph", ["$"]]]);
  assert.match(receipt.notices[0].message, /already a graph Procedure/);
  assert.equal(receipt.out, undefined);
  await assertAbsent(w.file("out.yaml"));
});

test("errors: a missing --out, an existing --out for any input, and an unreadable input use public codes", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  await writeFile(w.file("flow.yaml"), flow());
  await writeFile(w.file("graph-in.yaml"), graph);
  await writeFile(w.file("blocked.yaml"), flow("[Bad Name]"));
  await writeFile(w.file("taken.yaml"), "existing\n");
  const missing = await w.cli(["migrate", "procedure-flow-graph", "flow.yaml", "--output", "json"]);
  assert.notEqual(missing.code, 0);
  assert.equal(missing.stdout, "");
  for (const input of ["flow.yaml", "blocked.yaml", "graph-in.yaml"]) for (const format of ["json", "text"]) {
    const run = await w.cli(["migrate", "procedure-flow-graph", input, "--out", "taken.yaml", "--output", format]);
    assert.notEqual(run.code, 0);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /OUTPUT_EXISTS/);
  }
  assert.equal(await readFile(w.file("taken.yaml"), "utf8"), "existing\n");
  const absent = await w.cli(["migrate", "procedure-flow-graph", "absent.yaml", "--out", "new.yaml", "--output", "json"]);
  const unreadable = JSON.parse(absent.stderr).error;
  assert.deepEqual({ code: unreadable.code, cause: unreadable.details?.cause }, { code: "INPUT_UNREADABLE", cause: "ENOENT" });
  await assertAbsent(w.file("new.yaml"));
  assert.doesNotMatch(absent.stderr, /INTERNAL_ERROR/);
});

test("both languages render the ready, blocked and skipped receipts in text and JSON", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  await writeFile(w.file("flow.yaml"), flow());
  await writeFile(w.file("blocked.yaml"), flow("[Bad Name]"));
  await writeFile(w.file("graph-in.yaml"), graph);
  let index = 0;
  for (const language of ["en", "zh-CN"]) {
    await mkdir(w.home, { recursive: true });
    await writeFile(join(w.home, "config.json"), JSON.stringify({ language }));
    for (const [input, status] of [["flow.yaml", "ready"], ["blocked.yaml", "blocked"], ["graph-in.yaml", "skipped"]] as const) {
      for (const format of ["text", "json"]) {
        const run = await w.cli(["migrate", "procedure-flow-graph", input, "--out", `out-${index++}.yaml`, "--output", format], "pipe");
        assert.equal(run.code, status === "blocked" ? 1 : 0, `${language} ${input} ${format}: ${run.stderr}`);
        if (format === "json") assert.equal(JSON.parse(run.stdout).status, status);
        else assert.match(run.stdout, new RegExp(`^migrate procedure-flow-graph\\n.*${status}`, "s"));
      }
    }
  }
});

test("a blocked receipt lists every one of many issues, in text and JSON", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  const body = Array.from({ length: 40 }, (_, index) => `  - !action { action: Step ${index + 1}, artifact: !artifact { name: s${index + 1}, type: array, format: json } }\n`).join("");
  await writeFile(w.file("many.yaml"), flow("[many-flow]", body));
  const json = await w.cli(["migrate", "procedure-flow-graph", "many.yaml", "--out", "many.graph.yaml", "--output", "json"]);
  assert.equal(json.code, 1, json.stderr);
  const receipt = JSON.parse(json.stdout);
  assert.equal(receipt.issueCount, 40);
  assert.equal(receipt.issues.length, 40);
  assert.equal(receipt.issues[39].path, "flow[40].artifact");
  const text = await w.cli(["migrate", "procedure-flow-graph", "many.yaml", "--out", "many.graph.yaml", "--output", "text"]);
  assert.equal(text.code, 1);
  assert.match(text.stdout, /flow\[40\]\.artifact/);
});

test("a receipt for a large Procedure is complete: counts match the listed notices", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  const body = Array.from({ length: 120 }, (_, index) => `  - !action { action: Step ${index + 1}, artifact: !artifact { name: s${index + 1} } }\n`).join("");
  await writeFile(w.file("large.yaml"), flow("[large-flow]", body));
  const run = await w.cli(["migrate", "procedure-flow-graph", "large.yaml", "--out", "large.graph.yaml", "--output", "json"]);
  assert.equal(run.code, 0, run.stderr);
  const receipt = JSON.parse(run.stdout);
  assert.equal(receipt.notices.find((notice: { code: string }) => notice.code === "upstream_reference").paths.length, 120);
});

test("an output failure after publishing still exits non-zero and names the saved file (Linux /dev/full)", { timeout: 120_000, skip: process.platform !== "linux" && "only Linux offers a deterministic failing stdout" }, async t => {
  const w = await workspace(t);
  await writeFile(w.file("flow.yaml"), flow());
  const { openSync, closeSync } = await import("node:fs");
  const full = openSync("/dev/full", "w");
  t.after(() => closeSync(full));
  const run = await w.cli(["migrate", "procedure-flow-graph", "flow.yaml", "--out", "graph.yaml", "--output", "json"], full);
  assert.notEqual(run.code, 0);
  assert.equal(JSON.parse(run.stderr).error.details.savedId, "graph.yaml");
  const written = parseMemoryYaml(await readFile(w.file("graph.yaml"), "utf8"));
  assert.ok(memorySyntaxRegistry.require("memsphere-20261027-stable").schemas.procedures.safeParse(written).success);
});
