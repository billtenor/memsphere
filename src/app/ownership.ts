import type { MemoryCatalog, MemoryDescriptor } from "../memory/catalog.js";
import { relative, sep } from "node:path";
import { z } from "zod";
import { FileMemoryProvider } from "../memory/file-provider.js";
import { pendingAppOperationError, readAppState, type AppProject } from "./state.js";

export const appOwnershipSchema = z.record(z.object({
  id: z.string(), version: z.string(), assetKey: z.string(), enabled: z.boolean(), packageDigest: z.string()
}).strict());
export type AppOwnership = z.infer<typeof appOwnershipSchema>;

/** Ownership of installed App Memory; an App operation's own App is left out, its ChangeSet carries the result. */
export async function captureAppOwnership(project: AppProject, operation?: { appId: string; operationId: string }): Promise<AppOwnership | undefined> {
  const state = await readAppState(project);
  const pending = Object.entries(state.operations).find(([, item]) => item.id !== operation?.operationId);
  if (pending) throw pendingAppOperationError(pending[0], pending[1], "Finish the unfinished App operation before capturing a Memory checkpoint");
  const owners = Object.fromEntries(Object.values(state.installations).filter(app => app.manifest.id !== operation?.appId).flatMap(app => app.memories.map(memory => [memory.path,
    { id: app.manifest.id, version: app.manifest.version, assetKey: memory.key, enabled: app.enabled, packageDigest: app.packageDigest }])));
  return Object.keys(owners).length ? owners : undefined;
}

/** Immutable ownership metadata accompanies a validated ChangeSet, never live App state. */
export class AppSnapshotMemoryProvider extends FileMemoryProvider {
  constructor(readonly root: string, readonly ownership: AppOwnership = {}) { super(root); }
  override async list(query = {}) {
    const descriptors = await super.list(query);
    for (const descriptor of descriptors) {
      const owner = this.ownership[relative(this.root, descriptor.id).split(sep).join("/")];
      if (owner) descriptor.app = owner;
    }
    return descriptors;
  }
}

/** Follow every page: renamed App entries may sort past the first page. */
export async function listAppMemoryEntries(catalog: MemoryCatalog): Promise<MemoryDescriptor[]> {
  const entries: MemoryDescriptor[] = [];
  let cursor: string | undefined;
  do {
    const page = await catalog.list({ cursor });
    entries.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return entries;
}
