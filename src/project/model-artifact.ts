import { createHash } from "node:crypto";
import { z } from "zod";
import { openBusinessStore, serviceError } from "./business-stores.js";
import { createProjectModelHost } from "./models.js";
import { validateFilename } from "../data/extensions/shared/filesystem.js";
import { JSON_SCHEMA_DRAFT_07 } from "../data/extensions/index.js";
import type { BusinessStoreBinding } from "./model.js";
import { legacyFingerprintKind } from "../compat/store-naming/encodings.js";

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

export function parseModelArtifactWriteOptions(value: unknown): ModelArtifactWriteOptions {
  const options = parseArtifactWriteOptions(value);
  if (options.data_id !== undefined) validateModelArtifactDataId(options.data_id);
  return options;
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
  if (operation === "upsert" && (opened.store.kind !== "EntityStore" || !opened.store.upsert))
    throw serviceError("UNSUPPORTED_CAPABILITY", "Model Artifacts require a EntityStore with atomic upsert");
  if (operation === "create" && opened.store.kind !== "PayloadStore")
    throw serviceError("UNSUPPORTED_CAPABILITY", "Artifact create requires a PayloadStore");
  if (expectedModel && opened.binding.model !== expectedModel)
    throw serviceError("STORE_MODEL_MISMATCH", `Store ${storeId} does not use ${expectedModel}`);
  const host = await createProjectModelHost({}, { root, ...opened.project });
  const model = await host.definition(opened.binding.model);
  const metaDefinition = model.metaModel === JSON_SCHEMA_DRAFT_07 ? (await host.manager.getModel({}, JSON_SCHEMA_DRAFT_07)).definition : (await host.definition(model.metaModel)).definition;
  const fingerprint = modelArtifactFingerprint({ binding: opened.binding, directory: opened.directory,
    metaModel: model.metaModel, definition: model.definition, metaDefinition });
  return { opened, target: { storeId, modelRef: opened.binding.model, fingerprint } };
}
/**
 * Run 冻结的业务 Store 指纹。binding kind 以基线编码参与哈希（见 compat/store-naming/encodings），
 * 使改名前后对同一绑定得到逐字节相同的指纹，已冻结的 Run 可以继续。
 */
export function modelArtifactFingerprint(input: { binding: BusinessStoreBinding; directory: string | undefined;
  metaModel: string; definition: unknown; metaDefinition: unknown }): string {
  const config: Record<string, unknown> = { ...input.binding.config, directory: input.directory };
  if (input.binding.factory === "memsphere/tos-json") { delete config.dataTimeoutMs; delete config.controlTimeoutMs; }
  return createHash("sha256").update(canonical({
    binding: { ...input.binding, kind: legacyFingerprintKind(input.binding.kind), config },
    metaModel: input.metaModel, definition: input.definition, metaDefinition: input.metaDefinition
  })).digest("hex");
}
export async function freezeModelArtifactTargets(root: string, declarations: Array<{ store: string; model?: string }>) {
  const targets: Record<string, ModelArtifactTarget> = {};
  for (const declaration of declarations) {
    const { target } = await inspectModelArtifactTarget(root, declaration.store, declaration.model);
    targets[declaration.store] = target;
  }
  return targets;
}
/** Check the opened target, then finish using that Store/runtime snapshot. */
export async function processModelArtifact(root: string, target: ModelArtifactTarget, value: unknown,
  commit?: { runId: string; stepExecutionId: string; digest: string; dataId?: string }): Promise<ModelArtifactReceipt | undefined> {
  const current = await inspectModelArtifactTarget(root, target.storeId, target.modelRef);
  if (current.target.fingerprint !== target.fingerprint)
    throw serviceError("MODEL_ARTIFACT_TARGET_CHANGED", `Model Artifact target changed: ${target.storeId}; restore the original binding and model before retrying`);
  current.opened.runtime.reflect(value);
  if (!commit) return undefined;
  const dataId = commit.dataId ?? `${commit.runId}--${commit.stepExecutionId}`;
  validateModelArtifactDataId(dataId);
  const store = current.opened.store;
  if (store.kind !== "EntityStore" || !store.upsert) throw serviceError("UNSUPPORTED_CAPABILITY", "Store has no atomic upsert");
  const result = await store.upsert({}, dataId, value);
  return { ...target, stepExecutionId: commit.stepExecutionId, dataId, digest: commit.digest,
    committedAt: new Date().toISOString(), ...(result.revision === undefined ? {} : { revision: result.revision }) };
}
