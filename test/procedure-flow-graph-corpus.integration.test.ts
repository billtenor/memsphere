import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import test from "node:test";
import { convertFlowProcedureToGraph, type ProcedureFlowGraphResult } from "../src/migration/procedure-flow-graph.js";
import { memorySyntaxRegistry } from "../src/memory/schema.js";
import { parseMemoryYaml } from "../src/memory/yaml.js";

/**
 * Every legacy flow Procedure in the repository, classified once. The converter, the corpus scan and this list must
 * agree: a new flow file fails the scan until it is classified. The list retires with the flow files themselves when
 * flow is removed; converter regressions are then carried by the inline inputs of the other converter tests.
 */
const roots = ["reserved-memory", ".memsphere", "test/fixtures", "examples", "evals"];
const legacy = (hash: string) => `test/fixtures/legacy-general-task/${hash}.yaml`;

const ready = [
  ".memsphere/memory/procedures/agent-evaluation-and-collaborative-remediation.yaml",
  ".memsphere/memory/procedures/agent-evaluation-case-construction.yaml",
  ".memsphere/memory/procedures/code-branch-review-and-remediation.yaml",
  ".memsphere/memory/procedures/github-pr-continuous-review.yaml",
  ".memsphere/memory/procedures/memsphere-bug-fix.yaml",
  ".memsphere/memory/procedures/memsphere-changeset-comment-processing.yaml",
  ".memsphere/memory/procedures/memsphere-procedure-construction.yaml",
  ".memsphere/memory/procedures/memsphere-tutorial-chapter-01.yaml",
  ".memsphere/memory/procedures/memsphere-tutorial-chapter-02.yaml",
  ".memsphere/memory/procedures/memsphere-tutorial-chapter-03-review-experience.yaml",
  ".memsphere/memory/procedures/memsphere-tutorial-chapter-03.yaml",
  ".memsphere/memory/procedures/memsphere-usage-issue-reporting.yaml",
  "evals/procedure-writing-quality/cases/002-seeded-review/fixtures/memories/procedures/release-candidate.yaml",
  "reserved-memory/official-memory/procedures/generic-bug-fix.yaml",
  "reserved-memory/official-memory/procedures/generic-requirement-management.yaml",
  "reserved-memory/official-memory/procedures/memsphere-code-branch-review-and-remediation.yaml",
  "reserved-memory/system-memory/procedures/memsphere-changeset-comment-processing.yaml",
  "reserved-memory/system-memory/procedures/memsphere-procedure-construction.yaml",
  "reserved-memory/system-memory/procedures/memsphere-tutorial-chapter-01.yaml",
  "reserved-memory/system-memory/procedures/memsphere-tutorial-chapter-02.yaml",
  "reserved-memory/system-memory/procedures/memsphere-tutorial-chapter-03-review-experience.yaml",
  "reserved-memory/system-memory/procedures/memsphere-tutorial-chapter-03.yaml",
  "reserved-memory/system-memory/procedures/memsphere-usage-issue-reporting.yaml",
  "test/fixtures/agent-review/.memsphere/memory/procedures/traex-artifact-review-smoke.yaml",
  "test/fixtures/agent-review/.memsphere/memory/procedures/traex-code-fact-review-smoke.yaml",
  "test/fixtures/run-harness/procedures/memsphere-harness-child.yaml",
  "test/fixtures/schema-artifact-composition-review/multi-step-review-smoke.yaml",
  legacy("2cfca6f713d106c402bd9ffa7c693129442ac30035529abc1a50ed12e0e6922d"),
  legacy("47a9f766af8247207fd48ad36ed3688ca0db8aad670d48e211a1d27444d69398")
];
/** B1: no syntax declared; the old syntax migrations come first. */
const legacySyntax = [
  legacy("4eec14bb03f63aa00127a2f8be4fae0f61c91e2157d4325d4b3ab00a85f71edf"),
  legacy("9441385ded096dfc83453bf501a2045db2439697e7f40017b5fe3977ed767662"),
  legacy("dfa7b9d89a6550970d62844d09f271930219f1c079704e88987c092409018611")
];
/** B2: invalid under their declared syntax (non kebab-case names), caught by graph validation. */
const invalidInput = [
  legacy("02ea5530690b947960561c423b393eda22489cc932abfdf5eb4f2224a2d50c07"),
  legacy("0f4536b2c58f305a4e53bfb8691751324c431727544b0d118ab244c6f3a65da4"),
  legacy("1e75b0e0d85098573e91647714d05cf06a7a63a1cc45b21c5f13f615a2743750"),
  legacy("7e9ed42d626b2169a8ebd0d86ebd88bc2c9063e071ac7b0f8aa97fc150b9c4a4"),
  legacy("9dd4bf24a711a4e0583fc12a055d0a1bb802c83463a9579ea656b3d6c47ef7a6"),
  legacy("cb766af21e6ff8397fc9b5807403392d08163cfbcda85ae2d94ce7a360eeb1a5")
];
/** B3: valid flow without defines; graph requires them and the converter does not invent them. */
const emptyDefines = [
  "test/fixtures/control-plane/.memsphere/memory/procedures/child.yaml",
  "test/fixtures/schema-artifact-composition-review/long-document-smoke.yaml",
  "test/fixtures/schema-artifact-composition-review/observable-e2e-procedure.yaml",
  "test/fixtures/schema-artifact-composition-review/procedure.yaml"
];
/** C: uses !call, which graph does not support (takes priority over the other classes). */
const callUnsupported = [
  "test/fixtures/control-plane/.memsphere/memory/procedures/caller.yaml",
  "test/fixtures/run-harness/procedures/memsphere-harness-smoke.yaml"
];

