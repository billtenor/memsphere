import { pendingAppOperationError, readAppState, reservedAppMemory, type AppProject } from "./state.js";
import { AppError } from "./contracts.js";

/**
 * An App's Memory is removed or moved only by that App's own unfinished operation (`operationId`); Memory
 * reserved by any other unfinished operation is not written at all.
 */
export async function guardAppMemoryTargets(project: AppProject,
  targets: ReadonlyArray<{ path: string; operation: string; destination_path?: string }>, operationId?: string) {
  const state = await readAppState(project);
  const owners = new Map(Object.values(state.installations).flatMap(app => app.memories.map(m => [m.path, app.manifest.id] as const)));
  const reserved = reservedAppMemory(state);
  for (const target of targets) {
    for (const path of [target.path, target.destination_path]) {
      const holder = path === undefined ? undefined : reserved.get(path);
      if (holder && holder.operation.id !== operationId)
        throw pendingAppOperationError(holder.app, holder.operation, `Memory is reserved by an unfinished App operation: ${path}`);
    }
    const owner = owners.get(target.path);
    if (owner && (target.operation === "delete" || target.destination_path && target.destination_path !== target.path)
      && (operationId === undefined || state.operations[owner]?.id !== operationId))
      throw new AppError("APP_ASSET_REQUIRED", `Cannot remove an installed App asset: ${target.path}`, { app: owner });
  }
}
