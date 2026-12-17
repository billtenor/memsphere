import { getBusinessBindingsFromSnapshot } from "./business-stores.js";
import { canonicalPath } from "./model-storage-paths.js";
import { projectPaths } from "./paths.js";
import { CONTEXT_CONTROL_STORE_IDS } from "./store-sets/definitions.js";

/**
 * Local directories that hold the Project's review storage: the runs root,
 * the Project `.runtime` lock directory and the directories of the bound local
 * context_control Stores. They cover every Run, Step, Artifact, External and
 * Review record of the Project, not only the current assignment's; a
 * sandboxing Provider uses them as its extra writable roots so the Reviewer's
 * Session launcher can record formal comments and votes, while assignment and
 * Attempt checks stay in the launcher's Review commands. Store locations come
 * from one validated binding snapshot, the same checks that opening those
 * Stores applies; remote Stores have no local directory. Physical paths;
 * nothing is created.
 */
export async function resolveReviewStorageDirectories(project: { scopeRoot: string; runsRoot: string }): Promise<string[]> {
  const bindings = await getBusinessBindingsFromSnapshot(project.scopeRoot, CONTEXT_CONTROL_STORE_IDS);
  const storeDirectories = bindings.flatMap(({ location }) => location.kind === "filesystem" ? [location.directory] : []);
  const roots = await Promise.all([project.runsRoot, projectPaths(project.scopeRoot).runtimeRoot, ...storeDirectories].map(canonicalPath));
  return [...new Set(roots)];
}
