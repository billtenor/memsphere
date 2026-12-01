import { MemoryEntityStore } from "./support/memory-entity-store.js";
import { entityStoreContract } from "./support/entity-store-contract.js";
entityStoreContract("memory EntityStore", async () => {
  const store = new MemoryEntityStore("records", "record.json");
  return { store, reopen: async () => store.fork() };
});
