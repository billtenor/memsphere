import type { BusinessStoreBinding } from "../model.js";

/** The part of a binding's config that frozen Model Artifact target fingerprints cover (TOS JSON timeouts are tuning only). */
export function fingerprintConfig(binding: BusinessStoreBinding): Record<string, unknown> {
  const config: Record<string, unknown> = { ...binding.config };
  if (binding.factory === "memsphere/tos-json") { delete config.dataTimeoutMs; delete config.controlTimeoutMs; }
  return config;
}
