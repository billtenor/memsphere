import { dirname, relative, resolve, sep } from "node:path";
import { realpath } from "node:fs/promises";
import { appProjectFromRoot } from "./composition.js";
import { pendingAppOperationError, readAppState, reservedAppMemory } from "./state.js";
import { AppError } from "./contracts.js";

export async function appProcedureFileSource(runsRoot: string, memoryRoot: string, file: string) {
  const project = await appProjectFromRoot(dirname(runsRoot), memoryRoot);
  if (!project) return undefined;
  const path = relative(await realpath(memoryRoot), await realpath(file)).split(sep).join("/");
  const state = await readAppState(project);
  const holder = reservedAppMemory(state).get(path);
  if (holder) throw pendingAppOperationError(holder.app, holder.operation, "Procedure belongs to an App with an unfinished operation");
  for (const app of Object.values(state.installations)) {
    const memory = app.memories.find(m => m.path === path);
    if (!memory) continue;
    if (!app.enabled) throw new AppError("APP_DISABLED", `App is disabled: ${app.manifest.id}`);
    return { reference: memory.reference, id: app.manifest.id, version: app.manifest.version,
      assetKey: memory.key, packageDigest: app.packageDigest };
  }
  return undefined;
}
