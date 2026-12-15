import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "../data/api/context.js";
import type { ValueStore } from "../data/api/value-store.js";
import { Config } from "../data/api/config.js";
import { filesystemJsonValueStoreExtension, jsonSchemaExtension, jsonSchemaMetaModelExtension, jsonSerializerExtension, JSON_SCHEMA_DRAFT_07 } from "../data/extensions/index.js";
import { bytesContent, readAll } from "../data/extensions/shared/payload.js";
import { DefaultDataManager } from "../data/management/data-manager.js";
import { DefaultDataExtensionRegistry } from "../data/management/extension-registry.js";
import { atomicWriteJson } from "../persistence.js";
import { commitModelOperation, optionalFileBytes, recoverModelOperation, withModelMaintenance, type ModelFileChange } from "./model-operation.js";
import type { ModelRuntime } from "../data/api/model-runtime.js";
import { checkModelDefinition } from "./model-validation.js";
import { discoverModelIds, assertModelPath } from "./model-storage-paths.js";
import { RAW_MODEL } from "../data/extensions/raw/index.js";
import { FilesystemJsonValueStoreFactory, assertRecord } from "../data/extensions/filesystem-json-valuestore/index.js";
import { validateModelStoragePaths, within } from "./model-storage-paths.js";
import {
  MODEL_REGISTRATION_MODEL, MODEL_ID_UPGRADES, IMPORTED_MODEL_DEFINITIONS_STORE,
  DEFAULT_MODEL_REGISTRATION_CONFIG, SYSTEM_JSON_SCHEMA_MODELS_STORE,
  modelDefinitionHash, validateModelRegistration, type ModelOrigin, type ModelRegistration, type ModelRegistrationConfig, type ProjectModelInput
} from "./model-registration-contract.js";
import { isContextControlStore } from "./context-control-access.js";
import { readBundledSystemModels } from "../reserved/models.js";
import { modelDefinitionStore } from "./system-model-store.js";
import { validateJsonSchemaDefinition } from "../data/extensions/json-schema-metamodel/index.js";
export * from "./model-registration-contract.js";
export const modelRegistrationSchema = readBundledSystemModels().find(model => model.registration.modelRef === MODEL_REGISTRATION_MODEL)!.definition;
export function modelRegistrationBinding(definition = modelRegistrationSchema, source = JSON.stringify(definition)) {
  return { model: { data: { id: MODEL_REGISTRATION_MODEL, model: JSON_SCHEMA_DRAFT_07,
    payload: { contentType: "application/json", content: bytesContent(Buffer.from(source)) } }, definition } };
}
async function registrationBootstrap(context: Context, directory: string) {
  const systemRoot = join(directory, "system");
  if (!await pathExists(systemRoot)) return modelRegistrationBinding();
  const filename = join(systemRoot, "definitions/json-schema/draft-07", MODEL_REGISTRATION_MODEL);
  let source: string;
  try {
    const store = modelDefinitionStore(SYSTEM_JSON_SCHEMA_MODELS_STORE, JSON_SCHEMA_DRAFT_07, join(systemRoot, "definitions/json-schema/draft-07"), true);
    const stored = await store.get(context, MODEL_REGISTRATION_MODEL);
    if (!stored || stored.deleted) throw new Error("Missing definition");
    source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readAll(context, stored.data.payload.content));
  }
  catch (error) { throw new TypeError(`Installed system registration definition is missing: ${filename}`, { cause: error }); }
  let definition: unknown;
  try { definition = JSON.parse(source.replace(/^\uFEFF/, "")); }
  catch (error) { throw new TypeError(`Installed system registration definition is damaged: ${filename}`, { cause: error }); }
  validateJsonSchemaDefinition(definition);
  // Additive compatibility for installations whose persisted bootstrap schema
  // predates definition hashes. The persisted definition is not rewritten here.
  const schema = definition as { properties?: Record<string, unknown> };
  if (schema.properties && !schema.properties.definition_sha256) {
    definition = { ...schema, properties: { ...schema.properties, definition_sha256: (modelRegistrationSchema as { properties: Record<string, unknown> }).properties.definition_sha256 } };
  }
  return modelRegistrationBinding(definition, source);
}
const registry = new DefaultDataExtensionRegistry([filesystemJsonValueStoreExtension, jsonSchemaExtension, jsonSchemaMetaModelExtension, jsonSerializerExtension]);
export async function createModelRegistrationStore(context: Context, id: string, directory: string, binding = modelRegistrationBinding(), readOnly = false): Promise<ValueStore> {
  const manager = new DefaultDataManager({ extensions: registry, models: [binding], stores: [{ id, model: MODEL_REGISTRATION_MODEL, kind: "ValueStore", factory: "memsphere/filesystem-json", config: new Config({ directory }) }] });
  const store = readOnly
    ? await new FilesystemJsonValueStoreFactory().openExisting(context, id, await manager.getRuntime(context, MODEL_REGISTRATION_MODEL), new Config({ directory }))
    : await manager.getStore(context, id) as ValueStore;
  return {
    id: store.id, kind: store.kind, model: store.model,
    list: store.list.bind(store), has: store.has.bind(store), delete: store.delete.bind(store),
    async get(ctx, recordId) { const record = await store.get(ctx, recordId); if (record)
      validateModelRegistration(record.value); return record; },
    async create(ctx, recordId, value) { validateModelRegistration(value); return store.create(ctx, recordId, value); },
    async update(ctx, recordId, value, options) { validateModelRegistration(value); return store.update(ctx, recordId, value, options); }
  };
}
export type RegistrationRecord = {
  id: string;
  registration: ModelRegistration;
  origin: ModelOrigin;
};
export type RegistrationDiagnostic = {
  id: string;
  message: string;
  origin: ModelOrigin;
  modelRef?: string;
};
export async function pathExists(path: string) {
  try {
    await access(path);
    return true;
  }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}
