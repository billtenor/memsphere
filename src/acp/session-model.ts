import type * as acp from "@agentclientprotocol/sdk";

/** The model option chosen for a configured Agent Actor model. */
export type SessionModelChoice = {
  configId: string;
  value: string;
  /** `<route>/<model>` when the option is grouped, otherwise the model name. */
  label: string;
};

export const sessionModelInvalidPrefix = "agent_provider_model_invalid:";

/**
 * Resolves the Actor's model against the model option a Provider advertised on
 * `session/new`. Option values are opaque Provider identifiers, so the
 * configured model may name the exact value, a unique model display name, or
 * `<route>/<model display name>` where route is the option group id.
 */
export function resolveSessionModelOption(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
  model: string
): SessionModelChoice {
  const option = findModelOption(configOptions);
  if (!option) throw modelInvalid("the Provider did not expose a model option on the new session");
  const candidates = flattenModelChoices(option);
  const byValue = candidates.find(candidate => candidate.value === model);
  if (byValue) return byValue;
  // A display name outranks a route-qualified label, so a model whose own name
  // contains "/" is never mistaken for another route's model.
  const byName = candidates.filter(candidate => candidate.name === model);
  if (byName.length === 1) return byName[0]!;
  const available = candidates.map(candidate => candidate.label).join(", ") || "none";
  if (byName.length > 1) {
    throw modelInvalid(`model "${model}" is offered by several routes; use <route>/<model>. Available: ${available}`);
  }
  const byLabel = candidates.filter(candidate => candidate.label === model);
  if (byLabel.length === 1) return byLabel[0]!;
  throw modelInvalid(`model "${model}" is not offered by the Provider. Available: ${available}`);
}

/** Confirms that a `session/set_config_option` response reports the chosen model as current. */
export function assertSessionModelApplied(
  configOptions: readonly acp.SessionConfigOption[] | null | undefined,
  choice: SessionModelChoice
): void {
  const option = configOptions?.find(entry => entry.id === choice.configId);
  if (!option || option.type !== "select") {
    throw modelInvalid(`the Provider response did not include model option "${choice.configId}"`);
  }
  if (option.currentValue !== choice.value) {
    throw modelInvalid(`the Provider kept model ${option.currentValue} instead of ${choice.label}`);
  }
}

export function modelInvalid(reason: string): Error {
  return new Error(`${sessionModelInvalidPrefix} ${reason}`);
}

/**
 * A model-selection request that failed for a reason other than the Provider
 * refusing the value. Carries its own code so that wording in the Provider's
 * message (for example "invalid model registry state") cannot make it look
 * like an unavailable model.
 */
export const sessionModelRequestFailedPrefix = "agent_session_model_request_failed:";

export function modelRequestFailed(label: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(`${sessionModelRequestFailedPrefix} setting model ${label} failed: ${detail}`, { cause: error });
}

function findModelOption(configOptions: readonly acp.SessionConfigOption[] | null | undefined) {
  const selects = (configOptions ?? []).filter(
    (entry): entry is Extract<acp.SessionConfigOption, { type: "select" }> => entry.type === "select"
  );
  return selects.find(entry => entry.id === "model") ?? selects.find(entry => entry.category === "model");
}

function flattenModelChoices(option: Extract<acp.SessionConfigOption, { type: "select" }>) {
  const choices: Array<SessionModelChoice & { name: string }> = [];
  for (const entry of option.options) {
    if ("group" in entry) {
      for (const item of entry.options) {
        choices.push({ configId: option.id, value: item.value, name: item.name, label: `${entry.group}/${item.name}` });
      }
    } else {
      choices.push({ configId: option.id, value: entry.value, name: entry.name, label: entry.name });
    }
  }
  return choices;
}
