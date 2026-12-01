// Public CLI entry with the TOS service substituted at the SDK boundary (factory,
// credential resolution and Store adapters stay real). Real TOS is verified separately.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { invokeCliModule } from "./helpers/cli-module.js";
import { migratedFixture } from "./helpers/store-set-cli.js";
import { ownedSetup } from "./support/owned-setup.js";
import { useTosService } from "./support/tos-sdk-service.js";

test("context_control-tos keeps Runs under its prefix; switching back to local restores the local Runs", { timeout: 60000 }, async t => {
  const f = await migratedFixture(t), service = useTosService(t);
  const env = { ...process.env, MEMSPHERE_HOME: f.home, CC_TOS_AK: "fake-ak", CC_TOS_SK: "fake-sk" };
  const owner = ownedSetup(t.signal, async () => {});
  f.beforeCleanup(owner.stop);
  const exec = async (args: string[]) => JSON.parse((await owner.acquire(() => invokeCliModule([...args, "--output", "json"], f.cwd, env, "memsphere", t.signal))).stdout);
  const call = (args: string[]) => exec(["--project", "test-project", ...args]);
  await writeFile(join(f.home, "config.json"), "{}");
  const local = await call(["run", "start", "--name", "local run"]);

  const vars = join(f.cwd, "tos-vars.json");
  await writeFile(vars, JSON.stringify({ region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "team-bucket", prefix: "cc/", credentials: { source: "env", accessKeyIdEnv: "CC_TOS_AK", accessKeySecretEnv: "CC_TOS_SK" } }));
  const toTos = await call(["data", "store-set", "activate", "context_control-tos", "--vars-file", vars, "--replace", "context_control-local", "--dry-run"]);
  assert.deepEqual(toTos.warnings.runs.ids, [local.runId], "the local Run is reported before switching");
  await exec(toTos.nextAction.args);
  const stores = await call(["data", "store", "list"]);
  assert.ok(stores.items.filter((i: { storeId: string }) => i.storeId.startsWith("context_control/")).every((i: { source: string }) => i.source === "storeSet:context_control-tos"));
  assert.doesNotMatch(JSON.stringify(stores), /fake-sk/, "credential values never appear in output");

  const remote = await call(["run", "start", "--name", "tos run"]);
  assert.equal((await call(["run", "status", "--run", remote.runId])).runId, remote.runId);
  const keys = [...service.objects.keys()];
  assert.ok(keys.some(key => key.startsWith("cc/runs/") && key.includes(remote.runId)), "the Run record lives under the runs prefix");
  assert.ok(keys.every(key => key.startsWith("cc/")), "nothing is written outside the given prefix");
  await assert.rejects(call(["run", "status", "--run", local.runId]), /NOT_FOUND/);

  const back = await call(["data", "store-set", "activate", "context_control-local", "--replace", "context_control-tos", "--dry-run"]);
  await exec(back.nextAction.args);
  assert.equal((await call(["run", "status", "--run", local.runId])).runId, local.runId);
  await assert.rejects(call(["run", "status", "--run", remote.runId]), /NOT_FOUND/);
});
