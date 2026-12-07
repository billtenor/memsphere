import { action, integer, list, object, oneOf, text } from "./types.js";
import { publicMigrateSyntaxIssuesItem } from "./fields.js";
import { receipt } from "./types.js";

const procedureFlowGraphIssue = object({ code: text, path: text, detail: text.optional() });
const procedureFlowGraphNotice = object({ code: text, message: text, paths: list(text) });

export const migrateContracts = {
  "migrate procedure-flow-graph": [
    receipt("cli-migrate-procedure-flow-graph-1", "成功",
      { omitEmpty: ["issues"], rule: "单文件转换：ready 给出写出的 out 与 syntax；blocked 全量列出问题，可重跑时给出同一命令；skipped 只说明已是 graph；提示项按代码分组全量列出；禁止临时文件以外的内部状态。" }, {
      status: oneOf("ready", "blocked", "skipped"),
      input: text,
      out: text.optional(),
      syntax: text.optional(),
      issueCount: integer,
      issues: list(procedureFlowGraphIssue),
      noticeCount: integer,
      notices: list(procedureFlowGraphNotice),
      nextAction: action.optional(),
    }),
  ],
  "migrate syntax": [
    receipt("cli-migrate-syntax-1", "成功",
      { omitZero: ["issueCount"], omitEmpty: ["issues"], rule: "check/write 明示，按发生情况给诊断和备份路径；禁止迁移器内部状态。" }, {
      mode: oneOf("check", "write"),
      migration: oneOf("memory-syntax", "artifact-contract-v2", "schema-contract-v2"),
      status: oneOf("ready", "blocked"),
      affectedFiles: integer,
      issueCount: integer,
      issues: list(publicMigrateSyntaxIssuesItem, 10),
      target: text.optional(),
      backupPath: text.optional(),
      nextAction: action.optional(),
    }),
  ],
  "migrate artifact-contract-v2": [
    receipt("cli-migrate-artifact-contract-v2-1", "成功",
      { omitZero: ["issueCount"], omitEmpty: ["issues"], rule: "check/write 明示，按发生情况给诊断和备份路径；禁止迁移器内部状态。" }, {
      mode: oneOf("check", "write"),
      migration: oneOf("memory-syntax", "artifact-contract-v2", "schema-contract-v2"),
      status: oneOf("ready", "blocked"),
      affectedFiles: integer,
      issueCount: integer,
      issues: list(publicMigrateSyntaxIssuesItem, 10),
      target: text.optional(),
      backupPath: text.optional(),
      nextAction: action.optional(),
    }),
  ],
  "migrate schema-contract-v2": [
    receipt("cli-migrate-schema-contract-v2-1", "成功",
      { omitZero: ["issueCount"], omitEmpty: ["issues"], rule: "check/write 明示，按发生情况给诊断和备份路径；禁止迁移器内部状态。" }, {
      mode: oneOf("check", "write"),
      migration: oneOf("memory-syntax", "artifact-contract-v2", "schema-contract-v2"),
      status: oneOf("ready", "blocked"),
      affectedFiles: integer,
      issueCount: integer,
      issues: list(publicMigrateSyntaxIssuesItem, 10),
      target: text.optional(),
      backupPath: text.optional(),
      nextAction: action.optional(),
    }),
  ],
};
