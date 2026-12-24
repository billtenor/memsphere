import type { Context } from "../../api/context.js";
import { TosRequestError } from "../tos-datastore/response.js";

const STALL_MS = 20_000, MAX_FAILURES = 3, PAUSE_MS = 500;
const DEFAULT_TOTAL_MS = 120_000;

function transient(error: unknown): boolean {
  return error instanceof TosRequestError &&
    (error.code === "TOS_TRANSPORT_ERROR" || error.code === "TOS_DEADLINE" || error.status === 429 || (error.status ?? 0) >= 500);
}

/**
 * Send a read again when its connection stalls or fails: a Run has hundreds of records, and one lost answer would
 * fail them all. Only for requests that change nothing. `progress` restarts the stall limit while a body arrives.
 * The whole read, repeats included, ends within `totalMs`, the timeout configured for one request.
 */
export async function retryRead<T>(context: Context, totalMs: number | undefined, read: (context: Context, progress: () => void) => Promise<T>): Promise<T> {
  const total = new AbortController();
  const expire = () => total.abort(new TosRequestError("TOS_DEADLINE"));
  const totalTimer = setTimeout(expire, totalMs ?? DEFAULT_TOTAL_MS);
  const outer = context.signal ? AbortSignal.any([context.signal, total.signal]) : total.signal;
  try {
    for (let failures = 0; ;) {
      const stall = new AbortController();
      const watch = () => setTimeout(() => stall.abort(new TosRequestError("TOS_DEADLINE")), STALL_MS);
      let timer = watch();
      try {
        return await read({ ...context, signal: AbortSignal.any([outer, stall.signal]) }, () => { clearTimeout(timer); timer = watch(); });
      } catch (error) {
        // A stall is limited by the total time; a failure that comes at once is limited by count.
        if (outer.aborted || !transient(error) || (!stall.signal.aborted && ++failures >= MAX_FAILURES)) throw error;
      } finally { clearTimeout(timer); }
      if (failures) await pause(PAUSE_MS * failures, outer);
    }
  } finally { clearTimeout(totalTimer); }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(signal.reason instanceof TosRequestError ? signal.reason : new TosRequestError("ABORTED")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    if (signal.aborted) stop(); else signal.addEventListener("abort", stop, { once: true });
  });
}
