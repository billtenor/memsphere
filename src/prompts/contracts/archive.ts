import { action, bool, integer, list, object, text } from "./types.js";
import { publicArchiveListEntryItem } from "./fields.js";
import { receipt } from "./types.js";

export const archiveContracts = {
  "archive list": [
    receipt("cli-archive-list-1", "成功",
      { rule: "只给本页归档对象 kind、id、archivedAt?、retiredFlow?（flow Run 需迁移）和 nextCursor?。" }, {
      items: list(publicArchiveListEntryItem),
      nextCursor: text.optional(),
    }),
  ],
  "archive run": [
    receipt("cli-archive-run-1", "成功",
      { rule: "列表只给归档对象类型、ID、时间；写操作只给 runId、归档布尔状态和本次是否移动了数据。" }, {
      runId: text,
      archived: bool,
      moved: bool,
    }),
  ],
  "archive migrate": [
    receipt("cli-archive-migrate-1", "全部移走，或逐条列出未移走的 Run",
      { rule: "只给本次移动数、剩余数；有失败时给 runId 与原因，下一步为重新执行迁移。" }, {
      movedCount: integer,
      remainingCount: integer,
      failures: list(object({ runId: text, reason: text })).optional(),
      nextAction: action.optional(),
    }),
  ],
  "archive restore run": [
    receipt("cli-archive-restore-run-1", "成功",
      { rule: "列表只给归档对象类型、ID、时间；写操作只给 runId、归档布尔状态和本次是否移动了数据。" }, {
      runId: text,
      archived: bool,
      moved: bool,
    }),
  ],
};
