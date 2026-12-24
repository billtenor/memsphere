// User journey over the public CLI entry: archive on this machine, move the archive to TOS, read it there, restore.
// The TOS service is substituted at the SDK boundary; it says nothing about how a real bucket behaves.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { invokeCliModule } from "./helpers/cli-module.js";
import { activateArchive } from "./helpers/run-archive.js";
import { migratedFixture } from "./helpers/store-set-cli.js";
import { ownedSetup } from "./support/owned-setup.js";
import { useTosService } from "./support/tos-sdk-service.js";

test("archived Runs move from this machine to TOS, stay readable there and come back when restored", { timeout: 120_000 }, async t => {
  const f = await migratedFixture(t), service = useTosService(t);
  await activateArchive(f.root);
  const env = { ...process.env, MEMSPHERE_HOME: f.home, CC_TOS_AK: "fake-ak", CC_TOS_SK: "fake-sk" };
  const owner = ownedSetup(t.signal, async () => {}); f.beforeCleanup(owner.stop);
  const exec = async (args: string[]) => JSON.parse((await owner.acquire(() => invokeCliModule([...args, "--output", "json"], f.cwd, env, "memsphere", t.signal))).stdout);
  const call = (...args: string[]) => exec(["--project", "test-project", ...args]);
  await writeFile(join(f.home, "config.json"), "{}");

  const archived: string[] = [], artifacts: string[] = [];
  for (const name of ["first", "second"]) {
    const { runId } = await call("run", "start", "--name", name);
    artifacts.push((await call("run", "report", "--run", runId, "--name", "Result", "--artifact", `${name} body`)).artifactId);
    await call("run", "finish", "--run", runId, "--authorization", "confirmed");
    assert.equal((await call("archive", "run", runId)).moved, true);
    archived.push(runId);
  }
  const daily = (await call("run", "start", "--name", "daily")).runId;

  const vars = join(f.cwd, "tos.json");
  await writeFile(vars, JSON.stringify({ region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team-bucket", prefix: "archive/", credentials: { source: "env", accessKeyIdEnv: "CC_TOS_AK", accessKeySecretEnv: "CC_TOS_SK" } }));
  const migrate = () => call("data", "store-set", "migrate", "--from-store-set", "context_control_archive-local", "--to-store-set", "context_control_archive-tos", "--vars-file", vars);
  const counts = (result: { stores: Array<Record<string, unknown>> }) => Object.fromEntries(result.stores.map(store => [String(store.storeId).split("/")[1], [store.copied, store.existing]]));
  assert.deepEqual(counts(await migrate()).runs, [2, 0]);
  assert.deepEqual(counts(await migrate()).runs, [0, 2], "running it again continues without writing twice");
  const switched = await call("data", "store-set", "activate", "context_control_archive-tos", "--vars-file", vars, "--replace", "context_control_archive-local", "--dry-run");
  await exec(switched.nextAction.args);

  assert.deepEqual((await call("run", "status", "--archived")).runs.map((run: { runId: string }) => run.runId).sort(), [...archived].sort());
  const [first] = archived;
  await assert.rejects(call("run", "show", "--run", first), /NOT_FOUND/, "without --archived only Runs that are not archived are found");
  assert.match(JSON.stringify(await call("run", "artifact", "show", "--run", first, "--artifact", artifacts[0], "--archived")), /first body/);
  assert.ok([...service.objects.keys()].every(key => key.startsWith("archive/")));

  assert.equal((await call("archive", "restore", "run", first)).moved, true);
  assert.equal((await call("run", "status", "--run", first)).status, "done");
  await assert.rejects(call("run", "status", "--run", first, "--archived"), /NOT_FOUND/);
  assert.equal((await call("archive", "run", first)).moved, true, "the same Run can be archived there again");
  assert.equal((await call("run", "status", "--run", first, "--archived")).status, "done");
  assert.equal((await call("run", "status", "--run", daily)).status, "running", "daily Runs never moved");
});
