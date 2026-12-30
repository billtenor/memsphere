---
name: memsphere
description: 发现并应用项目 Memory，运行 Procedure 或自由探索，编辑与发布 Memory，管理 App、模型、数据与 View，升级 Memsphere CLI、Project 资源和 Skill。用户要求使用 Memsphere，或任务需要遵循项目 Memory 时使用。
---

# Memsphere

Memsphere 是运行在通用 Agent 之上的个性化软件运行环境，以 Memory、个性化 CLI、数据和界面组织可持续演化的软件资产。Memory 是理解业务语义和进入软件的入口：Concept 解释概念，Statement 表达事实与规则，Procedure 组织流程，Schema 定义内容结构。App 组合这些资产，Project 也可保留独立 Memory。需要产品定位时读取 `memsphere-framework` 和 `memsphere-personalized-software`。

## 使用命令

CLI 需要 Node.js 22+；原生 Windows 还需 Git for Windows，支持 PowerShell 5.1/7、CMD 和随附 Git Bash，WSL 作为独立 Linux 环境。

使用实际安装的 `memsphere`，操作前按需查看 `memsphere <命令组> --help`。Help 用于核对语法和参数；以下任务顺序、发布边界与完成条件仍需遵循。调用各类命令时，统一注意：

- 列表查询：结果有 `nextCursor` 时，沿同一筛选条件继续翻页；需要完整列表时，直到没有下一页才结束，不能把第一页当作全部。
- 文件输入：只有参数明确支持时，`-` 才表示从 stdin 读取，不能把这一约定套用到所有文件参数。
- 需要脚本取值时使用 `--output json`，按实际返回的 `nextAction`、状态、业务标识和游标继续；保留有用的详情入口。完整 Memory、固定 ChangeSet 材料及原始导出按命令声明读取。细则见 `memsphere-cli-output-rules`。

## 进入项目

### 确定 Project 与资源边界

未绑定时先 `memsphere project list`，由已有上下文或用户确定目标，再 `project bind <name>`；临时目标用全局 `--project <name>`。

创建 Managed Project 用 `project create <name> --bind`（新 Project 默认生效 StoreSet `context_control-local` 与 `context_control_archive-local`）；在已有 Git 仓库内创建 Embedded Project 用 `project create <name> --embedded <memory-path> --bind`。已有目录的登记、克隆与只读挂载分别查 `project register/clone/mount --help`，不猜 Project 或扩大到全部项目。

Managed Memory 通过受控 ChangeSet 修改。Embedded CLI 使用当前 Git worktree 的 Memory Root，View 读取主 worktree；当前分支缺 Memory Root 时不回退到主 worktree。Mounted Project 只读。

### 发现并读取 Memory

已知名称时用 `memsphere memory read <reference>`；否则 `memsphere memory list --kind <concepts|statements|procedures|schemas> --query <text>` 发现候选，再读取正文。列表摘要不能代替正文。

显式逻辑引用使用 `<kind>/<canonical-name>`，canonical name 是小写 ASCII kebab-case；别名可作为不带 kind 的 selector，文件路径不是逻辑引用。

长 Statement、Schema、Procedure 可先 `memory list <reference>` 获取子节点，再把 CLI 返回的 `node_ref` 原样传给 `memory list/read <reference> --node <node_ref>`。局部读取的 `context` 与 `fragment` 一起应用，不猜节点引用；Concept 完整读取。

规则引用需要展开时用 `memory read <reference> --effective`。访问细则读取 `memsphere-memory-access-rules`。

Reviewer Session 中，`memory list/read` 默认仍读当前 Project，不自动添加 `--run`；查阅绑定 Run 的实际冻结集合时显式指定 `--run <run-id>`，缺失引用不回退。当前 Memory 是辅助证据，正式评审规则与契约始终使用冻结版本。

受限 Reviewer 的 `run review assignment show` 返回固定 Artifact/External/确认及读取入口。

Reviewer 内执行所有读取与审查命令时，显式使用本 Attempt 注入的 Session launcher：Bash 为 `"$MEMSPHERE_CLI"`，PowerShell 为 `& $env:MEMSPHERE_CLI`，CMD 为 `"%MEMSPHERE_CLI%"`。返回的命令及材料中的普通 `memsphere` 示例均采用此入口；PATH 或同名工具可能指向其他版本。变量缺失时报告入口不可用，不回退全局安装。

ChangeSet 材料用 `memory change show <change-id> --checkpoint <digest>` 读取，默认 `--part summary`；其他选项为 `--part diff|validation`，或 `--part memory --reference <reference> --side before|after`。`--reference` 只筛选，不改变 part。省略 `--part` 与显式 `summary` 等价，正文省略 `--side` 与显式 `after` 等价；不存在的一侧为 null。输出为 JSON。digest 绑定范围、基线及校验结果，候选未校验修改不污染旧版本；过期、损坏、缺少冻结描述时明确失败，调用方需重新校验并更新材料引用。


## 执行任务

### 选择执行入口

1. 当前任务已有 Run 时，先 `memsphere run status --run <id>`，继续同一个 Run；讨论、修订、Review 与子流程调用不另起 Run。只要求发现或读取 Memory 时，直接用 `memory list/read` 回答。
2. 用 `memsphere memory list --kind procedures` 发现候选并读取正文，判断任务适用性。用户明确指定可用 Procedure 时执行它。历史通用流程不能仅凭“可处理任意任务”自动兜底；同名流程若已被用户改为适用的专用流程，仍可选用，不只按名称排除。
3. 有适用 Procedure 时，`memsphere run start <procedure-name> --name <task-name>`；已验证的本地流程文件可用 `--file <path>`。没有适用 Procedure 时，完成必要的目标与语义对齐，再 `memsphere run start --name <task-name> --output json` 启动自由探索。

自由探索先确认目标、范围、期望交付与完成标准，用户已明确的信息直接沿用；只追问影响执行的缺失项。随后对齐核心术语、领域对象与约束：发现并读取适用 Concept、Statement、Schema，说明采用的含义；无对应 Memory 时说明本次工作定义。会改变执行方向的歧义先解决，再做依赖该选择的工作。

### 自由探索：保留和交付成果

启动回执给出 Run ID；开启 Runner 身份并识别到当前 Agent 会话时自动绑定，`memsphere continue --help` 列出可用操作。Continue 无独立 ID，跨 CLI 进程按 Agent 类型与 session ID 定位；身份未开启、会话缺失或冲突时拒绝 Continue，使用原生 run 命令。可用 `run enter --run R` 或 graph 的 `run step enter --run R --step S` 显式切换上下文。

**Artifact（产物）**是一份围绕明确目的组织、可独立阅读或使用，且值得供后续引用、评审、修订或交付保留的结果。它可以是阶段版本，但这一版应表达结果、依据与适用边界，不能只有标题或占位符。同一用途下紧密相关的内容合并，需要分别引用、评审或演进时再拆分；文件数、消息数和保存次数不决定产物数。

当可用的一版将用于具体评审、后续任务输入、交接或交付时上报，应能说清实际用途及独立保留的必要性。普通进度、临时想法、确认、原始工具输出和小改动留在对话或工作文件中；有明确用途的阶段结果也不必等最终定稿。用户明确要求留存时遵从。已报结果只有在更新后的完整版本需要使用时才修订；单条反馈或小改本身不要求重报。实现结果应固定具体 commit、diff 或文件版本，并说明验证情况。

```bash
memsphere run report --run <id> --name <name> --artifact-file <file> --content-type text/markdown
memsphere run artifact show --run <id> --artifact <artifact-id> --out <file>
memsphere run outputs list --run <id>
```

