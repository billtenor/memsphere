import { Config } from "../../api/config.js";
import type { Context } from "../../api/context.js";
import type { DataId, ModelRef } from "../../api/data.js";
import type { DataExtension } from "../../api/extension.js";
import type { ModelRuntime } from "../../api/model-runtime.js";
import type { DeleteOptions, ListOptions, ListResult, StoreId, UpdateOptions } from "../../api/store.js";
import type { StoredValue, ValueStore, ValueStoreFactory } from "../../api/value-store.js";
import { assertJsonDescriptor, assertJsonValue, JsonPayloadSerializer } from "../json-serializer/index.js";
import { assertPlainValue } from "../shared/reflection.js";
import {
  atomicPublish, cleanupCreatedDirectories, deleteFile, findFile, isCode, listRelativeFilenames, openExistingDirectory, paginate, prepareDirectory,
  readFileSnapshot, removeEmptyParents, requirePositiveInteger, requireString, resolveFileParent, validateRelativeFilePath, withRecordLock
} from "../shared/filesystem.js";
import { assertMetadataDirectory, readDeletedRevision, retainDeletedRevision } from "./revision-state.js";

export { FILESYSTEM_JSON_METADATA_DIRECTORY } from "../shared/filesystem.js";
export { validateFilesystemJsonStoreMetadata } from "./revision-state.js";

type JsonRecord = Omit<StoredValue, "revision"> & { revision: number; createdAt: number; updatedAt: number };

/**
 * Each record is readable, formatted JSON at `${directory}/${id}.json`:
 * { id, revision, createdAt, updatedAt, value }. The model belongs to this Store,
 * not the file. IDs are portable '/' paths, never hashed or encoded.
 *
 * Same-record writes share a native file lock across all Store instances and
 * processes. Permanent lock files and deleted revision high-water marks live in
 * .memsphere-json-store and are excluded from list. Recreating a deleted record
 * does not reuse its revision. Deleting the last record of a directory removes
 * that directory. External editors are outside this guarantee.
 * Configuration contains only the required directory. openExisting is pure.
 */
export class FilesystemJsonValueStoreFactory implements ValueStoreFactory {
  readonly id = "memsphere/filesystem-json";

  async createStore(context: Context, id: StoreId, runtime: ModelRuntime, config: Config): Promise<ValueStore> {
    return this.open(context, id, runtime, config, prepareDirectory);
  }

  async openExisting(context: Context, id: StoreId, runtime: ModelRuntime, config: Config): Promise<ValueStore> {
    return this.open(context, id, runtime, config, openExistingDirectory);
  }

  private async open(context: Context, id: StoreId, runtime: ModelRuntime, config: Config, open: typeof prepareDirectory): Promise<ValueStore> {
    context.signal?.throwIfAborted();
    if (typeof id !== "string" || id.trim().length === 0) throw new TypeError("Store ID must be a non-empty string");
    const snapshot = parseFilesystemJsonValueStoreConfig(config);
    const directory = await open(context, new Config(snapshot));
    return new FilesystemJsonValueStore(id, runtime, directory);
  }
}

class FilesystemJsonValueStore implements ValueStore {
  readonly kind = "ValueStore" as const;
  readonly model: ModelRef;
  private readonly serializer = new JsonPayloadSerializer();
  private readonly namespaceTurns = new Map<string, Promise<void>>();

  constructor(readonly id: StoreId, private readonly runtime: ModelRuntime, private readonly directory: string) {
    this.model = runtime.descriptor.id;
  }

  async get(context: Context, id: DataId): Promise<StoredValue | undefined> {
    const filename = recordFilename(id);
    const record = await this.read(context, id, filename);
    return record && storedValue(record);
  }

  async has(context: Context, id: DataId): Promise<boolean> {
    return (await this.find(context, recordFilename(id))) !== undefined;
  }

