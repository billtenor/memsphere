import type { ProjectConfigFile } from "../model.js";
import { isReservedContextControlId, serviceError } from "./definitions.js";
import type { EffectiveBinding } from "./effective.js";
import { locationIdOf, locationsOverlap } from "./locations.js";

/**
 * Business Stores (dataStores entries and non-context_control StoreSet members) may not
 * overlap any location context_control has ever used, so dormant Run data stays protected.
 */
export async function validateHistoryPlacement(root: string, project: ProjectConfigFile, bindings: Map<string, EffectiveBinding>): Promise<void> {
  const history = (project.contextControlLocationHistory ?? []).flatMap(group => Object.values(group.locations));
  if (!history.length) return;
  for (const [id, item] of bindings) {
    if (isReservedContextControlId(id)) continue;
    const location = await locationIdOf(root, item.binding);
    for (const old of history) {
      if (await locationsOverlap(root, location, old))
        throw serviceError("STORE_PATH_CONFLICT", `Store ${id} overlaps a historical context_control location`, { storeId: id, location, historical: old });
    }
  }
}
