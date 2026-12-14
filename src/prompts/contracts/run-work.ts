import { object } from "./types.js";
import { action, bool,   integer, list,  text } from "./types.js";
import { projectedSchemaField, schemaValidationReason,    publicRunArtifactContractShowSchema,  publicRunArtifactShowEntryItem,   publicRunSchemaShowCurrent, publicRunSchemaShowProgress, publicRunSchemaShowValidation, publicRunStartRulesItem, stepArtifactItem } from "./fields.js";
import { receipt } from "./types.js";

const progress = {
  schema: object({ completed: integer, total: integer }),
  select(value: Record<string, unknown>) {
    return { completed: value.completed, total: value.total };
  }
};

const current = {
  schema: projectedSchemaField,
  select(field: Record<string, unknown>) {
    const { instruction, ...rest } = field;
    return field.kind === "action" && typeof field.path === "string" &&
      field.id === "schema:" + field.path && instruction === "Write " + field.path ? rest : field;
  }
};
const validation = {
  schema: object({ status: text, issueCount: integer.optional(), reason: schemaValidationReason.optional() }),
  select(value: Record<string, unknown>) {
    return value.status === "passed" && value.issueCount === 0 ? { status: value.status } : value;
  }
};

export const runWorkContracts = {
  "run artifact show": [
    receipt("cli-run-artifact-show-1", "graph · 按 Step 查产物",
      { items: { items: { schema: stepArtifactItem, select(row) {
        const { dependencies, ...rest } = row;
        return Array.isArray(dependencies) && dependencies.length === 0 ? rest : row;
      } } }, rule: "按 Step 列 graph 产物；按 ID 给预览/导出；旧 flow 查已上报材料；Reviewer 按协议取固定候选或明确选择的材料。" }, {
      runId: text,
      stepId: text,
      items: list(publicRunArtifactShowEntryItem),
    }),
    receipt("cli-run-artifact-show-2", "文本预览",
      { omitFalse: ["truncated"], rule: "只读选定对象。预览是授权正文；导出后 stdout 仅给文件回执。", omit: ["out"] }, {
      runId: text,
      id: text,
      contentType: text,
      content: text,
      truncated: bool,
      nextAction: action.optional(),
    }),
    receipt("cli-run-artifact-show-3", "二进制内容定位",
      { rule: "只读选定对象。预览是授权正文；导出后 stdout 仅给文件回执。", omit: ["out"] }, {
      runId: text,
      id: text,
      contentType: text,
      nextAction: action.optional(),
    }),
    receipt("cli-run-artifact-show-4", "--out 完整导出",
      { rule: "只读选定对象。预览是授权正文；导出后 stdout 仅给文件回执。", omit: ["content"] }, {
      runId: text,
      id: text,
      contentType: text,
      out: text,
    }),
  ],
  "run artifact contract show": [
    receipt("cli-run-artifact-contract-show-1", "graph 产物契约",
      { rule: "仅所选产物的契约、来源与规则；Reviewer 绑定候选的冻结版本。" }, {
      runId: text,
      stepId: text,
      rules: list(publicRunStartRulesItem),
      name: text.optional(),
      contentType: text.optional(),
      model: text.optional(),
      definition: text.optional(),
      memoryReference: text.optional(),
      schema: publicRunArtifactContractShowSchema.optional(),
    }),
  ],
  "run artifact export": [
    receipt("cli-run-artifact-export-1", "graph／探索 · 草稿导出",
      { rule: "graph/探索给导出位置及适用提交动作；旧 flow 给 stepRef 和文件。" }, {
      runId: text,
      stepId: text,
      artifactId: text,
      exported: text,
      nextAction: action.optional(),
    }),
  ],
  "run artifact tag": [
    receipt("cli-run-artifact-tag-1", "标签已更新",
      { rule: "只给 runId、artifactId、tags。" }, {
      runId: text,
      artifactId: text,
      tags: list(text),
    }),
  ],
  "run artifact impact": [
    receipt("cli-run-artifact-impact-1", "成功",
      { rule: "只给受影响产物 ID 页及续页游标。" }, {
      runId: text,
      artifactIds: list(text),
      nextCursor: text.optional(),
    }),
  ],
  "run schema show": [
    receipt("cli-run-schema-show-1", "graph／探索 · 未开始",
      { omitTrue: ["effective"], rule: "有效步骤给 enter-schema。", omit: ["current", "position"] }, {
      runId: text,
      stepId: text,
      phase: text,
      effective: bool.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-schema-show-2", "graph／探索 · 填写中",
      { nested: { progress, current }, counts: { ruleCount: "rules" }, omitTrue: ["effective"], rule: "位置及字段用于本次写入；已失效草稿由历史分支处理。" }, {
      runId: text,
      stepId: text,
      phase: text,
      position: text,
      current: publicRunSchemaShowCurrent,
      artifactId: text.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      effective: bool.optional(),
      rules: list(publicRunStartRulesItem).optional(),
      ruleCount: integer.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-schema-show-3", "graph／探索 · 待最终提交",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "只给导出与提交所需的信息。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text,
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-schema-show-4", "graph／探索 · 已完成或已失效",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "已完成可回读；失效草稿无写动作。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text.optional(),
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
  ],
  "run schema report": [
    receipt("cli-run-schema-report-1", "graph／探索 · 未开始",
      { rule: "有效步骤给 enter-schema。", omit: ["current", "position"] }, {
      runId: text,
      stepId: text,
      phase: text,
      effective: bool.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-schema-report-2", "graph／探索 · 填写中",
      { nested: { progress, current }, counts: { ruleCount: "rules" }, omitTrue: ["effective"], rule: "位置及字段用于本次写入；已失效草稿由历史分支处理。" }, {
      runId: text,
      stepId: text,
      phase: text,
      position: text,
      current: publicRunSchemaShowCurrent,
      artifactId: text.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      effective: bool.optional(),
      rules: list(publicRunStartRulesItem, 8).optional(),
      ruleCount: integer.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-schema-report-3", "graph／探索 · 待最终提交",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "只给导出与提交所需的信息。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text,
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-schema-report-4", "graph／探索 · 已完成或已失效",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "已完成可回读；失效草稿无写动作。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text.optional(),
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
  ],
  "run enter-schema": [
    receipt("cli-run-enter-schema-1", "graph／探索 · 未开始",
      { omitTrue: ["effective"], rule: "有效步骤给 enter-schema。", omit: ["current", "position"] }, {
      runId: text,
      stepId: text,
      phase: text,
      effective: bool.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-enter-schema-2", "graph／探索 · 填写中",
      { nested: { progress, current }, counts: { ruleCount: "rules" }, omitTrue: ["effective"], rule: "位置及字段用于本次写入；已失效草稿由历史分支处理。" }, {
      runId: text,
      stepId: text,
      phase: text,
      position: text,
      current: publicRunSchemaShowCurrent,
      artifactId: text.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      effective: bool.optional(),
      rules: list(publicRunStartRulesItem, 8).optional(),
      ruleCount: integer.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-enter-schema-3", "graph／探索 · 待最终提交",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "只给导出与提交所需的信息。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text,
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-enter-schema-4", "graph／探索 · 已完成或已失效",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "已完成可回读；失效草稿无写动作。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text.optional(),
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
  ],
  "run repeat": [
    receipt("cli-run-repeat-1", "graph／探索 · 未开始",
      { rule: "有效步骤给 enter-schema。", omit: ["current", "position"] }, {
      runId: text,
      stepId: text,
      phase: text,
      effective: bool.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-repeat-2", "graph／探索 · 填写中",
      { nested: { progress, current }, counts: { ruleCount: "rules" }, omitTrue: ["effective"], rule: "位置及字段用于本次写入；已失效草稿由历史分支处理。" }, {
      runId: text,
      stepId: text,
      phase: text,
      position: text,
      current: publicRunSchemaShowCurrent,
      artifactId: text.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      effective: bool.optional(),
      rules: list(publicRunStartRulesItem, 8).optional(),
      ruleCount: integer.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-repeat-3", "graph／探索 · 待最终提交",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "只给导出与提交所需的信息。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text,
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-repeat-4", "graph／探索 · 已完成或已失效",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "已完成可回读；失效草稿无写动作。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text.optional(),
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
  ],
  "run skip": [
    receipt("cli-run-skip-1", "graph／探索 · 未开始",
      { rule: "有效步骤给 enter-schema。", omit: ["current", "position"] }, {
      runId: text,
      stepId: text,
      phase: text,
      effective: bool.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-skip-2", "graph／探索 · 填写中",
      { nested: { progress, current }, counts: { ruleCount: "rules" }, omitTrue: ["effective"], rule: "位置及字段用于本次写入；已失效草稿由历史分支处理。" }, {
      runId: text,
      stepId: text,
      phase: text,
      position: text,
      current: publicRunSchemaShowCurrent,
      artifactId: text.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      effective: bool.optional(),
      rules: list(publicRunStartRulesItem, 8).optional(),
      ruleCount: integer.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-skip-3", "graph／探索 · 待最终提交",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "只给导出与提交所需的信息。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text,
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
    receipt("cli-run-skip-4", "graph／探索 · 已完成或已失效",
      { nested: { progress, validation }, omitTrue: ["effective"], rule: "已完成可回读；失效草稿无写动作。", omit: ["position", "current"] }, {
      runId: text,
      stepId: text,
      phase: text,
      artifactId: text.optional(),
      effective: bool.optional(),
      progress: publicRunSchemaShowProgress.optional(),
      validation: publicRunSchemaShowValidation.optional(),
      nextAction: action.optional(),
    }),
  ],
  "run external add": [
    receipt("cli-run-external-add-1", "添加原始材料",
      { rule: "只给 runId、externalId、公开 source；固定 ChangeSet 分支增加 checkpointDigest。禁止回显所加正文。", omit: ["content"] }, {
      runId: text,
      externalId: text,
      source: text,
    }),
    receipt("cli-run-external-add-2", "--change + --checkpoint",
      { rule: "只给 runId、externalId、公开 source；固定 ChangeSet 分支增加 checkpointDigest。禁止回显所加正文。", omit: ["content"] }, {
      runId: text,
      externalId: text,
      source: text,
      checkpointDigest: text,
    }),
  ],
  "run external show": [
    receipt("cli-run-external-show-1", "文本预览",
      { omitFalse: ["truncated"], rule: "只读选定对象。预览是授权正文；导出后 stdout 仅给文件回执。", omit: ["out"] }, {
      runId: text,
      id: text,
      contentType: text,
      content: text,
      truncated: bool,
      nextAction: action.optional(),
    }),
    receipt("cli-run-external-show-2", "二进制内容定位",
      { rule: "只读选定对象。预览是授权正文；导出后 stdout 仅给文件回执。", omit: ["out"] }, {
      runId: text,
      id: text,
      contentType: text,
      nextAction: action.optional(),
    }),
    receipt("cli-run-external-show-3", "--out 完整导出",
      { rule: "只读选定对象。预览是授权正文；导出后 stdout 仅给文件回执。", omit: ["content"] }, {
      runId: text,
      id: text,
      contentType: text,
      out: text,
    }),
  ],
};
