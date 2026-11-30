import { action, bool, integer, literal, object, text } from "./types.js";
import { receipt } from "./types.js";

const storeRef = object({ storeId: text, identity: text });
/** Transferable delivery reference: Store IDs and storage identities only, no host paths or credentials. */
const snapshotRef = object({
  format: literal("memsphere-run-snapshot-ref"), formatVersion: integer, runId: text,
  stores: object({ run: storeRef, step: storeRef, artifact: storeRef, external: storeRef, review: storeRef })
});

export const snapshotContracts = {
  "run snapshot create": [
    receipt("cli-run-snapshot-create-1", "已发布或复用同一请求的快照",
      { rule: "给新 Run ID、是否复用、档位、整体完整性、初始摘要和可移交的交付引用；不含源记录、正文或宿主路径。" }, {
      runId: text, reused: bool, tier: text, completeness: text, initialDigest: text, ref: snapshotRef, nextAction: action.optional(),
    }),
  ],
  "run snapshot show": [
    receipt("cli-run-snapshot-show-1", "成功",
      { rule: "只给来源 Run、起点类型、档位、完整性与各状态计数；明细按导出的清单读取。" }, {
      runId: text, sourceRunId: text, tier: text, start: text, completeness: text, initialDigest: text,
      included: integer, trimmed: integer, skipped: integer, missing: integer,
    }),
  ],
  "run snapshot export": [
    receipt("cli-run-snapshot-export-1", "成功",
      { rule: "只给导出的状态、材料数与初始摘要；包内容按 --out 目录读取。" }, {
      runId: text, state: text, materialCount: integer, initialDigest: text,
    }),
  ],
  "run snapshot verify": [
    receipt("cli-run-snapshot-verify-1", "校验通过",
      { rule: "只在全部路径、大小、摘要校验通过时返回；失败按错误返回问题列表。" }, {
      runId: text, state: text, materialCount: integer, initialDigest: text, valid: bool,
    }),
  ],
  "run business bind": [
    receipt("cli-run-business-bind-1", "成功",
      { rule: "只给 Run、Action 与按本 Project 登记冻结的 Store ID；指纹不公开。" }, {
      runId: text, actionId: text, storeId: text,
    }),
  ],
};