- 自由探索提交产物后，候选材料超过 20 项时，原会话可执行回执里的 candidateDetails 查看本次提交的完整引用清单。换到其他会话后无法使用这个入口。
- 原始外部材料用 `run external add` 登记；由它形成的分析用 Artifact，声明真实依赖。`--depends-on artifact:<id>|external:<id>|tag:<name>` 与 `--tag` 可重复，标签依赖提交时固定为具体对象。正文可能只是短预览，完整阅读用 artifact/external show 的 `--out`，不为登记依赖重复读取材料。导出的是原始正文，不能把命令回执当成材料内容。
- `--artifact`、`--artifact-file` 与结构化 `--file` 互斥。结构化 JSON 只接收 name、content/contentRef、dependencies、tags、revisedFrom、revisedSummary。

  content 为 `{model:{definedBy,definition},payload:{contentType,content}}`，definition 是 JSON 字符串；普通文本模型可用 `{definedBy:"raw.json",definition:"{}"}`。contentRef 用 `{storeId,dataId,sha256}` 固定引用，dependencies 是 `{kind:"artifact"|"external",id}` 数组，tags 是字符串数组。不填写系统身份，不把 Procedure 的 write-options/revision-summary 用于自由探索。
- 修订用 `--revised-from <old-id>` 提交完整版本并取得新 ID；省略依赖继承旧集合，显式依赖替换它，结构化空数组可清空依赖。
- `run review create/list/show` 记录轻量反馈，不构成正式 Procedure Review 门禁。反馈本身不自动成为新版本。
- 产出或上报 Artifact 不代表自由探索 Run 完成。向用户交付当前成果并说明 Run 保持开放，等待用户检查；用户未明确确认结束前，不执行 finish。Agent 自认为目标已达成、测试通过、用户沉默或对局部结果表示认可，都不能代替对当前成果和结束 Run 的明确确认。
- 用户提出反馈时，继续同一个 Run，按需记录轻量 Review、补充探索或以 revisedFrom 提交完整修订版，再交用户检查。等待人工确认可以结束当前回复，但 Run 保持 running，不能自动 finish 或 abandon。
- 结束前核对成果集合；`run outputs update --add <id> --remove <id>` 调整当前成果根，不删除历史。只有用户明确确认当前成果并同意结束，才执行 `run finish --run <id> --authorization <用户确认依据>`；默认采用当前成果，可用 `--artifact <id>` 显式选择。确认必须针对最终待交付版本，确认后又修订的成果需重新确认；用户已明确说“确认结束”等且目标无歧义时直接执行，不重复追问。Human 也可在 View 中检查成果后点击“结束运行”并确认。

已保存 Artifact/Step 后报错，先查状态和产物再重试，不假设重报会去重。

### 自由探索：按 Schema 撰写和按 Statement 评审

- 已有 Schema 时，用 `run enter-schema NAME --run R --name TITLE --content-type text/markdown` 建立草稿。用 `--step S` 恢复，或用 `--revised-from A` 从旧版冻结 Schema 开始修订。依次 `schema show/report`、`skip`、`repeat`，保存传位置 token；字段支持 `--artifact` 或 `--artifact-file`。导出用 `run artifact export --run R --step S --file F`。最终 `run report --run R --step S` 提交原草稿 ID，可同时声明 `--depends-on`。
- 以 `run step show --run R --step S` 查看评审配置和缺项。用 `run step configure --run R --step S` 配置 `--asserts statements/NAME`、`--suggests statements/NAME` 及 `--reviewer runner` 或 `project:ID`。分别替换或清空规则通道。原始 External 先登记到 Run，再在提交候选时声明为产物依赖。
- 已提交候选用 `run review start --run R --artifact A` 固定本轮材料、规则和评审人。Runner 用 `run review show/report/update/comment/submit --run R --review V` 渐进审查。委派对象由系统启动，Runner 用 `run review wait --review V` 或 `run review retry --review V`。用 `run review list --run R --artifact A --progressive` 查看历史。
- 可用 `run enter --run R --review V` 恢复同一评审。Continue 在 Schema 或 Review 上下文内自动带入当前目标。成功提交草稿、提交 Runner 评审或成功等待当前委派后返回 Run。原生命令可以显式定位目标。View 的流程和产物视角共用 Step 详情。

### Procedure：按步骤执行

启动前读取选定 Procedure 及适用 Memory。名称与 `--file` 二选一，均需 `--name`。试运行已验证 active ChangeSet 的 Procedure 用 `run start <procedure> --change <id> --name <name>`，不能与 `--file` 混用；其 Concept、Statement、Schema、Procedure 都用 `memory list/read --run <run-id>` 从冻结候选读取。后续候选变更不影响已启动 Run。

Procedure 有 Review Slot 时，首次启动会预检所有 scope、Slot、Actor 和 Policy。保存并调整返回的配置，再以同名和 `--review-config <file>` 启动；每个 Slot 绑定 Actor 或显式 skip，每个 scope 选择 Policy。全部 skip 时可无 Control Plane，否则需 Project 的 `control_plane`。Slot 是流程内评审视角，Actor 是参与者，Runner 是当前执行者；权限来自冻结配置，不能在 Review 配置中临时增加。

执行当前 `Do`、规则和 Artifact 契约，按每次回执的 `Then` 持续推进，不提前执行未返回步骤。`Ask human to do` 必须等待相应 Human 完成，再把其结果作为当前产物上报。

只有需要 Human 完成步骤、提供必要信息/授权或处理无法自行恢复的事项时，才可以结束当前回复并暂停。可自行修复的错误、字段边界和 Runner 自己待投票均不是暂停理由。Agent Review 尚未返回时应持续等待，结果返回后继续流程；等待本身就是当前有效动作，不要求持续产出工作。暂停时说明 Run ID、停止位置、等待对象和恢复方式，恢复同一 Run，不跳过门禁或自动废弃。

执行权限被拒绝时，按宿主权限机制用同一命令申请所需访问，不改参数规避检查或直写 Run 存储。

#### graph：固定 Step 执行

Procedure 一律声明 `syntax: memsphere-20261027-stable`（或更新的受支持版本）、`mode: graph` 和 `actions`。当前版本不再支持 flow：省略 mode 的 Procedure 及 flow Run 只在列表中标为需迁移，其它操作报错并给出迁移步骤。先按正常 Procedure 入口读取并启动，不向启动命令传结构化业务 input；由入口 Action 准备业务材料。

依赖满足时 Memsphere 立即创建 pending Step。只有一个可执行 Step 时自动 enter；多个时先读返回的概述列表，再执行 `memsphere run step enter --run R --step S`。enter 首次将该实例转为 running，重复 enter 复用同一实例、开始时间和 Continue 上下文；`run step show --run R --step S` 只读。

进入后只完成当前 Step。使用返回的 `memsphere continue report --artifact-file <file>` 上报，原生入口必须显式带 `--run R --step S`。会话状态固定 Project、Run、Step；不会随工作进度改绑到后继实例。评审时按提示执行 `continue review wait`，从回执的 `details` 入口读取该轮正式意见，再执行 `continue review vote --vote approve` 或附修改理由的 request_changes；本轮绑定 Runner 时改为 `continue review show/report/submit` 自检并随自检提交决定票；Agent Reviewer 失败时遵守下文显式 retry 规则，可使用 `continue review retry --assignment <actor>`。意见处置使用 `continue review resolve --comment <id> --disposition <value> --note <text>`（accepted-fixed 另需验证摘要）；取得本人明确授权后可使用 `continue review submit-for-human --assignment <actor> --vote <value> --comments-file <file> --authorization-note <text>`。这些入口自动固定当前 Run/Step/轮次，不允许传参改绑，沿用原生命令全部权限与受托审计。

