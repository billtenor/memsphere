# CI 测试执行与门禁

## 必须守住的边界

测试按用户可观察契约和真实运行边界选择。删除、合并或下沉必须说明重复保护及覆盖代价；不得为隐藏失败而删断言、跳过测试或放宽验收。保留教程安全规则、数据发布/回滚、权限、并发与原生文件/进程保护。

`npm test` 仍构建并运行`test/` 下递归发现的全部 `.test.ts`（含 `test/ci/`），每个文件使用独立临时 MEMSPHERE_HOME，文件内部串行；`--test-concurrency=N` 控制文件进程数。`--results=<path>` 或 CI_TEST_RESULTS 保存计划与实际结果。失败不停止其他文件，不转换为成功。`pretest:ci` 每个测试job构建一次，Windows安装包使用 `npm pack --ignore-scripts` 复用该job产物；不跨OS共享dist。各平台测试job与Windows打包job在runner.temp启用Node 22原生编译缓存，供该job的重复Node/CLI子进程复用编译结果；不缓存测试状态、不复用MEMSPHERE_HOME、不跨job共享缓存。

## 默认 PR

统一 Node 22，Linux 固定 Ubuntu 24.04。当前矩阵以 `scripts/ci/README.md` 为准：default 在 Linux 运行全部层级（单元、模块、集成、系统、端到端），在 macOS、Windows 运行单元、模块和 OS 契约集成；macOS、Windows 的普通集成、系统和端到端层仅在 full 运行。系统层只在 full 运行时，破坏系统测试的改动一定要到合入后才暴露（此前 40 次 master full 中有 3 次三平台系统层同时失败），因此 Linux 的系统与端到端层进入 default；macOS、Windows 的系统层留在 full，避免每个 PR 成倍变慢，只在某个平台失败的系统用例应下沉为该平台的 OS 契约测试。

测试文件按业务职责组织（目录、层级后缀和文件内用例）；CI 作业只是执行容器，按执行策略（平台、profile、时限、是否需要浏览器）分组，组内按容量分片，不要求一个职责对应一个作业。macOS runner 最稀缺且小作业的准备开销占比最高，OS 契约集成作为一组 1 片（按 `test/platform/README.md` 的规则逐条用例归属后，实测测试步骤约 140 秒、整个作业约 180 秒，按慢 runner 约 1.5 倍估算仍在 5 分钟内），普通集成（仅 full）作为一组；Linux 的全部集成在 default 与 full 中执行策略相同，作为一组分 6 片（集成文件耗时短，按 master full 实测逐文件耗时模拟，最慢分片约 68 秒，名额让给 Linux 系统层）；Linux 系统层在 default 和 full 中都分 7 片（同样模拟，最慢分片测试约 171 秒，3 片时为 317 秒），Linux 作业总数保持 16 个。实测（PR #201 的 default，单独运行）最慢的 Linux 系统分片作业约 260 秒，超过 macOS OS 契约集成作业（约 161 秒），成为 default 中最慢的作业，default 整体由约 2–4 分钟增至约 4.5 分钟；轮转分片会把重文件分到同一片，单个最重的系统测试文件约 142–146 秒，是增加分片也压不下去的下限；Windows 较慢，在测量分片均衡前仍每个职责一个作业。分片对排序后的选集轮转分配，不按耗时平衡，分片数需为不均衡留出时限余量。每个文件在适用平台只运行一次；空分组不创建作业。Chromium 安装依据每个作业的实际选集自动计算。平台专属用例仍由测试代码声明适用条件，其他平台记录 skip。

测试发现、分类、矩阵与覆盖回归均受 CI change guard 保护，新增普通测试不需要编辑 CI 文件。full 保持三平台全量验证。

两个 profile 保留不同的触发、取消、门禁和时间标准：default 中单元、模块、集成 job 上限为 5 分钟，Linux 系统与端到端分片为 10 分钟；full 中与 default 相同的平台/套件保持相同时限，仅 full 新增的作业（macOS/Windows 普通集成、系统与端到端分片、Windows 打包）为 30 分钟；其他辅助 job 保持现有超时。整体排队时间不作为测试失败条件，测试失败或 job 超时均不得视为通过。

