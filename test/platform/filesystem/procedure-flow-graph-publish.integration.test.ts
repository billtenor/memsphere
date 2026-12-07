import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  migrateProcedureFlowGraphCommand,
  ProcedureFlowGraphError,
  publishNewFile
} from "../../../src/commands/migrate-procedure-flow-graph.js";

/**
 * OS contract: the publish step relies on the operating system's exclusive create and non-replacing hard link, on
 * how links, "..", case folding and Windows drive-relative paths resolve, and on file-name length limits.
 */

async function directory(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "flow-graph-publish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function entries(root: string): Promise<string[]> {
  return (await readdir(root)).sort();
}

const flow = `!procedure
syntax: memsphere-20261027-stable
names: [sample-flow]
defines: [A sample]
flow:
  - !action { action: Write, artifact: !artifact { name: note } }
`;

async function rejectsWith(promise: Promise<unknown>, code: string): Promise<ProcedureFlowGraphError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof ProcedureFlowGraphError, String(error));
    assert.equal(error.code, code);
    return error;
  }
  assert.fail(`expected ${code}`);
}

test("a new file is published complete and no temporary file remains", async t => {
  const root = await directory(t);
  const out = join(root, "graph.yaml");
  assert.equal(await publishNewFile(out, "content\n", { signal: t.signal }), undefined);
  assert.equal(await readFile(out, "utf8"), "content\n");
  assert.deepEqual(await entries(root), ["graph.yaml"]);
});

test("a target created by someone else just before linking is left untouched", async t => {
  const root = await directory(t);
  const out = join(root, "graph.yaml");
  await rejectsWith(publishNewFile(out, "ours\n", { signal: t.signal, hooks: { beforeLink: () => writeFile(out, "theirs\n") } }), "OUTPUT_EXISTS");
  assert.equal(await readFile(out, "utf8"), "theirs\n");
  assert.deepEqual(await entries(root), ["graph.yaml"]);
});

test("a near-limit file name still publishes because the temporary name has a fixed length", async t => {
  const root = await directory(t);
  const out = join(root, `${"n".repeat(240)}.yaml`);
  await publishNewFile(out, "x", { signal: t.signal });
  assert.equal(await readFile(out, "utf8"), "x");
});

test("an existing case variant of the target is refused only where the directory folds case", async t => {
  const root = await directory(t);
  await writeFile(join(root, "GRAPH.yaml"), "existing\n");
  const foldsCase = await lstat(join(root, "graph.yaml")).then(() => true, () => false);
  const out = join(root, "graph.yaml");
  if (foldsCase) await rejectsWith(publishNewFile(out, "x", { signal: t.signal }), "OUTPUT_EXISTS");
  else await publishNewFile(out, "x", { signal: t.signal });
  assert.equal(await readFile(join(root, "GRAPH.yaml"), "utf8"), "existing\n");
});

test("the command refuses an existing --out before converting, whatever the input", async t => {
  const root = await directory(t);
  const input = join(root, "flow.yaml");
  await writeFile(input, flow);
  await mkdir(join(root, "dir"));
  await writeFile(join(root, "taken.yaml"), "existing\n");
  const targets = [join(root, "taken.yaml"), join(root, "dir"), input];
  if (process.platform !== "win32") {
    await symlink(join(root, "nowhere"), join(root, "dangling.yaml"));
    targets.push(join(root, "dangling.yaml"));
  }
  for (const out of targets) await rejectsWith(migrateProcedureFlowGraphCommand(input, { out }), "OUTPUT_EXISTS");
  await rejectsWith(migrateProcedureFlowGraphCommand(join(root, "absent.yaml"), { out: join(root, "new.yaml") }), "INPUT_UNREADABLE");
  assert.equal(await readFile(join(root, "taken.yaml"), "utf8"), "existing\n");
  assert.equal(await readFile(input, "utf8"), flow);
  assert.ok(!(await entries(root)).includes("new.yaml"));
});

test("the temporary file is created in the same directory the target's own path resolves to", { skip: process.platform === "win32" && "symbolic links need extra privileges on Windows" }, async t => {
  const root = await directory(t);
  await mkdir(join(root, "actual", "inside"), { recursive: true });
  await mkdir(join(root, "lexical"));
  await symlink(join(root, "actual", "inside"), join(root, "lexical", "link"));
  // lexical/link/.. resolves through the link to actual/, not to lexical/.
  const out = `${join(root, "lexical", "link")}/../graph.yaml`;
  let seen: string | undefined;
  await publishNewFile(out, "x", { signal: t.signal, hooks: { beforeLink: path => { seen = path; } } });
  assert.equal(await readFile(join(root, "actual", "graph.yaml"), "utf8"), "x");
  assert.ok(seen?.startsWith(`${join(root, "lexical", "link")}/../.migrate-`), seen);
  assert.deepEqual(await entries(join(root, "lexical")), ["link"]);
});

test("a Windows drive-relative target is published in the drive's current directory, with its temporary file there too", { skip: process.platform !== "win32" && "drive-relative paths exist only on Windows" }, async t => {
  const root = await directory(t);
  const drive = root.slice(0, 2);
  let seen: string | undefined;
  const previous = process.cwd();
  process.chdir(root);
  // Leave the directory before the cleanup hook removes it; Windows cannot remove a process's current directory.
  try {
    await publishNewFile(`${drive}graph.yaml`, "x", { signal: t.signal, hooks: { beforeLink: path => { seen = path; } } });
  } finally {
    process.chdir(previous);
  }
  assert.match(seen ?? "", /^[A-Za-z]:\.migrate-[0-9a-f-]{36}\.tmp$/);
  assert.equal(await readFile(join(root, "graph.yaml"), "utf8"), "x");
  assert.deepEqual(await entries(root), ["graph.yaml"]);
});