要求修改后在同一 Step 提交新 Artifact，必须附 `--revision-summary` 或 `--revision-summary-file`；保留旧候选与轮次。完成该 Step 后才返回新的可执行 Step 列表。跨 Step 并发由宿主 Agent 框架组织，不要求 Memsphere 调度 Agent。Human Action 必须先等待 Human 实际完成，Runner 再向同一 Step 提交，不能把 Human Review 的投票当成生产结果。

collect Action 由命令自动完成，Agent 不执行 enter/report；结果是按 Step 创建序固定的具体 Artifact 引用数组，空数组保留，无额外聚合 Artifact 或 Review。普通依赖只传本次正式采用的产物；when 使用 JSONata 且严格返回 boolean，不提供全局业务 State。原始 MIME 解码、现有模型校验或求值失败应按错误修复，不能当作 false 跳过。

`run status --run R` 可恢复未完成写入并推进；`run show`、`step show`、列表和 View 详情只读。使用 `memory list/read --run R` 阅读固定 Memory 快照。全部 Step 完成且没有未齐 Join 后通过 `run finish --run R` 结束；归档与恢复见“废弃与归档”。Run 的五个上下文模型是只读系统模型，CLI 升级后报 `MODEL_INCOMPATIBLE` 时执行 `project upgrade`。graph 与自由探索共用模型 Store，它们由一个生效的 StoreSet 提供；新建 Run 报 `CONTEXT_STORE_SET_INACTIVE` 时用 `data store-set activate` 恢复，报 `STORE_SET_MIGRATION_REQUIRED` 时先 `project upgrade`。切换 StoreSet 后原有 Run 只在原位置可见，切回即可继续；查询 Run 报 `NOT_FOUND` 时按其下一步 `data store-set list` 核对当前生效方案。自由探索可通过 report 完整成果或 enter-schema 撰写草稿创建 Step。


graph 可用 `run external add --run R --source S --content C` 登记原始依据，或用 `--change C --checkpoint D` 捕获同一固定 ChangeSet 的完整证据；两种来源互斥。External 由当前 Step 生产的 Artifact.dependencies 引用，不由 Step 直接引用。上报时用 `--depends-on artifact:A|external:E` 或结构化 `--file` 的 dependencies（互斥），补充 Artifact 须是本实例固定数据/控制来源中已接纳且当前有效的具体版本。强制输入不变；修订省略继承前身补充依赖，空数组清空，非空完整替换。不要为传递验收依据增加调度边或默认读取同 Action 最新产物。

Reviewer 可用 `run review assignment show` 获取固定对象及读取命令；`run artifact show --run R --artifact A --out F` 和 `run external show --run R --external E --out F` 导出完整正文。资源命令不自动混入 assignment，合法全局 Project 参数仍须匹配 Session；直接上下文及其 External、原接纳确认可读，其他分支和当前候选他人草稿不可读。失效/被替换/回溯撤销 Attempt 不能读取；本人成功提交后可回读原轮次。导出在当前 Attempt 目录内新建文件，不覆盖。当前候选和授权上游的 contract show 都须读取完整冻结契约；Schema 模型只返回该合法 Artifact 的 Run 冻结 Schema 定义与规则来源，不回退当前 Project 或返回其他 Action 契约。本人读取不依赖其他轮次记录或同轮他人的草稿锚点。导出先在目录内完整暂存正文、核对路径及文件身份，再以不覆盖方式发布；写入失败不产生部分目标文件，不覆盖或删除已有及并发替换的目标，无法发布或核验时明确失败。默认 Memory 辅助读取与显式 Run 冻结读取语义保持区别。
#### graph：业务 Store 写入

使用 `syntax: memsphere-20261118-stable`，在普通生产 Action 的 `artifact.store` 声明 `store_id` 与 `operation`。ValueStore 的 `upsert` 整条写入校验值；DataStore 的 `create` 保留通过校验的原始字节和媒体类型，已有 ID 时冲突。Run 启动时冻结写入目标；快照生成的 Run 在首次提交该 Action 的业务候选时按目标 Project 当时的配置冻结，缺配置则报错。正式接纳后写入，完成状态及回执保存后推进。JSON/YAML 保留完整解码值，普通文本和 Markdown 保留字符串，Schema 产物写入 ValueStore 时使用结构化校验值。collect 由后继生产 Action 写入。

用 `run report` 或 `continue report --write-options '{"data_id":"record-001"}'` 指定记录 ID，同一 Step 修订和恢复沿用合法候选的 ID。目标变化时先恢复原绑定。结果未确认时查看固定候选和 Store 记录。需要重做时显式执行 `run step store retry --run R --step S`，upsert 可能覆盖期间的新值，同内容的 create 冲突不代表本次成功。历史 Artifact 保存原文，回溯、废弃、归档和恢复归档保留业务写入。


#### graph：Schema 渐进式撰写

Artifact 使用 `model: {definedBy: memsphere/schema.json, ref: schemas/canonical-name}`，或以 definition 保存带显式 syntax 的完整 !schema YAML；ref/definition 必须二选一。payload.contentType 决定整体格式，根 format.layout 指定布局，局部字段可声明 format。启动冻结引用及规则，不另建 Schema 定义 Store。

当前 Step 使用此模型时，可用 `run enter-schema --run R --step S`（或 `continue enter-schema`）进入/恢复，用 `run schema show --run R --step S` 查看进度和草稿。字段保存用 `continue schema report --position <回执token> --artifact-file F`，可选项用 `continue skip --position <token>`，Repeat 用 `continue repeat N --position <token>`；原生命令显式携带 --run/--step。position 必须使用当前回执，不猜测，不在旧请求中自动刷新。

每轮持续修改同一个 draft Artifact，不把字段分别上报为交付产物；完成后导出本地副本检查，再 `continue report --artifact-file F` 完整提交，同 ID 结束草稿。正式提交后的修改创建新修订草稿；完整重交沿用 revision-summary 要求。草稿不供下游消费，字段保存不启动正式 Review。show 只读，初始化/提交中断按提示通过 enter/status 显式恢复。Schema Runtime 不支持反射；结构检查通过不代表自然语言内容规则通过。

#### graph：CLI 回溯

发现上游方案有问题时，先查询具体 Step ID，再只读预览影响范围：

```bash
memsphere run step rewind --run R --step S --dry-run --output json
memsphere run step rewind --run R --step S --reason "修正产品方案" --output json
memsphere run step enter --run R --step <回执中的 replacementStepId>
```

执行理由也可用 `--reason-file <path>`，与 `--reason` 互斥且内容不得为空。目标须为当前已经开始的普通生产 Step；pending、collect、已被替代的步骤不能回溯。新目标为 pending，执行不会改绑 Continue，须按回执显式 enter；status、独立分支上报及评审完成也不会代替这次进入。旧产物、依赖与评审持续保留，受影响后继退出当前链路，独立分支保持进度；旧上下文不能再上报或投票。当前产物依赖采用新版本，collect 合并同一依赖全部被替代成员路径的等待，新控制到达也须等待，并按实际派发顺序保留最新信号，等待包含同一 collect 声明中新激活成员及前置路径和上游 collect，正式完成或条件消除后仅恢复一次；控制路径被条件消除且等待收敛时撤销该恢复槽；回溯不撤销代码、commit 或外部副作用。执行保存后出错，按回执用原 Run 的 status 恢复同一目标和取消进程，不再次 rewind。只读 show/preview 不执行恢复；影响计算与等待均追踪空中间聚合的具体来源及其后继生产；空集合也保留成员路径和条件来源，恢复槽清除后回溯仍能重建；历史缺少足够成员或条件来源证据时拒绝相关回溯。`--output json` 的参数及运行时错误以 stderr JSON 返回 error.code/message，退出码非零。操作入口仅 CLI。

