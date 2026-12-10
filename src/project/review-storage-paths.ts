import { getBusinessBinding } from "./business-stores.js";
import { canonicalPath } from "./model-storage-paths.js";
import { projectPaths } from "./paths.js";
import { CONTEXT_CONTROL_STORE_IDS } from "./store-sets/definitions.js";

/**
 * Local directories a Reviewer's Session launcher writes formal comments and
 * votes to: the runs root, the Project `.runtime` lock directory and the
 * directories of the bound local context_control Stores, taken through the
 * same validated binding entry that opening those Stores uses (remote Stores
 * have no local directory). Physical paths; nothing is created.
 */
export async function resolveReviewStorageDirectories(project: { scopeRoot: string; runsRoot: string }): Promise<string[]> {
  const storeDirectories: string[] = [];
  for (const id of CONTEXT_CONTROL_STORE_IDS) {
    try {
      const { location } = await getBusinessBinding(project.scopeRoot, id);
      if (location.kind === "filesystem") storeDirectories.push(location.directory);
    } catch (error) {
      // A Project whose runs are not kept in context_control Stores has none.
      if ((error as { code?: string }).code !== "STORE_NOT_FOUND") throw error;
    }
  }
  const roots = await Promise.all([project.runsRoot, projectPaths(project.scopeRoot).runtimeRoot, ...storeDirectories].map(canonicalPath));
  return [...new Set(roots)];
}
