import type { Context } from "../data/api/context.js";
import type { PayloadStore } from "../data/api/payload-store.js";
import type { EntityStore } from "../data/api/entity-store.js";

export interface AppOperationContext extends Context {
  readonly project: string;
  readonly app: string;
  readonly config: Readonly<Record<string, unknown>>;
  getStore(key: string, options?: { expectedBinding?: string }): Promise<PayloadStore | EntityStore>;
  getProjectStoreBinding(key: string): Promise<{ storeId: string; token: string }>;
}
export interface AppBackend {
  readonly operations: Readonly<Record<string, {
    readonly kind: "read" | "write";
    execute(context: AppOperationContext, input: unknown): Promise<unknown>;
  }>>;
}