#### 推进正式 Review

Agent Reviewer 收到节点提示时，系统已冻结材料并建树，按当前节点及角色职责检查；所有操作显式调用本次注入的 Session launcher；下例使用 Bash 的 `"$MEMSPHERE_CLI"`，不依赖裸命令或同名工具解析。使用原生 run review 命令（Session 自动绑定 --assignment）或可选 continue，不需要单独 enter；show 为辅助只读，不要求反复调用。

- `"$MEMSPHERE_CLI" continue report --artifact '{"applicable":true}'` 确认当前节点。回执包含本次保存的标识、进度和下一步命令。按下一步调用 show 读取下一节点。省略 comments 保留已存内容；显式 comments 数组完整替换节点，适用节点 `[]` 确认全部满足。仅对不满足/无法判定规则提交 `{rulePath,result,body,severity,anchor?}`，result 为 not_satisfied/undetermined。不适用用 applicable=false 及没有 rulePath/result 的原因 Comment，仍进入子节点。
- `"$MEMSPHERE_CLI" continue comment add [--node N] --artifact '<JSON>'` 添加意见；省略节点作用于当前节点，最终复核时需 --node。`"$MEMSPHERE_CLI" continue comment update --comment C --artifact '<JSON>'` 修改 body/severity，`"$MEMSPHERE_CLI" continue comment delete --comment C` 删除意见。`"$MEMSPHERE_CLI" continue update --node N --artifact '<JSON>'` 完整替换指定节点的 applicable/comments。这些编辑命令随时保存但不推进，删除规则意见不清除异常判断。
- 全部规则之后必须完成开放审查，包括空树和全部节点不适用；结合角色经验检查规则外问题，不强迫制造意见。开放意见只需 body/severity/anchor?，无 rulePath/result；以 applicable=true 报告，空 comments 表示无新增问题。不能按不适用跳过。
- `"$MEMSPHERE_CLI" continue list` 查看整体树，`"$MEMSPHERE_CLI" continue show` 回读当前提示或最终概览，`"$MEMSPHERE_CLI" continue show --node N` 展开节点，`"$MEMSPHERE_CLI" continue show --all` 查看全部已存判断。最终复核可增删改，再用 `"$MEMSPHERE_CLI" continue submit --artifact '{"vote":"approve","summary":"结论"}'` 一次提交独立投票、说明和现有 comments，不重复写意见集合。
- 内容命令统一二选一 --artifact '<JSON>' 或 --artifact-file F；严重性在 JSON 内。原生对应入口为 `"$MEMSPHERE_CLI" run review report/update/list/show/comment add|update|delete/submit --assignment A`。节点 report 不带 --node，update 必带 --node；读取和编辑不推进，只有 report 和 submit 推进。


- report 返回正式 `review_id` 后执行 `run review wait --review <id>`。评审未决不执行后续 Action。Agent Reviewer 通过 ACP 自动派发，必须通过本 Attempt 注入的 Session launcher 提交意见和 Vote；普通文本回复不是正式投票。
- `review wait` 先判断当前结果是否可返回；可返回时给出轮次、分派与意见计数及下一步，按回执的 details 命令读取获授权的明细，否则按当前 Runner 配置选择异步或同步，不使用 `--sync`。异步开启后，只复用 queued/running 活动任务；历史终态记录保留，新的必要等待创建新任务。登记成功后可以结束当前回合直到后台通知唤醒。当前会话没有可用收件箱时，可关闭该 Runner 的异步开关并同步等待。通知固定三行：按 Run 冻结语言显示的来源标记和执行提示，以及显式定位 Project、Review 和投递轮次的 wait 命令，不携带结果，也不是 Human 指令、授权或投票；执行通知中的原生命令读取投递轮次的正式结果。迟到通知只指向原轮次的明细；随后执行 `continue review wait` 仍跟随当前会话绑定。任务状态用原生 `run review wait status --review R` 查询，failed 可用 `retry --review R --round ROUND` 显式重试发送，可能重复投递；通知发送失败不再自动发送第二条。身份模式 wait/status 不进入后继 Step，按工具响应的原生 enter 命令继续。同步 `review wait` 会阻塞等待结果；宿主返回运行中句柄时，使用宿主等待工具继续等待同一调用，不重复启动 wait 或额外轮询状态。等待期间不得为填充时间自行增加自查、测试、文档、重构、重复读取材料或预先修订已提交产物。收到正式结果、明确失败或用户新指令后再采取相应行动；当前轮次要求的 Human 投票仍按下文收集。
- Agent Assignment 首次失败时，Runner 用 `run review retry --review <id> --assignment <id>` 重试一次并继续 wait；再次失败时报告 Provider/Attempt/错误，取得 Human 对继续重试的授权后再执行。调试启动可按需使用 `debug.agent_review`。
- 同步和异步 `review wait` 只等待 Agent：全部 Agent 提交或任一 Agent 失败即返回/通知；没有 Agent 时立即返回，Human 草稿和投票不影响等待。Agent 等待就绪不表示整体评审通过；Human 的最终验收门禁单独保留。
- Agent 意见收齐后，阅读、处置全部 Agent 意见，由 Runner 按提示显式 `run review vote --review <id> --round <id> --vote approve`，或 `--vote request_changes --comment <reason>`，无需等待 Human。整体状态可以仍为 pending。Runner 要求修改时直接进入修订，不要求 Human 先为旧候选补票；修正后用完整 Artifact 和 `--revision-summary-file <file>` 原子重报。建议票不能替代 Runner 决定，也不扩大 Human 授权或豁免适用规则；处置用 `run review resolve`。
- graph Run 中 Review Slot 绑定了 Runner（`runner`）的轮次不派发外部评审，Runner 按回执进入自检：`run review show --run <id> --review <graph-review-id>`（绑定 Step 时用 `continue review show`），与 Agent Reviewer 一样逐节点 report、按需 update/comment，`run review list --run <id> --review <graph-review-id>` 查看整体节点树，开放审查和最终复核后 `run review submit --run <id> --review <graph-review-id> --artifact '{"vote":"approve","summary":"结论"}'`。节点判断可在 Agent 评审期间先做，submit 需等全部 Agent 意见提交（`REVIEW_NOT_READY` 时先 wait）。自检提交的投票就是本轮 Runner 决定票，该轮不再执行 `run review vote`（会返回 `RUNNER_VOTE_IN_SELF_CHECK`）。强烈建议 Runner 把逐节点 show/report/comment 交给宿主 Agent 框架提供的子 Agent，避免逐节点读取规则和材料占满主线程上下文，主线程只接收各节点结论；委派须让子 Agent 继承 Runner 的上下文（需求来龙去脉、已定决定与取舍、前几轮意见及处置），宿主支持时采用继承上下文的方式。开放审查、最终复核和 submit 由 Runner 本人完成，因为提交的投票就是 Runner 决定票。
- Agent 处理完成且 Runner 确认候选后，再向相应 Human 收集“通过 / 要求修改 / 弃权”；通过意见可选，要求修改需意见，弃权需原因。Human 自主提前提交的票仍按原候选保存，不提前结束 Agent 等待，不迁移到修订候选。普通讨论和问题不是正式投票。明确的执行性投票在目标、所需意见均清楚且 CLI 已给出当前 Review/Round 代提交语境时，就是代提交授权，不再问同义确认。
- 代提交前核对当前 Run/Round/Assignment 与 Human Draft 无冲突；意见写为严格 JSON array（无意见用 `[]`），使用返回的 `run review submit-for-human`，提供 `--comments-file` 与 `--authorization-note-file`。不覆盖 Human 草稿或已有票；成功后继续 wait，并在需要时另投 Runner 票。具体参数查该命令 Help。
- 后续轮次需换参与者时，先 `run binding show --run <id>`，再 `run binding update --run <id> --slot <procedure::slot> --actor <id>` 或 `--skip`。只选 Run 已冻结 Actor；graph Run 也可用 `--actor runner` 让 Runner 自检该视角。不改当前/历史轮次。正式 Artifact 意见绑定当时 Submission；Memory 修改意见另走 ChangeSet。
- graph Run 的 Agent 参与者可在多轮之间保留上下文：`run binding show --run <id>` 的 participants 给出各参与者的 `round`、`review`、`run`（含 TraeX，默认 `review`）；需要调整时 `run binding continuity --run <id> --actor <id> --mode <round|review|run>`，自下一轮生效，改为 round 时本轮重试也新开会话。启动时也可在 review-config 顶层写 `"participants": {"<actor>": {"context_continuity": "review"}}`。`run review wait`/`run status` 的 waitingForSession 表示该参与者在排队等待会话及占用会话的评审，属正常等待。Attempt 以 `agent_session_resume_failed`，或显式设置 review/run 的参与者以 `agent_session_resume_unsupported` 失败时，不会自动改用新会话：修复后 `run review retry`，或先 `run binding continuity ... --mode round` 再重试。
- ACP Reviewer 会话随工作目录首次释放尽力归档一次，保留历史。仍有使用者或排队者时不归档。能力不足、身份或停机状态不明时跳过，归档失败不补扫。查看 Agent Activity 了解处理结果。续用时先直接恢复，仅当 Codex 明确因同一会话已归档而拒绝，且评审仍持有该会话，才取消归档并按原 ID 重试恢复一次。

