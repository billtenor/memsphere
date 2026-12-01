# CI 执行入口

测试文件通过目录自动发现和明确的层级后缀选取，不维护预计耗时表或逐文件运行名单。

PR 和手动运行的缺省选择为 default；显式选择 full 或向 master 推送时运行 full。

| 测试范围 | default | full |
| --- | --- | --- |
| `*.unit.test.ts` | Linux、macOS、Windows | Linux、macOS、Windows |
| `*.module.test.ts` | Linux、macOS、Windows | Linux、macOS、Windows |
| OS 契约 `*.integration.test.ts` | Linux、macOS、Windows | Linux、macOS、Windows |
| 普通 `*.integration.test.ts` | Linux | Linux、macOS、Windows |
| `*.system.test.ts` | 不运行 | Linux、macOS、Windows |
| `*.e2e.test.ts` | 不运行 | 有实际用例时在 Linux、macOS、Windows 运行 |

理论模型包含 unit、module、integration、system、e2e 五层；当前建设前四层，e2e 尚无独立套件，也不新增占位作业。已建设的四层使用独立 CI job。OS 契约位于 `test/platform/`、`test/ci/platform/`，或在文件头声明 `// @integration-platform: native`。声明依据是被测契约，不能只因 fixture 使用文件或进程就扩大平台覆盖。进程、跨进程锁、文件系统、Git/worktree、Memory 发布、升级、Context/Review、产物归档和模型存储按职责分组，每个文件在适用平台仅执行一次。

系统层包含产品 API、浏览器、真实命令树和完整后台服务功能验证；即使文件位于 platform 目录，也不会进入集成矩阵。Windows 打包 CLI/Shell 冒烟同属系统层，单独运行并测量。这些作业仅在 full 执行。单台 runner 的 CPU 数固定，系统层按平台拆成多个分片作业（Linux 3、macOS 2、Windows 4，见 `ci-plan.mjs` 的 `systemShards`）：对排序后的选集轮转分配，每个文件在每个平台恰好执行一次，各分片文件数最多相差一个，不依据耗时表；只有含浏览器用例的分片安装 Chromium。分片数依据各平台相对成本和账号并发上限（macOS 名额最少）设定。系统层不与集成职责分组合并；full 也自动发现实际的端到端文件，每个平台为该层单独生成作业，当前没有用例时不生成。完整 full 汇总必须确认全部已建设层级及 Windows 打包作业成功。

- `npm run test:unit`、`npm run test:module`、`npm run test:integration`、`npm run test:system` 分别构建后执行对应层。
- `run-tests.mjs --suite=unit|module|integration|system|e2e --list` 查看相应选取；默认 `regression` 只包含前三层，显式 `all` 才包含系统和端到端层。
- CI plan 拒绝未声明五种层级后缀的实际测试，并校验各系统在所选 profile 下没有漏跑或重复分配；full 将每个适用文件在每个平台恰好分配一次，default 明确排除系统及端到端文件。
- default 会运行的测试作业限时五分钟，full 中相同的平台/套件也保持五分钟：三个系统的单元、模块、OS 契约集成，以及 Linux 的普通集成。full 额外新增的作业限时三十分钟：macOS/Windows 的普通集成、三个系统的系统/端到端，以及 Windows 打包/Shell。这些是整个作业的时限；保留用例已有的单项超时。
- 独立文件默认按 `os.availableParallelism()` 并发；保留每文件 Home 隔离、输出与归属进程清理。
- 不读取 `test-durations.json`、不按预计耗时排序。上传的实际 results JSON（含每个文件及每条顶层用例的实测耗时）仅供诊断和本次实测对比。
- full 结束后 `Test cost report (observation only)` 汇总本次各平台、各层的 CPU 耗时和最慢用例，并与最近一次成功的 master full 对比，列出新增的慢用例（≥10 秒）和明显变慢的用例（变慢 ≥50% 且 ≥5 秒），写入 job summary。该报告只用于观察，不是 `Full cross-platform regression` 的依赖，并以 `continue-on-error` 运行，不影响 run 结论或合入门禁。本地可用 `node scripts/ci/test-cost-report.mjs <当前结果目录> [基线结果目录]` 生成同样的报告。系统测试阶段包含 fixture 准备与清理；作业总耗时另计安装依赖、浏览器、构建及上传，不包含 runner 排队。
- 涉及真实浏览器进程清理的适配器契约会按需安装 Chromium；这与通过页面验证产品功能的系统测试是不同范围。

