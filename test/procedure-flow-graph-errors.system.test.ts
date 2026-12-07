import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test, { mock, type TestContext } from "node:test";
import { invokeCliModule } from "./helpers/cli-module.js";

/**
 * The two publish failures have no reproducible trigger in a real child process, so they are verified through the
 * real assembled command tree and output pipeline in-process (invokeCliModule). The fault is injected by replacing
 * the Node hard-link primitive for the duration of one call; the command code itself is unchanged.
 * Coverage gap, stated on purpose: these two codes are not exercised across a real process boundary.
 */
const entry = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const flow = `!procedure
syntax: memsphere-20261027-stable
names: [errors-flow]
defines: [Converted]
flow:
  - !action { action: Draft, artifact: !artifact { name: draft } }
`;

async function workspace(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "flow-graph-errors-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, "flow.yaml"), flow);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("MEMSPHERE_"))), MEMSPHERE_HOME: join(root, "home") };
  return { root, env };
}

function failLink(t: TestContext, code: string, unlinkCode?: string) {
  const link = mock.method(fsPromises, "link", async () => { throw Object.assign(new Error(code), { code }); });
  const unlink = unlinkCode ? mock.method(fsPromises, "unlink", async () => { throw Object.assign(new Error(unlinkCode), { code: unlinkCode }); }) : undefined;
  syncBuiltinESMExports();
  t.after(() => { link.mock.restore(); unlink?.mock.restore(); syncBuiltinESMExports(); });
}

for (const [cause, expected] of [["ENOTSUP", "OUTPUT_PUBLISH_UNSUPPORTED"], ["EIO", "OUTPUT_PUBLISH_FAILED"]] as const) {
  for (const format of ["json", "text"]) test(`${cause} while publishing is reported as ${expected} in ${format}, with nothing on stdout and no --out`, { timeout: 120_000 }, async t => {
    const w = await workspace(t);
    failLink(t, cause);
    const failure = await invokeCliModule(["migrate", "procedure-flow-graph", "flow.yaml", "--out", "graph.yaml", "--output", format], w.root, w.env, entry, t.signal)
      .then(() => assert.fail("expected a failure"), (error: { stdout: string; stderr: string }) => error);
    assert.equal(failure.stdout, "");
    assert.match(failure.stderr, new RegExp(expected));
    assert.doesNotMatch(failure.stderr, /INTERNAL_ERROR/);
    assert.deepEqual((await readdir(w.root)).filter(name => name !== "home").sort(), ["flow.yaml"]);
  });
}

test("permission and I/O failures stay distinguishable in the public error details", { timeout: 120_000 }, async t => {
  const causes: Record<string, unknown> = {};
  for (const cause of ["EPERM", "EIO"]) {
    const w = await workspace(t);
    const link = mock.method(fsPromises, "link", async () => { throw Object.assign(new Error(cause), { code: cause }); });
    syncBuiltinESMExports();
    try {
      const failure = await invokeCliModule(["migrate", "procedure-flow-graph", "flow.yaml", "--out", "graph.yaml", "--output", "json"], w.root, w.env, entry, t.signal)
        .then(() => assert.fail("expected a failure"), (error: { stderr: string }) => error);
      causes[cause] = JSON.parse(failure.stderr).error;
    } finally {
      link.mock.restore(); syncBuiltinESMExports();
    }
  }
  assert.deepEqual(causes, {
    EPERM: { code: "OUTPUT_PUBLISH_FAILED", details: { stage: "link", cause: "EPERM" } },
    EIO: { code: "OUTPUT_PUBLISH_FAILED", details: { stage: "link", cause: "EIO" } }
  });
});

test("a temporary file that cannot be removed after a publish failure is named in the public error details", { timeout: 120_000 }, async t => {
  const w = await workspace(t);
  failLink(t, "EIO", "EBUSY");
  const failure = await invokeCliModule(["migrate", "procedure-flow-graph", "flow.yaml", "--out", "graph.yaml", "--output", "json"], w.root, w.env, entry, t.signal)
    .then(() => assert.fail("expected a failure"), (error: { stderr: string }) => error);
  const error = JSON.parse(failure.stderr).error;
  assert.equal(error.code, "OUTPUT_PUBLISH_FAILED");
  assert.match(error.details.temporaryPath, /\.migrate-[0-9a-f-]{36}\.tmp$/);
});

test("every command and option named in the migration notices exists in the assembled CLI", { timeout: 120_000 }, async () => {
  const { createCliProgram } = await import("../src/cli-program.js");
  const { conversionNoticeMessages } = await import("../src/migration/flow-graph-conversion.js");
  const program = createCliProgram();
  type Command = import("commander").Command;
  const named: string[] = [];
  for (const [code, message] of Object.entries(conversionNoticeMessages)) {
    // A command is "run" followed by subcommand words and then its --options; every word and option must resolve.
    for (const [text] of message.matchAll(/\brun(?: [a-z][a-z-]*)+(?: --[a-z-]+(?: (?:<[^>]+>|'[^']*'|[a-z]+:<[^>]+>))?)*/g)) {
      const words = text.split(" ");
      let command: Command = program;
      let index = 0;
      for (; index < words.length && !words[index].startsWith("--"); index++) {
        const child = command.commands.find(candidate => candidate.name() === words[index]);
        if (!child) break;
        command = child;
      }
      assert.ok(index > 1, `${code}: ${text}`);
      for (const option of words.slice(index).filter(word => word.startsWith("--"))) {
        assert.ok(command.options.some(candidate => candidate.long === option), `${code}: ${command.name()} has no ${option} (${text})`);
      }
      named.push(`${code}: ${words.slice(0, index).join(" ")}`);
    }
  }
  for (const expected of [
    "flow_command_reference: run step enter", "flow_command_reference: run report", "upstream_reference: run report",
    "final_removed: run outputs list", "final_removed: run outputs update", "store_binding_unchecked: run report",
    "review_scope_changed: run start", "schema_reference_unchecked: run start"
  ]) assert.ok(named.includes(expected), `${expected} in ${JSON.stringify(named)}`);
});