### 升级测试的契约与层级

升级覆盖按职责分层，不通过扩大 job 时限或固定等待降低失败概率：

| 契约 | 验证位置与范围 |
|---|---|
| 项目选择优先级、目标缺失、参数错误 | project-upgrade-routing 使用真实命令树和最小登记信息，在资源预检处停止；真实子进程升级成功路径由 project-upgrade 保留。 |
| 模型元数据刷新、原注册身份与用户内容保留、幂等 | model-upgrade 验证模型子系统；project-upgrade 保留模型/Memory 两阶段状态、部分更新、失败与重试，不重复整套元数据断言。 |
| 专用候选保护、冻结范围、过期基线、合入与回滚 | system-upgrade-changeset 使用一个目标 Memory 和真实 Git 构造 Store，不安装无关模型与发行 Memory；16 个普通写入入口仍在两种 Store、两个 worktree 中验证具体拒绝原因及不变性。 |
| Embedded 工作区准入 | system-upgrade-changeset 覆盖主工作区、detached HEAD、脏 Memory、缺失 master；project-upgrade-embedded 以脏 Memory 验证 CLI 在任何模型写入前拒绝。 |
| 历史发行身份识别与安全删除 | legacy-general-task-upgrade 穷举历史 manifest 的全部身份/摘要；Managed、Embedded 端到端清理各按不同目标路径取代表，保留删除结果、专用记录、原 worktree 隔离与定制内容保护。不对同一路径的每个身份重复完整升级。 |
| 多个候选互不破坏 | 两种 Store 均验证候选可校验、放弃一个后另一个仍 active、可校验且目标内容保留；仅记录数量不足以证明该契约。 |

CLI 边界、真实 Git/worktree、失败回滚、用户定制内容与重试保护仍由集成测试承担；缩短的前置构造不宣称覆盖项目创建或安装，这些行为由对应套件验证。

### 测试取消与进程回收

`run-tests.mjs` 收到 SIGINT、SIGTERM 或 SIGHUP 后停止调度，回收它已启动的测试进程树，再删除临时 Home 并保存已有结果；取消分别以 130、143、129 返回，不会误报成功。正常执行不扫描进程表，也不增加 worker 数、job 或测试执行期限。

POSIX 上每份测试拥有独立进程组；取消时通过进程树快照识别 Playwright 等另建的进程组，只向本次 runner 的组发送信号。保留最多2秒的退出清理窗口，仍存活的进程组强制回收，并确认已退出。Windows 没有进程组和轻量的进程表，不做进程树快照：对 runner 持有的每个测试进程执行 `taskkill /T /F`，在根进程仍存活时沿父子关系结束整棵树（含浏览器），再在持有的进程句柄上确认退出。清理窗口只用于取消回收，不是工具或测试执行超时。

文件执行次数和相对 full 的执行降幅仅作观察数据，不作为通过门禁；新增测试不应因文件数量增长而被拒绝。default 中单元、模块、集成 job 上限保持5分钟，Linux 系统与端到端分片为10分钟，仅 full 新增的测试和 Windows 打包 job 上限为30分钟；其他辅助 job 保留现有不超过5分钟的上限。执行时限由 GitHub 原生 job 超时控制，仓库测试保留对应配置断言。full 完整覆盖、default 在 Linux 完整覆盖并在 macOS/Windows 固定排除、同一平台不重复执行的校验继续保留。

`test/ci/platform/process/test-runner.integration.test.ts` 使用原样 runner 副本与真实 Chromium 验证正常完成、SIGINT 取消及并发 SIGTERM 取消。受控 HTTP/IPC 握手确认浏览器和拒绝正常退出的子进程已经启动；取消后 POSIX 通过 OS 进程表检查所有已观测后代均退出，Windows 检查各 fixture 上报的进程（测试进程、包装进程、浏览器、顽固子进程）均已退出；同时确认后续测试未调度、临时 Home 已删除。测试不依赖固定 sleep。Windows 用受控预加载 IPC 触发同一信号处理器，实际树回收仍执行原生 Windows 路径；不把它描述为 Windows 控制台按键测试。

