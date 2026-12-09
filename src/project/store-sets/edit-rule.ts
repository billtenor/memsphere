import { isDeepStrictEqual } from "node:util";
import type { BusinessStoreBinding } from "../model.js";

const isTos = (binding: BusinessStoreBinding) => binding.factory === "memsphere/tos" || binding.factory === "memsphere/tos-json";

/** Fields that define a Store's identity: everything except TOS credentials and request timeouts. */
export function bindingIdentity(binding: BusinessStoreBinding): unknown {
  const { registrationId: _ignored, ...rest } = binding;
  return isTos(binding)
    ? { ...rest, config: { ...binding.config, credentials: undefined, dataTimeoutMs: undefined, controlTimeoutMs: undefined } }
    : rest;
}

/**
 * The single-Store edit rule: an existing Store keeps its identity, model, mode and
 * location; only TOS credential references and request timeouts may change.
 * Returns the offending reason, or undefined when the edit is allowed.
 */
export function bindingEditViolation(previous: BusinessStoreBinding, next: BusinessStoreBinding): string | undefined {
  return isDeepStrictEqual(bindingIdentity(previous), bindingIdentity(next))
    ? undefined
    : "Existing Store identity, model, mode and location cannot be changed; only TOS credential references and request timeouts are editable";
}