  async create(context: Context, id: DataId, value: unknown): Promise<StoredValue> {
    const filename = recordFilename(id);
    const snapshot = await this.prepare(context, value);
    return withRecordLock(context, this.directory, filename, async () => {
      if (await this.find(context, filename)) throw Object.assign(new Error(`Record ${id} already exists`), { code: "ALREADY_EXISTS" });
      const revision = await readDeletedRevision(context, this.directory, filename);
      if (revision === Number.MAX_SAFE_INTEGER) throw new RangeError(`Record ${id} revision overflow`);
      const now = Date.now();
      const record: JsonRecord = { id, revision: revision + 1, createdAt: now, updatedAt: now, value: snapshot };
      await this.publish(context, filename, record, "create");
      return storedValue(record);
    });
  }

  async upsert(context: Context, id: DataId, value: unknown): Promise<StoredValue> {
    const filename = recordFilename(id);
    const snapshot = await this.prepare(context, value);
    return withRecordLock(context, this.directory, filename, async () => {
      const previous = await this.read(context, id, filename);
      if (previous) await this.checkRetainedRevision(context, filename, previous.revision);
      const revision = previous?.revision ?? await readDeletedRevision(context, this.directory, filename);
      if (revision === Number.MAX_SAFE_INTEGER) throw new RangeError(`Record ${id} revision overflow`);
      const now = Date.now();
      const record: JsonRecord = { id, revision: revision + 1, createdAt: previous?.createdAt ?? now, updatedAt: now, value: snapshot };
      if (previous && Object.hasOwn(previous, "createdBy")) record.createdBy = previous.createdBy;
      await this.publish(context, filename, record, previous ? "replace" : "create");
      return storedValue(record);
    });
  }

  async update(context: Context, id: DataId, value: unknown, options?: UpdateOptions): Promise<StoredValue> {
    const expectedRevision = captureRevision(options);
    const filename = recordFilename(id);
    const snapshot = await this.prepare(context, value);
    return withRecordLock(context, this.directory, filename, async () => {
      const previous = await this.read(context, id, filename);
      checkRevision(id, previous, expectedRevision);
      if (previous === undefined) throw Object.assign(new Error(`Record ${id} does not exist`), { code: "NOT_FOUND" });
      await this.checkRetainedRevision(context, filename, previous.revision);
      if (previous.revision === Number.MAX_SAFE_INTEGER) throw new RangeError(`Record ${id} revision overflow`);
      const record: JsonRecord = {
        id, revision: previous.revision + 1, createdAt: previous.createdAt,
        updatedAt: Date.now(), value: snapshot
      };
      if (Object.hasOwn(previous, "createdBy")) record.createdBy = previous.createdBy;
      await this.publish(context, filename, record, "replace");
      return storedValue(record);
    });
  }

  async delete(context: Context, id: DataId, options?: DeleteOptions): Promise<boolean> {
    const expectedRevision = captureRevision(options);
    const filename = recordFilename(id);
    return withRecordLock(context, this.directory, filename, async () => {
      const previous = await this.read(context, id, filename);
      checkRevision(id, previous, expectedRevision);
      if (previous === undefined) return false;
      await this.checkRetainedRevision(context, filename, previous.revision);
      await retainDeletedRevision(context, this.directory, filename, previous.revision);
      const remove = async () => {
        const target = await resolveFileParent(context, this.directory, filename);
        if (!target) return false;
        const deleted = await deleteFile(context, target.directory, target.filename);
        await removeEmptyParents(this.directory, target.directory);
        return deleted;
      };
      return filename.includes("/") ? this.withNamespaceLock(context, filename, remove) : remove();
    });
  }

