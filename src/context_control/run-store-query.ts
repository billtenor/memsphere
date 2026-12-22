import type { ValueStore } from "../data/api/value-store.js";

/** One stored record and when it last changed (Unix milliseconds). */
export type RecordChange = { id: string; modifiedAt: number };

/**
 * What Run operations ask of one Run Store beyond reading a record by its ID. ValueStore only covers the
 * lifecycle of single records, so each query a Run needs is stated here and implemented per storage.
 * Results may name records that are already deleted; the caller reads each record and skips missing ones.
 */
export interface RunStoreQuery {
  /** IDs of every record that belongs to one Run (`<runId>/…`), in ID order. */
  recordsOfRun(runId: string): Promise<string[]>;
  /** Every record with its last change, newest first; records changed at the same time are in ID order. */
  byLastChange(): Promise<RecordChange[]>;
}

const queries = new WeakMap<ValueStore, RunStoreQuery>();

/** Whoever opens a Run Store states how its storage answers the queries. */
export function provideRunStoreQuery(store: ValueStore, query: RunStoreQuery): void { queries.set(store, query); }

/** The query of an opened Run Store. A Store without its own implementation is enumerated through ValueStore. */
export function runStoreQuery(store: ValueStore): RunStoreQuery { return queries.get(store) ?? enumeratingQuery(store); }

export const compareId = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const newestFirst = (a: RecordChange, b: RecordChange) => b.modifiedAt - a.modifiedAt || compareId(a.id, b.id);

function enumeratingQuery(store: ValueStore): RunStoreQuery {
  const ids = async () => {
    const result: string[] = []; let cursor: string | undefined;
    do {
      const page = await store.list({}, { limit: 1000, cursor });
      result.push(...page.items.map(item => item.id));
      cursor = page.nextCursor;
    } while (cursor);
    return result;
  };
  return {
    recordsOfRun: async runId => (await ids()).filter(id => id.startsWith(`${runId}/`)).sort(compareId),
    byLastChange: async () => {
      const result: RecordChange[] = [];
      for (const id of await ids()) {
        const row = await store.get({}, id);
        if (row) result.push({ id, modifiedAt: row.updatedAt ?? 0 });
      }
      return result.sort(newestFirst);
    }
  };
}
