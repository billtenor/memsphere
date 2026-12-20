import type { AppInstallation, AppOperationTarget } from "./state.js";

type MemoryAsset = AppInstallation["memories"][number];

/**
 * Memory writes that turn one released version into another, matched by asset key. Project content is not
 * consulted: an App's Memory follows its releases. A key whose path changed (its kind changed) moves.
 */
export function diffAppMemories(previous: readonly MemoryAsset[], next: readonly MemoryAsset[]): AppOperationTarget[] {
  const targets: AppOperationTarget[] = [];
  for (const memory of next) {
    const old = previous.find(item => item.key === memory.key);
    if (old && old.path !== memory.path) targets.push({ operation: "delete", key: old.key, path: old.path, reference: old.reference });
    if (!old || old.path !== memory.path || old.digest !== memory.digest) targets.push({ operation: "write", ...memory });
  }
  for (const old of previous) if (!next.some(memory => memory.key === old.key))
    targets.push({ operation: "delete", key: old.key, path: old.path, reference: old.reference });
  return targets;
}

/**
 * A target is complete when every observed location (the Project files, and for Managed the published revision)
 * holds its content, or no longer holds the file for a delete. `undefined` observes an absent file.
 */
export function appTargetComplete(target: AppOperationTarget, observed: ReadonlyArray<string | undefined>): boolean {
  return observed.every(digest => target.operation === "delete" ? digest === undefined : digest === target.digest);
}

/** Receipt view of an operation's targets against the installation it replaces. */
export function appMemoryChanges(targets: readonly AppOperationTarget[], previous: readonly MemoryAsset[]) {
  const before = new Set(previous.map(memory => memory.path));
  return {
    created: targets.filter(target => target.operation === "write" && !before.has(target.path)).map(target => target.reference),
    updated: targets.filter(target => target.operation === "write" && before.has(target.path)).map(target => target.reference),
    removed: targets.filter(target => target.operation === "delete").map(target => target.reference)
  };
}
