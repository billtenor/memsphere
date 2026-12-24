import { compareId, newestFirst, provideRunStoreQuery } from "../context_control/run-store-query.js";
import type { ValueStore } from "../data/api/value-store.js";
import { listRecordFiles } from "../data/extensions/filesystem-json-valuestore/record-files.js";
import { listTosRecordKeys, TosJsonValueStore } from "../data/extensions/tos-json-valuestore/store.js";

/** The records of an opened ValueStore with their last change, from its storage's listing: no record is read. May name deleted ones. */
export function listStorageRecords(store: ValueStore, directory: string | undefined): Promise<Array<{ id: string; modifiedAt: number }>> {
  if (store instanceof TosJsonValueStore) return listTosRecordKeys({}, store, "");
  if (directory === undefined) throw new TypeError("A local Store needs its directory");
  return listRecordFiles({}, directory);
}

/** Give an opened ValueStore the Run queries of its storage: TOS object listings, or files below `directory`. */
export function provideStorageRunQuery(store: ValueStore, directory: string | undefined): void {
  const list = store instanceof TosJsonValueStore ? (runId?: string) => listTosRecordKeys({}, store, runId === undefined ? "" : `${runId}/`)
    : directory !== undefined ? (runId?: string) => listRecordFiles({}, directory, runId) : undefined;
  if (list) provideRunStoreQuery(store, {
    recordsOfRun: async runId => (await list(runId)).map(row => row.id).sort(compareId),
    byLastChange: async () => (await list()).sort(newestFirst)
  });
}
