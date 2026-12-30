# Memsphere

简体中文 | [English](README.en.md)

> AI 时代个性化软件的运行环境

软件不再必须从代码开始。

Memsphere 让软件从自然语言开始，并在使用中逐步生长为可复用、可验证、可管理、可持续演化的个性化软件。

这里所说的个性化软件，不只面向个人。它围绕特定个人、团队、组织或行业的真实需求构建，并能随着这些需求持续演化。

Memsphere 不是另一个 Agent。它被设计为运行在不同通用 Agent 之上，为个性化软件提供一套相对稳定的语言、运行环境和资产管理方式。无论底层使用哪一种模型、哪一种 Agent，用户和组织积累下来的能力都不应被锁在一次对话或一个产品里。

## 1. 为什么会有 Memsphere

传统计算机把 CPU、GPU 等硬件能力抽象成统一的计算资源，操作系统再把这些资源组织成软件可以使用的环境。

在 AI 时代，LLM 正在成为一种新的标准算力。它擅长理解意图、处理语义、生成方案和使用工具，而使用者不必关心这些能力最终运行在 GPU、CPU、NPU 还是其他硬件上。建立在 LLM 之上的通用 Agent，则开始承担类似操作系统的角色：理解用户的目标，读取上下文，调用工具，并完成工作。

但是，有算力和 Agent 仍然不等于拥有软件。

传统软件的构建成本很高，需要专业团队把大量个体需求抽象成少数公共需求，再通过产品迭代服务尽可能多的人。那些未被抽象出来的长尾需求，通常只能依赖表格、公式、脚本和人工流程勉强解决。

LLM 改变了这种经济模型。一个人可以先用一句自然语言描述自己的工作，让 Agent 立即执行；需求发生变化时，只需修改描述；当这项工作反复出现，执行方法便可以沉淀下来。于是，软件不再必须从代码开始，它可以从自然语言开始。

问题在于，一段 Prompt 还不是可以长期依赖的软件。它通常缺少：

- 稳定的语义和规则；
- 可复用的执行流程；
- 可验证的输入、输出与中间结果；
- 持久的数据和文档；
- 确定性工具与可视化界面；
- 跨 Agent 迁移、版本管理和持续演化的机制。

Memsphere 希望补上这一层。

## 2. 从 Prompt 到 Skill，再到 Memsphere

一项个性化软件，往往从一句 Prompt 开始。它表达当前意图，让 Agent 完成一次工作。

