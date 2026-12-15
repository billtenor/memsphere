import { claude } from "./claude.js";
import { codex } from "./codex.js";
import { deepseek } from "./deepseek.js";
import { kimi } from "./kimi.js";
import { qwen } from "./qwen.js";
import { traex } from "./traex.js";
import type { AcpProviderAdapter } from "./types.js";

/** Every supported ACP Provider. Adding a Provider means adding its module here. */
export const acpProviderAdapters = [traex, qwen, kimi, codex, claude, deepseek] as const;

export type AcpProviderType = typeof acpProviderAdapters[number]["id"];

export const acpProviderTypes = acpProviderAdapters.map(adapter => adapter.id) as AcpProviderType[];

export function findAcpProviderAdapter(id: string | undefined): AcpProviderAdapter | undefined {
  return acpProviderAdapters.find(adapter => adapter.id === id);
}

export function requireAcpProviderAdapter(id: AcpProviderType): AcpProviderAdapter {
  return findAcpProviderAdapter(id)!;
}

export { claudeAcpPackageName } from "./claude.js";
export { AcpProviderConfigurationError, isFixedAbsolutePath } from "./args.js";
export { deepseekReviewerPatchPath } from "./deepseek.js";
export type * from "./types.js";