  async list(context: Context, options?: ListOptions): Promise<ListResult> {
    const captured = options === undefined ? undefined : { limit: options.limit, cursor: options.cursor };
    // Retained revisions are checked when used and when a Store is activated. Reading them here would make
    // every listing slower with each record ever deleted.
    await assertMetadataDirectory(context, this.directory);
    const filenames = await listRelativeFilenames(context, this.directory);
    const ids = filenames.filter((name) => name.endsWith(".json")).map((name) => {
      const id = name.slice(0, -5);
      recordFilename(id);
      return id;
    });
    return paginate(ids, captured, JSON.stringify(["filesystem-json-value", this.directory, this.model, this.id]));
  }

  private async prepare(context: Context, value: unknown): Promise<unknown> {
    context.signal?.throwIfAborted();
    // The serializer captures caller-owned data synchronously before its first
    // await. No later caller mutation or hook can affect this pending write.
    this.runtime.reflect(value);
    const content = await this.serializer.serialize(context, this.runtime.descriptor, value);
    const snapshot = await this.serializer.deserialize(context, this.runtime.descriptor, content);
    this.runtime.reflect(snapshot);
    context.signal?.throwIfAborted();
    return snapshot;
  }

  private async checkRetainedRevision(context: Context, filename: string, revision: number): Promise<void> {
    if (await readDeletedRevision(context, this.directory, filename) > revision) {
      throw Object.assign(new Error(`Record revision is older than retained deletion history: ${filename}`), { code: "INVALID_STORE_METADATA" });
    }
  }

  /**
   * Directory creation, publication and removal share one lock per top-level name; other names stay independent.
   * Writes of this instance take turns in order: polling for the file lock is unordered, so among many of them one
   * could wait past its time limit. The file lock then only waits for other instances and processes.
   */
  private async withNamespaceLock<T>(context: Context, filename: string, action: () => Promise<T>): Promise<T> {
    const name = filename.split("/")[0], previous = this.namespaceTurns.get(name) ?? Promise.resolve();
    const turn = previous.then(() => withRecordLock(context, this.directory, name, action));
    const settled = turn.then(() => undefined, () => undefined);
    this.namespaceTurns.set(name, settled);
    try { return await turn; }
    finally { if (this.namespaceTurns.get(name) === settled) this.namespaceTurns.delete(name); }
  }

  /** Look a record up in its parent directory; a parent removed with its last record means the record is missing. */
  private async inParent<T>(context: Context, filename: string, action: (target: { directory: string; filename: string }) => Promise<T>): Promise<T | undefined> {
    try {
      const target = await resolveFileParent(context, this.directory, filename);
      return target ? await action(target) : undefined;
    } catch (error) {
      if (filename.includes("/") && isCode(error, "ENOENT") && await openExistingDirectory(context, new Config({ directory: this.directory })).then(() => true, () => false)) return undefined;
      throw error;
    }
  }

  private async read(context: Context, id: DataId, filename: string): Promise<JsonRecord | undefined> {
    const file = await this.inParent(context, filename, target => readFileSnapshot(context, target.directory, target.filename));
    if (file === undefined) return undefined;
    const record: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
    assertRecord(record, id);
    // JSON.parse already owns a detached value. Check the full JSON graph,
    // descriptor and runtime without encoding and parsing another copy. Writes
    // still snapshot caller-owned values before their first asynchronous wait.
    assertJsonDescriptor(this.runtime.descriptor.root);
    assertJsonValue(record.value);
    assertPlainValue(this.runtime.descriptor.root, record.value);
    this.runtime.reflect(record.value);
    context.signal?.throwIfAborted();
    return record;
  }

  private async find(context: Context, filename: string) {
    return this.inParent(context, filename, target => findFile(context, target.directory, target.filename));
  }

  private async publish(context: Context, filename: string, record: JsonRecord, mode: "create" | "replace") {
    const publish = async () => {
      const created: string[] = [];
      try {
        const target = await resolveFileParent(context, this.directory, filename, mode === "create", created);
        if (!target) throw Object.assign(new Error(`Record ${record.id} does not exist`), { code: "NOT_FOUND" });
        return await atomicPublish(context, target.directory, target.filename, recordBytes(record), mode);
      } catch (error) {
        await cleanupCreatedDirectories(created);
        throw error;
      }
    };
    // Different leaf records may create portable aliases of the same parent.
    // Arbitrate creation/publication within their top-level namespace; other
    // namespaces and updates of existing records keep their independent locks.
    return mode === "create" && filename.includes("/")
      ? this.withNamespaceLock(context, filename, publish)
      : publish();
  }
}

