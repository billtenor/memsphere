import { fingerprintConfig } from "./store-sets/fingerprint.js";
import { createHash } from "node:crypto";
import { LEGACY_GENERATION } from "./store-sets/effective.js";
import { z } from "zod";
import { openBusinessStore, serviceError } from "./business-stores.js";
import { createProjectModelHost } from "./models.js";
import { validateFilename } from "../data/extensions/shared/filesystem.js";
import { JSON_SCHEMA_DRAFT_07 } from "../data/extensions/index.js";

export const modelArtifactTargetSchema = z.object({
  storeId: z.string(), modelRef: z.string(), fingerprint: z.string()
}).strict();
export type ModelArtifactTarget = z.infer<typeof modelArtifactTargetSchema>;
export const modelArtifactCandidateTargetSchema = modelArtifactTargetSchema.extend({
  stepExecutionId: z.string().uuid(), dataId: z.string()
}).strict();
export type ModelArtifactCandidateTarget = z.infer<typeof modelArtifactCandidateTargetSchema>;

export const modelArtifactWriteOptionsSchema = z.object({
  data_id: z.string().optional()
}).strict();
export type ModelArtifactWriteOptions = z.infer<typeof modelArtifactWriteOptionsSchema>;

export function parseArtifactWriteOptions(value: unknown): ModelArtifactWriteOptions {
  const result = modelArtifactWriteOptionsSchema.safeParse(value);
  if (!result.success) throw serviceError("INVALID_ARGUMENT", `Invalid write-options: ${result.error.message}`);
  return result.data;
}

export function validateModelArtifactDataId(id: string): void {
  if (typeof id !== "string" || id.trim().length === 0) throw serviceError("INVALID_ARGUMENT", "data_id must be a non-empty, non-whitespace string");
  validateFilename(id);
  validateFilename(`${id}.json`);
}

export const modelArtifactReceiptSchema = modelArtifactTargetSchema.extend({
  stepExecutionId: z.string().uuid(), dataId: z.string(), digest: z.string(),
  committedAt: z.string(), revision: z.string().min(1).optional()
}).strict();
export type ModelArtifactReceipt = z.infer<typeof modelArtifactReceiptSchema>;

// Stable object ordering avoids treating config property ordering as a binding change.
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  return JSON.stringify(value);
}
export async function inspectModelArtifactTarget(root: string, storeId: string, expectedModel?: string, operation: "upsert" | "create" = "upsert") {
  const opened = await openBusinessStore({}, root, storeId);
  if (operation === "upsert" && (opened.store.kind !== "ValueStore" || !opened.store.upsert))
    throw serviceError("UNSUPPORTED_CAPABILITY", "Model Artifacts require a ValueStore with atomic upsert");
  if (operation === "create" && opened.store.kind !== "DataStore")
    throw serviceError("UNSUPPORTED_CAPABILITY", "Artifact create requires a DataStore");
  if (expectedModel && opened.binding.model !== expectedModel)
    throw serviceError("STORE_MODEL_MISMATCH", `Store ${storeId} does not use ${expectedModel}`);
  const host = await createProjectModelHost({}, { root, ...opened.project });
  const model = await host.definition(opened.binding.model);
  const metaDefinition = model.metaModel === JSON_SCHEMA_DRAFT_07 ? (await host.manager.getModel({}, JSON_SCHEMA_DRAFT_07)).definition : (await host.definition(model.metaModel)).definition;
  const config: Record<string, unknown> = { ...fingerprintConfig(opened.binding), directory: opened.directory };
  // Keep the historical input shape byte-for-byte: the generation sits where registrationId was,
  // and is omitted for legacy bindings that never had one. Source and other identity metadata stay out.
  const identity = opened.generation === LEGACY_GENERATION ? {} : { registrationId: opened.generation };
  const fingerprint = createHash("sha256").update(canonical({
    binding: { ...opened.binding, ...identity, config },
    metaModel: model.metaModel, definition: model.definition, metaDefinition
  })).digest("hex");
  return { opened, target: { storeId, modelRef: opened.binding.model, fingerprint } };
}
