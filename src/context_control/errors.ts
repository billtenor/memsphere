export const failure = (code: string, message: string) => Object.assign(new Error(message), { code });

/** A missing Run may belong to a context_control location that is not active now. */
export const runNotFound = (runId: string) => Object.assign(failure("NOT_FOUND", `Run not found: ${runId}. Runs are read from the active context_control StoreSet; if it was switched, check memsphere data store-set list and switch back`), { details: { runId } });
