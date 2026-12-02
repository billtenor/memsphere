// @integration-platform: native
import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  migrateProcedureFlowGraphCommand,
  ProcedureFlowGraphError,
  publishNewFile
} from "../src/commands/migrate-procedure-flow-graph.js";

/**
 * The publish step relies on the operating system's exclusive create and non-replacing hard link, so it runs on
 * every platform. Faults are injected through the publish function's test hooks; production callers pass none.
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

test("a missing parent directory fails at the create stage with ENOENT, before anything is created", async t => {
  const root = await directory(t);
  const error = await rejectsWith(publishNewFile(join(root, "missing", "graph.yaml"), "x", { signal: t.signal }), "OUTPUT_PUBLISH_FAILED");
  assert.deepEqual({ stage: error.details?.stage, cause: error.details?.cause }, { stage: "create", cause: "ENOENT" });
  assert.deepEqual(await entries(root), []);
});

const failing = (code: string) => () => { throw Object.assign(new Error(code), { code }); };

for (const [label, hooks, stage, cause] of [
  ["sync", { beforeSync: failing("EIO") }, "sync", "EIO"],
  ["close", { beforeClose: failing("EBADF") }, "close", "EBADF"],
  ["sync then close", { beforeSync: failing("EIO"), beforeClose: failing("EBADF") }, "sync", "EIO"]
] as const) test(`a ${label} failure publishes nothing, removes the temporary file and reports the first failure`, async t => {
  const root = await directory(t);
  const error = await rejectsWith(publishNewFile(join(root, "graph.yaml"), "x", { signal: t.signal, hooks }), "OUTPUT_PUBLISH_FAILED");
  assert.deepEqual({ stage: error.details?.stage, cause: error.details?.cause }, { stage, cause });
  assert.deepEqual(await entries(root), []);
});

test("a write failure leaves no target and no temporary file, and a retry succeeds", async t => {
  const root = await directory(t);
  const out = join(root, "graph.yaml");
  await rejectsWith(publishNewFile(out, "x", { signal: t.signal, hooks: { beforeWrite: () => { throw new Error("disk full"); } } }), "OUTPUT_PUBLISH_FAILED");
  assert.deepEqual(await entries(root), []);
  await publishNewFile(out, "x", { signal: t.signal });
  assert.deepEqual(await entries(root), ["graph.yaml"]);
});

test("a file system without hard links is reported as unsupported and nothing is published", async t => {
  const root = await directory(t);
  const out = join(root, "graph.yaml");
  const unsupported = () => Promise.reject(Object.assign(new Error("not supported"), { code: "ENOTSUP" }));
  await rejectsWith(publishNewFile(out, "x", { signal: t.signal, hooks: { link: unsupported } }), "OUTPUT_PUBLISH_UNSUPPORTED");
  assert.deepEqual(await entries(root), []);
});

test("a permission refusal keeps its real cause instead of claiming missing hard-link support", async t => {
  const root = await directory(t);
  const denied = () => Promise.reject(Object.assign(new Error("operation not permitted"), { code: "EPERM" }));
  const error = await rejectsWith(publishNewFile(join(root, "graph.yaml"), "x", { signal: t.signal, hooks: { link: denied } }), "OUTPUT_PUBLISH_FAILED");
  assert.deepEqual({ stage: error.details?.stage, cause: error.details?.cause }, { stage: "link", cause: "EPERM" });
});

test("when the temporary file cannot be removed after a failure, the primary error is kept and the path is reported", async t => {
  const root = await directory(t);
  const failing = () => Promise.reject(Object.assign(new Error("I/O"), { code: "EIO" }));
  const stuck = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
  const error = await rejectsWith(publishNewFile(join(root, "graph.yaml"), "x", { signal: t.signal, hooks: { link: failing, unlink: stuck } }), "OUTPUT_PUBLISH_FAILED");
  assert.match(error.details?.temporaryPath ?? "", /\.migrate-[0-9a-f-]{36}\.tmp$/);
  assert.deepEqual((await entries(root)).filter(name => name === "graph.yaml"), []);
});

test("a cleanup failure after the commit keeps the result ready and reports the leftover", async t => {
  const root = await directory(t);
  const out = join(root, "graph.yaml");
  const stuck = () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" }));
  const leftover = await publishNewFile(out, "complete\n", { signal: t.signal, hooks: { unlink: stuck } });
  assert.match(leftover ?? "", /\.migrate-[0-9a-f-]{36}\.tmp$/);
  assert.equal(await readFile(out, "utf8"), "complete\n");
});

test("cancellation before the link publishes nothing; it has no effect after the commit", async t => {
  const root = await directory(t);
  const out = join(root, "graph.yaml");
  const controller = new AbortController();
  await assert.rejects(publishNewFile(out, "x", { signal: controller.signal, hooks: { beforeLink: () => controller.abort() } }));
  assert.deepEqual(await entries(root), []);
  const late = new AbortController();
  await publishNewFile(out, "x", { signal: late.signal, hooks: { unlink: async path => { late.abort(); await rm(path); } } });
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

test("blocked and skipped inputs never create --out", async t => {
  const root = await directory(t);
  const blocked = join(root, "blocked.yaml");
  const graph = join(root, "graph-input.yaml");
  await writeFile(blocked, flow.replace("defines: [A sample]\n", ""));
  await writeFile(graph, "!procedure\nsyntax: memsphere-20261027-stable\nmode: graph\nnames: [g]\ndefines: [G]\nactions: []\n");
  const previous = process.exitCode;
  try {
    await migrateProcedureFlowGraphCommand(blocked, { out: join(root, "out-1.yaml") });
    await migrateProcedureFlowGraphCommand(graph, { out: join(root, "out-2.yaml") });
  } finally {
    process.exitCode = previous;
  }
  assert.deepEqual(await entries(root), ["blocked.yaml", "graph-input.yaml"]);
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
  const previous = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(previous));
  const drive = root.slice(0, 2);
  let seen: string | undefined;
  await publishNewFile(`${drive}graph.yaml`, "x", { signal: t.signal, hooks: { beforeLink: path => { seen = path; } } });
  assert.match(seen ?? "", /^[A-Za-z]:\.migrate-[0-9a-f-]{36}\.tmp$/);
  assert.equal(await readFile(join(root, "graph.yaml"), "utf8"), "x");
  assert.deepEqual(await entries(root), ["graph.yaml"]);
});
