---
id: 20261210-reviewer-permission-layering
status: in_progress
type: feature
created: 2026-12-10
run_id: run-debbe0ef-2f0d-460a-9f01-ad013b7569ea
---

# 评审人权限分层与 Provider 适配

## 需求

统一 ACP 评审人的权限规则：每次评审有一个独立的空目录作为默认目录，评审人可在其中随意使用，需要代码时自行检出；目录外的操作按 Provider 分两类处理。

- Provider 控制（Claude Code、Codex、Traex）：由 Provider 自带的自动审批或沙箱决定；仍需人工确认的请求一律以 Provider 的拒绝选项应答，评审人收到拒绝后继续。Claude 以 `auto` 模式、Codex 以 `agent`（Auto review）模式运行，会话无法进入所需模式时启动失败；Traex 开放沙箱网络。
- 全部放行（Kimi、Qwen）：保持自动批准全部操作。

Provider 特有内容（目录信息、参数校验、启动参数、权限类别、会话要求）集中在 `src/acp/providers/<id>.ts`，启动组装、权限应答、模式校验与提示词由通用代码完成。完整需求与方案见 Run 产物。

## 已知未处理问题

- 评审人可改写 `MEMSPHERE_REVIEW_*` 环境变量冒用同轮其他分派（issue #205），本次按 Human 决定不处理。

## 验收

- 本地单元、模块、集成测试；系统测试经 PR 的 CI full 运行。
- 真实验收：Claude、Codex、Kimi、Qwen 各完成一次评审，记录适配器与模型版本、权限模式与拒绝结果；Claude 禁用 auto 时在启动阶段失败。Codex 在限制非特权 user namespace 的主机上无法启动 bwrap 沙箱，命令经 Auto review 提权执行，是否申请提权由模型决定，属既有环境限制。Traex 按决定免于真实验收。