### daemon 测试职责审计

按 `memsphere-repository-testing-rules`，非被测前置状态应优先用 Store/API 构造。daemon 通知测试原先逐例通过 CLI 创建 graph Run、上报候选、准备 Human 票，重复演练了非被测流程；现通过 Graph API、CommandState Store 和 Review API 准备这些状态。真实 CLI wait、身份拒绝、并发登记、显式重试与真实 daemon/queue 子进程继续执行，通知内容、目标会话、幂等和失败结果断言保持。Run start/report/Continue 绑定的真实 CLI 保护由 `procedure-graph-cli.test.ts` 保留，未以手写夹具取代该边界的专门测试。

通知测试通过 Review API 创建并完成受控 Agent assignment，不再启动 ACP Reviewer 或其工具链。这里保护的是 Memsphere 的等待登记、通知格式、目标会话、失败可查询、显式重试和任务历史；外部 Agent 的正确性不属于本仓库职责。Memsphere 的 ACP 适配行为由 `agent-review.test.ts` 等专门测试使用受控协议端点验证，不在通知测试中重复覆盖。

首次通知与显式重试各自保护一个契约。已可返回结果的 Runner 决策、会话绑定冲突的目标 Run 通过域 API 准备。夹具复用自己打开的模型服务读取当前 Store，不缓存 Review 结果，也不跨用例共享可变服务。通知测试的 daemon 以真实 CLI `daemon serve` 作为可直接持有的子进程启动，清理等待其 exit 事件后才删除目录，不再轮询 PID 或读取 `/proc`。CLI 自启动和 restart 仍由专门的 daemon/View 生命周期用例覆盖。

持久化任务状态通过文件变更事件唤醒后重新读取；监听先于首次读取注册，避免遗漏读取期间发生的变更。事件本身不代表任务成功，不依赖固定 sleep、轮询次数或扫描周期；等待仍受原用例期限约束，不增加测试或 CI 超时。

同步等待用真实 CLI 与受控待决轮询握手验证：先确认已经读取到待决 Agent 状态，再完成评审并释放轮询，断言返回结果且不登记异步任务。通知终态写冲突用受控 queue 握手验证：发送被观察到后由第二个真实 Store 写入推进 revision，再释放发送；daemon 必须暴露写冲突并停止自动投递，重启后记录结果不确定且等待显式恢复。两者不以固定时长或 `finished === false` 推断协作状态。

daemon 控制鉴权测试继续通过真实 socket 验证越权请求被拒绝且实例不变。浏览器滚动测试使用 locator trial click 重新定位重渲染后的按钮，保留页面与弹窗滚动隔离断言。

Run 锁与 View 读取测试的模型、Store 和服务初始化移至 `beforeEach` 夹具阶段，各用例继续拥有独立目录与服务；业务操作仍在原5秒/10秒等超时内验证。初始化不是锁绕过契约，不应消耗其测试主体时限。真实文件锁占用、跨服务 CAS 竞争、失败注入和恢复断言保留，不改为共享可变 Store，也不放宽CI job预算。

并发 CLI report 的 `STEP_FINISHED` 失败不是应放宽的测试预期：已提交产物后，自动进入下一 Step 使用的快照可能过期。提示生成遇到该目标已完成时，返回读取当前 Run 状态的命令；不使已持久化的提交误报失败。用小范围提示测试确定性覆盖此竞态与其他错误原样传播，真实并发 CLI 测试继续保留原有错误白名单、产物数、完成状态和完成序号断言。

## 合入 master / 发布前完整检查

每次合入master（push master）自动运行full，不再配置每日schedule。GitHub Actions的CI工作流支持手动选择ref和profile（default/full，手动默认full）：

```bash
gh workflow run ci.yml --ref <branch-or-tag> -f profile=full
gh run list --workflow ci.yml --branch <branch>
gh run watch <run-id> --exit-status
```

必须核验run的head SHA为目标提交；仅看到某次历史full通过不足以证明当前版本可发布。发布前待发布SHA必须具备成功的full记录，失败或缺失不得声明可发布。当前没有自动发布流水线，此项是维护者的发布要求，不宣称已建立平台强制发布门禁。