async function yamlFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(entries.map(entry => entry.isDirectory()
    ? yamlFiles(join(directory, entry.name))
    : Promise.resolve(entry.isFile() && entry.name.endsWith(".yaml") ? [join(directory, entry.name)] : [])));
  return nested.flat();
}

async function flowCorpus(): Promise<string[]> {
  const files = (await Promise.all(roots.map(yamlFiles))).flat();
  const flow: string[] = [];
  for (const file of files) {
    const text = await readFile(file, "utf8");
    if (/^!procedure/m.test(text) && !/^mode: graph$/m.test(text)) flow.push(relative(process.cwd(), file).split(sep).join("/"));
  }
  return flow.sort();
}

const results = new Map<string, Promise<ProcedureFlowGraphResult>>();
function converted(file: string): Promise<ProcedureFlowGraphResult> {
  if (!results.has(file)) results.set(file, readFile(file, "utf8").then(convertFlowProcedureToGraph));
  return results.get(file)!;
}

test("the repository's flow Procedures are exactly the classified corpus of 44 files", async () => {
  const classified = [...ready, ...legacySyntax, ...invalidInput, ...emptyDefines, ...callUnsupported].sort();
  assert.equal(new Set(classified).size, 44);
  assert.deepEqual(await flowCorpus(), classified);
});

test("every class-A flow Procedure converts to ready graph YAML that the graph syntax reads back", async () => {
  for (const file of ready) {
    const result = await converted(file);
    assert.equal(result.status, "ready", `${file}: ${JSON.stringify(result.issues)}`);
    if (result.status !== "ready") continue;
    const parsed = parseMemoryYaml(result.outputText);
    assert.ok(memorySyntaxRegistry.require(result.syntax).schemas.procedures.safeParse(parsed).success, file);
  }
});

const blockedClasses: [string, string[], string][] = [
  ["B1 legacy syntax", legacySyntax, "legacy_syntax"],
  ["B2 invalid input", invalidInput, "invalid_flow_input"],
  ["B3 missing defines", emptyDefines, "empty_defines"],
  ["C !call", callUnsupported, "call_unsupported"]
];
for (const [label, files, code] of blockedClasses) test(`${label} files are blocked with ${code}`, async () => {
  for (const file of files) {
    const result = await converted(file);
    assert.equal(result.status, "blocked", file);
    assert.ok(result.issues.some(issue => issue.code === code), `${file}: ${JSON.stringify(result.issues)}`);
  }
});

test("B2 files point at the offending source name", async () => {
  for (const file of invalidInput) {
    const result = await converted(file);
    assert.deepEqual(result.issues.map(issue => [issue.code, issue.path]), [["invalid_flow_input", "names.0"]], file);
  }
});

test("a file with several blocking problems reports all of them", async () => {
  const result = await converted("test/fixtures/control-plane/.memsphere/memory/procedures/caller.yaml");
  assert.deepEqual(result.issues.map(issue => issue.code).sort(), ["call_unsupported", "empty_defines"]);
});

test("every final Artifact of the comment-processing Procedure gets a final_removed notice with the recovery commands", async () => {
  const file = "reserved-memory/system-memory/procedures/memsphere-changeset-comment-processing.yaml";
  const finals = ((await readFile(file, "utf8")).match(/^\s+final: true$/gm) ?? []).length;
  const result = await converted(file);
  const notice = result.notices.find(entry => entry.code === "final_removed");
  assert.ok(finals > 1);
  assert.equal(notice?.paths.length, finals);
  for (const path of notice!.paths) assert.match(path, /^step_\S+ <- flow\[\d+\][^:]*\.artifact\.final: check with run outputs list; add with run outputs update --add <artifact>$/);
});

test("release-candidate Actions that refer to earlier material are flagged for manual review", async () => {
  const result = await converted("evals/procedure-writing-quality/cases/002-seeded-review/fixtures/memories/procedures/release-candidate.yaml");
  const upstream = result.notices.find(entry => entry.code === "upstream_reference")?.paths ?? [];
  // "按已批准方案完成演练。" sits after the approval loop and reads the approved plan, not its direct input.
  assert.ok(upstream.some(path => /mentions .*已批准/.test(path)), JSON.stringify(upstream));
});