export async function readModelRegistrations(context: Context, input: ProjectModelInput) {
  const paths = await validateModelStoragePaths(input);
  const records: RegistrationRecord[] = [];
  const diagnostics: RegistrationDiagnostic[] = [];
  const initialized = await pathExists(join(paths.registrationDirectory, "initialized.json"));
  const publishedPath = join(paths.registrationDirectory, "published-imports.json");
  const publishedIds = new Set<string>();
  if (await pathExists(publishedPath)) {
    const published: unknown = JSON.parse(await readFile(publishedPath, "utf8"));
    if (!published || typeof published !== "object" || !("recordIds" in published) || !Array.isArray(published.recordIds) || published.recordIds.some(id => typeof id !== "string"))
      throw new TypeError("Invalid model import publication state");
    for (const id of published.recordIds)
      publishedIds.add(id);
  }
  const bootstrap = await registrationBootstrap(context, paths.registrationDirectory);
  if (await pathExists(join(paths.registrationDirectory, "system")) && !await pathExists(join(paths.registrationDirectory, "system/registrations")))
    throw new TypeError("Installed system model registrations are missing");
  for (const area of ["project", "imported", "system"] as const) {
    const directory = join(paths.registrationDirectory, area === "system" ? "system/registrations" : area);
    if (!await pathExists(directory))
      continue;
    const store = await createModelRegistrationStore(context, `${(input.modelRegistration ?? DEFAULT_MODEL_REGISTRATION_CONFIG).storeId}/${area}`, directory, bootstrap, true);
    let cursor: string | undefined;
    do {
      const page = await store.list(context, { limit: 1000, ...(cursor ? { cursor } : {}) });
      cursor = page.nextCursor;
      for (const item of page.items) {
        if (area === "imported" && !publishedIds.has(item.id))
          continue;
        try {
          const record = await store.get(context, item.id);
          if (!record)
            continue;
          validateModelRegistration(record.value);
          records.push({ id: item.id, registration: record.value, origin: area === "system" ? "system" : area === "project" ? "project" : "market" });
        }
        catch (error) {
          context.signal?.throwIfAborted();
          if (!(error instanceof TypeError) && !(error instanceof SyntaxError))
            throw error;
          diagnostics.push({ id: item.id, origin: area === "system" ? "system" : area === "project" ? "project" : "market", message: error.message });
        }
      }
    } while (cursor !== undefined);
  }
  if (await pathExists(join(paths.registrationDirectory, "system"))) {
    const expected = new Set(readBundledSystemModels().map(model => model.registration.modelRef));
    const registered = new Set(records.filter(record => record.origin === "system").map(record => record.registration.modelRef));
    // A model that a newer CLI bundles may still be a Project model until project upgrade takes it over.
    const awaitingUpgrade = new Set(records.filter(record => record.origin === "project").map(record => record.registration.modelRef));
    for (const modelRef of expected) if (!registered.has(modelRef) && !awaitingUpgrade.has(modelRef))
      diagnostics.push({ id: `system/${modelRef}`, modelRef, origin: "system", message: `Installed system model registration is missing: ${modelRef}; run memsphere project upgrade` });
    for (const modelRef of registered) if (!expected.has(modelRef)) diagnostics.push({ id: `system/${modelRef}`, modelRef, origin: "system", message: `Unexpected system model registration: ${modelRef}` });
  }
  const duplicates = new Set<string>();
  const seen = new Map<string, RegistrationRecord>();
  const packages = new Map<string, string>();
  for (const r of records) {
    if (seen.has(r.registration.modelRef))
      duplicates.add(r.registration.modelRef);
    else
      seen.set(r.registration.modelRef, r);
    const v = r.registration;
    if (v.package && v.package_name) {
      if (packages.has(v.package) && packages.get(v.package) !== v.package_name)
        diagnostics.push({ id: r.id, origin: r.origin, message: `Inconsistent package_name for ${v.package}` });
      else
        packages.set(v.package, v.package_name);
    }
  }
  for (const ref of duplicates) {
    for (const r of records.filter(r => r.registration.modelRef === ref))
      diagnostics.push({ id: r.id, origin: r.origin, message: `Duplicate modelRef: ${ref}`, modelRef: ref });
  }
  return { records: records.filter(r => !duplicates.has(r.registration.modelRef)), diagnostics, initialized, paths };
}
export function withModelRegistrationMaintenance<T>(root: string, action: () => Promise<T>): Promise<T> { return withModelMaintenance(root, action); }
export async function prepareModelRegistrationMigration(context: Context, input: ProjectModelInput, target: ModelRegistrationConfig, options: {
  migrate?: boolean;
} = {}) {
  const old = await readModelRegistrations(context, input);
  const next = await validateModelStoragePaths({ ...input, modelRegistration: target });
  const changed = old.paths.registrationDirectory !== next.registrationDirectory || (input.modelRegistration ?? DEFAULT_MODEL_REGISTRATION_CONFIG).storeId !== target.storeId;
  const hasData = old.initialized || old.records.length > 0 || old.diagnostics.length > 0 || await pathExists(join(old.paths.registrationDirectory, "imported-definitions"));
  if (!changed || !hasData)
    return { migrated: false, oldDirectory: old.paths.registrationDirectory, targetDirectory: next.registrationDirectory, excludedDirectories: target.excludedDirectories ?? [] };
  if (!options.migrate)
    throw Object.assign(new Error("Changing model registration storage requires explicit migration"), { code: "MODEL_REGISTRATION_MIGRATION_REQUIRED" });
  if (old.diagnostics.length)
    throw new TypeError(`Cannot migrate damaged registrations: ${old.diagnostics.map(d => d.id).join(", ")}`);
  if (old.paths.registrationDirectory === next.registrationDirectory)
    return { migrated: true, oldDirectory: old.paths.registrationDirectory, targetDirectory: next.registrationDirectory, excludedDirectories: target.excludedDirectories ?? [] };
  if (within(next.registrationDirectory, old.paths.registrationDirectory) || within(old.paths.registrationDirectory, next.registrationDirectory))
    throw new TypeError("Source and target registration directories overlap");
  const { createProjectModelHost } = await import("./models.js");
  const sourceHost = await createProjectModelHost(context, input);
  for (const record of old.records)
    await sourceHost.definition(record.registration.modelRef);
  const targetRead = await readModelRegistrations(context, { ...input, modelRegistration: target });
  if (targetRead.diagnostics.length)
    throw new TypeError("Target registration records are damaged");
  for (const record of targetRead.records) {
    const source = old.records.find(r => r.registration.modelRef === record.registration.modelRef);
    if (!source || source.origin !== record.origin || !isDeepStrictEqual(source.registration, record.registration))
      throw new TypeError(`Target registration conflict: ${record.registration.modelRef}`);
  }
  // Stage a verified byte-for-byte tree. Target publication never alters the original root.
  const stage = join(dirname(next.registrationDirectory), `.memsphere-migration-${randomUUID()}`);
  try {
    await copyVerifiedTree(context, old.paths.registrationDirectory, stage);
    if (await pathExists(next.registrationDirectory)) {
      const oldFiles = await treeBytes(old.paths.registrationDirectory);
      const targetFiles = await treeBytes(next.registrationDirectory);
      for (const [key, bytes] of targetFiles) {
        if (!oldFiles.get(key)?.equals(bytes))
          throw new TypeError(`Target storage conflict: ${key}`);
      }
      // A nonempty identical root is already a valid target; a subset cannot be published by overwriting it.
      if (targetFiles.size && targetFiles.size !== oldFiles.size)
        throw new TypeError("Target storage is incomplete; choose an empty target directory");
      if (!targetFiles.size)
        await rm(next.registrationDirectory, { recursive: true });
      else {
        await rm(stage, { recursive: true });
        return { migrated: true, oldDirectory: old.paths.registrationDirectory, targetDirectory: next.registrationDirectory, excludedDirectories: [...new Set([...(target.excludedDirectories ?? []), old.paths.registrationDirectory])] };
      }
    }
    await mkdir(dirname(next.registrationDirectory), { recursive: true });
    await rename(stage, next.registrationDirectory);
    const verified = await readModelRegistrations(context, { ...input, modelRegistration: target });
    if (verified.diagnostics.length || verified.records.length !== old.records.length)
      throw new Error("Migration registration verification failed");
    return { migrated: true, oldDirectory: old.paths.registrationDirectory, targetDirectory: next.registrationDirectory, excludedDirectories: [...new Set([...(target.excludedDirectories ?? []), old.paths.registrationDirectory])] };
  }
  catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
async function treeBytes(root: string): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  if (!await pathExists(root))
    return result;
  const visit = async (dir: string, prefix: string) => {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const key = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.isSymbolicLink())
        throw new TypeError(`Symlink in registration storage: ${key}`);
      if (e.isDirectory())
        await visit(join(dir, e.name), key);
      else if (e.isFile())
        result.set(key, await readFile(join(dir, e.name)));
    }
  };
  await visit(root, "");
  return result;
}
async function copyVerifiedTree(context: Context, source: string, target: string) {
  const files = await treeBytes(source);
  await mkdir(target, { recursive: true });
  for (const [key, bytes] of files) {
    context.signal?.throwIfAborted();
    const path = join(target, key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { flag: "wx" });
    if (!(await readFile(path)).equals(bytes))
      throw new Error(`Migration byte verification failed: ${key}`);
  }
}
const confirmedSeedDefinitions: Record<string, {
  hash: string;
  registration: ModelRegistration;
}> = {
  "examples/01-basic-types.json": {
    "hash": "188bcf42155b53f8a1b9c43cbe1b0fd9ac89f5cba687a69801a4bb185fc558af",
    "registration": {
      "modelRef": "examples/01-basic-types.json",
      "name": "用例 01 · 基本类型与枚举",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "覆盖 JSON Schema 的全部基本类型、整数子类型、字符串/数字枚举、必填/可选、空容器。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  },
  "examples/02-nested-order.json": {
    "hash": "58327b7c1dd1894688aea66c998d678bb8560f9b98fe8c1bc7e97295f22aafe2",
    "registration": {
      "modelRef": "examples/02-nested-order.json",
      "name": "用例 02 · 订单与深层嵌套",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "对象套对象、对象套数组、数组套对象；订单、明细、规格、价格与收货信息的多级结构。",
      "package": "memsphere.examples.orders",
      "store_id": "models/json-schema/draft-07",
      "package_name": "订单示例",
      "storage": "store"
    }
  },
  "examples/03-array-root.json": {
    "hash": "0fd8afff02b5ed3a03bcb9097e2efae013b31c11c230ad993ec83658bf1caa18",
    "registration": {
      "modelRef": "examples/03-array-root.json",
      "name": "用例 03 · 根数组与多维数组",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "根值不是对象而是数组；包含数组套数组、数组套对象、嵌套枚举数组。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  },
  "examples/04-dictionaries-and-encodings.json": {
    "hash": "7df33c1d6953e9bc668fc633f39b08b933c6e7954882a58a7c99794b855372db",
    "registration": {
      "modelRef": "examples/04-dictionaries-and-encodings.json",
      "name": "用例 04 · 字典与特殊类型映射",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "动态键字典以及 bigint/bytes 的 JSON 表示示例；它们不是原生 Map、bigint、Uint8Array 的反射声明。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  },
  "examples/05-unions-and-conditions.json": {
    "hash": "88e8e07d1343b78bbc87dbab2a4756bdd67967fd1e504d718c6ea8226a0313be",
    "registration": {
      "modelRef": "examples/05-unions-and-conditions.json",
      "name": "用例 05 · 联合与条件展示边界",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "合法 Draft-07 的联合、组合、条件、布尔子模式；用于检查展示边界，不承诺现有业务 Runtime 支持这些特性。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  },
  "examples/06-references-and-recursion.json": {
    "hash": "12658014955e3a1613e4ff98d28ac69ddf497826f8336c24487628f2436f23e2",
    "registration": {
      "modelRef": "examples/06-references-and-recursion.json",
      "name": "用例 06 · 引用与递归",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "本地 definitions 复用、递归树与精确文件 ModelRef；当前树表显示引用提示，引用目标查看原文，不无限展开。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  },
  "examples/07-scalar-enum-root.json": {
    "hash": "33740aa3503cc8a4469f5affb8f831d2d818c4ca455006705b7b9a1594e78241",
    "registration": {
      "modelRef": "examples/07-scalar-enum-root.json",
      "name": "用例 07 · 标量枚举根",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "整个模型就是一个字符串枚举，没有对象字段。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  },
  "examples/08-numeric-enum-root.json": {
    "hash": "408c31fd323664cbceaaa80be03f0c21b76fa213ce4e439989059225c0f58553",
    "registration": {
      "modelRef": "examples/08-numeric-enum-root.json",
      "name": "用例 08 · 数字枚举根",
      "tags": [
        "example",
        "json-schema"
      ],
      "description": "整数作为根值；数值枚举成员，不把数字转换为字符串。",
      "store_id": "models/json-schema/draft-07",
      "storage": "store"
    }
  }
};
export type ModelInitializationOptions = {
  config?: { path: string; value: Record<string, unknown> };
  afterSystemInstall?: () => Promise<void>;
  afterRegistrations?: () => Promise<void>;
  /** Interruption point after each published file, for recovery tests. */
  afterFile?: (index: number) => Promise<void>;
};
export type ModelInitializationResult = {
  created: number; retained: number; diagnostics: RegistrationDiagnostic[]; config: ModelRegistrationConfig;
  system: { status: "installed" | "unchanged"; created: number; retained: number };
};
export type ModelUpgradeResult = Omit<ModelInitializationResult, "system"> & {
  changed: boolean; updated: number;
  system: { status: "installed" | "upgraded" | "unchanged"; created: number; updated: number; retained: number };
  contextControl: { status: "upgraded" | "unchanged"; records: number; recordConversion?: "not_applicable" };
};
/** Maintenance admission is owned by the recovery journal. */
export async function initializeProjectModelRegistrations(context: Context, input: ProjectModelInput, options: ModelInitializationOptions = {}) {
  return withModelMaintenance(input.root, async () => await planProjectModelRegistrations(context, input, options, false) as ModelInitializationResult, context.signal);
}
/** Maintenance admission is owned by the recovery journal. Never changes business values. */
export async function upgradeProjectModelRegistrations(context: Context, input: ProjectModelInput, options: ModelInitializationOptions = {}) {
  return withModelMaintenance(input.root, async () => await planProjectModelRegistrations(context, input, options, true) as ModelUpgradeResult, context.signal);
}
async function planProjectModelRegistrations(context: Context, input: ProjectModelInput, options: ModelInitializationOptions, upgrading: boolean) {
  await recoverModelOperation(input.root);
  const paths = await validateModelStoragePaths(input);
  const root = paths.registrationDirectory;
  const systemRoot = join(root, "system");
  const changes: ModelFileChange[] = [];
  const records: Array<{ id: string; registration: ModelRegistration; origin: ModelOrigin; path: string }> = [];
  const upgrade = (ref: string) => MODEL_ID_UPGRADES[ref] ?? (ref.endsWith(".json") ? ref : `${ref}.json`);
  const jsonBytes = (value: unknown) => Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  const put = async (path: string, after: Buffer | undefined) => {
    const before = await optionalFileBytes(path);
    if (after === undefined ? before !== undefined : !before?.equals(after)) {
      const prior = changes.findIndex(change => change.path === path);
      if (prior >= 0) changes[prior] = { path, before, after };
      else changes.push({ path, before, after });
    }
  };
  const publicationPath = join(root, "published-imports.json");
  const publicationBytes = await optionalFileBytes(publicationPath);
  const published = publicationBytes ? JSON.parse(publicationBytes.toString("utf8")) as { recordIds: string[] } : { recordIds: [] };
  if (!Array.isArray(published.recordIds) || published.recordIds.some(id => typeof id !== "string")) throw new TypeError("Invalid model publication state");
  const seen = new Set<string>();
  for (const [area, origin] of [["project", "project"], ["imported", "market"], ["system/registrations", "system"]] as const) {
    const directory = join(root, area);
    for (const [filename, bytes] of await treeBytes(directory)) {
      if (filename.startsWith(".memsphere-")) continue;
      if (!filename.endsWith(".json") || filename.includes("/")) throw new TypeError(`Unknown registration file: ${filename}`);
      const path = join(directory, filename);
      let envelope: { id: string; revision: number; value: ModelRegistration; createdAt: number; updatedAt: number };
      try { envelope = JSON.parse(bytes.toString("utf8")); }
      catch (cause) { throw Object.assign(new TypeError(`Damaged model registration: ${path}`, { cause }), { code: "MODEL_REGISTRATION_INVALID", details: { file: path } }); }
      assertRecord(envelope, filename.slice(0, -5));
      if (!envelope.value || typeof envelope.value.modelRef !== "string")
        throw new TypeError(`Damaged registration: ${path}`);
      if (origin === "market" && !published.recordIds.includes(envelope.id)) throw new TypeError(`Unpublished registration requires cleanup: ${path}`);
      const registration = { ...envelope.value, modelRef: upgrade(envelope.value.modelRef) };
      validateModelRegistration(registration);
      if (seen.has(registration.modelRef)) throw new TypeError(`Model identity conflict: ${registration.modelRef}`);
      seen.add(registration.modelRef);
      if (!isDeepStrictEqual(registration, envelope.value)) {
        if (envelope.revision === Number.MAX_SAFE_INTEGER) throw new TypeError(`Revision overflow: ${path}`);
        await put(path, jsonBytes({ ...envelope, revision: envelope.revision + 1, updatedAt: Date.now(), value: registration }));
      }
      records.push({ id: envelope.id, registration, origin, path });
    }
  }
  // The context_control models moved from Project models to system models. Their takeover and any
  // known record conversion are committed in this same operation, before the system install below.
  let contextControl: Awaited<ReturnType<typeof import("./context-control-upgrade.js").planContextControlModelUpgrade>> | undefined;
  if (upgrading) {
    const { planContextControlModelUpgrade } = await import("./context-control-upgrade.js");
    contextControl = await planContextControlModelUpgrade(input.root, records, paths);
    for (const change of contextControl.changes) await put(change.path, change.after);
    for (const path of contextControl.releasedRegistrations) records.splice(records.findIndex(record => record.path === path), 1);
  }
  const released = new Set(contextControl?.changes.filter(change => change.after === undefined).map(change => change.path));
  const bundled = readBundledSystemModels();
  const installed = await pathExists(systemRoot);
  let systemCreated = 0;
  const systemUpdated = new Set<string>();
  const candidateRuntimes = new Map<string, ModelRuntime>();
  const allowedDefinitions = new Set<string>();
  if (upgrading) {
    const { appDataComposition, appProjectFromRoot } = await import("../app/composition.js");
    const apps = await appDataComposition(await appProjectFromRoot(input.root, input.memoryRoot), input.enableApp);
    for (const model of bundled) if (apps.models.has(model.registration.modelRef))
      throw new TypeError(`System model identity conflict: ${model.registration.modelRef}`);
  }
  for (const model of bundled) {
    const checked = await checkModelDefinition(context, { modelRef: model.registration.modelRef, ...model });
    candidateRuntimes.set(model.registration.modelRef, checked.runtime!);
    const raw = model.metaModel === RAW_MODEL;
    const definitionPath = join(systemRoot, "definitions", raw ? "raw" : "json-schema/draft-07", model.registration.modelRef);
    allowedDefinitions.add(definitionPath);
    const saved = await optionalFileBytes(definitionPath);
    const existing = records.find(record => record.registration.modelRef === model.registration.modelRef);
    if (existing && existing.origin !== "system") throw new TypeError(`System model identity conflict: ${model.registration.modelRef}${upgrading ? "" : "; run memsphere project upgrade"}`);
    if (upgrading) {
      if (existing && (existing.registration.storage !== "store" || existing.registration.store_id !== model.registration.store_id))
        throw new TypeError(`Installed system model binding conflicts: ${model.registration.modelRef}`);
      if (saved) {
        // A damaged old resource is not a license to overwrite it. Definition-only validation
        // permits a legitimate former Runtime feature to be removed by the current bundle.
        const source = saved.toString("utf8");
        const definition = JSON.parse(source.replace(/^\uFEFF/, ""));
        await checkModelDefinition(context, { modelRef: model.registration.modelRef, metaModel: model.metaModel, source, definition }, "definition");
      }
      if (!saved?.equals(Buffer.from(model.source))) {
        await put(definitionPath, Buffer.from(model.source));
        if (saved && existing) systemUpdated.add(model.registration.modelRef);
      }
      if (existing) {
        const envelope = JSON.parse((await readFile(existing.path)).toString("utf8")) as { revision: number; value: ModelRegistration };
        if (!isDeepStrictEqual(envelope.value, model.registration)) {
          if (envelope.revision === Number.MAX_SAFE_INTEGER) throw new TypeError(`Revision overflow: ${existing.path}`);
          await put(existing.path, jsonBytes({ ...envelope, revision: envelope.revision + 1, updatedAt: Date.now(), value: model.registration }));
          existing.registration = structuredClone(model.registration);
          if (saved) systemUpdated.add(model.registration.modelRef);
        }
      } else {
        const id = randomUUID();
        const path = join(systemRoot, "registrations", `${id}.json`);
        await put(path, jsonBytes({ id, revision: 1, createdAt: Date.now(), updatedAt: Date.now(), value: model.registration }));
        records.push({ id, path, registration: structuredClone(model.registration), origin: "system" });
      }
      if (!existing || !saved) systemCreated++;
    } else if (installed) {
      if (!existing || !saved) throw new TypeError(`Installed system model is missing: ${model.registration.modelRef}; run memsphere project upgrade`);
      const definition = JSON.parse(saved.toString("utf8").replace(/^\uFEFF/, ""));
      const upgradeIdentityFields = (value: unknown): void => {
        if (!value || typeof value !== "object") return;
        if (Array.isArray(value)) { value.forEach(upgradeIdentityFields); return; }
        const item = value as Record<string, unknown>;
        for (const key of ["$id", "modelRef", "model"]) if (typeof item[key] === "string" && MODEL_ID_UPGRADES[item[key]]) item[key] = MODEL_ID_UPGRADES[item[key]];
        Object.values(item).forEach(upgradeIdentityFields);
      };
      upgradeIdentityFields(definition);
      if (!isDeepStrictEqual(definition, model.definition) || existing.registration.store_id !== model.registration.store_id || existing.registration.package !== model.registration.package)
        throw new TypeError(`Installed system model conflicts: ${model.registration.modelRef}`);
      if (!isDeepStrictEqual(JSON.parse(saved.toString("utf8").replace(/^\uFEFF/, "")), definition)) await put(definitionPath, Buffer.from(model.source));
    } else {
      if (existing || saved) throw new TypeError(`System model identity conflict: ${model.registration.modelRef}`);
      await put(definitionPath, Buffer.from(model.source));
      const id = randomUUID();
      await put(join(systemRoot, "registrations", `${id}.json`), jsonBytes({ id, revision: 1, createdAt: Date.now(), updatedAt: Date.now(), value: model.registration }));
      systemCreated++;
    }
  }
  if (records.filter(record => record.origin === "system").length !== (upgrading || installed ? bundled.length : 0)) throw new TypeError("Unexpected system model registrations");
  if (upgrading) for (const [filename] of await treeBytes(join(systemRoot, "definitions"))) {
    if (!allowedDefinitions.has(join(systemRoot, "definitions", filename))) throw new TypeError(`Unexpected system model definition: ${filename}`);
  }
  const systemEnd = changes.length;
  let created = 0, retained = 0;
  for (const [directory, origin, storeId] of [[paths.modelsDirectory, "project", "models/json-schema/draft-07"], [join(root, "imported-definitions"), "market", IMPORTED_MODEL_DEFINITIONS_STORE]] as const) {
    for (const id of await discoverModelIds(context, directory, origin === "project" ? paths.excludedDirectories : [])) {
      if (released.has(join(directory, id))) continue;
      await assertModelPath(directory, id, origin === "project" ? paths.excludedDirectories : []);
      const source = (await readFile(join(directory, id))).toString("utf8");
      const definition: unknown = JSON.parse(source.replace(/^\uFEFF/, ""));
      await checkModelDefinition(context, { modelRef: id, definition, source }, "definition");
      if (bundled.some(model => model.registration.modelRef === id)) throw new TypeError(`System model identity conflict: ${id}`);
      const existing = records.find(record => record.registration.modelRef === id);
      if (existing) {
        if (existing.origin !== origin || existing.registration.store_id !== storeId) throw new TypeError(`Model binding conflict: ${id}`);
        retained++;
      } else {
        if (origin === "market") throw new TypeError(`Imported model has no published registration: ${id}`);
        const value = definition as Record<string, unknown>;
        const registration: ModelRegistration = { modelRef: id, definition_sha256: modelDefinitionHash(source), storage: "store", store_id: storeId,
          ...(typeof value.title === "string" && value.title.trim() ? { name: value.title } : {}),
          ...(typeof value.description === "string" ? { description: value.description } : {}) };
        const seed = confirmedSeedDefinitions[id];
        if (seed && createHash("sha256").update(JSON.stringify(definition)).digest("hex") === seed.hash) Object.assign(registration, structuredClone(seed.registration));
        validateModelRegistration(registration);
        const recordId = randomUUID();
        const path = join(root, "project", `${recordId}.json`);
        await put(path, jsonBytes({ id: recordId, revision: 1, createdAt: Date.now(), updatedAt: Date.now(), value: registration }));
        if (upgrading) records.push({ id: recordId, path, registration, origin });
        created++;
      }
    }
  }
  for (const record of records.filter(record => record.origin !== "system")) {
    const directory = record.origin === "market" ? join(root, "imported-definitions") : paths.modelsDirectory;
    if (!await optionalFileBytes(join(directory, record.registration.modelRef))) throw new TypeError(`Registration definition missing: ${record.registration.modelRef}`);
  }
  const marker = join(root, "initialized.json");
  if (!await optionalFileBytes(marker)) await put(marker, jsonBytes({ initializedAt: new Date().toISOString() }));
  const config = input.modelRegistration ?? structuredClone(DEFAULT_MODEL_REGISTRATION_CONFIG);
  if (options.config) {
    const before = await optionalFileBytes(options.config.path);
    if (before && !isDeepStrictEqual(JSON.parse(before.toString("utf8")), options.config.value)) throw new Error("Model initialization configuration conflict");
    const next = structuredClone(options.config.value);
    next.modelRegistration = config;
    if (next.dataStores && typeof next.dataStores === "object") for (const binding of Object.values(next.dataStores as Record<string, { model: string }>)) {
      if (typeof binding.model !== "string") throw new TypeError("Invalid business Store model binding");
      binding.model = upgrade(binding.model);
    }
    // StoreSet templates are never rewritten: refuse when a rendered model would need conversion.
    if (next.activeStoreSets) {
      const { projectConfigSchema } = await import("./model.js");
      const { resolveEffectiveBindings } = await import("./store-sets/effective.js");
      for (const item of resolveEffectiveBindings(projectConfigSchema.parse(next)).bindings.values()) {
        if (item.source !== "dataStores" && upgrade(item.binding.model) !== item.binding.model)
          throw Object.assign(new Error(`StoreSet ${item.source.slice("storeSet:".length)} renders model ${item.binding.model} for ${item.id}, which this upgrade converts; update the StoreSet definition first`), { code: "STORE_SET_MODEL_CONVERSION_REQUIRED" });
      }
    }
    if (!isDeepStrictEqual(next, options.config.value)) await put(options.config.path, jsonBytes(next));
  }
  if (upgrading) await validateUpgradeCandidate(context, input, options, records, changes, candidateRuntimes);
  let systemHookCalled = false;
  // Context record conversions use the journal kind whose recovery admits the context record roots.
  const kind = !upgrading ? "initialize" : contextControl?.result.records ? "context-control.outputs-upgrade" : "upgrade";
  await commitModelOperation(input.root, kind, changes, {
    afterPending: async () => { if (systemEnd === 0) { await options.afterSystemInstall?.(); systemHookCalled = true; } },
    afterFile: async index => {
      await options.afterFile?.(index);
      if (index + 1 === systemEnd && !systemHookCalled) { await options.afterSystemInstall?.(); systemHookCalled = true; }
      if (index + 1 === changes.length) await options.afterRegistrations?.();
    }
  });
  if (!changes.length) { await options.afterSystemInstall?.(); await options.afterRegistrations?.(); }
  if (upgrading) {
    const { createProjectModelHost } = await import("./models.js");
    const host = await createProjectModelHost(context, input);
    if (host.diagnostics.length) throw new TypeError(`Upgraded model registrations invalid: ${host.diagnostics.map(item => item.message).join(", ")}`);
    for (const model of bundled) await host.definition(model.registration.modelRef);
  }
  if (!upgrading) return { created, retained, diagnostics: [], config,
    system: { status: installed ? "unchanged" as const : "installed" as const, created: systemCreated, retained: installed ? bundled.length : 0 } };
  return { created, retained, diagnostics: [], config, changed: changes.length > 0, contextControl: contextControl!.result,
    updated: changes.filter(change => change.before !== undefined).length,
    system: { status: !installed ? "installed" as const : systemCreated || systemUpdated.size ? "upgraded" as const : "unchanged" as const,
      created: systemCreated, updated: systemUpdated.size, retained: bundled.length - systemCreated - systemUpdated.size } };
}

/** Validate the planned view before publishing any model or registration bytes. */
async function validateUpgradeCandidate(context: Context, input: ProjectModelInput, options: ModelInitializationOptions,
  records: Array<{ id: string; registration: ModelRegistration; origin: ModelOrigin; path: string }>,
  changes: ModelFileChange[], runtimes: Map<string, ModelRuntime>) {
  const candidateBytes = async (path: string) => changes.find(change => change.path === path)?.after ?? await optionalFileBytes(path);
  const registrationRuntime = runtimes.get(MODEL_REGISTRATION_MODEL)!;
  for (const record of records) {
    const bytes = await candidateBytes(record.path);
    if (!bytes) throw new TypeError(`Missing model registration: ${record.id}`);
    const envelope = JSON.parse(bytes.toString("utf8"));
    assertRecord(envelope, record.id);
    registrationRuntime.reflect(envelope.value);
    validateModelRegistration(envelope.value);
  }
  const paths = await validateModelStoragePaths(input);
  const runtimeFor = async (ref: string): Promise<ModelRuntime> => {
    const system = runtimes.get(ref);
    if (system) return system;
    const registration = records.find(record => record.registration.modelRef === ref);
    if (!registration || registration.origin === "system") throw new TypeError(`Store model binding not found: ${ref}`);
    const directory = registration.origin === "market" ? join(paths.registrationDirectory, "imported-definitions") : paths.modelsDirectory;
    const expectedStore = registration.origin === "market" ? IMPORTED_MODEL_DEFINITIONS_STORE : "models/json-schema/draft-07";
    if (registration.registration.storage !== "store" || registration.registration.store_id !== expectedStore)
      throw new TypeError(`Model binding conflict: ${ref}`);
    await assertModelPath(directory, ref, registration.origin === "project" ? paths.excludedDirectories : []);
    const source = (await readFile(join(directory, ref))).toString("utf8");
    const checked = await checkModelDefinition(context, { modelRef: ref, source, definition: JSON.parse(source.replace(/^\uFEFF/, "")) });
    return checked.runtime!;
  };
  // Bindings may carry the supported old IDs, but data is always checked without rewriting.
  const config = options.config?.value ?? (await optionalFileBytes(join(input.root, "config.json")))?.toString("utf8");
  const project = typeof config === "string" ? JSON.parse(config) as Record<string, unknown> : config;
  if (project?.dataStores !== undefined) {
    const { businessStoreBindingSchema, projectConfigSchema } = await import("./model.js");
    const { validateBusinessBindings } = await import("./business-stores.js");
    const candidate = structuredClone(project);
    if (!candidate.dataStores || typeof candidate.dataStores !== "object" || Array.isArray(candidate.dataStores)) throw new TypeError("Invalid business Store bindings");
    for (const [id, value] of Object.entries(candidate.dataStores)) {
      if (!value || typeof value !== "object") throw new TypeError(`Invalid business Store binding: ${id}`);
      const binding = value as { model: string };
      binding.model = MODEL_ID_UPGRADES[binding.model] ?? (binding.model.endsWith(".json") ? binding.model : `${binding.model}.json`);
      businessStoreBindingSchema.parse(binding);
    }
    const validated = projectConfigSchema.parse(candidate);
    const directories = await validateBusinessBindings(input.root, validated);
    const { FilesystemDataStoreFactory } = await import("../data/extensions/filesystem-datastore/index.js");
    const { assertJsonDescriptor } = await import("../data/extensions/json-serializer/index.js");
    for (const [id, binding] of Object.entries(validated.dataStores ?? {})) {
      // Old context_control records were checked against the bundled models while planning their conversion.
      if (isContextControlStore(id)) continue;
      const runtime = await runtimeFor(binding.model);
      if (binding.kind === "value") assertJsonDescriptor(runtime.descriptor.root);
      if (binding.factory === "memsphere/tos-json") {
        const { preflightBusinessBinding } = await import("./business-stores.js");
        await preflightBusinessBinding(context, input.root, id, binding, runtime);
        continue;
      }
      if (binding.factory === "memsphere/tos") {
        const { TosDataStoreFactory, inspectPhysicalRecords } = await import("../data/extensions/tos-datastore/index.js");
        const { resolveTosCredentials } = await import("../tos-credentials.js");
        const { validateTosRecord } = await import("./tos-record-validation.js");
        const store = await new TosDataStoreFactory(resolveTosCredentials).createStore(context, id, binding.model, new Config(binding.config));
        for await (const record of inspectPhysicalRecords(context, store)) await validateTosRecord(context, record, runtime);
        continue;
      }
      const directory = directories.get(id)!;
      if (!await pathExists(directory)) continue;
      const config = new Config({ ...binding.config, directory });
      const store = binding.kind === "value"
        ? await new FilesystemJsonValueStoreFactory().openExisting(context, id, runtime, config)
        : await new FilesystemDataStoreFactory().openExisting(context, id, binding.model, config);
      let cursor: string | undefined;
      do {
        const page = await store.list(context, { limit: 1000, ...(cursor ? { cursor } : {}) });
        cursor = page.nextCursor;
        for (const item of page.items) {
          const saved = await store.get(context, item.id);
          if (!saved) throw new TypeError(`Store record disappeared during upgrade: ${id}/${item.id}`);
          if ("data" in saved) {
            const bytes = await readAll(context, saved.data.payload.content);
            if (saved.data.model !== binding.model) throw new TypeError(`Store model binding mismatch: ${id}/${item.id}`);
            // A DataStore preserves opaque Payloads, even for a JSON-schema model.
            // Only raw models promise Runtime reflection of these bytes.
            if (runtime.descriptor.root.kind === "scalar" && runtime.descriptor.root.scalar === "bytes") runtime.reflect(bytes);
          }
          // ValueStore.get already checks envelope and deserializes with the candidate runtime.
        }
      } while (cursor !== undefined);
    }
  }
  // Current built-in Run models are byte-valued raw contracts. Reading all stored bytes
  // proves they remain usable without interpreting, migrating, or rewriting frozen text.
  const changedRaw = readBundledSystemModels().filter(model => model.metaModel === RAW_MODEL
    && changes.some(change => change.path === join(paths.registrationDirectory, "system/definitions/raw", model.registration.modelRef)));
  if (changedRaw.length) for (const directory of ["runs", "archives"]) {
    for (const [, bytes] of await treeBytes(join(input.root, directory))) {
      context.signal?.throwIfAborted();
      for (const model of changedRaw) runtimes.get(model.registration.modelRef)!.reflect(bytes);
    }
  }
}
