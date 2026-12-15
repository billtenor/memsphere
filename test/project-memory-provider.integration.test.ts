import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DefaultMemoryCatalog, MemoryAmbiguityError } from "../src/memory/catalog.js";
import { ProjectMemoryProvider } from "../src/memory/project-provider.js";
import { runGit } from "../src/git.js";
import { startGraphRun } from "../src/commands/procedure-graph.js";
import { graphMemorySyntax } from "../src/memory/syntax.js";
import { MEMSPHERE_SCHEMA_MODEL } from "../src/memory/schema-model.js";
import { openContextControl } from "../src/project/context-control.js";
import { initializedContextFixture } from "./helpers/initialized-context.js";
import { withCurrentMemorySyntax } from "./helpers/memory.js";

const memory = (name: string) => withCurrentMemorySyntax(`!concept\nnames: [${name}]\ndefines: [${name} definition]\n`);

test("Project Memory provider annotates sources and rejects cross-Project ambiguity", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-project-provider-"));
  try {
    const primary = join(root, "primary");
    const mounted = join(root, "mounted");
    await mkdir(join(primary, "concepts"), { recursive: true });
    await mkdir(join(mounted, "concepts"), { recursive: true });
    await writeFile(join(primary, "concepts", "shared.yaml"), memory("shared"));
    await writeFile(join(primary, "concepts", "local.yaml"), memory("local"));
    await writeFile(join(mounted, "concepts", "shared.yaml"), memory("shared"));
    const catalog = new DefaultMemoryCatalog(new ProjectMemoryProvider([
      { name: "primary", memoryRoot: primary, revision: "aaa" },
      { name: "career", memoryRoot: mounted, revision: "bbb" }
    ]));
    const listed = await catalog.list({ kind: "concepts" });
    assert.deepEqual(listed.items.map((item) => item.project_name), ["career", "primary", "primary"]);
    assert.equal((await catalog.read("local")).names[0], "local");
    await assert.rejects(catalog.read("shared"), (error) => {
      assert(error instanceof MemoryAmbiguityError);
      assert.match(error.message, /primary:concepts\/shared/);
      assert.match(error.message, /career:concepts\/shared/);
      assert.match(error.message, /--project/);
      return true;
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Run freezes the selected Project and resolves dependencies inside that Project", async t => {
  const f = await initializedContextFixture(t);
  const root = await mkdtemp(join(tmpdir(), "memsphere-project-run-"));
  try {
    const primary = join(root, "primary");
    const mounted = join(root, "mounted");
    for (const memoryRoot of [primary, mounted]) {
      await mkdir(join(memoryRoot, "procedures"), { recursive: true });
      await mkdir(join(memoryRoot, "schemas"), { recursive: true });
    }
    await writeFile(join(primary, "schemas", "delivery.yaml"), withCurrentMemorySyntax(`!schema
names: [delivery]
fields: [primary-only]
`));
    await writeFile(join(mounted, "schemas", "delivery.yaml"), withCurrentMemorySyntax(`!schema
names: [delivery]
fields: [mounted-only]
`));
    await writeFile(join(mounted, "procedures", "deliver.yaml"), `!procedure
syntax: ${graphMemorySyntax}
names: [deliver]
defines: [Deliver]
mode: graph
actions:
  - !action
    id: result
    description: Deliver from mounted memory.
    dependencies: [!dependency {from: START}]
    artifact:
      name: result
      model: {definedBy: ${MEMSPHERE_SCHEMA_MODEL}, ref: schemas/delivery}
      payload: {contentType: text/markdown}
`);
    const sources = [
      { name: "primary", memoryRoot: primary, revision: "aaa" },
      { name: "career", memoryRoot: mounted, revision: "bbb" }
    ];
    const combined = new DefaultMemoryCatalog(new ProjectMemoryProvider(sources));
    const scoped = Object.fromEntries(sources.map((source) => [
      source.name,
      new DefaultMemoryCatalog(new ProjectMemoryProvider([source]))
    ]));
    const { run } = await startGraphRun({
      name: "Project-scoped delivery", memoryRoot: primary, root: f.root, language: "en",
      procedure: "deliver", catalog: combined, projectCatalogs: scoped
    });
    const frozen = () => run.memorySnapshot?.memories["schemas/delivery"]?.payload.content as string;
    assert.match(frozen(), /mounted-only/);
    await writeFile(join(mounted, "schemas", "delivery.yaml"), withCurrentMemorySyntax(`!schema
names: [delivery]
fields: [changed-after-start]
`));
    const stored = (await (await openContextControl(f.root))!.findRun(run.id))!;
    assert.match(stored.memorySnapshot?.memories["schemas/delivery"]?.payload.content as string, /mounted-only/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("managed Project Memory reads the published revision and freezes Memory changed outside Memsphere", async () => {
  const root = await mkdtemp(join(tmpdir(), "memsphere-managed-provider-"));
  try {
    const git = (...args: string[]) => runGit(["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { cwd: root });
    await git("init", "-b", "master");
    await mkdir(join(root, "concepts"));
    // The last file has no final newline; batched reads must keep each file boundary.
    await writeFile(join(root, "concepts", "edited.yaml"), memory("edited"));
    await writeFile(join(root, "concepts", "renamed.yaml"), memory("renamed"));
    await writeFile(join(root, "concepts", "stable.yaml"), memory("stable").trimEnd());
    await git("add", "--", "concepts");
    await git("commit", "-qm", "Published Memory");
    const publishedRevision = (await git("rev-parse", "HEAD")).stdout;
    const provider = new ProjectMemoryProvider([{ name: "project", memoryRoot: root, managed: { branch: "master", publishedRevision } }]);
    const frozenNames = async () => {
      const descriptors = await provider.list();
      assert.deepEqual(descriptors.map(d => d.names[0]), ["edited", "renamed", "stable"]);
      for (const descriptor of descriptors) assert.equal((await provider.read(descriptor.id)).names[0], descriptor.names[0]);
      return descriptors.filter(d => d.frozen).map(d => d.names[0]);
    };
    assert.deepEqual(await frozenNames(), []);

    await writeFile(join(root, "concepts", "edited.yaml"), memory("edited-outside"));
    await git("mv", "concepts/renamed.yaml", "concepts/moved.yaml");
    await writeFile(join(root, "concepts", "untracked.yaml"), memory("untracked"));
    assert.deepEqual(await frozenNames(), ["edited", "renamed"]);

    await git("switch", "-q", "-c", "outside");
    assert.deepEqual(await frozenNames(), ["edited", "renamed", "stable"]);
    await git("switch", "-q", "master");
    await git("commit", "-qam", "Commit outside Memsphere");
    assert.deepEqual(await frozenNames(), ["edited", "renamed", "stable"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
