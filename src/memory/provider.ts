import type { MemoryEntity } from "./ast.js";
import type { MemoryKind } from "./kinds.js";

export type ProviderMemoryDescriptor = {
  id: string;
  kind: MemoryKind;
  names: string[];
  defines: string[];
  project_name?: string;
  revision?: string;
  frozen?: string;
  app?: { id: string; version: string; assetKey: string; enabled: boolean; packageDigest: string };
  /** A retired flow Procedure: listed and name-checked, but reading it throws RetiredFlowMemoryError. */
  retiredFlow?: true;
};

export type MemoryProviderQuery = {
  kind?: MemoryKind;
};

export interface MemoryProvider {
  list(query?: MemoryProviderQuery): Promise<ProviderMemoryDescriptor[]>;
  read(id: string): Promise<MemoryEntity>;
}
