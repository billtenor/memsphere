import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readBundledSystemModels } from "../reserved/models.js";

export const ENTITIES = ["run", "step", "artifact", "external", "review"] as const;
export type Entity = typeof ENTITIES[number];
export const modelId = (entity: Entity) => `memsphere/context_control/${entity}.json`;
export const storeId = (entity: Entity) => `context_control/${entity === "external" ? "externals" : entity === "review" ? "reviews" : `${entity}s`}`;

export function definitionHash(value: unknown): string {
  const normalize = (v: unknown): unknown => Array.isArray(v) ? v.map(normalize)
    : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map(k => [k, normalize((v as Record<string, unknown>)[k])])) : v;
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}

/** The five models are read-only system models from the package catalog; never fall back to a Project. */
export function readContextControlModels() {
  const system = readBundledSystemModels();
  return ENTITIES.map(entity => {
    const model = system.find(item => item.registration.modelRef === modelId(entity));
    if (!model) throw new Error(`Missing bundled context control model: ${entity}`);
    return { entity, id: modelId(entity), name: model.registration.name ?? entity, source: model.source, definition: model.definition };
  });
}

/** The models a caller reads through: anything that answers whether a model exists and returns its definition. */
export type ContextModelCatalog = { has(id: string): Promise<boolean>; definition(id: string): Promise<{ definition: unknown }> };

/**
 * The single judgment that the installed context_control models are the bundled ones. Returns the first
 * missing or different model of the given entities, or undefined when all are current. Each caller keeps
 * its own error, because it knows the recovery that applies there.
 */
export async function findStaleContextModel(catalog: ContextModelCatalog, entities: readonly Entity[] = ENTITIES): Promise<string | undefined> {
  for (const asset of readContextControlModels().filter(item => entities.includes(item.entity))) {
    if (!await catalog.has(asset.id) || !isDeepStrictEqual((await catalog.definition(asset.id)).definition, asset.definition)) return asset.id;
  }
  return undefined;
}
