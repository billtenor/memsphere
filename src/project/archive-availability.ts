import { failure } from "../context_control/errors.js";
import { provideRunStoreQuery, runStoreQuery } from "../context_control/run-store-query.js";
import { TosRequestError, isTransientTosError } from "../data/extensions/tos-datastore/response.js";
import type { ValueStore } from "../data/api/value-store.js";

/** The storage itself failed (network, credentials, missing directory, disk), as opposed to an answer about a record. */
export function isStorageUnavailable(error: unknown): boolean {
  if (error instanceof TosRequestError) return error.code !== "ABORTED" && error.status !== 412;
  const code = (error as { code?: unknown } | undefined)?.code;
  return code === "TOS_CREDENTIALS_ERROR" || typeof code === "string" && code !== "EEXIST" && /^E[A-Z0-9]+$/.test(code);
}

export const archiveUnavailable = (cause: unknown) => Object.assign(failure("ARCHIVE_STORE_UNAVAILABLE",
  `The Store of archived Runs cannot be reached: ${cause instanceof Error ? cause.message : String(cause)}; nothing says the archived Runs are gone, retry once it is reachable`), { cause });

/** A storage failure that may pass by itself, also when it was already reported as ARCHIVE_STORE_UNAVAILABLE. */
export const isTransientFailure = (error: unknown) => isTransientTosError(error) || isTransientTosError((error as { cause?: unknown } | undefined)?.cause);

/** The same Store, reporting storage failures as ARCHIVE_STORE_UNAVAILABLE. */
export function reportUnavailableStore(store: ValueStore): ValueStore {
  const guard = async <T>(action: () => Promise<T>): Promise<T> => {
    try { return await action(); }
    catch (error) { throw isStorageUnavailable(error) ? archiveUnavailable(error) : error; }
  };
  const guarded: ValueStore = {
    kind: store.kind, id: store.id, model: store.model,
    get: (...args) => guard(() => store.get(...args)), has: (...args) => guard(() => store.has(...args)),
    create: (...args) => guard(() => store.create(...args)), update: (...args) => guard(() => store.update(...args)),
    ...(store.upsert ? { upsert: (...args: Parameters<NonNullable<ValueStore["upsert"]>>) => guard(() => store.upsert!(...args)) } : {}),
    delete: (...args) => guard(() => store.delete(...args)), list: (...args) => guard(() => store.list(...args))
  };
  const query = runStoreQuery(store);
  provideRunStoreQuery(guarded, { recordsOfRun: runId => guard(() => query.recordsOfRun(runId)), byLastChange: () => guard(() => query.byLastChange()) });
  return guarded;
}
