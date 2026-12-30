import { MemoryValueStore } from "../src/data/memory-value-store.js";
import { runStoreQueryContract } from "./support/run-store-query-contract.js";

runStoreQueryContract("enumerated Store", async () => {
  let now = 0;
  const store = new MemoryValueStore("runs", "run.json", () => {}, () => now);
  return { store, touch: async (id, at) => { now = at; await store.update({}, id, { name: id }); } };
});
