import { action, bool, integer, list, text } from "./types.js";
import { receipt } from "./types.js";

export const snapshotContracts = {
  "run tag add": [
    receipt("cli-run-tag-add-1", "成功",
      { rule: "只给 runId、修改后的全部标签与是否实际修改。" }, {
      runId: text, tags: list(text), changed: bool,
    }),
  ],
  "run tag remove": [
    receipt("cli-run-tag-remove-1", "成功",
      { rule: "只给 runId、修改后的全部标签与是否实际修改。" }, {
      runId: text, tags: list(text), changed: bool,
    }),
  ],
  "run snapshot create": [
    receipt("cli-run-snapshot-create-1", "已生成或复用同一请求的快照",
      { rule: "给新 Run ID、所在 Project 与 StoreSet、是否复用、档位和整体完整性；不含源记录、正文、存储位置或凭据。来源明细按 run show 读取。" }, {
      runId: text, project: text, storeSet: text, reused: bool, tier: text, completeness: text, nextAction: action.optional(),
    }),
  ],
  "run export": [
    receipt("cli-run-export-1", "成功",
      { rule: "只给 Run ID、记录摘要与材料数；内容按 --out 目录读取。" }, {
      runId: text, digest: text, materialCount: integer,
    }),
  ],
  "run export verify": [
    receipt("cli-run-export-verify-1", "校验通过",
      { rule: "只在记录摘要、材料索引、大小与 SHA-256 全部校验通过时返回；失败按错误返回问题列表。" }, {
      runId: text, digest: text, materialCount: integer, valid: bool,
    }),
  ],
  "run business bind": [
    receipt("cli-run-business-bind-1", "成功",
      { rule: "只给 Run、Action 与按本 Project 登记冻结的 Store ID；指纹不公开。" }, {
      runId: text, actionId: text, storeId: text,
    }),
  ],
};