当同类工作反复出现，执行方法可以被组织成 Skill。Skill 把指令、脚本和参考资料放在一起，使一项边界清晰的能力能够被 Agent 发现、安装和复用。[Agent Skills 开放规范](https://agentskills.io/specification)正在让这种软件形式能够在不同 Agent 之间流动。

随着需求继续生长，一项 Skill 可能需要记住长期知识、调用更多确定性工具、管理持续产生的数据、提供直接操作的界面，并记录和验证每次运行。Memsphere 为这些更丰富、更复杂的软件需求提供统一的组织方式与运行环境。

| 形态 | 适合的需求 |
| --- | --- |
| Prompt | 表达一次意图，完成当前任务 |
| Skill | 组织一项专注、边界清晰、可复用的能力 |
| Memsphere | 组织需要长期运行、持续管理和不断演化的个性化软件 |

这不是一条必须走完的路线。许多简单场景使用 Skill 已经足够，不需要变得更加复杂；当一项能力确实需要 Memory、CLI、数据和界面协同工作时，才需要由 Memsphere 承载。

Skill 与 Memsphere 也不是替代关系。在共同的 Agent 执行环境中，Skill 可以调用 Memsphere 中定义的软件，Memsphere 中的软件也可以调用 Skill 提供的能力。它们共同丰富 Agent 操作系统的软件生态。

## 3. Memsphere 位于哪里

```text
┌──────────────────────────────────────────────┐
│                 个性化软件                  │
├──────────────────────────────────────────────┤
│  Memsphere：语言、运行时与软件资产管理       │
├──────────────────────────────────────────────┤
│  通用 Agent：理解意图、规划任务、调用能力    │
├──────────────────────────────────────────────┤
│  LLM：语义计算与智能算力                     │
├──────────────────────────────────────────────┤
│  CPU / GPU / NPU / 云端及其他硬件            │
└──────────────────────────────────────────────┘
```

Agent 负责理解和执行，Memsphere 负责让软件所需的知识、规则、流程、工具、数据和界面拥有稳定的组织方式与生命周期。

这一区分很重要：Memsphere 本身不是 Agent，也不应绑定某一个 Agent。它的目标是在百花齐放的 Agent 生态中，为用户保留一层可迁移、可积累的软件资产。

## 4. 一种会生长的软件

Memsphere 规划管理四类彼此协作的资产：

```mermaid
flowchart TB
    H["人"]
    A["通用 Agent"]

    subgraph S["一个个性化软件"]
        direction TB
        M["Memory<br/>Agent 的入口：知识、规则、结构与流程"]
        C["CLI<br/>确定性工具"]
        I["界面<br/>人的入口：操作与可视化"]
        D[("数据<br/>CLI 与界面的公共底座")]

        M -.->|"指导 Agent 调用"| C
        C <-->|"读写"| D
        I <-->|"查询、操作与展示"| D
    end

    H <-->|"自然语言"| A
    A -->|"读取与遵循"| M
    H <-->|"操作与查看"| I
```

四类资产在其中承担不同的责任：

| 资产 | 作用 | 演化方式 |
| --- | --- | --- |
| Memory | 作为 Agent 进入软件的入口，保存软件理解世界、作出判断和完成工作的知识、规则、结构与流程 | 从自然语言说明生长为可读取、可验证的语义模型 |
| CLI | 封装提供给 Agent 使用的确定性工具 | 从 Agent 反复执行的步骤沉淀为代码和命令 |
| 数据 | 作为 CLI 与界面的公共底座，保存软件运行中持续产生和使用的结构化数据、文件与文档集 | 从零散上下文生长为有边界、有结构、可查询的数据资产 |
| 界面 | 作为人进入软件的入口，提供操作与可视化 | 从自然语言驱动的交互生长为稳定的操作界面和展示界面 |

这形成两个入口和一个公共底座：Agent 通过 Memory 进入软件，理解并遵循其中的知识、规则和流程，再调用 CLI 完成确定性工作；人通过界面进入软件，进行操作并查看结果。人直接交互的是界面，而不是底层数据；界面再查询、展示或修改数据。数据同时支撑 CLI 和界面，让确定性执行与人的操作始终基于同一份软件状态。

它们不要求在软件诞生的第一天就全部存在。

例如，一个个人研究助手可以先从一句话开始：“每天整理我关注领域的新论文，并说明哪些值得阅读。”随着反复使用，它会逐步形成筛选标准和研究流程，积累论文与笔记，为检索、去重和格式转换提供 CLI，最后形成用于浏览、标注和比较的界面。

在这个过程中，用户不是先设计一个完整系统再开始使用，而是在真实使用中把自然语言逐步沉淀为稳定资产。

## 5. 两种算力协同工作

LLM 的 Token 算力适合处理语义、歧义、判断和变化；传统 CPU、GPU 算力更适合确定、重复、机械化的工作。

因此，Memsphere 的一个核心方向是：

> 把 Token 留给真正需要理解和判断的部分，把已经明确的确定性工作交给 CLI。

但这种转化不应完全依赖用户自己发现和推动。Memsphere 还将提供一组内置的元记忆。它们不直接完成某项具体业务，而是指导 Agent 观察个性化软件的实际运行，识别其中反复出现、边界明确、适合确定性执行的步骤，并协助用户把这些步骤开发、验证和沉淀为个性化 CLI。

因此，两种算力的协同不是一次性的人工重构，而是软件持续演化的一部分：早期更多依赖 Token 算力探索、理解和适应需求；随着使用积累，元记忆推动 Agent 把已经稳定的部分逐步迁移到 CLI，由传统计算资源执行；Token 算力则继续用于新的、不确定的、真正需要判断的部分。

当一组步骤被沉淀成代码后，Agent 只需用更短的上下文选择并调用命令，不再每次重新推理所有细节。这样既能提高结果稳定性，也能降低 Token 消耗，并让传统计算资源重新承担它们更擅长的工作。

CLI 因而不是面向人的命令集合，而是优先面向 Agent 的软件能力层。

## 6. 快速开始

### 6.1 环境要求

- Node.js 22 或更高版本，推荐 Node 22 LTS；
- Git；
- 一个能够使用 Skill 和终端命令的 Agent。

Windows 用户需要安装 [Git for Windows](https://git-scm.com/download/win)，并确保 `git` 已加入 `PATH`。安装后请重新打开 PowerShell、CMD 或 Git Bash 等受支持 shell。运行 Memsphere 不要求先进入 Git Bash。

### 6.2 让 Agent 安装并开始教学（推荐）

Memsphere 面向 Agent 使用，安装、初始化和 Project 配置也建议直接交给 Agent 完成。请先让 Agent 进入你希望使用 Memsphere 的工作目录，然后把下面整段指令发给它：

```text
请帮我在当前工作目录安装并配置 Memsphere，全程由你执行需要的终端命令：

1. 检查 Node.js 22 或更高版本以及 Git 是否可用；如果缺少环境，清楚告诉我需要补什么。
2. 先询问我要使用哪种安装方式；如果我已经指定，直接按我的选择执行。如果我不确定，推荐 npm 稳定版：
   - npm 稳定版：执行 npm install -g memsphere@latest，安装 npm 发布的最新稳定版本。
   - GitHub 最新源码：在工作目录之外选择一个持久保留的源码目录，执行 git clone --branch master --single-branch https://github.com/billtenor/memsphere.git <源码目录>，进入该目录后依次执行 npm ci、npm run build 和 npm link，编译最新 master 并创建全局 memsphere 命令链接。保留该源码目录，命令链接依赖其中的构建产物。
3. 回到最初的工作目录，执行 memsphere --version，确认命令可用且指向所选安装来源，然后执行 memsphere skill init --global。
4. 读取刚安装的 Memsphere Skill 并遵循它。若当前会话没有自动刷新 Skill 列表，请根据安装命令返回的位置直接读取 SKILL.md，继续当前任务，不要仅因此要求我新开会话。
5. 检查当前目录是否已经绑定 Project。已绑定就复用；未绑定时，询问我要使用 Managed Project 还是 Embedded Project。如果我不确定，推荐并创建 Managed Project，再绑定当前目录。
6. 执行 memsphere project show 和 memsphere validate，解决可以由你处理的安装或配置问题。
7. 安装配置成功后不要停在总结。请立即使用 memsphere，发现并完整读取“memsphere 教学流程-第一章”，启动一个有名称的 Run，并按照 Run 返回的当前步骤带我开始教学。

执行过程中，只在确实需要我选择安装方式、Project 类型、授权或完成人类步骤时暂停询问我。
```

这段指令的目标不只是“安装成功”，而是让 Agent 在同一个任务中继续启动第一章教学。教学流程开始后，Agent 会执行可以代劳的步骤，并在必须由你操作或选择时停下来说明。

### 6.3 安装命令参考

两种安装方式任选其一，也可以在排查安装问题时手动运行。

**方式一：npm 稳定版（推荐）**

```bash
npm install -g memsphere@latest
```

**方式二：GitHub 最新源码编译并链接命令**

将 `<源码目录>` 替换为工作目录之外、用于长期保留源码的绝对路径：

```bash
git clone --branch master --single-branch https://github.com/billtenor/memsphere.git <源码目录>
cd <源码目录>
npm ci
npm run build
npm link
```

`npm link` 会把全局 `memsphere` 命令链接到此目录的构建产物。使用期间请保留该目录。

完成任一种安装后，回到最初希望使用 Memsphere 的工作目录，确认命令可用，再把 Memsphere Skill 安装到全局位置，使 Agent 能够发现它：

```bash
memsphere --version
memsphere skill init --global
```

### 6.4 选择并创建 Project

Project 是 Memsphere 中保存 Memory、运行记录和其他软件资产的持久空间。把当前工作目录绑定到一个 Project 后，Agent 就能在这里读取和运行这套个性化软件。

Memsphere 提供两种 Project，最重要的区别是：Memory 要不要跟着代码仓库走。

| 类型 | Memory 放在哪里 | 修改后怎么保存 | 什么时候选择 |
| --- | --- | --- | --- |
| Managed Project | 由 Memsphere 单独保存，不放进代码仓库 | 在 Memsphere 中确认并保存 | Memory 不需要跟着代码一起提交时 |
| Embedded Project | 和代码一起放在 Git 仓库中 | 像代码一样通过 Git 提交和审查 | Memory 需要跟着代码一起协作时 |

如果暂时不确定，建议先使用 Managed Project；只有明确希望 Memory 跟随代码仓库时，再选择 Embedded Project。

#### 6.4.1 Managed Project

进入工作目录，创建并绑定一个 Managed Project：

```bash
cd <你的工程>
memsphere project create my-project --bind
```

`--bind` 只是在当前工作目录与 Project 之间建立关联，不会把 Memory 复制进工作目录。即使临时目录或 Git worktree 被删除，Project 中的 Memory 仍然存在。

创建过程中会自动安装当前版本内置的 System Memory，并通过首笔受控 ChangeSet 发布到 Managed Store。

修改 Managed Memory 时，Memsphere 会创建 ChangeSet。完成编辑后先校验，再发布：

```bash
memsphere memory edit concepts/example
memsphere memory change validate --change <id>
memsphere memory publish --change <change-id>
```

评审 ChangeSet 时，在材料中保留 ChangeSet ID、校验返回的 checkpoint digest 和相关 Memory 逻辑引用，通过只读命令获取证据：

```bash
memsphere memory change show <change-id> --checkpoint <digest> --part summary
memsphere memory change show <change-id> --checkpoint <digest> --part diff
memsphere memory change show <change-id> --checkpoint <digest> --part validation
memsphere memory change show <change-id> --checkpoint <digest> --part memory --reference concepts/example --side after
```

`--part` 省略时默认为 `summary`，与显式 `--part summary` 完全等价；正文的 `--side` 省略时默认为 `after`，与显式 `--side after` 等价。`--reference` 只筛选，不自动切换为正文。checkpoint 同时固定范围、基线和校验结果；未重新校验的候选编辑不改变此版本。无变化复验保留原记录，范围、基线或诊断变化产生新 digest；缺少冻结材料描述的旧 checkpoint 需显式重新校验。

这些命令返回 JSON；`--side before` 读取修改前正文，不存在的一侧返回 `null`。digest 与当前 checkpoint 不符、checkpoint 缺失或内容校验失败时拒绝读取；重新校验后须更新评审引用。无需访问底层存储文件或把 Memory 全文复制进 Artifact。Reviewer 仅开放这一只读入口，不开放 ChangeSet 写操作。

Reviewer 中 `memory list/read` 默认仍读取当前 Project Memory，不自动添加 `--run`。需要 Run 冻结快照时显式传入 `--run <run-id>`，Session 只允许绑定的快照；正式评审规则和契约始终采用冻结版本。

#### 6.4.2 Embedded Project

如果希望 Memory 与代码保存在同一个 Git 仓库中，创建并绑定一个 Embedded Project：

```bash
cd <你的 Git 仓库>
memsphere project create my-project --embedded .memsphere/memory --bind
```

这里的 `.memsphere/memory` 是仓库内的 Memory 目录。创建过程中会自动安装当前版本内置的 System Memory，形成留在当前 worktree 中、可由 Git 审阅的文件差异；Memsphere 不会自动 stage 或 commit。Agent 在不同 Git worktree 中工作时，会读取和修改当前 worktree 对应版本的 Memory。

修改后使用 Memsphere 校验，再通过正常的 Git 工作流提交：

```bash
memsphere memory edit concepts/example
memsphere memory change validate
git add .memsphere/memory
git commit -m "更新 Memory"
```

普通 Embedded 的首次校验自动创建 ChangeSet；跨 commit、amend 和 rebase 继续同一轮修改。校验以本地 `git merge-base master HEAD` 为基线，覆盖最终工作树的完整净修改。自动按 PR、分支、未建分支时的 worktree 识别；有歧义时使用 `--change <id>`。旧位置写法 `validate <id>` 已移除，参数可查 `memory change validate --help`。

Embedded Memory 不使用 `memsphere memory publish`；Memsphere 不会替你提交 Git。

唯一例外是从 View 的“记忆市场”创建的 `market_import` ChangeSet：用户审阅并校验后，publish 只把隔离候选应用到当前 Embedded worktree，仍不会 commit 或 push，ChangeSet 也要等变更合入主分支后才完成。

#### 6.4.3 记忆市场

View 的 Memory 下提供“当前项目 / 记忆市场”入口。记忆市场展示随 npm 包发布的官方精选 Memory，但这些内容默认不生效，也不会进入当前 Project 的 Catalog 或 Run。点击“导入”或“重新导入”会创建市场导入 ChangeSet；同一 Project 后续逐项导入会继续追加到同一个 active ChangeSet，直到它完成或废弃。用户在 ChangeSet 中查看合并后的候选并自行决定是否发布或应用。

导入后的 Memory 是普通用户 Memory，可以自由编辑或重命名；它不会随 npm 包自动升级。View 只按当前 `<kind>/<canonical-name>` 做简单关联，并显示“未导入、导入中、已导入 · 无变更、已导入 · 有差异、名称冲突”。“导入中”表示对应的导入 ChangeSet 尚处于 active 状态，可直接跳转查看。重命名后关联自然解除；包内条目改名视为旧条目下架、新条目新增。重新导入会以包内内容替换同名 Memory，并只补入 Project 中缺失的市场依赖，不覆盖已经存在的依赖。

### 6.5 验证 Project 并启动 View

Project 的“模型”页面按包管理模型：“本项目”下有未定义包和项目包，“已导入的包”下有系统包和市场导入包，另有模型市场入口。列表展示名称、模型 ID、说明与标签，可组合包范围、标签和搜索；详情默认以“模型信息”表格展示管理属性，再查看树形模型结构或完整原始 JSON。

模型结构与管理信息分别存储。JSON Schema Draft-07 定义直接保存为可阅读的 `.json` 文件，项目模型 ID 是包含后缀的相对路径，例如 `sales/order.json`。`memsphere/model-registration.json` 定义登记信息：`modelRef`、`name`、`description`、`package`、`package_name`、`tags`、`storage`、`store_id`。持久化模型使用 `storage=store` 和 `store_id` 指向保存其结构的 DataStore，登记记录放在独立的 filesystem ValueStore 中。登记 Runtime 直接读取固定位置的定义，不依赖自己的登记记录。

`project create` 为 Managed 和 Embedded Project 自动安装五个内置模型（登记模型和四个 raw Run 模型）。原始 JSON 在发行包的 `reserved-models/system-models/`，统一由 `reserved-models/manifest.json` 管理。实际定义和登记进入所选登记目录的 `system/definitions/` 与 `system/registrations/`，所有模型 ID 都包含 `.json` 后缀，Store ID 分别为 `models/system/json-schema/draft-07` 和 `models/system/raw`。

已有 Project 显式补装内置模型并初始化登记；浏览模型不会自动写入：

```bash
memsphere --project my-project project models initialize
```

当前界面暂时隐藏“添加存储”和“初始化模型登记”入口；已有存储仍可选择和配置，相关服务与 CLI 保留供后续开放。

命令也可用 `project models initialize my-project --output json` 获取结构化回执。初始化检查当前模型、安装系统模型并补齐登记；已有与新增模型必须满足相同规则。该命令也是中断模型操作的显式恢复入口，不在浏览时自动执行。

在“设置 → 模型登记存储”先选择存储 ID，再配置该 Store 的类型和目录，登记模型固定只读。默认使用 `memsphere/model-registrations`，filesystem 目录为 `models/registrations`。已有数据时切换 ID 或目录需要明确确认迁移；目标校验成功后才切换配置，失败保留原数据，旧目录仍保留且不参与模型扫描。项目原有“模型存储”配置独立：`modelsDirectory` 默认 `models/json-schema/draft-07`，相对 Registry 登记的 Project 根目录解析，也可指定绝对路径；修改它不自动迁移模型文件。

模型市场通过同一清单管理 `reserved-models/market-models/` 中的原始 JSON，提供包含用例 01–08 的示例包 `memsphere.examples`，订单示例保留在用例 02 中，不再单列市场包。新 Project 不自动安装示例；市场移除包不会删除已导入数据，当前不提供卸载入口。导入后定义进入独立模型 DataStore，登记进入导入区域。重复导入相同内容显示无变更；已修改的内容或同模型 ID 冲突拒绝整包，并返回冲突清单，不静默覆盖。未导入和导入失败的候选不会进入正常模型列表。模型定义和数据记录可通过下方 CLI 管理；远程市场不在当前范围内。模型市场与项目写入使用相同的定义和 Runtime 校验，不保留不合规模型的使用豁免。当前示例 04/05 保留超出 Runtime 支持范围的原约束，因此八例整包导入会明确失败且不发布任何模型；不会为了导入而删减约束。

查看当前绑定的 Project，并验证其中的 Memory：

```bash
memsphere project show
memsphere validate
```

启动本地 View：

```bash
memsphere view start
```

#### 修复或升级 System Memory

现有 Managed 或 Embedded Project 如需补装、恢复或升级当前版本内置的 System Memory，可执行一次 repair。当前 manifest v5（兼容 v3/v4）明确标记的废弃 System Memory 只有历史路径、canonical identity 与已发行原文摘要同时匹配时才会删除；用户修改过的内容会保留并报冲突，Mounted Project 不受影响：

```bash
memsphere project repair my-project
# 也可使用全局选择，或省略名称采用当前 Primary Project
memsphere --project my-project project repair
```

Managed repair 内部生成受控 ChangeSet、校验完整有效 Memory 并自动发布；无差异时不创建 ChangeSet 或 Revision，ChangeSet 创建后的失败会保留为带 failure 诊断的只读 `abandoned` 记录并清理 Workspace candidate。

Embedded repair 使用命令所在 Git worktree 的有效 Memory Root。命令先拒绝覆盖计划目标上的未提交修改，在临时目录中校验完整候选 Store，再把通过校验的 System Memory 差异写回当前 worktree；不会执行 commit、push 或 Managed publish。用户使用普通 `git diff` 审阅并按仓库流程集成这些修改。linked worktree 中执行时不会修改主 worktree；无差异时不写文件。

### 6.6 发现并读取 Memory

列出当前 Project 可见的全部 Memory，或只列出 Procedure：

```bash
memsphere memory list
memsphere memory list --kind procedures
```

列表用于发现候选。确定目标后，读取完整 Memory：

```bash
memsphere memory read <reference>
```

### 6.7 运行第一个 Procedure

读取目标 Procedure 后，启动一次有名称的 Run：

```bash
memsphere run start <procedure-name> --name "<run-name>"
```

Procedure Run 的每一步会明确给出产物要求。Agent 通过 `run report` 上报结果，Memsphere 负责校验、记录状态，并在需要时进入正式 Review。没有适用 Procedure 时，可用 `memsphere run start --name "<run-name>"` 启动自由探索 Run；在形成可供引用、评审、交接或交付的完整结果时上报 Artifact。

新 Agent Reviewer 会自动按冻结规则树渐进审查。`memsphere run review report --assignment A --artifact '{"applicable":true,"comments":[]}'` 完成当前节点并展示下一节点；只需上报不满足或无法判定的规则意见，省略 comments 时保留逐条已存意见。`comment add/update/delete` 与 `update --node N` 编辑但不推进，`list` 查树，`show --all` 查全部判断。命令也可使用绑定个人审查的 `memsphere continue`；内容统一支持 --artifact JSON 字符串或 --artifact-file 文件。全部规则后必须进行开放审查，结合角色经验检查额外问题；最终复核后 `submit --artifact '{"vote":"approve","summary":"结论"}'` 一次提交现有意见和独立投票。Human 直接提交结论，历史无树审查保持原交互。

Review 已开始后，可以用 `memsphere run binding show/update` 或 View 调整后续评审人。当前轮和历史轮保持不变；同一 Review 的下一轮使用最后一次成功保存的 Binding。View 中保存 Binding 不要求输入设置密钥。

graph Procedure Run 的 Review Slot 可以绑定 Runner（保留 id `runner`），单独绑定或与其他 Actor 混合均可，例如 `memsphere run binding update --run R --slot S --actor runner`，或在启动预检中给 `{"actors":["runner"]}`。Runner 需要 `artifact.read` 与 `decision.decide`。绑定 Runner 的轮次不派发外部评审，Runner 用与 Agent Reviewer 相同的节点树逐项自检：`memsphere run review show/report/update/comment/submit --run R --review graph-review-R__S`（绑定当前 Step 时也可用 `memsphere continue review ...`）。节点判断可以随时记录，`submit` 需等全部 Agent 意见提交；自检提交的投票就是本轮 Runner 决定票，本轮 `run review vote` 会以 `RUNNER_VOTE_IN_SELF_CHECK` 拒绝。改绑只影响下一轮；旧 flow Run 不支持绑定 Runner。View 展示 Runner 自检的进度、意见、投票和总结。

graph Procedure Run 中，Agent 参与者可以在多轮评审之间保留上下文。项目配置 `control_plane.actors.<id>.agent.context_continuity` 设默认值：`round` 每轮新开会话；`review` 让同一步骤评审的各轮沿用一个会话；`run` 让该参与者在整个 Run 中的评审沿用一个会话。启动时可在 review-config 顶层用 `"participants": {"<actor>": {"context_continuity": "review"}}` 覆盖，运行中用 `run binding show` 查看、用 `memsphere run binding continuity --run R --actor A --mode review` 或 View 调整，自下一轮生效；改为 `round` 时，本轮重试也会新开会话。连续会话中，Reviewer 进入新的一轮、同一轮重试或新的评审时，先收到说明变化的消息，每轮仍独立重新审查和投票；需要回看本人较早一轮的意见及处置时用 `run review show --round <roundId>`。同一会话同一时刻只处理一个评审，其余排队，`run review wait`、`run status` 和 View 显示排队及占用会话的评审。会话的默认目录在会话开始时为空并随会话保留，评审通过、被取代、Run 结束或改为其他模式时清理。会话只能在启动它的机器上恢复；恢复失败时 Attempt 以 `agent_session_resume_failed` 或 `agent_session_resume_unsupported` 失败，不会改用新会话，修复后 `run review retry`，或先改为 `round` 再重试。TraeX 与其他提供方一样默认使用 `review`。已有参与者配置但未指定 TraeX 模式的 Run 从下一轮起使用该默认值，已开始的轮次保持原模式。走默认值的参与者，如果 ACP 适配器没有声明会话恢复，该次评审自动改用 `round`；显式设置的 `review` 或 `run` 则直接失败。在这项配置出现之前启动的 Run 保持 `round`。

评审会话用完后，Memsphere 随工作目录首次释放尝试归档一次，保留历史。`round` 和自由探索按单次尝试释放，`review` 等当前步骤的评审结束，`run` 等整个 Run 结束。仍有评审使用或排队时会保留会话。清理前会核对目录创建时的身份，同一路径被替换或旧记录缺乏凭据时会保留目录。Codex 和 Claude 需支持可逆归档扩展（Claude 原生列表可能仍显示归档标记），Traex 仅启用已验证的 0.226.0 默认启动参数。Qwen、Kimi、能力不足或身份和停机状态无法确认时保留历史。Windows 暂时无法核实进程树已停止，跳过自动归档。结果可在 Agent Activity 查看，失败不补扫，也不影响投票和 Run。若仍需续用，先直接恢复。仅当 Codex 明确拒绝恢复同一已归档会话且使用权仍有效时，取消归档并用原 ID 重试一次。

也可以直接在一个新的 Agent 会话中输入：

```text
请使用 memsphere，启动 memsphere 教学流程-第一章。
```

Agent 会发现并读取适用的 Procedure，创建 Run，并按照步骤推进任务。

### 6.8 模型与数据 CLI

命令使用当前 Project；可在命令前加 `--project <name>` 明确选择。所有模型 ID，包括 `memsphere/model-registration.json`、`memsphere/run/artifact.json` 和元模型 `json-schema/draft-07.json`、`raw.json`，都以 `.json` 结尾；Store ID、Factory ID 和记录 ID 不因此改名。

| 命令 | 常用参数 |
| --- | --- |
| `model list` | `--origin project\|system\|market`、`--package <id>` 或 `--unpackaged`、可重复 `--tag <tag>`、`--query <text>`、`--status available\|unavailable` |
| `model read <model-ref>` | `--part definition\|registration\|all`，默认 definition |
| `model create <model-ref>` | 必填 `--definition-file <path\|->`；可选 `--name`、`--description`、`--package`、`--package-name`、可重复 `--tag` |
| `model update <model-ref>` | 可替换 `--definition-file` 或修改上述登记字段；可重复 `--unset name\|description\|package\|package_name\|tags` 清除字段 |
| `model delete <model-ref>` | 删除未被业务 Store 使用的项目或导入模型 |
| `model validate <model-ref>` | 可选 `--definition-file <path\|->`、`--check definition\|runtime`（默认 runtime）、`--check-data`、可重复 `--store <id>` |
| `data store list / read <store-id>` | list 可用 `--model <ref>`、`--kind data\|value` 筛选直接绑定 |
| `data store create <store-id>` | 必填 `--model <ref>`、`--kind data\|value`、`--factory <id>`、`--config-file <path\|->` |
| `data store remove <store-id>` | 仅移除登记，保留数据目录和内容 |
| `data list / read <id> / has <id>` | 必填 `--store <id>`；read 可用 `--metadata-only` 或 `--path <path>` |
| `data create <id> / update <id>` | 必填 `--store <id>`，输入三选一：`--value <json>`、`--value-file <path\|->`、`--payload-file <path\|->`；Payload 还须 `--content-type <mime>` |
| `data edit <id>` | 必填 `--store <id>`，`--patch <json>` 或 `--patch-file <path\|->`；使用 RFC 6902 JSON Patch |
| `data delete <id>` | 必填 `--store <id>` |
| `data export <id>` | 必填 `--store <id>`、`--as json\|payload`、`--out <path\|->` |
| `data validate [id]` | 已存记录用 `<id> --store <id>`；候选值用 `--model <ref>` 与 `--value` 或 `--value-file` |

模型 create/update 必须通过定义、本地引用和 Runtime 检查。只允许同一模型内的 `$ref: ""`、`"#"` 或 `#/...`；跨模型和外部 URI 引用不支持。当前 JSON Schema Runtime 支持明确类型、对象字段、同类数组、本地递归及受支持的数值、长度、枚举等约束；union、条件分支、boolean 子 schema、`format` 等无法完整执行的规则会明确拒绝。不可用模型可在列表中定位问题，不能通过普通读取或只改登记绕过校验。`validate --check definition` 只是诊断，不代表模型可用。系统模型完全只读；被 Store 使用的模型允许修改登记和不改变定义内容的原文调整，但不允许修改定义语义或删除。

例如，先准备两个 UTF-8 JSON 文件：

```json
{"type":"object","properties":{"count":{"type":"integer","minimum":0}},"required":["count"]}
```

将上面的定义保存为 `counter.json`，将 `{"directory":"data/counters"}` 保存为 `store.json`，然后执行：

```sh
memsphere model create counter.json --definition-file counter.json --tag sample --output json
memsphere data store create counters --model counter.json --kind value --factory memsphere/filesystem-json --config-file store.json --output json
memsphere data create one --store counters --value '{"count":1}' --output json
memsphere data read one --store counters --path '$.count' --output json
memsphere data edit one --store counters --patch '[{"op":"replace","path":"/count","value":2}]' --expected-revision 1 --output json
memsphere data export one --store counters --as json --out one.json --output json
```

`--path <path>` 本轮使用 RFC 9535 JSONPath。传入时 `value` 始终为匹配值数组：未命中 `[]`，命中 null 为 `[null]`，命中数组不展开；省略时返回整条值。JSON Patch 的 `path/from` 使用 RFC 6901 JSON Pointer，和读取路径不同。文件参数中的 `-` 从 stdin 读取一次；JSON 输入接受 UTF-8 BOM，拒绝无效 UTF-8 或 JSON。

业务数据必须显式选择已登记的 Store，不会通过模型名猜测，也不会访问 Run、归档或系统模型存储。Store 配置中的 directory 可以是绝对路径或相对路径：绝对路径按指定位置使用，相对路径以 Registry Project 根目录解析；两者都检查存储重叠和内容兼容性。ValueStore 使用 `memsphere/filesystem-json`，记录 ID 不带物理文件后缀；DataStore 使用 `memsphere/filesystem`，ID 包含 MIME 映射后缀，Payload 输入只适用于 DataStore。`update` 是整条替换；ValueStore 的 update/edit/delete 可带 `--expected-revision` 防止覆盖旧版本，filesystem DataStore 不支持该选项和 edit；TOS 的 revision 模式支持条件更新和逻辑删除，raw 模式拒绝覆盖。公开 revision 均为不透明字符串，读取后原样回传。模型没有面向用户的修订号或 CAS 参数。

模型、数据和 Store 的写命令支持 `--dry-run`，只检查拟议变更；export 例外，只写显式指定的导出目标，已有目标拒绝覆盖。`--out -` 输出原始内容，与 `--output json` 回执互斥。普通读取不创建目录、修复登记或更新业务状态。文件写入通过本机跨进程锁协调，进程退出后由系统释放；锁文件可保留，不能当成过期锁删除。保护范围是通过该协议访问的本地文件系统，不承诺网络文件系统锁或外部程序直接改文件时的并发一致性；平台不支持锁时明确失败。

TOS Store 在“设置 → 火山云配置 → TOS 凭据”按名称新增、编辑或删除多组 AK/SK（可选 STS Token），再在当前 Project 的“业务 Store”选择模型、已有 bucket、专用 prefix、region/endpoint 和 raw/revision 模式，并从下拉框选择已保存凭据；也可用 `data store create ... --kind data --factory memsphere/tos --config-file tos.json`。配置示例及限制见 [TOS DataStore](src/data/extensions/tos-datastore/README.md)。保存后模型、位置和模式固定，凭据引用可修改。删除凭据不会删除 Store 或云端数据，但引用它的 Store 需更换凭据；Store 列表外侧的删除按钮只解除绑定。只有接入 TOS 的 Store 数据在云端。revision 模式读取的删除态仍含 revision，以普通 update 携该版本及新 Payload 即可重新写入；没有额外恢复命令。首版最多 5 GiB 总对象大小，无分片，仅支持从未启用版本控制的桶。

**StoreSet（配置方案）**：一组 Store 的配置模板，用 `{{name}}` 插值把公共配置渲染到每个成员 StoreId；同一批 Store 可以准备多套方案并切换生效。`memsphere data store-set list/read/create/update/remove/activate/deactivate/migrate` 管理方案，生效、切换（`--replace`）与停用先 `--dry-run` 查看影响和警告（runs 是切回原位置前不可读写的进行中 Run，procedures 是冻结业务写入目标受影响、之后不能写入（Store 再生效是新绑定，也不恢复）、需要重新发起的 Run，apps 是使用这些 Store 的 App；警告不阻止执行），再用 `--confirm <digest>` 执行；切换只换存储位置，不迁移数据；需要沿用原有数据时先用 `memsphere data store-set migrate --from-store-set A --to-store-set B` 复制（保留来源、不覆盖目标，仅支持 ValueStore，从开始迁移到切换完成请停止写入）。context_control 的五个 Store 由预置的 `context_control-local`（新 Project 默认生效）或 `context_control-tos`（位置与凭据作为生效参数）等方案整组提供；设置 → 业务 Store 页提供相同操作。概念见 System Memory `concepts/memsphere-store-set`。

**归档 Run 的存放位置**：归档的 Run 可以和日常 Run 分开存放，例如日常存本机、归档存 TOS。归档 Store `context_control_archive/*` 由 `context_control_archive-local`（新 Project 默认生效）或 `context_control_archive-tos` 提供，用上面的 StoreSet 命令或设置页选择。生效时，`archive run` 把 Run 的全部记录移过去，`archive restore run` 移回；未生效时归档只加标记。

- 已有 Project 升级后不会自动启用，`project upgrade` 回执的 `archiveStores.steps` 给出启用和迁移命令；启用后，此前归档的 Run 要先执行 `memsphere archive migrate` 移过去，才能在归档列表和 `--archived` 中查到。
- 从本机换到 TOS：先 `memsphere data store-set migrate --from-store-set context_control_archive-local --to-store-set context_control_archive-tos --var region=… --var endpoint=… --var bucket=… --var prefix=… --var-json 'credentials=…'`，再用 `data store-set activate context_control_archive-tos --replace context_control_archive-local` 切换；期间不要归档、恢复或修改已归档 Run 的标签。
- 按 ID 查看已归档的 Run 需加 `--archived`，例如 `memsphere run show --run R --archived`；View 链接带 `status=archived`。
- 已归档的 Run 按最近变动时间倒序、逐页读取，不给总数；名称搜索和标签筛选只作用于已读取的部分，输入完整 Run ID 查找全部。
- 限制：不支持多台机器同时归档或恢复同一个 Run；启用一个已有大量数据的归档位置时会逐条检查，耗时较长；配置了归档 Store 的 Project 不能再用旧版 CLI 打开。

全部六种 `list`（model、data、data store、project、memory、archive）都支持 `--limit <n>` 和 `--cursor <token>`，默认 100，范围 1–1000。先筛选再分页（已归档 Run 例外，筛选只作用于本页）；JSON/YAML 输出为 `{ "items": [...], "nextCursor": "..." }`，末页省略 nextCursor，空页为 items 空数组。继续时可改 limit，必须保持命令、Project/Store/Run、筛选条件及 Memory 父节点等查询范围。Memory 子节点保持声明顺序；Reviewer 列表继续使用 Session 绑定的 Project 与冻结 Run。

```sh
memsphere model list --origin project --limit 20 --output json
memsphere model list --origin project --limit 20 --cursor '<nextCursor>' --output json
memsphere data store list --kind value --limit 20 --output json
memsphere memory list --kind procedures --limit 20 --output json
```

普通命令默认用文本 Prompt 显示公开事实和下一步动作。`--output json` 从 stdout 返回同样的事实和动作，以单一 JSON 值供 jq 或程序读取。执行失败时以非零状态退出，JSON 错误从 stderr 返回，包含稳定的 `error.code` 和经该错误码批准的可选字段。原始导出、固定材料、帮助及版本按各自协议输出。

## 7. Memsphere 仍在进化

上面描述的是 Memsphere 要抵达的完整方向。我们正在从最重要的基础开始，一步步把它变成现实。

当前版本以 Memory 提供可以被 Agent 准确读取和遵循的语义基础，并支持 Project 安装 App，将 Memory、界面、模型、数据扩展和独立 CLI 登记组成完整功能。创建与安装见 [App 指南](docs/app-guide.md)。

Memsphere 当前支持四种 Memory：

| 类型 | 回答的问题 |
| --- | --- |
| Concept | “它是什么？”——定义项目中的概念、边界和关系 |
| Statement | “什么必须成立？”——保存事实、原则、约束与规则 |
| Schema | “合格的结果长什么样？”——定义值、字段和交付契约 |
| Procedure | “这件事如何完成？”——定义可执行、可检查、可复用的流程 |

四者共同构成软件的语义部分：Concept 让 Agent 正确理解，Statement 约束决策，Schema 约束结果，Procedure 组织执行。

除此之外，当前版本还提供：

- **Project**：组织持久或随仓库维护的 Memory，并绑定当前工作目录；
- **模型与数据 CLI**：校验和管理模型、登记业务 Store，并通过明确的 ID 读写数据；
- **Run**：一次有名称、有状态的任务运行，可以执行 Procedure，也可以在没有适用 Procedure 时承载自由探索；
- **Artifact**：保存每个步骤的交付结果，并依据 Schema 进行校验；
- **Review**：让人或 Agent 审阅运行产物；
- **ChangeSet**：安全地编辑、校验和发布 Memory 变更；
- **View**：在本地浏览 Memory、Run、Review 和变更状态；
- **Skill 接入**：让兼容的 Agent 自动发现 Memsphere，并按项目 Memory 工作。

Memsphere 仍处于早期阶段。这些能力是完整愿景的第一块地基，而不是终点。CLI、数据与界面是接下来需要逐步成为一等资产的部分。

Memsphere 将沿着同一原则继续扩展：

- 让稳定步骤能够沉淀为 Agent 专用 CLI；
- 让运行产生的数据和文档成为可管理的数据资产；
- 让需要直接人机交互的能力拥有可生成、可维护的界面；
- 让这些资产能够从自然语言开始，并在使用中逐步结构化；
- 让同一份个性化软件能够跨越不同模型与 Agent 继续运行。

我们希望最终做到的，并不是让每个人都成为传统意义上的程序员，而是让每个人、每个组织，都能拥有真正适合自己的软件。

## 8. 开发

架构与专项设计：

- [总体架构](docs/architecture.md)：系统定位、Project 与 App 边界及代码分层。
- [App 设计](docs/app-design.md)：App 的组成与 Memory 归属、Project 安装与组织多个 App，以及前后端协作。
- [创建和安装 App](docs/app-guide.md)：最小 App 文件示例、作者交付内容与 Project 安装使用路径。
- [数据层设计](docs/data-layer-design.md)：数据协议、模型、Runtime、Store 与数据扩展。
- [View 插件设计](docs/view-plugin-design.md)：前端插件、Slot、生命周期与故障隔离。

```bash
git clone https://github.com/billtenor/memsphere.git
cd memsphere
npm install
npm run build
npm test
node scripts/model-data-smoke.mjs
```

参与开发前请阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，安全问题请参阅 [SECURITY.md](SECURITY.md)。

CI 使用 Node 22：PR 默认在 Linux 全量回归，并在 macOS/Windows 运行必要的平台契约及 Windows 安装包/Shell 冒烟；合入 master 后及发布前执行三平台完整检查。master full 运行中后续 PR 等待、失败则拦截；修复 PR 最新提交的 full 通过可解锁。执行入口、覆盖取舍与收益见 [CI 分层与测试精简](docs/ci-performance.md)。

## 9. 许可证

Memsphere 使用 Apache License 2.0，详见 [LICENSE](LICENSE)。


### Memsphere 升级

```bash
# Update one Project's bundled System Memory and system models/registrations
memsphere project upgrade my-project --output json
# Retry an active dedicated upgrade in its original worktree
memsphere project upgrade my-project --change <change-id> --output json
# Update the selected Agent Skill (init --force equivalent)
memsphere skill upgrade --global
```

升级分为项目运行资源（project upgrade）、Agent Skill（skill upgrade，支持默认/global/directory 位置）和 CLI 本身（按实际 npm 或源码安装来源更新）。完整 Agent 协助指引集中在 `src/skills/memsphere/SKILL.md`；整体升级先更新 CLI 资源来源，再更新 Skill 和目标项目，按需要重启 View 或处理明确确认的旧格式迁移。

`project upgrade` 的 `storeBindings` 阶段把旧版五条默认 context_control Store 配置转换为生效的 `context_control-local`（只改配置，不改写记录，在安装系统模型之前进行），没有旧配置时在安装系统模型之后直接生效 `context_control-local`，默认目录中已有的记录照常使用；`models` 阶段先转换已知旧版上下文模型的记录，再安装系统模型（含五个只读上下文模型）；本 Project 中与系统模型同 ID 的模型使其停止并列在回执 `models.conflicts`（model、file，有 Store 绑定时给 storeIds），按 `models.steps` 顺序执行：停用绑定它们的 StoreSet、删除这些模型、重跑升级、按原参数再激活该 StoreSet。这些步骤不删除、不移动数据；从停用到再激活之间，使用这些 Store 的命令会失败，跨越这段过程仍在执行的命令可能报 `STORE_CHANGED`，重跑即可；再激活后原有 Run 和记录照常可用，但停用预览 warnings.procedures 列出的 Run 仍不能写入，需要重新发起；每步的实际影响以 `--dry-run` 的 warnings 为准；有绑定的 Store 不来自 StoreSet 时只列 conflicts、不给 steps，需手工处理后重跑升级（普通 Store 可用 `data store remove` 移除配置；context_control 的旧配置不能用命令移除，只能编辑 config.json）；有 Store 绑定的模型不能直接删除（`MODEL_IN_USE`）；受阻时先看回执 `storeBindings.recovery`（`fix_configuration_then_retry`、`move_records_then_retry` 或 `unsupported_backend`），再按 `storeBindings.blocked` 处理：`missing` 补回指向默认目录的条目、`modelMismatch` 改正 model 与 kind，二者都不动数据；`locationNotDefault` 表示记录在本地其他目录，把记录移入空的默认目录并改配置后重试；`otherFactory` 表示记录在另一种后端（例如 TOS），当前不支持转换，需另行处理，在此之前继续使用 StoreSet 之前的 CLI 版本。

Managed 系统记忆升级使用专用 ChangeSet 校验并发布。Embedded 在基于 master 的独立升级分支/worktree 运行，生成仅含 System 升级目标的专用 ChangeSet；命令不 commit/push/merge。integrationStatus=pending 表示升级差异已准备，Agent 按授权形成系统记忆单独 commit，审阅并合入 master 后 ChangeSet 才完成。原用户差异和协作记录不复用，其他集成分支本轮暂不支持。project repair 和 project models initialize 保留原单项用途；模型升级不迁移冻结 Run 历史。

### 依赖图流程

`memsphere-20261027-stable` 增加 `mode: graph`，用 `actions`、`!dependency` 和可选 JSONata `when` 定义固定生产图，支持循环与自动 `collect`。当前版本不再支持 flow：省略 mode 的 Procedure 与 flow Run 标为需迁移，相关操作报错并给出迁移步骤；仍需运行 flow 时使用 memsphere 0.1.5。

```bash
memsphere run start --file graph.yaml --name "业务分析"
memsphere run step enter --run R --step S  # 多个待执行实例时选择
memsphere continue report --artifact-file result.json
memsphere continue review wait
memsphere continue review vote --vote approve
memsphere run finish --run R
```

Continue 使用当前 Agent 会话：先在“设置 → Runner Agent”探测 Codex、Traex 或 Claude Code 并开启身份。会话无法识别时使用原生 `run` 命令。`review wait` 已就绪时直接返回；仍需等待时按配置选择异步登记或同步等待，无需 `--sync`。异步通知按 Run 的冻结语言显示来源标记和执行提示，第三行是定位到投递轮次的原生 wait 命令。执行通知命令可读回当时的结果，随后输入 `continue review wait` 会继续当前会话的评审。重复调用复用活动任务，历史终态不阻止新的必要等待。用 `run review wait status --review R` 查询任务，投递失败后用 `run review wait retry --review R --round ROUND` 显式重试。

使用 Claude Code Reviewer 时，请另行安装 `@agentclientprotocol/claude-agent-acp` 并认证 Claude Code。Reviewer 要求适配器的 ACP 协议版本兼容，且会话以 `auto` 权限模式运行；所选模型须支持 auto 模式（Claude 设置也不能禁用它），否则启动失败并说明原因。参与者配置的模型在 ACP 会话中生效。

评审人权限：评审人有一个默认目录，round 模式下每轮评审各用一个新的空目录；连续模式下目录在会话开始时为空，随会话保留到会话结束。评审人可在其中随意读写、执行命令，需要代码时自行检出；Memsphere 不复制代码。目录外的操作按 Provider 分两类：

- Provider 控制（Claude Code、Codex、Traex）：Claude Code 以 `auto` 模式由其自动审批判断；Codex 以 `agent`（Auto review）模式运行，越出工作区或联网由其自动审查判断；TraeX 使用 workspace-write 沙箱并开放网络，启动时传入 `--ask-for-approval never`，但 ACP 仍可能发来权限请求。仍需要人工确认的请求一律被拒绝，评审人收到拒绝后继续评审，下一轮提醒会说明。会话无法进入所需模式时启动失败。
- 全部放行（Kimi、Qwen）：沿用自动批准全部操作，不受目录限制。

默认目录不是对目录外文件或评审数据的写保护。评审人经 `"$MEMSPHERE_CLI"` 按本次会话身份提交意见和投票，这一绑定用于防止误用，不能防止评审人蓄意冒用其他分派（见 issue #205）。已验证的适配器版本：claude-agent-acp 0.109.1、codex-acp 2.12.1；升级适配器后请重新验证上述行为。

Linux 上可以为 Claude Code Runner 开启异步等待。登记任务和发送通知时，Memsphere 通过 `claude agents --json` 核对原会话，并检查其本地收件箱。会话按 Claude Code 的 `crossSessionInbound` 策略接收消息。会话能力不可用时，可关闭异步开关使用同步等待。任务查询分别显示写入收件箱的时间 `sentAt` 和原会话读取评审结果的时间 `readAt`。

`memsphere daemon start/status/stop/restart` 管理 Home 后台进程。View 仍用 `view start/status/stop/restart` 管理；停止 View 不影响等待任务，daemon 重启恢复之前的 View 启停意图。不安装操作系统开机自启服务。

Step 在依赖满足时提前创建，enter 幂等，Continue 固定同一 Step 至完成。正式评审还支持 `continue review resolve` 处置意见和 `continue review submit-for-human` 记录已明确授权的 Human 票，参数与权限沿用对应原生命令。入口 Action 负责准备业务材料，启动不接收结构化业务 input。graph 使用模型 Store；上下文模型是只读系统模型，已有 Project 按提示执行 `project upgrade`。完整语法、model/payload 契约与示例见 [graph 流程](docs/procedure-graph-syntax.md)。

流程必须显式使用 `mode: graph`，敏捷需求开发流程已采用 graph。CLI 支持回溯上游步骤并保留历史产物和依赖：

```bash
memsphere run step rewind --run R --step S --dry-run --output json
memsphere run step rewind --run R --step S --reason "Revise product plan"
memsphere run step enter --run R --step <replacementStepId>
```

执行后须显式 enter 新 pending 目标；受影响后继重建、独立分支保留，旧步骤不能继续提交。写入失败用同一 Run 的 status 恢复。回溯不撤销代码或外部副作用。

TOS JSON ValueStore 使用 `--kind value --factory memsphere/tos-json`，无需 mode。支持原子 upsert、可选 expectedRevision 更新/删除和删除后重建。所有写冲突直接报错。两种 TOS Store 的 `dataTimeoutMs` 与 `controlTimeoutMs` 均默认 120000 毫秒，可在配置和 View 编辑。TOS JSON ValueStore 的读取在连接失败或 20 秒没有进展时自动重发，总时长仍不超过上述超时；写入不重发。