本目录、`.github/workflows/` 与 `test/ci/` 受 CI change guard 保护。探索提交不代表流程评审或完整验收完成。

## 观察 MR 的 Full-only 变更

在干净的 MR 合并候选 checkout 中，以实际 base SHA 执行：

```bash
read -r -p "Base SHA " base
npm run test:changed -- --base "$base" --dry-run
npm run test:changed -- --base "$base"
```

输出记录 base 和候选、每个文件的选择原因及平台。dry-run 只生成计划。直接执行会在当前平台构建并验证选中的文件，输出逐文件实际用例数和剩余平台。使用与现有 CI 相同的 Node 及浏览器依赖，含浏览器的套件需要先安装 Chromium。

dry-run 的退出码 0 表示计划有效。实际执行的退出码 0 表示合法空集或全部计划任务有通过证据，1 表示测试失败，2 表示计划不确定、需要补证或仍有未执行范围。中断沿用文件 runner 的信号退出码。删除、未映射文件、runner 与通用配置明确列为待补证。Windows 打包变更需在候选版本运行 `ci.yml` 的 **Windows packaged CLI shells** 作业，由它安装打包产物并覆盖四种 shell。

GitHub 的 **Changed Full-only test observation** 工作流接受一个 PR 编号，固定该 PR 的合并候选及父提交并汇总各平台和套件的实际结果。检查是按需启动的独立观察，Full CI 和合入门禁继续使用原有记录。

### 首次发布验收

合入前可验证选择器、运行器、候选身份检查与汇总，也可在独立验证分支运行固定样例。正式手动入口需要工作流已注册在默认分支。发布后选一个打开、可合并且只修改一个 Full-only System 测试文件的 PR。

```bash
repo=billtenor/memsphere
read -r -p "PR 编号 " pr
gh api "repos/$repo/pulls/$pr" --jq '{state,mergeable,base:.base.sha,head:.head.sha,candidate:.merge_commit_sha}'
gh workflow run changed-full-tests.yml -R "$repo" --ref master -f "pr=$pr"
gh run list -R "$repo" --workflow changed-full-tests.yml --event workflow_dispatch
```

记录运行链接、API 返回的 base、head 和试合并 SHA，并核对 `changed-test-plan` 和各平台的 `changed-test-result-*`。候选的两个父提交须按顺序对应 base 和 head。样例应只列这个测试文件，三个平台各有一份匹配候选的真实执行回执，最终汇总通过。候选变化、执行缺失或取消须产生未完成结论。工作流运行本身的分支 SHA 属于调度所用的 `master`，测试对象以计划和执行回执里的候选 SHA 为准。

Windows 打包另用一个只修改 `test/packaged-cli/windows-shell-smoke.cmd` 的候选。确认观察输出要求补证并返回未完成。要补齐覆盖，先固定指向同一合并候选的验证 ref，再用现有 `ci.yml` 手动入口以 `profile=full` 运行。核对 Actions 的 `headSha`，记录 **Windows packaged CLI shells** 的打包安装步骤及 PowerShell 5.1、PowerShell 7、CMD 和 Git Bash 步骤结论。普通系统作业的回执不计作打包覆盖。

### 失败停用与恢复

如观察机制误报通过、错配候选或持续因自身故障不可用，保留运行链接与回执并停止使用该观察结果。有仓库操作权限的维护者可执行 `gh workflow disable changed-full-tests.yml -R billtenor/memsphere` 停止新调度。停用后，在途工作流仍会运行。需要终止时，先按名称和运行 ID 确认归属，再对该观察运行执行 `gh run cancel "$run_id" -R billtenor/memsphere`。原有 CI、CI Guard 与合入规则继续生效。

修复和回滚沿用仓库现有审批。修正缺陷后使用 `gh workflow enable changed-full-tests.yml -R billtenor/memsphere`，再执行首次验收用例核对实际结果。真正的测试失败或预期的人工补证按该候选继续处理。 [GitHub 停用与重新启用工作流](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)
