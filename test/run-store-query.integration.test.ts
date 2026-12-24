import assert from "node:assert/strict";
import test from "node:test";
import { runStoreQuery } from "../src/context_control/run-store-query.js";
import { Config } from "../src/data/api/config.js";
import { TosJsonValueStoreFactory } from "../src/data/extensions/tos-json-valuestore/index.js";
import { checkModelDefinition } from "../src/project/model-validation.js";
import { provideStorageRunQuery } from "../src/project/run-store-queries.js";
import { runStoreQueryContract } from "./support/run-store-query-contract.js";
import { MemoryTosClient } from "./support/tos-object-client.js";

const model = async () => (await checkModelDefinition({}, { modelRef: "record.json", definition: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } })).runtime!;

async function tos() {
  const client = new MemoryTosClient();
  const store = await new TosJsonValueStoreFactory(async () => ({ accessKeyId: "id", accessKeySecret: "secret" }), () => client)
    .createStore({}, "runs", await model(), new Config({ region: "cn-beijing", endpoint: "tos-cn-beijing.volces.com", bucket: "bucket", prefix: "archive/runs/", credentials: { source: "env", accessKeyIdEnv: "CC_TOS_AK", accessKeySecretEnv: "CC_TOS_SK" } }));
  provideStorageRunQuery(store, undefined);
  return { client, store, touch: async (id: string, at: number) => { client.now = () => at; await store.upsert!({}, id, { name: id }); } };
}

runStoreQueryContract("TOS Store", tos);

test("reading one Run from TOS lists only its own prefix and probes no other record", async () => {
  const { client, store } = await tos();
  for (let run = 0; run < 20; run++) await store.create({}, `run-${run}/a`, { name: "a" });
  client.calls.length = 0;
  assert.deepEqual(await runStoreQuery(store).recordsOfRun("run-7"), ["run-7/a"]);
  assert.deepEqual(client.calls.map(call => call.method), ["LIST"]);
});