full 按层生成作业（当前矩阵以 `scripts/ci/README.md` 为准）：单元、模块、集成（macOS、Linux 按执行策略分组并分片，Windows 按职责分作业），系统层按平台分片（Linux 7、macOS 2、Windows 4），再加 Windows 打包。每个OS对所有保留文件恰好执行一次；各作业按 runner CPU 数并发文件，仅 full 新增的作业采用30分钟有界超时，full汇总job采用5分钟。系统层分片前单个 Windows 作业需21–30分钟，分片使单个作业回到明显低于时限的范围，但不减少总计算量；总量由测试设计控制，并由 full 的耗时观察报告暴露增长。`Full cross-platform regression`必须等全部测试/打包成功才成功。

default按PR号或ref分组，继续取消同目标旧default运行。full按run ID独立分组且不取消，保证连续master push不会挤掉旧pending full，与default互不取消。bootstrap独立，不能提供full证明。合入后 full 验证实际 master 提交，失败阻拦后续 PR，修复PR可手动验证其自身full再解锁。无合入时不主动检测依赖或runner变化，仍可手动触发full。full触发自身失败也必须处理。

## 本轮删减审计

基于master332b562（PR104合入），未修改产品行为或教程安全规则。

| 删除的独立用例 | 剩余保护 / 接受减少的约束 |
|---|---|
| view-host：document boots the builtin Module instances in catalog order | 启动metadata、locale、runtime、routeGrants、messages及SDK import-map断言合并到同文件真实HTTP的serves Host/SDK/Runtime用例；实际加载、失败与Retry保护保留。去掉特定内联源码调用名匹配。 |
| view-shell-layout：resizers expose separate accessible handles with bounded widths | aria边界断言迁入view-responsive的真实拖动、键盘、持久化与复位用例。 |
| view-shell-layout：Project Home and Project switching expose separate accessible controls | Home链接、独立菜单和无障碍属性断言迁入view-project-switch的真实导航和并发隔离用例。 |
| view-style-contract：share one canonical Procedure flow renderer | shared renderer样式边界检查并入官方样式用例；保留Memory/Run的嵌套流程及Human标记行为回归。接受不再锁定内部import、函数名和旧CSS名；不改变共享实现。 |

`product-positioning.test.ts`保持原样，尤其教程发布授权与系统/挂载Memory保护等独有安全规则。系统Memory API分类用例从view-responsive迁至无浏览器的view-browser HTTP集成，保留改名路径、system/user分类及响应字段断言，避免为fetch API启动浏览器及庞大Run fixture。

布局检查由60个几何点减为18个精确tuple，ChangeSet意见栏和扩展包交互仍单独保留：

- en/light：四类Memory和Run五路径分别1280px（5点）。
- en/light：长Concept、Procedure、Run三路径分别821/820/390px（9点）。
- en/light：Procedure和Run分别2560px（2点）。
- zh-CN/dark：Procedure和Run分别1280px（2点）。

原对称留白、主题Token、无溢出、宽屏利用和意见堆叠断言保留。接受不再每类Memory×主题×宽度全组合；测试验证18个tuple无重复。用例数量、文件数和几何组合分开计量，不能互相充数。

## PR full 健康门禁


| 界面名称 | 对象与职责 |
|---|---|
| `CI (full)` | Actions工作流运行，真正执行完整跨平台测试。 |
| `Update PR merge gate` | Actions工作流，查询测试结果并通过API更新PR状态；不跑测试。 |
| `Merge gate / full regression` | 挂在PR最新提交SHA上的Commit Status标志，不执行任务；GitHub保护规则要求它成功。 |

刷新任务的运行标题带事件来源，例如 `Update PR merge gate (master updated)`、`Update PR merge gate (CI completed)`、`Update PR merge gate (PR opened)`。同一工作流会被不同事件启动多次，每次都按实时事实刷新所有开放master PR，不读取另一次刷新任务的结果。default CI事件也会产生工作流运行，但脚本直接退出，不发布门禁状态。刷新job名 `Publish merge gate status (no tests)` 与PR状态名刻意不同。

