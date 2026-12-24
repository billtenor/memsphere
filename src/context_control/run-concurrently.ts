/** Per call: one Run may hold over a hundred records and remote storage answers each in its own round trip. Reading a Run's four kinds of records together makes four calls. */
const LIMIT = 16;

/**
 * Run `action` for every item, up to 16 at a time, and return the results in item order. After a failure no further
 * item starts, but the started ones settle first: nothing is still writing when this rejects with the earliest failure.
 */
export async function runConcurrently<T, R>(items: readonly T[], action: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  const failures: Array<{ index: number; error: unknown }> = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(LIMIT, items.length) }, async () => {
    while (!failures.length && next < items.length) {
      const index = next++;
      try { results[index] = await action(items[index]); }
      catch (error) { failures.push({ index, error }); }
    }
  }));
  if (failures.length) throw failures.sort((a, b) => a.index - b.index)[0].error;
  return results;
}