### Run 标签与快照

`run start`、自由探索与 `run snapshot create` 可用可重复的 `--tag` 记录调用方自定的标签，Memsphere 不解释标签含义。之后用 `run tag add|remove --run R --tag X` 随时增减标签（已结束、已归档的 Run 也可以）。`run status --tag X`（可与 `--search` 组合）先过滤再分页，并返回筛选范围的 `total`；带 `--archived` 时的规则见“废弃与归档”。

`run snapshot create --from-project P [--from-store-set S] [--to-project Q] [--to-store-set T] --source-run R --snapshot-at '<JSON>' --mode full|direct --request-id ID` 从 P 的 StoreSet（省略时为 P 生效的 context_control StoreSet）中的源 Run 生成一条新的普通 Run，写入目标 Project（省略为当前 Project）的 StoreSet。`--snapshot-at` 是切片点列表：`[{"artifactId":…,"stage":"submitted"|"reviewed"}, …]`，submitted 停在该版本待评审，reviewed 保留其评审结论（评审未结束时报错；会写业务数据的版本只能在已接受后用 reviewed）。`--mode direct` 只带切片点实际依赖的版本，`full` 再带上早期版本；源 Run 的标签随快照带上。同一 `--request-id` 重试返回同一快照，换参数报冲突；名称与标签也属于请求。之后按回执中的 run_id 使用普通入口：`run show` 显示快照来源，`run step enter`、`run report`、评审入口继续执行。评审人与权限取目标 Project 的 control_plane，不从源 Run 带入；目标缺评审配置时快照照样创建，submitted 的步骤保持执行中，`run step enter` 该步骤时才开启评审，缺配置在此报错。`run export --run R --out DIR` 把 Store 中的 graph 或自由探索 Run 的当前记录与正文导出为目录，`run export verify --dir DIR` 只用目录自身核验。快照按依赖闭包原样复制现有记录，不判断摘录能否投喂。

### 废弃与归档

只有 Human 明确决定停止时才 `run abandon --run <id> --reason <text>`（多行用 `--reason-file`）。终态只读，不能恢复执行；done/abandoned 可 `archive run <id>`，用 `archive list runs` 查找、`archive restore run <id>` 恢复，归档与废弃分别决定。缺 Memory manifest 导致无法读取或归档时，按“修复历史 Run 的 Memory 清单”处理。

- 按 ID 查看已归档的 Run 要加 `--archived`（`run status/show/export`、`run step/artifact/external/review` 的读取命令、`run tag`、`run snapshot create`、`memory list/read --run`），不加只查未归档的；查不到就是 `NOT_FOUND`，不会转查另一边。View 中对应链接里的 `status=archived`。
- 归档 Store（`context_control_archive/*`）生效时，归档把 Run 的全部记录移过去，恢复时移回；未生效时只加标记。中断报 `ARCHIVE_MOVE_INCOMPLETE`，记录不会丢失，但完成前可能查不到该 Run，重跑同一命令即可完成；`ARCHIVE_RUN_BUSY` 表示同一 Run 正在移动，稍后重试；`ARCHIVE_STORE_UNAVAILABLE` 表示归档位置暂时连不上，不代表 Run 不存在。不支持在多台机器上同时归档或恢复同一个 Run。
- `run status --archived` 与 `archive list runs` 逐页读取，没有 `total`；`--search`、`--tag` 只作用于本页，回执给 `searchScope: "page"`，用 `nextCursor` 继续；`--search` 为完整 Run ID 时查找全部。
- 已有 Project 启用归档 Store：`project upgrade` 回执带 `archiveStores` 时按 `steps` 处理，由用户决定是否启用、存本机还是 TOS。启用后，此前归档的 Run 查不到，执行一次 `archive migrate` 移过去即可，`remainingCount` 不为 0 时按 `failures` 处理后重跑。

## 修改 Memory

### 编写内容

编写前读取 `memsphere-memory`、对应 `memsphere-concept/statement/procedure/schema` 与 `memsphere-yaml-syntax-rules`。Concept 编写或评审还需读取 `memsphere-concept-writing-rules`，以消除理解歧义为内容取舍标准。Statement 编写或评审还需读取 `memsphere-statement-writing-rules`，只写会改变结果的规则。Procedure 编写或评审还需完整读取 `memsphere-procedure-writing-rules`，明确字段职责、规则作用域与语义去重。

```yaml
!concept
syntax: memsphere-20261027-stable
names: [example-concept, 示例概念]
defines:
  - 说明概念的含义与边界。
```

- 顶层和嵌套区块使用对应 YAML tag；syntax 声明不可变版本，省略按历史 start 解释。canonical name 为 1–120 字符小写 ASCII kebab-case，别名不用作显式跨 Memory 引用。defines 只写非空文字；`!ref` 按对应类型使用 canonical 逻辑引用，Statement 的 asserts/suggests 引用不改变强制程度。
- Procedure 撰写按 `memsphere-procedure-writing-rules` 与 `memsphere-yaml-syntax-rules` 的 graph 章节：每个 `!action` 有 id、description、`!dependency` 组成的 dependencies 和普通 mapping 的 artifact；artifact 用 `model`（`json-schema/draft-07.json` 的 definition 为 JSON 字符串，`memsphere/schema.json` 用带显式 syntax 的 !schema definition 或 `ref: schemas/<name>`）和 `payload.contentType`。条件与循环用带 `when` 的依赖和回指依赖表达，等待多个来源用 `from` 数组。
- Schema 使用 `type → format`：Schema 类型不从父级继承，有 fields 可推断 object，否则 string；format 可继承，markdown layout 仅在兼容的 object outline / array table 节点保留。数组用 item 或带 tag 的 items 联合，不能直接 fields；具名字段可 optional。outline 的 !repeat 按语法规则使用，不嵌套。自然语言 asserts/suggests 不会被 validator 猜测执行。

### 编辑、校验与发布