新建普通PR时，default CI测试该PR；同时PR创建事件启动门禁刷新。状态最初不存在，必需状态缺失会阻拦合入；刷新脚本先通过API写pending，再查询当前master提交对应的full（或PR自身最新head的full），最后写success/failure/pending，必要查询失败写error。master变化会触发新刷新，撤掉其他PR保存的旧绿灯；master full结束的completed事件再次刷新这些PR。无需重跑其他PR的default CI，就能更新它们的合入门禁。查询/写入使用[GitHub Commit Status API](https://docs.github.com/en/rest/commits/statuses)，状态记录与真正执行测试的任务在PR检查区中并排展示。

状态 `Merge gate / full regression` 是master ruleset的必需检查，绑定GitHub Actions app15368，保留其余保护且不额外要求PR更新到master。发布器只查GitHub API并发布commit status，不安装项目依赖、不构建、不执行PR代码或构建Artifact。`pull_request_target`、master push、CI full requested/in_progress/completed和手动刷新均从master可信代码读取实时事实，刷新所有开放master PR，事件乱序不会直接复用旧事件结论。

| PR当前head最新full | master最新提交full | 结果 |
|---|---|---|
| success | 任意 | success，修复解锁 |
| 排队/运行/重跑 | 任意 | pending，等待 |
| 非成功 | 任意 | failure，拦截 |
| 无 | success | success |
| 无 | 排队/运行/重跑，或新master提交尚无full登记 | pending，等待 |
| 无 | 非成功或无有效full历史 | failure，拦截 |
| 任意 | 必要API/身份查询异常 | error，重试可信刷新 |

full限定本仓库固定CI workflow335696122，profile标记及实际full汇总核证；default中的skipped汇总不算full。成功必须run和full汇总均success；取消、超时、neutral、skipped、汇总缺失等不会放行。最新按created_at/run ID和当前attempt；重跑期间pending，保留前次失败作审计，绝不回退更旧绿灯。当前PR head改变后，旧head full不能解锁。master则必须匹配实时最新SHA，不能借合入前的绿灯放行。

恢复命令（修复PR每次更新后需对最新提交再跑full）：

```bash
gh workflow run ci.yml --ref <repair-branch> -f profile=full
gh run list --workflow ci.yml --branch <repair-branch>
# 已部署后可信手动刷新；通常full状态事件会自动刷新所有PR
gh workflow run full-health.yml --ref master
```

API读取失败时发布error；状态写API本身故障时工作流失败并暴露无法刷新，不能保证服务故障期间阻拦。事件/API从触发到状态更新存在传播窗口，此机制不承诺与点击合入原子同步；需要绝对串行合入须另外采用merge queue。本门禁证明master已知健康，普通 PR 由三平台按默认选集运行的 default 检查保护；Linux default 和三平台 full 覆盖全部测试文件。

### 敏捷流程中的 CI 跟进与合入

master full 检查已合入代码，不作为当前分支验收依据；当前分支只按自身适用 CI 验收。`Merge gate / full regression` 是 master 分支健康门禁，用于防止已合入代码的问题继续扩散。master full 排队、运行中或尚未登记时，该门禁保持 pending，GitHub 禁止合入；失败时也禁止合入。PR 自身显式 full 的既有修复解锁机制不变。

PR 状态说明先写明“master full 检查已合入代码，不作为当前分支验收依据”；运行中补充“运行中，暂不可合入”，失败时补充“已失败，暂停合入，防止问题扩散”。刷新期间显示“正在刷新 master full 合入门禁；当前分支仍按自身 CI 验收”。这些文案不改变 pending、failure 的合入限制；PR 自身 full 的说明仍以 `PR full` 标识。发布器从 master 加载，文案在本 PR 合入后生效。

`check_ci` 只判断实际验证当前 PR 的检查，不因 master full 或 master 分支健康门禁未通过而返回 true。PR 自身适用的 full 检查仍须跟进。

PR 自身检查通过后，继续完成技术与产品验收。交接报告单独说明 master full 和合入门禁状态：master full 未完成时注明“本轮验收完成，等待 master full 通过后合入”；失败或查询异常时说明不能合入的原因。Agent 不持续轮询 master full，不因此修复本分支或重复验收；Human 在 GitHub 合入门禁满足后操作合入。

合入后，Agent 核验 PR 已合入 master、本轮改动完整纳入，再清理本地分支。`cleanup` 不查询、等待或重跑合入后的 master full，也不以其状态决定核验是否通过或是否清理分支。

已启动 Run 的冻结 Memory 不随本次流程修改自动更新。

### 首次安装与回滚

发布器必须先进入默认分支才能自动触发；首次安装采用现有CI工作流受控bootstrap。维护者在Human架构/成果正式验收、精确head default/full/Security全部通过及只读dry-run成功后，先从最新ruleset追加必需context、Actions身份，保持全部现有规则和bypass设置；新增规则固定strict_required_status_checks_policy=false、do_not_enforce_on_create=false。此时验证required context尚未到达导致PR被阻拦，再由owner显式运行：

```bash
gh workflow run ci.yml --ref <reviewed-branch> -f full_health_bootstrap=true -f reviewed_sha=<exact-reviewed-head>
```

bootstrap要求owner workflow_dispatch，reviewed_sha等于实际运行github.sha，checkout精确SHA；仅轻量发布，无构建，且不能被识别为full。脚本检查master尚未安装正式发布器，已安装即拒绝bootstrap。依据真实当前head full成功发布状态，回读确认github-actions身份、required满足与PR恢复；不能伪造失败full来验证生产。首次真实接线验证仅missing→真实success，失败full路径由策略及本地HTTP集成覆盖；自动事件合入master后才生效。bootstrap到合入之间由Runner重查实际head/full，不声称已部署自动刷新。

激活异常时只撤回本轮新增context和对应来源，保留全部既有及并发新增规则，回读确认；修复后重试。不移除其他保护，不把回滚当成完成。首次master full历史建立前，无自身head full证明的其他PR保守阻拦；可手动master full，或本次合入后的push full建立证明。


### 从旧名称迁移

旧context是 `Full health / master`，旧发布工作流显示名是 `Full health`；工作流文件路径 `full-health.yml` 保持不变。历史Actions运行及旧提交上的状态记录仍可显示旧名，不能把它们当作新任务；新名称用于后续发布。初始化运行现在显示 `Initialize PR merge gate`，历史 `Full health bootstrap` 同样被明确排除在full证明之外。

迁移需要维护者按顺序完成：

1. 合入改名PR前确认旧required context仍为Actions15368，保留全部原保护；设置仓库变量 `FULL_HEALTH_PUBLISH_LEGACY=true`。新代码未合入时，线上旧发布器继续正常工作，改名PR仍由旧门禁验收。
2. 合入后新发布器从可信master执行，临时向旧context和新context发布相同状态。撤旧分阶段进行：先对所有PR写旧context pending，再对所有PR写新context pending；即使某一笔失败，也继续尝试其余独立的撤旧写入，每笔仅尝试一次。撤旧阶段有任何错误就整体失败，全部成功后才查询事实。新context写入失败时所有可写旧门禁已等待，不会留下后续PR的旧绿灯；不自动重试。若旧context写服务本身不可用，无法保证撤销旧绿灯，与原有API不可写边界相同，不能声称此时仍能强制拦截。
3. 手动可信刷新并检查新状态确实由 `github-actions[bot]` 发布，和旧状态的SHA、结果、full目标链接一致。读取最新ruleset，将旧context原位替换为 `Merge gate / full regression`，保留Actions15368、其他required checks、strict策略、bypass和全部其他规则；不通过先删除保护再重建进行切换。
4. 回读规则及PR状态确认门禁生效后，删除仓库变量，重新运行可信刷新验证只写新名。已有旧提交上的历史状态仍可能显示；之后的新提交只使用新名。切换期间已启动的刷新可能携带旧变量值，待其完成后再作最终确认。

异常时保留双写和旧必需context；若已切换，则只恢复本次context名称，保留并发新增的其他规则。实际新状态与规则回读成功前不宣称线上迁移完成。发布脚本只持有statuses写权限，不修改仓库变量或ruleset；上述配置操作由维护者执行。
