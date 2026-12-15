import { action, bool, integer, list, literal, oneOf, text } from "./types.js";
import { publicValidateIssuesItem } from "./fields.js";
import { receipt } from "./types.js";

export const validateContracts = {
  "validate": [
    receipt("cli-validate-1", "成功",
      { omitZero: ["issueCount", "retiredFlowCount"], omitEmpty: ["issues", "retiredFlowMemories"], counts: { retiredFlowCount: "retiredFlowMemories" }, rule: "memory-root 和 project-store 明示范围；问题只给稳定 code、相对位置及行列。需迁移的 flow 记忆只列相对位置，不计入问题。" }, {
      valid: bool,
      validationScope: oneOf("memory-root", "project-store"),
      changeSetEffect: literal("none"),
      issueCount: integer,
      issues: list(publicValidateIssuesItem, 10),
      retiredFlowCount: integer,
      retiredFlowMemories: list(text, 10),
      nextAction: action.optional(),
    }),
  ],
};