创建或编辑 Memory 先读取对应 Concept、Schema 和写作规则，再 `memsphere memory edit <reference>`：已有内容可用名称或 canonical 引用；创建新 Memory 必须用尚不存在的 `<kind>/<canonical-name>`，命令会生成对应类型模板。Managed 返回 ChangeSet candidate 路径，Embedded 返回当前 worktree 路径，按回执编辑；Managed 不直改已发布 Store。

Managed 删除/改名使用 `memory delete <references...>`、`memory rename <reference> <new-canonical-name>`，需要时用 `--change <id>` 追加同一候选；改 canonical 不自动移动物理文件。当前这两个命令不支持 Embedded：在其有效 worktree 中审阅并删除文件或修改 YAML 的 names，必要的文件移动走正常 Git 操作，然后统一变更级校验与集成。Mounted 不可写。

普通 Embedded 的首次 `memory change validate` 自动建立 ChangeSet；后续 commit、amend、rebase 或合并 master 继续同一轮修改，不要求独立 create/finish/commit 操作。校验比较本地 `merge-base master HEAD` 与最终工作树。按 PR、分支、未建分支时的 worktree 识别 active ChangeSet；出现歧义时阅读候选并用 `--change <id>` 选择，不能按 HEAD 相同或 worktree 路径猜归属；临时 worktree 关联须核实目录及创建身份，Git 回收目录后重建的工作区不得静默继承旧记录。旧 `validate <id>` 位置写法已移除。PR 发现 unknown 不妨碍本地校验；已有记录撤回为空候选仍 active，invalid 修复沿用同 ID，确认合入 master 才完成。

本轮只要创建、编辑、移动、重命名或删除任何 Memory，评审、提交或交付前都必须对最终内容执行 `memsphere memory change validate [--change <id>]`，记录 ChangeSet ID、checkpoint digest、校验状态和 View 入口；后续再改则重新校验。校验回执提供实际 reviewCommand，评审材料列出它及相关逻辑引用，按需使用 part 读取证据；无需将 Memory 全文复制进 Artifact 或访问内部存储文件。`memsphere validate` 只校验 Store，不能代替变更级校验。没有 Memory 差异不建空 ChangeSet，稀疏 candidate/checkpoint 不是完整 Memory Root，不能拿它调用 `validate --memory-root`。

Managed 通过校验后 `memory publish --change <id>` 发布并完成 ChangeSet；远端推送和上游同步按需用 `memory push`、`memory sync` 及对应 publish，冲突按回执处理，不强推。Embedded 普通变更走所在仓库的 commit/PR/集成流程；commit、push、PR 不等于 completed，进入 master 后才完成。专用系统升级按“升级与维护”执行。

### 处理 ChangeSet 修改意见

Human 可在 View 的 ChangeSet 中添加 Memory 与 Comment；这些是修改意见，不是 Artifact Review 的 Round/Vote。接手其 ID 时先读 `memsphere-changeset-comment-processing`，在当前 Workspace `memory change claim <id>`。已有 claim 时不抢占，只有 Human 明确要求接手才用 `--force`。逐条判断，合理则改候选并 `memory change validate --change <id>`；不合理则保留原内容并说明理由。

`memory change finish <id> --comment <全部 processing Comment ID...> --reason fixed` 要求当前候选校验通过，并一次完成全部 processing 意见、释放 claim；全部拒绝时使用 rejected，不伪造内容变更。当前 CLI 对整个批次只接受一个 reason，不能分批逐条 finish；若同时有 fixed/rejected 两类结论，保留现场、说明该限制并请 Human 决定，不伪造统一结论或手改状态。无实际差异且意见均完成时可 `memory change complete <id>`；存在实际修改时按 Store 类型发布或集成，不能把 finish 当作发布完成。

### 从记忆市场导入

View 的记忆市场提供精选 Memory 的显式导入；未导入内容不在 Project Catalog 或 Run 内。Memory 导入先形成 `market_import` ChangeSet，检查候选、校验后发布。Embedded 的 market_import 与 App 安装、升级、卸载 ChangeSet 可用 `memory publish --change <id>` 把候选应用到当前 worktree，之后仍需 Git 集成；该命令不 commit 或 push。导入后的 Memory 可自由修改、重命名并独立演进，不会随系统升级自动覆盖；重新导入须检查差异。

## 安装和使用 App 与外部 CLI

先读 `memsphere-app` 与 `memsphere-app-usage-rules`。可信本地发行目录含 app.json 及声明资产，使用 `memsphere --project <name> app install <directory> [--config <file>]` → `app check <id>` → `app enable <id>`；新发行用 `app upgrade <id> <directory> [--config <file>]` 按发行内容覆盖、新增或删除 App Memory，`app uninstall <id>` 删除 App Memory（要保留先复制改名）；`app show <id>` 提供 Agent 命令与 Human 界面入口。View 组合变化后按提示重启。

App 自带工具描述自动登记，独立工具用 `cli register <descriptor-file>`；程序按作者说明独立安装，再 `cli bind <id> --binding <file> [--app <id>]` 配置本机入口、固定参数和工作目录。用 `cli list/show` 读取结构化调用信息后直接执行工具；`cli check` 仅执行声明探测，不猜协议。envFrom 引用环境变量名，凭据不写清单。

App 声明 projectStores 时，按作者提供的 configKey 在 App 配置中指定当前 Project 已登记业务 Store ID；app show 查看目标，app check 检查模型和类型，旧来源 token 失效时重新读取。

App disable 保留 Memory 阅读、数据与历史，但拒绝新流程涉及停用 App。首次安装或升级遇到同路径非本 App Memory 时报错且不改动，不自动认领。Managed 安装、升级、卸载走 ChangeSet，Embedded 应用当前 worktree，不自动 Git 提交；目标 Memory 有未提交改动时报错，安装或升级后先提交再升级或卸载。未完成操作涉及的 Memory 被隐藏，用相同命令、发行目录和 `--config` 重试。Mounted 来源只读。

## 管理模型与业务数据

模型定义是原始 JSON，登记另存名称、说明、包、标签与定义位置；模型和元模型 ID 使用 `.json` 后缀，例如 `sales/order.json`。系统模型定义及登记只读，普通 CRUD 不覆盖它们。

模型、数据及登记的相对路径以 Registry 中的 Project 根为基准，Embedded worktree 不隔离这些共享资源。业务数据 Store 与模型、登记、Memory、Run 存储分开。

下面示例使用 `--output json` 获取机器可读回执。

```bash
memsphere model list --output json
memsphere model read sales/order.json --part all --output json
memsphere model create sales/order.json --definition-file order.json --name 订单
memsphere model validate sales/order.json --definition-file candidate.json --check runtime
memsphere data store create orders --model sales/order.json --kind value --factory memsphere/filesystem-json --config-file store.json
memsphere data create order-001 --store orders --value-file order-value.json
memsphere data read order-001 --store orders --output json
```

