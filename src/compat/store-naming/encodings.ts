import { BASELINE_BINDING_ENCODING, BASELINE_MANIFEST_ENCODING, type BindingKind, type StoreKind } from "./kinds.js";

/**
 * 持久化编码：改名前已经写入的值必须保持逐字节不变，因此这些映射**不可删除**。
 * - Run 冻结的业务 Store 指纹把 binding kind 纳入哈希；新旧版本须对同一绑定得到同一指纹。
 * - App Project Store 绑定 token 把 manifest kind 纳入哈希；升级前取得的 token 须仍然有效。
 */

/** Run 冻结指纹中 binding kind 的编码（基线：value / data）。 */
export function legacyFingerprintKind(kind: BindingKind): string {
  return BASELINE_BINDING_ENCODING[kind];
}

/** App Project Store 绑定 token 中 manifest kind 的编码（基线：ValueStore / DataStore）。 */
export function legacyManifestKind(kind: StoreKind): string {
  return BASELINE_MANIFEST_ENCODING[kind];
}
