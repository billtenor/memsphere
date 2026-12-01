import type { Context } from "../../api/context.js";
import type { Config } from "../../api/config.js";
import type { ModelRuntime } from "../../api/model-runtime.js";
import type { EntityStoreFactory } from "../../api/entity-store.js";
import type { DataExtension } from "../../api/extension.js";
import { parseTosConnectionConfig, resolveEnvironmentCredentials, validateCredentials, type TosConnectionConfig, type TosCredentials, type TosCredentialsResolver } from "../tos-payloadstore/config.js";
import type { TosObjectClient } from "../tos-payloadstore/client.js";
import { TosJsonEntityStore } from "./store.js";
export { TosJsonEntityStore, MAX_VALUE_OBJECT_BYTES } from "./store.js";
export { parseTosConnectionConfig as parseTosJsonConfig } from "../tos-payloadstore/config.js";

export class TosJsonEntityStoreFactory implements EntityStoreFactory {
  readonly id = "memsphere/tos-json";
  constructor(private readonly resolveCredentials: TosCredentialsResolver = resolveEnvironmentCredentials,
    private readonly openClient?: (config: TosConnectionConfig, credentials: TosCredentials) => TosObjectClient) {}
  async createStore(context: Context, id: string, runtime: ModelRuntime, config: Config): Promise<TosJsonEntityStore> {
    context.signal?.throwIfAborted();
    if (!id.trim() || !runtime.descriptor.id) throw new TypeError("Store id and model are required");
    const parsed = parseTosConnectionConfig(config);
    let credentials: TosCredentials;
    try { credentials = validateCredentials(await this.resolveCredentials(parsed.credentials)); }
    catch { throw Object.assign(new Error("TOS credentials could not be resolved"), { code: "TOS_CREDENTIALS_ERROR" }); }
    context.signal?.throwIfAborted();
    const client = this.openClient ? this.openClient(parsed, credentials) : (await import("../tos-payloadstore/client.js")).createTosClient(parsed, credentials);
    const store = new TosJsonEntityStore(id, runtime, parsed, client);
    await store.checkBucket(context);
    return store;
  }
}
export const tosJsonEntityStoreExtension: DataExtension = { id: "memsphere/tos-json-entitystore", version: "0.1.0", entityStoreFactories: [new TosJsonEntityStoreFactory()] };
