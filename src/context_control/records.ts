import type { ValueStore, StoredValue } from "../data/api/value-store.js";
import type { Context } from "../data/api/context.js";
import type { Entity } from "./model-assets.js";
import { failure, runNotFound } from "./errors.js";

export class Records {
  constructor(readonly stores: Record<Entity, ValueStore>) {}
  key(entity: Entity, runId: string, id: string) { return entity === "run" ? id : `${runId}/${id}`; }
  async get<T extends { id: string }>(entity: Entity, runId: string, id: string): Promise<(StoredValue & { value: T }) | undefined> {
    const row = await this.stores[entity].get({}, this.key(entity, runId, id));
    if (row && (!row.value || (row.value as T).id !== id)) throw failure("INVALID_STATE", `Stored ${entity} identity mismatch: ${id}`);
    return row as (StoredValue & { value: T }) | undefined;
  }
  async require<T extends { id: string }>(entity: Entity, runId: string, id: string) {
    const row = await this.get<T>(entity, runId, id);
    if (!row) throw entity === "run" ? runNotFound(id) : failure("NOT_FOUND", `${entity} not found: ${id}`);
    return row;
  }
  create<T extends { id: string }>(entity: Entity, runId: string, value: T, context: Context = {}) {
    return this.stores[entity].create(context, this.key(entity, runId, value.id), value);
  }
  update<T extends { id: string }>(entity: Entity, runId: string, row: StoredValue, value: T) {
    if (row.revision === undefined) throw failure("UNSUPPORTED_CAPABILITY", "Graph execution requires revision CAS");
    return this.stores[entity].update({}, this.key(entity, runId, value.id), value, { expectedRevision: row.revision });
  }
  async listRows<T extends { id: string; runId?: string }>(entity: Entity, runId: string): Promise<Array<StoredValue & { value: T }>> {
    const result: Array<StoredValue & { value: T }> = []; let cursor: string | undefined;
    do {
      const page = await this.stores[entity].list({}, { limit: 1000, cursor });
      for (const item of page.items) {
        if (entity !== "run" && !item.id.startsWith(`${runId}/`)) continue;
        const row = await this.stores[entity].get({}, item.id);
        if (!row) continue;
        const value = row.value as T;
        if (this.key(entity, runId, value.id) !== item.id || value.runId !== undefined && value.runId !== runId) throw failure("INVALID_STATE", `Stored ${entity} Run mismatch: ${item.id}`);
        result.push(row as StoredValue & { value: T });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return result;
  }
  async list<T extends { id: string; runId?: string }>(entity: Entity, runId: string): Promise<T[]> {
    return (await this.listRows<T>(entity, runId)).map(row => row.value);
  }
}
