import { LEGACY_BINDING_KINDS, LEGACY_MANIFEST_KINDS } from "./kinds.js";

/**
 * 读取时把旧 kind 归一化为新值，只作用于内存中的解析输入，不写盘。
 *
 * 删除条件：确认用户环境中已不存在含旧 kind 的配置文件与 App 安装记录后，另立需求移除。
 */

/** 用作 binding schema 的 preprocess：只在输入是对象且 kind 恰为旧值时替换，其余原样交给严格校验。 */
export function normalizeLegacyBindingKind(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const kind = (input as { kind?: unknown }).kind;
  if (typeof kind !== "string" || !Object.hasOwn(LEGACY_BINDING_KINDS, kind)) return input;
  return { ...input, kind: LEGACY_BINDING_KINDS[kind] };
}

/** 用作 manifest kind 字段的 preprocess：只替换恰为旧值的字符串。 */
export function normalizeLegacyManifestKind(input: unknown): unknown {
  return typeof input === "string" && Object.hasOwn(LEGACY_MANIFEST_KINDS, input) ? LEGACY_MANIFEST_KINDS[input] : input;
}

/** 识别 EntityStore binding；模型操作日志恢复读取的是原始 JSON，新旧值都需要识别。 */
export function isEntityBindingKind(kind: unknown): boolean {
  return kind === "entity" || (typeof kind === "string" && LEGACY_BINDING_KINDS[kind] === "entity");
}