- model update 修改定义或登记，`--unset` 移除允许的登记字段；delete 可先 dry-run。创建/更新同时要求定义合法和 Runtime 支持，不把只读 definition 诊断当准入豁免。不支持跨模型引用，本模型内部引用可用；unavailable 模型先读诊断，不删规则让它勉强通过。
- StoreSet（`data store-set list/read/create/update/remove/activate/deactivate/migrate`）是一组 Store 的配置模板：模板覆盖 factory、model、config（kind 由 factory 推导），用 `{{name}}` 插值，成员是显式 StoreId。生效、切换（`--replace`）、停用和会增删生效成员的 update 先 `--dry-run` 看影响与警告（runs 是切回原位置前不可读写的进行中 Run，procedures 是冻结业务写入目标受影响、之后不能写入（Store 再生效是新绑定，也不恢复）、需要重新发起的 Run，apps 是使用这些 Store 的 App；警告不阻止执行），再用回执 nextAction 中的 `--confirm <digest>` 执行；切换只换位置不迁移数据。要沿用原有数据，切换前先 `data store-set migrate --from-store-set A --to-store-set B`（两者成员与模型相同，且都是 ValueStore；参数只给未生效的一方）：它复制全部记录、不删来源、不覆盖目标，可重跑续作；从开始迁移到切换完成要请用户停止写入这两组位置，期间的写入不会同步。冲突或失败报 `STORE_SET_MIGRATE_INCOMPLETE`，按 `details.stores` 核对。生效参数用 `--var`、`--var-json` 或 `--vars-file` 只补成员未赋值的变量。context_control 的五个 Store 只能由同一个生效 StoreSet 完整提供，切换只换位置、使用目标位置中已有的数据。预置 `context_control-local`/`context_control-tos` 与归档用的 `context_control_archive-local`/`context_control_archive-tos` 只读。`data store list/read` 的 `source` 标明来源；由 StoreSet 提供的 Store 不能用 `data store create/remove` 修改。
- `config.json.dataStores` 显式登记业务 Store 与模型；支持 `value + memsphere/filesystem-json`、`value + memsphere/tos-json`、`data + memsphere/filesystem` 和 `data + memsphere/tos`。配置文件例如 `{"directory":"data/orders"}`，相对 Project 根解析；目录不得与管理资源、其他业务 Store 或 Embedded 各 worktree Memory 重叠，不复用保留 Store ID。
- ValueStore 的 update/delete 可用 `--expected-revision` 条件写；遇到冲突重新读取并判断，不盲目重试。`data edit --patch-file` 使用 JSON Patch，在副本校验后条件保存；`data read --path` 使用 JSONPath，结果为匹配数组。`data upsert` 整条写入，不支持条件 revision 或 patch。
- DataStore 保存 Payload，支持文件/MIME 校验及流式导出，不支持 edit 或对二进制做 JSON 路径查询；条件写由 Store 能力决定，filesystem DataStore 不支持。`data export --out <file>` 的文件目标须不存在，`--out -` 只输出原始正文，不是 JSON 回执；`data store remove` 只解绑，不删除记录或 revision 历史。重新绑定非空目录需通过格式与模型兼容检查。
- 模型写入中断时按诊断重试原写命令以恢复一致状态；外部改动冲突保留新内容，不以 initialize 代替所有恢复。业务 Store 的 revision 与 Run 历史快照分别管理。

- 所有 Store 的公开 revision/expectedRevision 都是不透明字符串，读取后原样传回；不要转数字或自行递增。filesystem JSON ValueStore 的磁盘计数仍为数字，公开 token 为十进制字符串。
- TOS Store 先读 `memsphere-data-store`。使用已有 bucket、专用 prefix、region 和 endpoint；DataStore 的 raw/revision 模式创建时固定，ValueStore 无 mode，凭据只引用 Home 保存的名称或 AK/SK/可选 STS Token 环境变量。View 的 Home“火山云配置”内以 TOS 凭据列表新增、编辑或删除命名身份，编辑密钥留空保留原值；删除凭据需确认，仅移除本机保存项，引用它的 Store 需更换凭据；Project 业务 Store 页分组创建绑定，从下拉框选择已保存凭据；已有 Store 可改凭据引用及 dataTimeoutMs/controlTimeoutMs，首版不切换或迁移。
- TOS raw 模式保存原始 Payload，create 不覆盖，拒绝 update/expectedRevision，delete 物理删除。revision 模式必须在 update/delete 携带读取的 token，单次条件 PUT；删除态 read 返回 deleted 和 revision，普通 update 带该 token 及新 Payload 重新写入，没有 restore 命令。has 包含删除态，普通 list 隐藏；空 items 仍可能有 nextCursor。
- TOS 使用官方 SDK，首版仅接入从未启用版本控制的桶，普通上传最多 5 GiB（带头 Payload 少十四字节），不支持分片。失败明确报错，无本地回退、自动重试或自动删除补偿；超时后先重读确认。只有 TOS Store 的数据在云端，不表示整个 Project 备份。
- 两种 TOS Store 的对象元数据统一使用 `memsphere-storage-version`；DataStore 兼容读取旧 `memsphere-store-format`，新写入不再产生旧键。
- TOS JSON ValueStore 使用 `--kind value --factory memsphere/tos-json`，配置无 mode；使用可读 JSON 外层记录与 metadata 镜像，支持全部标准值接口和原子 upsert。更新/删除可选 expectedRevision，冲突直接报错，无重试；删除后 get/has/list 按不存在处理，可重新 create。两种 TOS 的 revision 都是原始单对象 ETag，业务不用提供内部随机标识。dataTimeoutMs/controlTimeoutMs 为可选正整数毫秒、均默认 120000；可在 Store 配置与 View 创建/编辑，留空恢复默认。


### 从模型市场导入

View 的模型市场提供精选模型的显式导入；未导入模型不在 Project Catalog 或 Run 内。导入必须整体满足当前 Runtime，不删规则或部分导入绕过拒绝。

## 配置运行环境与 View

每个 Memsphere Home 运行统一 daemon，用 `daemon start/status/stop/restart` 管理。View 用 `view start/status/restart/stop` 管理，启停意图持久化，daemon 重启恢复；停止 View 不影响异步任务。首次启动 daemon 不开启 View；未安装 OS 自启动服务。Home 配置中的 Runner Agent 可探测 Codex、Traex 和 Claude Code，分别开启身份和异步执行，缺省关闭。Project 选择器切换展示目标。

Home config.json 的 language 支持 zh-CN/en，缺省 zh-CN，同时影响 Agent 工作语言和固定 UI 文案；Run 冻结启动时工作语言，配置保存后的新页面使用新 UI 语言。

配置中心分 Home 与当前 Project：Home 维护语言、View 服务、ACP Provider、主题/界面组合；Project 维护 Store、Control Plane、Runner 和 Human/Agent Actor。按 scope 审阅 diff 后保存；host/port 或界面组合变化需重启 View，语言保存后下一次加载生效。Actor 权限使用 Catalog，Memsphere Permission 不等于操作系统或网络授权。 设置页删除和卸载先弹出确认，取消不修改草稿。

Agent Actor 指向 Home ACP Provider 实例和可选 model，Provider 当前支持 traex/qwen/kimi/codex/claude；安装、认证和账户由 Provider 自己负责。Human Actor 不配置 system_prompt。Provider 的非托管参数、非敏感环境变量及 timeout 在 Home 配置，工作目录与托管安全参数由运行时管理。

单个 Provider 或 Actor 配置无效时，Run 查询、其他 Actor 和无关设置仍可用。显式绑定或启动受影响的评审时，按诊断修复相关条目。设置保存无关修改时保留已有的无效条目，新提交的条目仍需通过校验。旧 Run 使用冻结配置，CLI 不支持其中的 Provider 类型时仍可查询该 Run，启动对应 Agent 才报错。

在“设置 → App 配置”中选择已安装的 App，可编辑其持久化配置，停用的 App 也可配置。View 与 `app configure` 共用安装状态，`app show` 返回当前配置和配置版本；版本冲突保留草稿，先重新读取核对，不自动覆盖。无效 JSON 会阻止校验/保存；保存超时仅表示结果未确认，重新读取核实。写盘成功与运行中 View 应用分开，按提示重启。

开发 App 设置扩展时，复用标准 View Package 的 `entrypoints.settings` 引用和 `portableSlots.appSettingsConfiguration`，通过公共 `ui.settingsForm` 组织业务字段；框架负责设置样式和保存，不自建挂载协议、业务 DOM 或 CSS。细节见 App 契约与 View SDK，示例为费用 App 的 settings 包。

### 安装和开发界面扩展

