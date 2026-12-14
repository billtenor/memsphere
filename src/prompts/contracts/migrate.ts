import { action, bool, either, integer, list, object, oneOf, text, yes } from "./types.js";
import { publicMigrateSyntaxIssuesItem } from "./fields.js";
import { receipt } from "./types.js";

const procedureFlowGraphIssue = object({ code: text, path: text, detail: text.optional() });
const procedureFlowGraphNotice = object({ code: text, message: text, paths: list(text) });

const runFlowGraphRun = object({
  runId: text,
  status: oneOf("ready", "blocked", "converted", "failed"),
  targetRunId: text.optional(),
  reused: yes.optional(),
  archived: yes.optional(),
  issues: list(object({ code: text, path: text.optional(), detail: text.optional() })),
  notices: list(procedureFlowGraphNotice),
  stage: oneOf("check", "publish").optional(),
  graphPublished: either(bool, oneOf("unknown")).optional(),
  nextAction: action.optional(),
});

export const migrateContracts = {
  "migrate run-flow-graph": [
    receipt("cli-migrate-run-flow-graph-1", "成功",
      { rule: "逐条列出每个 legacy flow Run 的结果与原因，源 Run 只读；给出目标 Project 与 StoreSet；check 给出 ready/converted/blocked/failed 汇总，write 给出 converted/blocked/failed 汇总；每个 Run 给出目标中的新 Run id，复用已有转换结果时标明；failed 给出阶段、Run 记录是否已发布与重试或核验命令；存在 blocked 或 failed 时以非零状态退出；禁止迁移器内部状态。" }, {
      mode: oneOf("check", "write"),
      target: object({ project: text, storeSet: text }),
      runCount: integer,
      summary: object({ ready: integer.optional(), converted: integer, blocked: integer, failed: integer }),
      runs: list(runFlowGraphRun),
      nextAction: action.optional(),
    }),
  ],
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
      { omitZero: ["issueCount", "retiredFlowCount"], omitEmpty: ["issues", "retiredFlowMemories"], counts: { retiredFlowCount: "retiredFlowMemories" }, rule: "check/write 明示，按发生情况给诊断和备份路径；需迁移的 flow Procedure 不改写，只列相对位置，不计入问题；禁止迁移器内部状态。" }, {
      mode: oneOf("check", "write"),
      migration: oneOf("memory-syntax", "artifact-contract-v2", "schema-contract-v2"),
      status: oneOf("ready", "blocked"),
      affectedFiles: integer,
      issueCount: integer,
      issues: list(publicMigrateSyntaxIssuesItem, 10),
      retiredFlowCount: integer,
      retiredFlowMemories: list(text, 10),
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
