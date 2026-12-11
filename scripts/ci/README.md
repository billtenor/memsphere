# CI 执行入口

测试文件通过目录自动发现和明确的层级后缀选取，不维护预计耗时表或逐文件运行名单。

PR 和手动运行的缺省选择为 default；显式选择 full 或向 master 推送时运行 full。

| 测试范围 | default | full |
| --- | --- | --- |
| `*.unit.test.ts` | Linux、macOS、Windows | Linux、macOS、Windows |
| `*.module.test.ts` | Linux、macOS、Windows | Linux、macOS、Windows |
| OS 契约 `*.integration.test.ts` | Linux、macOS、Windows | Linux、macOS、Windows |
| 普通 `*.integration.test.ts` | Linux | Linux、macOS、Windows |
| `*.system.test.ts` | Linux | Linux、macOS、Windows |
| `*.e2e.test.ts` | 有实际用例时在 Linux 运行 | 有实际用例时在 Linux、macOS、Windows 运行 |

Linux 在 default 运行全部层级，使破坏系统或端到端测试的改动在合入前暴露；macOS、Windows 的系统与端到端层只在 full 运行，以控制 PR 耗时。

理论模型包含 unit、module、integration、system、e2e 五层；当前建设前四层，e2e 尚无独立套件，也不新增占位作业。已建设的四层使用独立 CI job。OS 契约只由位置声明：集成文件位于 `test/platform/` 或 `test/ci/platform/` 下才在三个系统运行，没有其他声明方式。放进这些目录的依据是被测契约本身存在操作系统差异，逐条判定规则以 `test/platform/README.md` 为准；不能只因 fixture 使用文件、Git 或进程就扩大平台覆盖，混合文件按用例拆分。测试文件按职责组织（进程、跨进程锁、文件系统、Git/worktree、Memory 发布、回溯和 CLI 会话）；CI 作业按执行策略（平台、profile、时限）分组：macOS 的 OS 契约集成作为一组（1 片）、普通集成（仅 full）作为一组；Linux 的全部集成作为一组分 6 片；Windows 在测量分片均衡前仍每个职责一个作业（见 `ci-plan.mjs` 的 `shardedIntegration`）。每个文件在适用平台仅执行一次。

系统层包含产品 API、浏览器、真实命令树和完整后台服务功能验证；即使文件位于 platform 目录，也不会进入集成矩阵。Windows 打包 CLI/Shell 冒烟同属系统层，单独运行并测量。Linux 的系统与端到端层在 default 和 full 都执行，macOS、Windows 的系统与端到端层及 Windows 打包仅在 full 执行；只在 full 运行的系统与端到端作业名带“full only”。单台 runner 的 CPU 数固定，系统层按平台拆成多个分片作业（Linux 7、macOS 2、Windows 4，见 `ci-plan.mjs` 的 `systemShards`）：对排序后的选集轮转分配，每个文件在每个平台恰好执行一次，各分片文件数最多相差一个，不依据耗时表；只有含浏览器用例的分片安装 Chromium。分片数依据各平台相对成本和账号并发上限（macOS 名额最少）设定；Linux 系统层在 default 也运行，使 PR 的 default 整体多出约一分钟（实测约 4.5 分钟，Linux 系统最慢分片成为 default 中最慢的作业）；分片数在 Linux 作业总数保持 16 个的前提下尽量压低最慢分片，单个最重的系统测试文件（约 2.5 分钟）是增加分片也压不下去的下限。Linux 集成文件耗时短，少量分片即可，名额让给系统层。系统层不与集成职责分组合并；full 也自动发现实际的端到端文件，每个平台为该层单独生成作业，当前没有用例时不生成。完整 full 汇总必须确认全部已建设层级及 Windows 打包作业成功。

- `npm run test:unit`、`npm run test:module`、`npm run test:integration`、`npm run test:system` 分别构建后执行对应层。
- `run-tests.mjs --suite=unit|module|integration|system|e2e --list` 查看相应选取；默认 `regression` 只包含前三层，显式 `all` 才包含系统和端到端层。
- CI plan 拒绝未声明五种层级后缀的实际测试，并校验各系统在所选 profile 下没有漏跑或重复分配；full 将每个适用文件在每个平台恰好分配一次；default 在 Linux 同样分配全部文件，在 macOS、Windows 排除普通集成、系统及端到端文件。
- 作业时限由计划按行给出，同一平台/套件在 default 与 full 中相同：三个系统的单元、模块、OS 契约集成，以及 Linux 的普通集成限时五分钟；Linux 的系统与端到端分片限时十分钟（实测最慢约四分半钟，按慢 runner 约 1.5 倍估算约六分半钟）。只在 full 运行的作业限时三十分钟：macOS/Windows 的普通集成、系统/端到端，以及 Windows 打包/Shell。这些是整个作业的时限；保留用例已有的单项超时。
- 独立文件默认按 `os.availableParallelism()` 并发；保留每文件 Home 隔离、输出与归属进程清理。
- 不读取 `test-durations.json`、不按预计耗时排序。上传的实际 results JSON（含每个文件及每条顶层用例的实测耗时）仅供诊断和本次实测对比。
- full 结束后 `Test cost report (observation only)` 汇总本次各平台、各层的 CPU 耗时和最慢用例，并与最近一次成功的 master full 对比，列出新增的慢用例（≥10 秒）和明显变慢的用例（变慢 ≥50% 且 ≥5 秒），写入 job summary。该报告只用于观察，不是 `Full cross-platform regression` 的依赖，并以 `continue-on-error` 运行，不影响 run 结论或合入门禁。本地可用 `node scripts/ci/test-cost-report.mjs <当前结果目录> [基线结果目录]` 生成同样的报告。系统测试阶段包含 fixture 准备与清理；作业总耗时另计安装依赖、浏览器、构建及上传，不包含 runner 排队。
- 涉及真实浏览器进程清理的适配器契约会按需安装 Chromium；这与通过页面验证产品功能的系统测试是不同范围。

本目录、`.github/workflows/` 与 `test/ci/` 受 CI change guard 保护。探索提交不代表流程评审或完整验收完成。