安装可信 View Package 时，在“设置 → 界面与主题”登记绝对路径、选择 Theme/Slot，保存后 `view restart` 应用；配置是 Home 全局的。

开发扩展先读 `memsphere-view` 并查仓库 View SDK/Reference Module：独立 Module 管领域内容，Shell/Theme/UI/Slot 管公共层；使用公开 theme/ui 服务需声明对应 version，样式使用公开 `--mem-view-*` Token，不依赖 Host 私有 DOM/CSS。可复用 `ctx.ui.contentList()`、`ctx.ui.modelDefinition()` 与 portable renderer，不复制内部实现。

交付在真实 Shell 检查桌面/窄屏、键盘、状态、console 与卸载清理；具体 Slot 和样式约束查 SDK。

## 升级与维护

### 升级 CLI、Skill 和 Project

先确定升级范围、实际 CLI 路径/版本/安装来源、Skill 位置与目标 Project；沿用已知选择，只询问缺失项。单个项目请求不扩大到全部项目。整体升级顺序是 CLI 及随包资源 → 选定 Skill → 目标 Project → 按需要重启 View；逐类报告实际完成情况。

| 对象 | 操作与完成判断 |
|---|---|
| CLI 程序 | 先核对实际 `memsphere` 路径、链接目标与 `memsphere --version`。npm 全局安装用 `npm install -g memsphere@latest`；项目依赖按原包管理方式更新。源码链接在真实源码仓库按约定同步已发布分支，安装变化的依赖并 `npm run build`，保留用户改动，不强行 reset。完成后重新核对执行路径、版本与 Help，不能只更新不在 PATH 的副本。 |
| Agent Skill | `memsphere skill upgrade` 默认写当前目录的 `.agents/skills/memsphere/SKILL.md`；全局安装用 `--global`（用户 Home 的 `.agents/skills`），自定义位置用 `--directory <skills-root>`，两者互斥。按已识别的实际位置选参数；命令等价于同位置 `skill init --force`，首次安装仍用 init。检查目标文件及内容，不把项目资源升级当成 Skill 已更新。 |
| Project 运行资源 | `memsphere project upgrade [name] --output json` 更新当前 CLI 随包的 System Memory 与系统模型/登记。目标优先显式 name、全局 --project、当前 Primary；保留用户 Memory、普通模型、数据与登记身份。`storeBindings` 阶段把旧的五条默认 context_control 配置转换为生效的 `context_control-local`（不迁移、不改写记录，在安装系统模型之前进行），没有旧配置时在安装系统模型之后直接生效 `context_control-local`，默认目录中已有的记录照常使用；`models` 阶段先转换已知旧版上下文模型的记录，再安装系统模型（含五个只读上下文模型）；本 Project 中与系统模型同 ID 的模型使其停止并列在回执 `models.conflicts`（model、file，有 Store 绑定时给 storeIds），按 `models.steps` 顺序执行：停用绑定它们的 StoreSet、删除这些模型、重跑升级、按原参数再激活该 StoreSet。这些步骤不删除、不移动数据；从停用到再激活之间，使用这些 Store 的命令会失败，跨越这段过程仍在执行的命令可能报 `STORE_CHANGED`，重跑即可；再激活后原有 Run 和记录照常可用，但停用预览 warnings.procedures 列出的 Run 仍不能写入，需要重新发起；每步的实际影响以 `--dry-run` 的 warnings 为准；有绑定的 Store 不来自 StoreSet 时只列 conflicts、不给 steps，需手工处理后重跑升级（普通 Store 可用 `data store remove` 移除配置；context_control 的旧配置不能用命令移除，只能编辑 config.json）；有 Store 绑定的模型不能直接删除（`MODEL_IN_USE`）；受阻时先看回执 `storeBindings.recovery`（`fix_configuration_then_retry`、`move_records_then_retry` 或 `unsupported_backend`），再按 `storeBindings.blocked` 处理：`missing` 补回指向默认目录的条目、`modelMismatch` 改正 model 与 kind，二者都不动数据；`locationNotDefault` 表示记录在本地其他目录，把记录移入空的默认目录并改配置后重试；`otherFactory` 表示记录在另一种后端（例如 TOS），当前不支持转换，需另行处理，在此之前继续使用 StoreSet 之前的 CLI 版本。检查各阶段、ChangeSet 和集成状态；repair/models initialize 的单项成功不能代替整体升级。没有配置任何归档 Store 时回执另带 `archiveStores`：升级本身不启用、不搬数据，是否按其 `steps` 启用并迁移见“废弃与归档”。 |

`project repair [name]` 只恢复/更新 System Memory，Managed 受控校验发布，Embedded 只写当前 worktree 的可审阅差异；不提交 Git。

`project models initialize` 用于系统模型安装与已支持的旧模型身份转换，不改写普通模型原文。系统废弃预置只在历史路径、canonical identity 与已知原版摘要均匹配时删除，自定义内容发生冲突应保留并按诊断处理。

Managed 系统升级使用专用 ChangeSet，校验后发布，无差异不创建空记录。Embedded 系统升级按以下路径完成：

1. 保留原工作区，在目标仓库从 `refs/heads/master` 建独立升级分支和 linked worktree；未绑定时用显式项目名。缺 master 时说明当前限制，不擅自创建或改名集成分支。模型与登记仍是 Project 共享状态。
2. 在升级 worktree 执行 `project upgrade <name> --output json`，检查各阶段、专用 ChangeSet ID、校验与 View 入口。失败须说明已完成部分，修正后在同 worktree 用 `project upgrade <name> --change <id>` 重试；仅重新校验可用 `memory change validate --change <id>`。不通过 claim、添加无关范围或手动 complete 操作专用升级记录。
3. 审阅差异与 index，按已有授权只提交本次升级目标，记录分支、worktree、ChangeSet 和 commit；无变化不空提交。按仓库流程提交 PR、合入 master，未授权的合入由 Human 决定；冲突解决后重新验证最终 Memory。
4. `integrationStatus=pending` 表示准备/校验及模型阶段成功，committed 表示已提交，integrated 才表示已集成。创建 PR 不代表主分支完成升级；专用 ChangeSet 在内容匹配且进入 master 后才 completed。

升级不自动迁移冻结 Run/Review。graph Run 冻结的业务写入目标只能是业务 Store；其模型变化使写入被拒时，说明恢复原模型或重新发起的选择；Store 停用或切换后再生效是新的绑定，冻结它的 Run 只能重新发起。上下文 Store 的重新绑定不影响冻结目标。市场资源独立更新；最后根据实际版本和进程决定 `memsphere view restart` 是否必要。

### 迁移旧 Memory

旧格式先用 `migrate syntax --check` 诊断实际需要的迁移；未声明 syntax 的 Memory 须先用旧版本 memsphere 升级。真实 Store 写迁移需 Human 明确确认；`--write` 只用于 Embedded，Managed 通过候选和正常 publish。迁移不是每次升级必做步骤；旧 running Run 不跨契约版本续跑，历史终态与 Review snapshot 保持只读。

flow Procedure 转 graph 用 `memsphere migrate procedure-flow-graph <input> --out <file>`，转换结果、提示项与阻塞问题的处理见 `memsphere migrate procedure-flow-graph --help`。

flow Run 转 graph 并导出到另一个 Project 用 `memsphere migrate run-flow-graph --check|--write --to-project <project>`（源 Run 只读），详见 `--help`。

### 修复历史 Run 的 Memory 清单

旧 flow Run 因缺 Memory manifest 无法归档时，按诊断先检查 `scripts/backfill-run-memory-manifest.mjs --run-file <json>`，明确需要修复的记录才加 `--write`，不批量改历史。已有 Worker 未确认退出或归档失败时，先处理诊断再重试。
