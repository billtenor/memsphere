import { dataReadFields } from "../data-read.js";
import { action, bool, content, integer, list, map, number, object, oneOf, text } from "./types.js";
import { publicDataListEntryItem, publicDataStoreListEntryItem, publicDataStoreReadCapabilities } from "./fields.js";
import { receipt } from "./types.js";

const storeSetLocation = object({ source: text, location: text });
const storeSetChange = object({ storeId: text, before: object({ source: text, location: text, generation: text }).optional(), after: storeSetLocation.optional(), generationChanges: bool });
const storeSetImpact = object({ status: text, ids: list(text), reason: text.optional() });
const storeSetWarnings = object({ runs: storeSetImpact, apps: storeSetImpact, procedures: storeSetImpact });
const storeSetRule = "只给 StoreSet 标识、变更清单、警告、摘要与下一步；不输出凭据密钥或完整 Store 配置。";
const storeSetWrite = (route: string, extra: Record<string, import("zod").ZodTypeAny> = {}) => [
  receipt(`cli-data-store-set-${route}-1`, "执行", { remove: ["operation"], rule: storeSetRule }, {
    operation: text, storeSetId: text, project: text.optional(), changes: list(storeSetChange).optional(), deactivated: list(text).optional(),
    warnings: storeSetWarnings.optional(), replayed: bool.optional(), noChange: bool.optional(), opId: text.optional(),
    durability: oneOf("confirmed", "unconfirmed").optional(), nextAction: action.optional(), ...extra
  }),
  receipt(`cli-data-store-set-${route}-2`, "预演", { remove: ["operation"], rule: storeSetRule }, {
    operation: text, storeSetId: text, dryRun: bool, project: text.optional(), needsConfirmation: bool, digest: text,
    changes: list(storeSetChange), deactivated: list(text), warnings: storeSetWarnings, noChange: bool.optional(),
    nextAction: action.optional()
  })
];

