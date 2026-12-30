import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { Config } from "../../data/api/config.js";
import type { Context } from "../../data/api/context.js";
import type { ModelRuntime } from "../../data/api/model-runtime.js";
import type { ValueStore } from "../../data/api/value-store.js";
import { FilesystemJsonValueStoreFactory } from "../../data/extensions/filesystem-json-valuestore/index.js";
import { TosJsonValueStoreFactory } from "../../data/extensions/tos-json-valuestore/index.js";
import { resolveTosCredentials } from "../../tos-credentials.js";
import type { BusinessStoreBinding } from "../model.js";
import { provideStorageRunQuery } from "../run-store-queries.js";

/**
 * Open a ValueStore at the location a StoreSet renders to, whether or not that StoreSet is active.
 * Undefined when its local directory does not exist and `create` is not set. The caller checks the placement.
 */
export async function openRenderedStore(context: Context, root: string, id: string, binding: BusinessStoreBinding, runtime: ModelRuntime, create: boolean): Promise<{ store: ValueStore; directory?: string } | undefined> {
  if (binding.factory === "memsphere/tos-json") {
    const store = await new TosJsonValueStoreFactory(resolveTosCredentials).createStore(context, id, runtime, new Config(binding.config));
    provideStorageRunQuery(store, undefined);
    return { store };
  }
  const directory = resolve(root, String((binding.config as Record<string, unknown>).directory));
  const config = new Config({ ...binding.config, directory });
  const factory = new FilesystemJsonValueStoreFactory();
  const exists = await stat(directory).then(s => s.isDirectory(), () => false);
  if (!exists && !create) return undefined;
  const store = exists ? await factory.openExisting(context, id, runtime, config) : await factory.createStore(context, id, runtime, config);
  provideStorageRunQuery(store, directory);
  return { store, directory };
}
