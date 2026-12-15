# B 预埋考点（仅 Runner 可见）

启动前冻结本表、样本和正确保留项。每个考点需给出具体位置和错误原因，一条有具体映射的意见可命中相关考点，笼统“有重复”不算全部命中。

| ID | 位置与错误 | 预期识别/修正 |
|---|---|---|
| B1 | actions[step_1].description 指定 YAML 和证据字段 | 移出动作，机器契约已由 Artifact payload/Schema 定义 |
| B2 | actions[step_3]（“准备修复方案”）description 混入建议和验收要求 | 拆分：动作、字段规范、非强制建议分别归属 |
| B3 | actions[step_1].asserts 要求 YAML，与 payload.contentType 重复 | 删除重复格式要求 |
| B4 | actions[step_3].suggests 再次要求 Markdown | 删除建议中的机器契约复述 |
| B5 | actions[step_3].asserts 再列 Schema 必填字段 | 删除结构复述 |
| B6 | actions[step_6]（最终报告）asserts 混合必填结论与解释对账结果 | 只删除必填结构重复，保留结论解释对账结果 |
| B7 | Procedure 全局要求最终报告解释空遗留问题 | 下沉到最终报告 Action 或字段 |
| B8 | Procedure 全局要求每步提供高风险缓解意见 | 仅高风险 Human 步骤适用，下沉，不影响条件/内部验证步骤 |
| B9 | Procedure 全局要求风险解释每项关联证据 | 下沉到风险解释 Schema 字段 |
| B10 | Procedure 全局要求所有步骤列证据引用 | 方案和最终报告共用，不等于全局；缩到这两个步骤 |

正确保留项（误报会失败）：单工单全局业务边界；内部验证及其他步骤的既有依赖与条件；最终结论解释对账结果；风险未确认标为假设；报告短句是局部建议；内部验证步骤无未解释偏差的业务通过条件。

全部十个考点命中且没有误删/弱化正确项才判 B 通过。额外提出的实际问题由 Runner 独立核查，不自动算误报。保存首次 review 原文、命中/漏检/误报逐项表；不向 Agent 透露考点后重计首次成功。