export const dataContracts = {
  "data store-set list": [
    receipt("cli-data-store-set-list-1", "成功", { rule: "列出全部 StoreSet、是否预置、是否生效及覆盖的 StoreId；附最近一次绑定操作供核验。" }, {
      items: list(object({ storeSetId: text, builtin: bool, active: bool, storeIds: list(text) })),
      project: text.optional(),
      lastOperation: object({ opId: text, kind: text, digest: text.optional(), at: text }).optional()
    })
  ],
  "data store-set read": [
    receipt("cli-data-store-set-read-1", "成功", { rule: "给定义、生效参数、缺参与成员渲染摘要；凭据只以引用名出现在定义中。" }, {
      storeSetId: text, builtin: bool, active: bool, definition: content, members: list(object({ storeId: text, factory: text.optional(), model: text.optional(), kind: text.optional(), location: text.optional(), error: text.optional() })),
      project: text.optional(), parameters: map(content).optional(), missingParameters: map(list(text)).optional()
    })
  ],
  "data store-set create": storeSetWrite("create").slice(0, 1),
  "data store-set update": storeSetWrite("update"),
  "data store-set remove": storeSetWrite("remove").slice(0, 1),
  "data store-set activate": storeSetWrite("activate"),
  "data store-set deactivate": storeSetWrite("deactivate"),
  "data store-set migrate": [
    receipt("cli-data-store-set-migrate-1", "全部复制完成",
      { rule: "逐个 Store 给出本次复制、目标已有且相同、内容不同三个数量；有冲突或未完成时不返回本回执，而是报 STORE_SET_MIGRATE_INCOMPLETE 并附同样的各 Store 结果。" }, {
      from: text, to: text,
      stores: list(object({ storeId: text, copied: integer, existing: integer, conflicts: integer, conflictIds: list(text).optional() }))
    })
  ],
  "data store list": [
    receipt("cli-data-store-list-1", "成功",
      { rule: "list 只给绑定摘要；read 增加 ID 规则、能力与内容类型映射。错误只给稳定码。" }, {
      items: list(publicDataStoreListEntryItem),
      project: text.optional(),
      nextCursor: text.optional(),
    }),
  ],
  "data store read": [
    receipt("cli-data-store-read-1", "成功",
      { rule: "list 只给绑定摘要；read 增加 ID 规则、能力与内容类型映射。错误只给稳定码。" }, {
      storeId: text,
      model: text,
      kind: oneOf("value", "data"),
      factory: text,
      source: text,
      status: text,
      idRule: text,
      capabilities: publicDataStoreReadCapabilities,
      errorCode: text.optional(),
      project: text.optional(),
      contentTypeExtensions: map(list(text)).optional(),
    }),
  ],
  "data store create": [
    receipt("cli-data-store-create-1", "执行",
      { remove: ["operation"], rule: "创建给绑定和实际写入/预演状态；移除给解绑、数据保留或待清理状态。均禁止 config。", omit: ["config"] }, {
      operation: text,
      storeId: text,
      model: text,
      kind: oneOf("value", "data"),
      factory: text,
      project: text.optional(),
      pendingCleanup: bool.optional(),
    }),
    receipt("cli-data-store-create-2", "预演",
      { remove: ["operation"], rule: "创建给绑定和实际写入/预演状态；移除给解绑、数据保留或待清理状态。均禁止 config。", omit: ["config"] }, {
      operation: text,
      storeId: text,
      dryRun: bool,
      model: text,
      kind: oneOf("value", "data"),
      factory: text,
      project: text.optional(),
      pendingCleanup: bool.optional(),
    }),
  ],
  "data store remove": [
    receipt("cli-data-store-remove-1", "执行",
      { remove: ["operation"], rule: "创建给绑定和实际写入/预演状态；移除给解绑、数据保留或待清理状态。均禁止 config。", omit: ["config"] }, {
      operation: text,
      storeId: text,
      dataRetained: bool,
      project: text.optional(),
    }),
    receipt("cli-data-store-remove-2", "预演",
      { remove: ["operation"], rule: "创建给绑定和实际写入/预演状态；移除给解绑、数据保留或待清理状态。均禁止 config。", omit: ["config"] }, {
      operation: text,
      storeId: text,
      dryRun: bool,
      dataRetained: bool,
      project: text.optional(),
    }),
  ],
  "data list": [
    receipt("cli-data-list-1", "本页记录 ID",
      { rule: "items 的元素只含 id；即使空页也保留有效游标。", omit: ["value"] }, {
      storeId: text,
      items: list(publicDataListEntryItem),
      project: text.optional(),
      nextCursor: text.optional(),
    }),
  ],
  "data read": [
    receipt("cli-data-read-1", "正常读取",
      { rule: "value 是授权读取的记录值；其值为 null 时仍保留该键。" }, { ...dataReadFields, value: content }),
    receipt("cli-data-read-2", "--path 选择内容",
      { rule: "value 仅含路径匹配结果，不包含未选中的同记录内容。" }, { ...dataReadFields, value: content }),
    receipt("cli-data-read-3", "--metadata-only",
      { rule: "只返回此 Store 能提供的公开元数据；即使 value 为 null 也禁止出现。", omit: ["value"] }, dataReadFields),
    receipt("cli-data-read-4", "删除标记",
      { rule: "deleted 固定为 true。对已删除记录指定 --path 返回 DATA_DELETED。", omit: ["value"] }, { ...dataReadFields, deleted: bool }),
  ],
  "data has": [
    receipt("cli-data-has-1", "命中或未命中",
      { rule: "未命中保留 exists=false，成功退出。", omit: ["value", "revision"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      exists: bool,
      project: text.optional(),
    }),
  ],
  "data create": [
    receipt("cli-data-create-1", "执行",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
    }),
    receipt("cli-data-create-2", "预演 --dry-run",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      dryRun: bool,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
    }),
  ],
  "data update": [
    receipt("cli-data-update-1", "执行",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
      expectedRevision: text.optional(),
    }),
    receipt("cli-data-update-2", "预演 --dry-run",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      dryRun: bool,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
      expectedRevision: text.optional(),
    }),
  ],
  "data upsert": [
    receipt("cli-data-upsert-1", "执行",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
    }),
    receipt("cli-data-upsert-2", "预演 --dry-run",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      dryRun: bool,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
    }),
  ],
  "data delete": [
    receipt("cli-data-delete-1", "执行",
      { remove: ["operation"], rule: "预演时 deleted 表示若执行能否删除；实际执行时表示本次是否删除。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      deleted: bool,
      project: text.optional(),
    }),
    receipt("cli-data-delete-2", "预演 --dry-run",
      { remove: ["operation"], rule: "预演时 deleted 表示若执行能否删除；实际执行时表示本次是否删除。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      dryRun: bool,
      deleted: bool,
      project: text.optional(),
    }),
  ],
  "data edit": [
    receipt("cli-data-edit-1", "执行",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
      expectedRevision: text.optional(),
    }),
    receipt("cli-data-edit-2", "预演 --dry-run",
      { remove: ["operation"], rule: "只保留本次操作适用的元数据；预演标志为 true。", omit: ["value", "valid", "out", "bytes"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      dryRun: bool,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
      expectedRevision: text.optional(),
    }),
  ],
  "data export": [
    receipt("cli-data-export-1", "--out 文件",
      { remove: ["operation"], rule: "文件回执只给定位、大小及适用元数据。", omit: ["value"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      out: text,
      bytes: integer,
      project: text.optional(),
      revision: text.optional(),
      contentType: text.optional(),
      createdAt: number.optional(),
      updatedAt: number.optional(),
      deleted: bool.optional(),
    }),
    receipt("cli-data-export-2", "--out - 原始字节",
      { rule: "只写指定数据的原始字节；与 JSON 回执互斥。" }, {

    }),
  ],
  "data validate": [
    receipt("cli-data-validate-1", "校验已有记录",
      { remove: ["operation"], rule: "只给结论。", omit: ["value"] }, {
      storeId: text,
      id: text,
      modelRef: text,
      operation: text,
      valid: bool,
      project: text.optional(),
    }),
    receipt("cli-data-validate-2", "校验候选值",
      { remove: ["operation"], rule: "输入值不回显。", omit: ["id", "storeId", "value"] }, {
      modelRef: text,
      operation: text,
      valid: bool,
      project: text.optional(),
    }),
  ],
};