function recordFilename(id: DataId): string {
  validateRelativeFilePath(id);
  const filename = `${id}.json`;
  validateRelativeFilePath(filename);
  return filename;
}

function captureRevision(options: UpdateOptions | DeleteOptions | undefined): number | undefined {
  const revision = options?.expectedRevision;
  if (revision === undefined) return undefined;
  if (typeof revision !== "string" || !/^[1-9][0-9]*$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
    throw Object.assign(new TypeError("expectedRevision must be a Store-issued revision string"), { code: "INVALID_ARGUMENT" });
  }
  return Number(revision);
}

function checkRevision(id: string, record: JsonRecord | undefined, expected: number | undefined): void {
  if (expected !== undefined && record?.revision !== expected) {
    throw Object.assign(new Error(`Record ${id} revision conflict: expected ${expected}, found ${record?.revision ?? "missing"}`), {
      code: "REVISION_CONFLICT", details: { id, expectedRevision: String(expected), actualRevision: record && String(record.revision) }
    });
  }
}

export function parseFilesystemJsonValueStoreConfig(config: Config): { directory: string } {
  const json = config.json;
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new TypeError("config must be a JSON object");
  for (const key of Object.keys(json)) {
    if (key !== "directory") throw new TypeError(`Unknown filesystem JSON ValueStore configuration: ${key}`);
  }
  const directory = json.directory;
  requireString(directory, "config.directory");
  if (directory.trim().length === 0) throw new TypeError("config.directory must not be all whitespace");
  return { directory };
}

function recordBytes(record: JsonRecord): Uint8Array {
  // Only trusted metadata and a strict JSON-round-tripped value reach here.
  return new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`);
}

export function assertRecord(value: unknown, id: string): asserts value is JsonRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`Invalid JSON record ${id}: expected an object`);
  }
  const record = value as Record<string, unknown>;
  const keys = new Set(["id", "revision", "createdAt", "updatedAt", "createdBy", "updatedBy", "value"]);
  for (const key of Object.keys(record)) {
    if (!keys.has(key)) throw new TypeError(`Invalid JSON record ${id}: unknown field ${key}`);
  }
  for (const key of ["id", "revision", "createdAt", "updatedAt", "value"]) {
    if (!Object.hasOwn(record, key)) throw new TypeError(`Invalid JSON record ${id}: missing ${key}`);
  }
  if (record.id !== id) throw new TypeError(`JSON record id does not match filename: expected ${id}`);
  requirePositiveInteger(record.revision, "record revision");
  for (const key of ["createdAt", "updatedAt"]) {
    const timestamp = record[key];
    if (typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || timestamp < 0 || Object.is(timestamp, -0)) {
      throw new TypeError(`Invalid JSON record ${id}: ${key} must be a nonnegative millisecond timestamp`);
    }
  }
  for (const key of ["createdBy", "updatedBy"]) {
    if (Object.hasOwn(record, key) && record[key] !== null && typeof record[key] !== "string") {
      throw new TypeError(`Invalid JSON record ${id}: ${key} must be a string or null`);
    }
  }
}

export const filesystemJsonValueStoreExtension: DataExtension = {
  id: "memsphere/filesystem-json-valuestore",
  version: "0.1.0",
  valueStoreFactories: [new FilesystemJsonValueStoreFactory()]
};

/** Persisted counters remain numeric; the public token never is. */
function storedValue(record: JsonRecord): StoredValue {
  return { ...record, revision: String(record.revision) };
}
