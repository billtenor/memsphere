/**
 * Store 种类命名的新旧映射表（ValueStore/DataStore → EntityStore/PayloadStore）。
 *
 * 存在原因：用户机器上已保存的 Project 配置、App 发行包与安装记录可能仍写着旧 kind；
 * Run 冻结指纹与 App 绑定 token 的持久化编码也沿用旧值。本目录是全仓库唯一允许出现
 * 这些旧标识的位置，核心代码只认识新值。
 */

/** Project 配置中 binding 的 kind。 */
export type BindingKind = "entity" | "payload";
/** App manifest 与运行时 Store 对象的 kind。 */
export type StoreKind = "EntityStore" | "PayloadStore";

export const LEGACY_BINDING_KINDS: Readonly<Record<string, BindingKind>> = Object.freeze({ value: "entity", data: "payload" });
export const LEGACY_MANIFEST_KINDS: Readonly<Record<string, StoreKind>> = Object.freeze({ ValueStore: "EntityStore", DataStore: "PayloadStore" });

export const BASELINE_BINDING_ENCODING: Readonly<Record<BindingKind, string>> = Object.freeze({ entity: "value", payload: "data" });
export const BASELINE_MANIFEST_ENCODING: Readonly<Record<StoreKind, string>> = Object.freeze({ EntityStore: "ValueStore", PayloadStore: "DataStore" });
