import { executeStoreSet, previewStoreSet } from "../../src/project/store-sets/activation.js";
import { placementHook } from "../../src/project/store-sets/bootstrap.js";
import { createActivationDeps } from "../../src/project/store-sets/runtime-deps.js";

/** Preview and confirm a StoreSet change the way a user does. */
export async function changeStoreSet(root: string, request: Parameters<typeof previewStoreSet>[2]) {
  const deps = createActivationDeps();
  await executeStoreSet({}, root, request, (await previewStoreSet({}, root, request, deps, placementHook)).preview.digest, deps, placementHook);
}

/** Turn the local archive Stores on or off. */
export const activateArchive = (root: string, kind: "activate" | "deactivate" = "activate") =>
  changeStoreSet(root, { kind, storeSetId: "context_control_archive-local" });
