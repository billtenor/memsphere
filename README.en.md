# Memsphere

[简体中文](README.md) | English

> A runtime environment for personalized software in the AI era

Software no longer has to begin with code.

Memsphere lets software begin in natural language, then grow through use into personalized software that is reusable, verifiable, manageable, and continuously evolvable.

Here, personalized software is not limited to individuals. It is built around the real needs of a particular person, team, organization, or industry, and it evolves as those needs change.

Memsphere is not another Agent. It is designed to run on top of different general-purpose Agents, providing personalized software with a relatively stable language, runtime environment, and way to manage software assets. No matter which model or Agent runs underneath, the capabilities accumulated by users and organizations should not be locked inside a single conversation or product.

## 1. Why Memsphere Exists

Traditional computers abstract hardware such as CPUs and GPUs into general computing resources. Operating systems then organize those resources into an environment where software can run.

In the AI era, LLMs are becoming a new form of standardized computing power. They understand intent, process meaning, generate solutions, and use tools, while users do not need to know whether those capabilities ultimately run on GPUs, CPUs, NPUs, or other hardware. General-purpose Agents built on LLMs are beginning to play a role similar to an operating system: they understand goals, read context, invoke tools, and get work done.

But computing power and an Agent are still not software.

Traditional software is expensive to build. Professional teams abstract many individual needs into a smaller set of common requirements, then iterate on products that serve as many people as possible. Long-tail needs that do not survive this abstraction are usually handled with spreadsheets, formulas, scripts, and manual processes.

LLMs change these economics. Someone can describe a task in one sentence and ask an Agent to perform it immediately. When the need changes, they can change the description. When the task repeats, its method can be retained. Software no longer has to begin with code; it can begin with natural language.

The problem is that a Prompt alone is not yet software you can rely on over time. It usually lacks:

- stable semantics and rules;
- reusable execution processes;
- verifiable inputs, outputs, and intermediate results;
- persistent data and documents;
- deterministic tools and visual interfaces;
- mechanisms for portability across Agents, versioning, and continuous evolution.

Memsphere aims to provide this missing layer.

## 2. From Prompt to Skill to Memsphere

Personalized software often begins with a Prompt. It expresses an immediate intent and asks an Agent to complete one task.

When the same kind of work repeats, its method can be organized as a Skill. A Skill packages instructions, scripts, and references so that an Agent can discover, install, and reuse a focused capability with clear boundaries. The [Agent Skills open specification](https://agentskills.io/specification) is making this form of software portable across different Agents.

As the need continues to grow, a Skill may need to retain long-term knowledge, invoke more deterministic tools, manage continuously generated data, provide interfaces for direct interaction, and record and verify every run. Memsphere provides a unified organization and runtime environment for these richer, more complex software needs.

| Form | Best suited for |
| --- | --- |
| Prompt | Expressing one intent and completing the current task |
| Skill | Organizing a focused, clearly bounded, reusable capability |
| Memsphere | Organizing personalized software that must run over time, remain managed, and keep evolving |

This is not a path that every capability must complete. For many simple cases, a Skill is already enough and does not need to become more complex. Memsphere becomes useful when a capability genuinely needs Memory, CLI, data, and interfaces to work together.

Skill and Memsphere are not replacements for one another. In a shared Agent execution environment, a Skill can invoke software defined in Memsphere, and software in Memsphere can invoke capabilities provided by Skills. Together, they enrich the software ecosystem of Agent operating systems.

## 3. Where Memsphere Fits

~~~text
┌──────────────────────────────────────────────┐
│            Personalized software             │
├──────────────────────────────────────────────┤
│  Memsphere: language, runtime, asset mgmt.    │
├──────────────────────────────────────────────┤
│  General Agent: intent, planning, execution   │
├──────────────────────────────────────────────┤
│  LLM: semantic computing and intelligence     │
├──────────────────────────────────────────────┤
│  CPU / GPU / NPU / cloud and other hardware  │
└──────────────────────────────────────────────┘
~~~

The Agent is responsible for understanding and execution. Memsphere is responsible for giving the knowledge, rules, processes, tools, data, and interfaces required by software a stable organization and lifecycle.

This distinction matters: Memsphere is not an Agent, and it should not be tied to any one Agent. Its goal is to preserve a portable layer of software assets that can accumulate over time in a diverse Agent ecosystem.

## 4. Software That Grows

Memsphere is planned to manage four kinds of assets that work together:

~~~mermaid
flowchart TB
    H["Human"]
    A["General-purpose Agent"]

    subgraph S["One personalized software system"]
        direction TB
        M["Memory<br/>Agent entry: knowledge, rules, structures, and processes"]
        C["CLI<br/>deterministic tools"]
        I["Interface<br/>human entry: operations and visualization"]
        D[("Data<br/>shared foundation for CLI and Interface")]

        M -.->|"guides Agent invocation"| C
        C <-->|"read and write"| D
        I <-->|"query, operate, and display"| D
    end

    H <-->|"natural language"| A
    A -->|"read and follow"| M
    H <-->|"operate and inspect"| I
~~~

Each asset has a different responsibility:

| Asset | Role | How it evolves |
| --- | --- | --- |
| Memory | Serves as the Agent's entry into the software and preserves the knowledge, rules, structures, and processes through which it understands the world, makes decisions, and completes work | Grows from natural-language descriptions into a readable, verifiable semantic model |
| CLI | Encapsulates deterministic tools for Agents | Distills steps repeatedly performed by an Agent into code and commands |
| Data | Serves as the shared foundation for CLI tools and interfaces, preserving the structured data, files, and document collections continuously produced and used by software | Grows from scattered context into bounded, structured, queryable data assets |
| Interface | Serves as the human entry into the software, providing operations and visualization | Grows from natural-language-driven interaction into stable operational and presentation interfaces |

This creates two entry points and one shared foundation. An Agent enters the software through Memory, understands and follows its knowledge, rules, and processes, and then invokes CLI tools for deterministic work. A person enters through an interface to operate the software and inspect results. People interact directly with the interface, not with the underlying data; the interface then queries, presents, or modifies that data. Data supports both CLI tools and interfaces, keeping deterministic execution and human operations grounded in the same software state.

None of these assets must exist in full on the first day of a software system.

For example, a personal research assistant might begin with one sentence: “Every day, summarize new papers in the fields I follow and tell me which ones are worth reading.” Through repeated use, it can gradually develop selection criteria and research processes, accumulate papers and notes, gain CLI tools for search, deduplication, and format conversion, and eventually provide an interface for browsing, annotating, and comparing research.

In this process, the user does not design a complete system before using it. Natural language is gradually distilled into stable assets through real use.

## 5. Two Kinds of Computing Power, Working Together

LLM Token-based computing is well suited to meaning, ambiguity, judgment, and change. Traditional CPU and GPU computing is better suited to deterministic, repetitive, and mechanical work.

One of Memsphere's core directions is therefore:

> Reserve Tokens for the parts that genuinely require understanding and judgment. Give established, deterministic work to the CLI.

But this transition should not depend entirely on users noticing and driving it themselves. Memsphere will also provide a set of built-in meta-memories. They do not perform specific business tasks directly. Instead, they guide an Agent to observe how personalized software actually runs, identify repeated steps with clear boundaries that are suitable for deterministic execution, and help the user develop, validate, and distill those steps into personalized CLI tools.

The collaboration between the two kinds of computing power is therefore not a one-time manual refactor, but part of the software's continuous evolution. Early on, the software relies more heavily on Token-based computing to explore, understand, and adapt to requirements. As experience accumulates, meta-memory guides the Agent to move stable parts into CLI tools executed by traditional computing resources, while Token-based computing remains focused on new, uncertain work that genuinely requires judgment.

Once a set of steps has been distilled into code, the Agent can select and invoke a command with much less context instead of reasoning through every detail again. This improves stability, reduces Token consumption, and returns work to the traditional computing resources best suited to perform it.

The CLI is therefore not primarily a collection of commands for humans. It is a software capability layer designed first for Agents.

## 6. Quick Start

### 6.1 Requirements

- Node.js 22 or later; Node 22 LTS is recommended;
- Git;
- an Agent that can use Skills and terminal commands.

Windows users need to install [Git for Windows](https://git-scm.com/download/win) and ensure that git is available on PATH. Reopen PowerShell, CMD, Git Bash, or another supported shell after installation. Memsphere does not require Git Bash to run.

### 6.2 Ask an Agent to Install Memsphere and Start the Tutorial (Recommended)

Memsphere is designed for Agents, so installation, initialization, and Project setup are best delegated to an Agent as well. First, have the Agent enter the working directory where you want to use Memsphere, then send it this entire prompt:

~~~text
Install and configure Memsphere in the current working directory. Perform all required terminal operations yourself:

1. Check that Node.js 22 or later and Git are available. If a prerequisite is missing, tell me clearly what I need to install.
2. Ask which installation method I want. If I have already specified one, use it directly. If I am unsure, recommend the stable npm release:
   - Stable npm release: run npm install -g memsphere@latest to install the latest stable version published to npm.
   - Latest GitHub source: choose a persistent source directory outside the working directory, run git clone --branch master --single-branch https://github.com/billtenor/memsphere.git <source-directory>, then enter that directory and run npm ci, npm run build, and npm link in order to build the latest master and create a global memsphere command link. Keep this source directory; the command link depends on its build output.
3. Return to the original working directory, run memsphere --version, confirm that the command works and resolves to the chosen installation source, then run memsphere skill init --global.
4. Read and follow the Memsphere Skill you just installed. If this session does not automatically refresh its Skill list, read SKILL.md directly from the location reported by the installation command and continue this task; do not ask me to open a new session solely for that reason.
5. Check whether the current directory is already bound to a Project. Reuse an existing binding. If it is not bound, ask whether I want a Managed Project or an Embedded Project. If I am unsure, recommend and create a Managed Project, then bind this directory.
6. Run memsphere project show and memsphere validate, and resolve any installation or configuration issues you can handle.
7. After setup succeeds, do not stop with a summary. Immediately use memsphere to discover and read the complete memsphere-tutorial-chapter-01 Procedure, start a named Run, and begin the tutorial by following the current step returned by the Run.

Pause only when you genuinely need me to choose an installation method or Project type, grant permission, or complete a human step.
~~~

The goal of this prompt is not merely to install Memsphere. It tells the Agent to continue into the first tutorial chapter in the same task. Once the tutorial begins, the Agent performs the steps it can handle and pauses with clear instructions when your action or decision is required.

### 6.3 Installation Command Reference

Choose either installation method below. You can also run these commands manually when troubleshooting installation.

**Option 1: Stable npm Release (Recommended)**

~~~bash
npm install -g memsphere@latest
~~~

**Option 2: Build the Latest GitHub Source and Link the Command**

Replace <source-directory> with an absolute path outside your working directory where you will keep the source:

~~~bash
git clone --branch master --single-branch https://github.com/billtenor/memsphere.git <source-directory>
cd <source-directory>
npm ci
npm run build
npm link
~~~

npm link links the global memsphere command to this directory's build output. Keep the directory while using this installation.

After either installation, return to the original working directory where you want to use Memsphere, verify that the command works, and install the Memsphere Skill globally so that your Agent can discover it:

~~~bash
memsphere --version
memsphere skill init --global
~~~

### 6.4 Choose and Create a Project

A Project is Memsphere's persistent space for Memory, run history, and other software assets. After you bind the current working directory to a Project, Agents can read and run that personalized software there.

Memsphere provides two kinds of Project. The most important difference is whether Memory should follow a code repository.

| Type | Where Memory lives | How changes are saved | When to choose it |
| --- | --- | --- | --- |
| Managed Project | Stored separately by Memsphere, outside the code repository | Confirmed and saved in Memsphere | Memory does not need to be committed with code |
| Embedded Project | Stored with the code in a Git repository | Committed and reviewed through Git like code | Memory needs to be maintained together with code |

If you are unsure, start with a Managed Project. Choose an Embedded Project when you explicitly want Memory to follow a code repository.

#### 6.4.1 Managed Project

Enter your working directory, then create and bind a Managed Project:

~~~bash
cd <your-project>
memsphere project create my-project --bind
~~~

`--bind` only associates the current working directory with the Project; it does not copy Memory into that directory. The Project's Memory remains available even if a temporary directory or Git worktree is deleted.

Creation automatically installs the bundled System Memory for the current version and publishes it to the Managed Store through the initial controlled ChangeSet.

When you edit Managed Memory, Memsphere creates a ChangeSet. Validate the completed edit before publishing it:

~~~bash
memsphere memory edit concepts/example
memsphere memory change validate --change <id>
memsphere memory publish --change <change-id>
~~~

For ChangeSet review, record its ID, the checkpoint digest returned by validation, and relevant logical Memory references in the review materials. Read evidence through these read-only commands:

~~~bash
memsphere memory change show <change-id> --checkpoint <digest> --part summary
memsphere memory change show <change-id> --checkpoint <digest> --part diff
memsphere memory change show <change-id> --checkpoint <digest> --part validation
memsphere memory change show <change-id> --checkpoint <digest> --part memory --reference concepts/example --side after
~~~

Omitting `--part` is equivalent to explicitly passing `--part summary`. For Memory content, omitting `--side` is equivalent to `--side after`. Explicit options remain supported; `--reference` only filters and does not select content. Each checkpoint pins its scope, baseline, content and validation result. Unvalidated candidate edits do not change it. Identical revalidation retains the record; changes to scope, baseline or diagnostics produce a new digest. Older checkpoints without a frozen material description require explicit revalidation.

Output is JSON. Use `--side before` for the original Memory; an absent side returns `null`. Stale digests, missing checkpoints and failed integrity checks are rejected. Update review references after revalidation. Reviewers can use this read-only entrypoint without internal storage paths or copying full Memory into an Artifact; ChangeSet writes remain unavailable.

In Reviewer Sessions, `memory list/read` still reads current Project Memory by default, without adding `--run`. Explicitly pass `--run <run-id>` for the bound Run snapshot. Formal review rules and contracts always use the frozen version.

#### 6.4.2 Embedded Project

To keep Memory and code in the same Git repository, create and bind an Embedded Project:

~~~bash
cd <your-git-repository>
memsphere project create my-project --embedded .memsphere/memory --bind
~~~

Here, `.memsphere/memory` is the Memory directory inside the repository. Creation automatically installs the bundled System Memory as file changes in the current worktree that can be reviewed with Git; Memsphere does not stage or commit them. When an Agent works in different Git worktrees, it reads and edits the version of Memory in the current worktree.

Validate changes with Memsphere, then commit them through your normal Git workflow:

~~~bash
memsphere memory edit concepts/example
memsphere memory change validate
git add .memsphere/memory
git commit -m "Update Memory"
~~~

The first ordinary Embedded validation creates a ChangeSet automatically. The same round continues across commits, amend and rebase, comparing the final working tree with the local `git merge-base master HEAD`. PR, branch and pre-branch worktree bindings identify active work; use `--change <id>` when the context is ambiguous. The old positional `validate <id>` form has been removed; see `memory change validate --help`.

Embedded Memory does not use `memsphere memory publish`; Memsphere does not commit Git changes for you.

The only exception is a `market_import` ChangeSet created from Memory Market in View. After review and validation, publish only applies the isolated candidate to the current Embedded worktree. It still does not commit or push, and the ChangeSet remains active until the change reaches the main branch.

#### 6.4.3 Memory Market

Under Memory, View provides a Current Project / Memory Market switch. Memory Market displays officially selected Memory bundled in the npm package, but bundled items are inactive by default and do not enter the current Project Catalog or any Run. Import and Re-import create a market ChangeSet; subsequent item-by-item imports in the same Project keep appending to the same active ChangeSet until it is completed or abandoned. The user inspects the combined candidate in that ChangeSet and decides whether to publish or apply it.

Once imported, an item is ordinary user Memory: it can be edited or renamed and does not update automatically with the npm package. View associates the two copies only by the current `<kind>/<canonical-name>` and reports Not imported, Importing, Imported · unchanged, Imported · different, or Name conflict. Importing links directly to the active market ChangeSet. Renaming ends the association. Renaming a bundled item is equivalent to removing the old item and adding a new one. Re-import replaces the same-name Memory with current bundled content and includes only referenced market dependencies missing from the Project; existing dependencies are not overwritten.

### 6.5 Validate the Project and Start View

Inspect the currently bound Project and validate its Memory:

~~~bash
memsphere project show
memsphere validate
~~~

Start the local View:

~~~bash
memsphere view start
~~~

The **Models** module groups models under **This project** (unpackaged models and project packages), **Imported packages** (built-in and market packages), and **Model market**. Package scope, tags and search work together. Each list entry shows its name, model ID, description and tags; the default **Model information** tab displays a property table before **Model structure** and **Source definition**.

Model definitions and registration data use separate stores. Project JSON Schema Draft-07 definitions remain ordinary `.json` files, identified by relative filenames such as `sales/order.json`. The `memsphere/model-registration.json` model defines `modelRef`, `name`, `description`, `package`, `package_name`, `tags`, `storage` and `store_id`. Persistent definitions use `storage=store` and `store_id` to select their DataStore. Registration values live in a separate filesystem ValueStore. The registration Runtime reads its definition at a fixed location without reading its own registration.

`project create` installs five built-in models for both Managed and Embedded Projects: the registration model and four raw Run models. Original JSON lives in the release's `reserved-models/system-models/`, managed by `reserved-models/manifest.json`. Definitions and registrations are persisted under the selected registration directory's `system/definitions/` and `system/registrations/`. All model IDs include the `.json` suffix; Store IDs are `models/system/json-schema/draft-07` and `models/system/raw`.

For an existing Project, explicitly install built-in models and initialize registrations; browsing models does not write data:

~~~bash
memsphere --project my-project project models initialize
~~~

Use `project models initialize my-project --output json` for a structured receipt. Initialization checks current models, installs system models and completes registration. Existing and new models obey the same rules. This command also explicitly recovers interrupted model operations; browsing does not run it automatically.

Under **Settings → Model registration storage**, select a storage ID first, then edit that Store's type and directory. The registration model is fixed and read-only. Defaults are `memsphere/model-registrations` and the filesystem directory `models/registrations`. Changing the selected ID or directory with existing data requires explicit migration consent. Configuration switches only after the destination passes validation; failure preserves the original data. Old registration directories remain excluded from model discovery. **Model storage** remains separate: `modelsDirectory` defaults to `models/json-schema/draft-07`, resolves against the registered Project root, and accepts absolute paths. Changing it does not move the original model files.

The same manifest manages original JSON in `reserved-models/market-models/`: the `memsphere.examples` package containing examples 01–08. The order example remains as example 02, without a separate market package. New Projects do not install examples automatically. Removing a market listing does not remove imported data; uninstalling imported packages is not supported yet. Imported definitions use a separate model DataStore and their registrations enter the imported area. Reimporting identical content makes no changes; modified content or a conflicting model ID rejects the entire package with a conflict list, without overwriting existing models. Unimported or incomplete imports do not appear in the normal model list. The CLI below manages model definitions and data records; a remote market remains out of scope. Market imports and Project writes use the same definition and Runtime checks, with no exemption for existing models. Examples 04/05 retain original constraints beyond current Runtime support, so importing the eight-example package fails explicitly without publishing any model; constraints are not removed to make the import succeed.

#### Repair or Upgrade System Memory

To install missing System Memory, restore it, or upgrade it to the bundled version in an existing Managed or Embedded Project, run repair. A retired entry in manifest v5 (with v3/v4 compatibility) is removed only when its historical path, canonical identity, and issued content digest match. Customized content is preserved with a conflict; Mounted Projects are not touched:

~~~bash
memsphere project repair my-project
# You can also select the Project globally, or omit the name to use the current Primary Project
memsphere --project my-project project repair
~~~

Managed repair creates a controlled ChangeSet, validates the complete effective Memory, and publishes it automatically. A no-op repair creates no ChangeSet or Revision. If a failure occurs after ChangeSet creation, Memsphere preserves a read-only `abandoned` record with failure diagnostics and removes the Workspace candidate.

Embedded repair uses the effective Memory Root in the Git worktree where the command runs. It refuses to overwrite uncommitted changes on planned targets, validates the complete candidate Store in a temporary directory, and writes validated System Memory differences back to the current worktree. It does not commit, push, or perform a Managed publish. Review the result with an ordinary `git diff` and integrate it through the repository's normal workflow. Running it in a linked worktree does not modify the main worktree; a no-op repair writes nothing.

### 6.6 Discover and Read Memory

List all Memory visible to the current Project, or list only Procedures:

~~~bash
memsphere memory list
memsphere memory list --kind procedures
~~~

The list is for discovering candidates. After selecting one, read the complete Memory:

~~~bash
memsphere memory read <reference>
~~~

### 6.7 Run Your First Procedure

After reading the target Procedure, start a named Run:

~~~bash
memsphere run start <procedure-name> --name "<run-name>"
~~~

Each Procedure Run step states its Artifact requirements. The Agent reports results through `run report`; Memsphere validates them, records state, and enters formal Review when required. If no Procedure applies, `memsphere run start --name "<run-name>"` starts free exploration. Report an Artifact when a complete result is needed for reference, review, handoff, or delivery.

New Agent Reviewers automatically traverse a frozen rule tree. `memsphere run review report --assignment A --artifact '{"applicable":true,"comments":[]}'` confirms the current node and displays the next one; report only unsatisfied or undetermined rules, and omit comments to retain saved findings. `comment add/update/delete` and `update --node N` edit without advancing; `list` reads the tree and `show --all` reads saved judgments. The bound `memsphere continue` routes are also available. Content commands accept either an inline JSON --artifact or --artifact-file. After every tree, including an empty tree, open review asks for additional issues based on role and experience. Following final recheck, `submit --artifact '{"vote":"approve","summary":"Conclusion"}'` submits the existing comments and an independent vote once. Humans submit a conclusion directly; historical reviews without trees keep their interaction protocol.

After a Review starts, use `memsphere run binding show/update` or the View to change later reviewers. The current and historical rounds stay unchanged; the next round of the same Review uses the last successfully saved Binding. Saving a Binding in the View does not require the Settings operation token.

A Review Slot in a graph Procedure Run can bind the Runner (reserved id `runner`), alone or mixed with other Actors, for example `memsphere run binding update --run R --slot S --actor runner`, or `{"actors":["runner"]}` in the start preflight. The Runner needs `artifact.read` and `decision.decide`. A round that binds the Runner dispatches no external reviewer; the Runner self-checks the same node tree an Agent Reviewer gets: `memsphere run review show/report/update/comment/submit --run R --review graph-review-R__S` (or `memsphere continue review ...` while bound to the Step). Node judgments can be recorded at any time; `submit` waits until every Agent opinion is in. The self-check vote is the round's Runner decision vote, so `run review vote` is rejected with `RUNNER_VOTE_IN_SELF_CHECK` in that round. Rebinding affects only the next round; legacy flow Runs cannot bind the Runner. The View shows the self-check progress, comments, vote and summary.

In a graph Procedure Run, an Agent participant can keep its context across review rounds. The Project sets the default with `control_plane.actors.<id>.agent.context_continuity`: `round` starts a new session for every round; `review` keeps one session across the rounds of the same Step's review; `run` keeps one session for all of that participant's reviews in the Run. At start, override it at the top level of the review-config with `"participants": {"<actor>": {"context_continuity": "review"}}`; while the Run is active, read it with `run binding show` and adjust it with `memsphere run binding continuity --run R --actor A --mode review` or the View. Changes apply from the next round; switching to `round` also makes this round's retries start a new session. In a continuous session the Reviewer is first told what changed when it enters a new round, a retry of the same round or a new review, and it still reviews and votes independently each round; `run review show --round <roundId>` reads its own comments and their dispositions from an earlier round. One session handles one review at a time and the others queue; `run review wait`, `run status` and the View show the queue and the review holding the session. The session's default directory is empty only when the session starts, is kept with the session, and is removed when the review passes, is superseded, the Run ends or the mode changes. A session can only be resumed on the machine that started it; when resuming fails, the Attempt fails with `agent_session_resume_failed` or `agent_session_resume_unsupported` instead of starting a new session: fix the cause and `run review retry`, or switch to `round` first and then retry. TraeX defaults to `review` like other Providers. Existing Runs with participant settings but no mode specified for TraeX use this default from the next round. Rounds already started keep their original mode. A participant left on the default falls back to `round` for an Attempt whose ACP adapter does not declare session resume; an explicit `review` or `run` fails instead. Runs started before this setting existed keep `round`.

When the working directory is first released, Memsphere tries once to archive the local Reviewer session and keeps its history. This happens per attempt for `round` and free exploration, at the end of the Step review for `review`, and at Run completion or abandonment for `run`. Active and queued reviews retain the session. Cleanup leaves a directory in place if it was replaced or a legacy record lacks proof of ownership. Codex and Claude require the reversible archive extension. Claude’s native picker may still show a marked entry. Traex support covers the verified 0.226.0 default invocation. Qwen, Kimi and providers without verified support retain their history, as do sessions whose ownership or shutdown cannot be confirmed. Windows currently skips automatic archiving because process tree shutdown cannot be verified. Agent Activity records the outcome. Archive failures do not trigger retries or affect votes or Run results. For an ongoing review, Memsphere resumes directly. Only when Codex explicitly rejects that ID as archived and the Reviewer still holds the session does it unarchive and retry the same resume once.

You can also enter the following in a new Agent session:

~~~text
Use memsphere to start memsphere-tutorial-chapter-01.
~~~

The Agent will discover and read the applicable Procedure, create a Run, and advance through its steps.

### 6.8 Model and Data CLI

Commands use the current Project; prepend `--project <name>` to select one explicitly. Every model ID ends in `.json`, including `memsphere/model-registration.json`, `memsphere/run/artifact.json` and the metamodels `json-schema/draft-07.json` and `raw.json`. Store, Factory and record IDs do not change as a result.

| Command | Main options |
| --- | --- |
| `model list` | `--origin project\|system\|market`, `--package <id>` or `--unpackaged`, repeatable `--tag <tag>`, `--query <text>`, `--status available\|unavailable` |
| `model read <model-ref>` | `--part definition\|registration\|all`; defaults to definition |
| `model create <model-ref>` | Required `--definition-file <path\|->`; optional `--name`, `--description`, `--package`, `--package-name`, repeatable `--tag` |
| `model update <model-ref>` | Replace `--definition-file` or change the registration fields above; repeatable `--unset name\|description\|package\|package_name\|tags` removes fields |
| `model delete <model-ref>` | Delete an unused Project or imported model |
| `model validate <model-ref>` | Optional `--definition-file <path\|->`, `--check definition\|runtime` (runtime by default), `--check-data`, repeatable `--store <id>` |
| `data store list / read <store-id>` | list filters direct bindings with `--model <ref>` and `--kind data\|value` |
| `data store create <store-id>` | Required `--model <ref>`, `--kind data\|value`, `--factory <id>`, `--config-file <path\|->` |
| `data store remove <store-id>` | Remove registration while retaining the data directory and contents |
| `data list / read <id> / has <id>` | Required `--store <id>`; read accepts `--metadata-only` or `--path <path>` |
| `data create <id> / update <id>` | Required `--store <id>` and exactly one of `--value <json>`, `--value-file <path\|->`, `--payload-file <path\|->`; Payload also requires `--content-type <mime>` |
| `data edit <id>` | Required `--store <id>` and `--patch <json>` or `--patch-file <path\|->`; RFC 6902 JSON Patch |
| `data delete <id>` | Required `--store <id>` |
| `data export <id>` | Required `--store <id>`, `--as json\|payload`, `--out <path\|->` |
| `data validate [id]` | Stored records use `<id> --store <id>`; candidates use `--model <ref>` and `--value` or `--value-file` |

Model create/update must pass definition, local-reference and Runtime checks. Only `$ref: ""`, `"#"` and `#/...` within the same model are supported; cross-model and external URI references are rejected. The current JSON Schema Runtime supports explicit types, object fields, homogeneous arrays, local recursion and supported numeric, length and enum constraints. Rules it cannot fully execute, such as unions, conditionals, boolean subschemas and `format`, are rejected. Unavailable models remain discoverable for diagnosis, but normal reads and registration-only updates cannot bypass validation. `validate --check definition` is diagnostic and does not establish usability. System models are entirely read-only. A model used by a Store permits registration changes and source formatting changes that preserve its definition, but cannot be semantically replaced or deleted.

Prepare this UTF-8 JSON definition as `counter.json`:

```json
{"type":"object","properties":{"count":{"type":"integer","minimum":0}},"required":["count"]}
```

Save `{"directory":"data/counters"}` as `store.json`, then run:

```sh
memsphere model create counter.json --definition-file counter.json --tag sample --output json
memsphere data store create counters --model counter.json --kind value --factory memsphere/filesystem-json --config-file store.json --output json
memsphere data create one --store counters --value '{"count":1}' --output json
memsphere data read one --store counters --path '$.count' --output json
memsphere data edit one --store counters --patch '[{"op":"replace","path":"/count","value":2}]' --expected-revision 1 --output json
memsphere data export one --store counters --as json --out one.json --output json
```

`--path <path>` currently uses RFC 9535 JSONPath. With this option, `value` is always an array of matched values: no match yields `[]`, a matched null yields `[null]`, and a matched array is not flattened. Omitting it returns the whole value. JSON Patch `path/from` use RFC 6901 JSON Pointer, a different syntax. File options accept `-` to consume stdin once. JSON input accepts a UTF-8 BOM and rejects invalid UTF-8 or JSON.

Business data requires an explicitly registered Store; commands neither infer one from a model nor access Run, archive or system model stores. A Store directory may be absolute or relative: absolute paths use the specified location, while relative paths resolve from the Registry Project root. Both undergo overlap and content compatibility checks. ValueStore uses `memsphere/filesystem-json` and record IDs without the physical filename suffix. DataStore uses `memsphere/filesystem`, IDs with a MIME-mapped suffix, and supports Payload input. `update` replaces the whole record. ValueStore update/edit/delete accept `--expected-revision` to prevent stale overwrites; The filesystem DataStore supports neither that option nor edit. TOS revision-mode DataStores require a revision token for update/delete; raw-mode TOS Stores reject overwrite. Models have no user-facing revision or CAS option.

Model, data and Store writes support `--dry-run` to check the proposed change. Export is an exception: it writes only the explicit target and refuses to overwrite an existing file. `--out -` emits raw content and is incompatible with a JSON receipt. Ordinary reads do not create directories, repair registration or update business state. File writers coordinate through native locks across local processes; the operating system releases ownership on process exit. Coordination files may remain and must not be deleted as stale locks. This protects local filesystem access through the same protocol, without promising network filesystem locking or consistency with external programs that edit files directly. Unsupported locking fails explicitly.

All six `list` commands—model, data, data store, project, memory and archive—accept `--limit <n>` and `--cursor <token>`. The default is 100 and the range is 1–1000. Filtering precedes pagination, except for archived Runs, where filters only cover the current page. JSON/YAML results contain `{ "items": [...], "nextCursor": "..." }`; the final page omits nextCursor, and empty results have an empty items array. A continuation can change limit but must retain its command, Project/Store/Run, filters and Memory parent scope. Memory children retain declaration order. Reviewer lists remain bound to the Session Project and frozen Run.

```sh
memsphere model list --origin project --limit 20 --output json
memsphere model list --origin project --limit 20 --cursor '<nextCursor>' --output json
memsphere data store list --kind value --limit 20 --output json
memsphere memory list --kind procedures --limit 20 --output json
```

Ordinary commands display public facts and next actions as a text prompt by default. Use `--output json` to read the same facts and actions from stdout as one JSON value with jq or another program. Failures exit with a nonzero status and emit JSON errors to stderr, with a stable `error.code` and optional fields approved for that code. Raw exports, pinned materials, help, and version have their own output protocols.

## 7. Memsphere Is Still Evolving

The sections above describe the complete direction Memsphere is working toward. We are beginning with the most important foundation and turning that direction into reality one step at a time.

The current version provides Memory as an Agent-readable semantic foundation and supports Project App installations combining Memory, interfaces, models, data extensions, and independent CLI registration. See the [App guide](docs/app-guide.en.md).

Memsphere currently supports four kinds of Memory:

| Type | Question it answers |
| --- | --- |
| Concept | “What is it?” — defines concepts, boundaries, and relationships within a Project |
| Statement | “What must be true?” — preserves facts, principles, constraints, and rules |
| Schema | “What does a valid result look like?” — defines values, fields, and delivery contracts |
| Procedure | “How is this done?” — defines executable, verifiable, reusable processes |

Together, these four types form the semantic part of software. Concept gives the Agent the right understanding. Statement constrains decisions. Schema constrains results. Procedure organizes execution.

The current version also provides:

- **Project**: organizes persistent or repository-managed Memory and binds it to a working directory;
- **Model and data CLI**: validates and manages models, registers business Stores and reads or writes data through explicit IDs;
- **Run**: a named, stateful task execution, either following a Procedure or supporting free exploration when none applies;
- **Artifact**: preserves each step's deliverable and validates it against a Schema;
- **Review**: lets people or Agents review Run artifacts;
- **ChangeSet**: safely edits, validates, and publishes Memory changes;
- **View**: locally browses Memory, Runs, Reviews, and changes;
- **Skill integration**: lets compatible Agents discover Memsphere and work according to Project Memory.

Memsphere is still at an early stage. These capabilities are the first foundation of the larger vision, not the destination. CLI, data, and interfaces are the next areas that need to become first-class assets.

Memsphere will continue to expand according to the same principles:

- let stable steps be distilled into CLI tools designed for Agents;
- turn data and documents produced by Runs into managed data assets;
- give capabilities that require direct human interaction interfaces that can be generated and maintained;
- let these assets begin in natural language and gradually become structured through use;
- let the same personalized software continue to run across different models and Agents.

Our goal is not to turn everyone into a programmer in the traditional sense. It is to let every person and every organization own software that truly fits them.

## 8. Development

Architecture and specialized designs:

- [Architecture](docs/architecture.en.md): system positioning, Project and App boundaries, and code layers.
- [App Design](docs/app-design.en.md): App composition and Memory ownership, installing and organizing multiple Apps in a Project, and frontend/backend collaboration.
- [Create and Install an App](docs/app-guide.en.md): minimal App files, author deliverables, and Project installation and usage.
- [Data Layer Design (Chinese)](docs/data-layer-design.md): data protocols, models, Runtimes, Stores, and data extensions.
- [View Plugin Design](docs/view-plugin-design.en.md): frontend plugins, Slots, lifecycle, and failure isolation.

~~~bash
git clone https://github.com/billtenor/memsphere.git
cd memsphere
npm install
npm run build
npm test
node scripts/model-data-smoke.mjs
~~~

Read [CONTRIBUTING.md](CONTRIBUTING.md) before contributing. For security issues, see [SECURITY.md](SECURITY.md).

CI uses Node 22: PRs run the complete retained suite on Linux, native platform contracts on macOS/Windows, and installed-package Windows shell smoke tests. Full runs after merges into master and before releases cover all three platforms. Subsequent PRs wait for master full and are blocked on failure; a successful full on the repair PR’s current head unlocks it. See [CI profiles and test audit](docs/ci-performance.md) for commands, coverage tradeoffs and cost measurements.

## 9. License

Memsphere is licensed under the Apache License 2.0. See [LICENSE](LICENSE) for details.


### Upgrading Memsphere

```bash
# Update one Project's bundled System Memory and system models/registrations
memsphere project upgrade my-project --output json
# Retry an active dedicated upgrade in its original worktree
memsphere project upgrade my-project --change <change-id> --output json
# Update the selected Agent Skill (init --force equivalent)
memsphere skill upgrade --global
```

There are three upgrade paths: Project runtime resources (`project upgrade`), Agent Skill (`skill upgrade`, with default/global/directory targets), and the CLI itself (npm or source checkout, according to its installation). The complete Agent assistance instructions are maintained in `src/skills/memsphere/SKILL.md`. CLI upgrades supply the resources that subsequent Skill and Project upgrades install; View restart and old-format migration are conditional steps.

The `storeBindings` phase of `project upgrade` converts the five default legacy context_control Store entries into an active `context_control-local` before system models are installed (configuration only; records are not rewritten); without legacy entries it activates, after the install, `context_control-local` and uses any records already in the default directories. Its `models` phase converts records of known earlier context model versions, then installs the system models (the five context models among them, read-only); Project models that use a system model ID stop it and are listed in `models.conflicts` (model, file and any bound `storeIds`); run the commands in `models.steps` in order: release the StoreSets that bind them, delete the models, rerun the upgrade and activate those StoreSets again with their parameters. These steps never delete or move data; between deactivation and reactivation commands that use those Stores fail, a command still running across the change may report `STORE_CHANGED` and only needs a rerun, and after reactivation existing Runs and records are available as before, except that Runs listed in the deactivation preview's warnings.procedures still cannot write and must be started again; each step's `--dry-run` warnings show its actual impact; when a bound Store is not provided by a StoreSet only `conflicts` is given, without steps: handle those Stores by hand, then rerun the upgrade (an ordinary Store can be removed with `data store remove`; legacy context_control entries cannot be removed by command, only by editing config.json). A bound model is never deleted directly (`MODEL_IN_USE`). When blocked read `storeBindings.recovery` (`fix_configuration_then_retry`, `move_records_then_retry` or `unsupported_backend`), then follow `storeBindings.blocked`: restore `missing` entries pointing to the default directories and fix `modelMismatch` model/kind (neither moves data), then retry; `locationNotDefault` means records are in other local directories: move them into the empty default directories, update the configuration and retry; `otherFactory` means records live in another backend (for example TOS), which cannot be converted: handle it separately and keep using a CLI version from before StoreSets meanwhile.

Managed System Memory changes are validated and published through a dedicated ChangeSet. Embedded upgrades use a separate branch/worktree based on `master`, create a dedicated System-only ChangeSet, and leave Git commit/push/merge to the authorized Agent/user workflow. Preparation success is `integrationStatus=pending`; make a separate System Memory commit, review and merge into `master` to complete the ChangeSet. Existing user diffs and collaborative ChangeSets are not reused. Non-master integration targets are currently unsupported. `project repair` and `project models initialize` retain their single-purpose behavior. Upgrading models does not migrate frozen Run history.

### Dependency graph procedures

`memsphere-20261027-stable` adds `mode: graph`, with `actions`, `!dependency`, optional JSONata `when`, cycles and automatic `collect`. This version no longer supports flow: Procedures without mode and flow Runs are marked as needing migration, and operations on them fail with the migration steps; use memsphere 0.1.5 to keep running flow.

```bash
memsphere run start --file graph.yaml --name "Business analysis"
memsphere run step enter --run R --step S  # choose when multiple Steps are ready
memsphere continue report --artifact-file result.json
memsphere continue review wait
memsphere continue review vote --vote approve
memsphere run finish --run R
```

Continue uses the calling Agent session. Detect Codex, Traex, or Claude Code under Settings → Runner Agent and enable identity first; use native `run` commands when no session is recognized. `review wait` returns available results immediately; otherwise Runner settings choose asynchronous registration or synchronous waiting, without a `--sync` option. Queue notifications use the Run’s frozen language for the sender label and instruction. The third line is a native wait command for the delivered review round. Open the notification to read that round. Running `continue review wait` afterwards follows the current session. Repeated calls reuse active tasks; terminal history does not block a new necessary wait. Use `run review wait status --review R` to inspect tasks and `run review wait retry --review R --round ROUND` to retry a failed delivery explicitly.

For Claude Code Reviewers, install `@agentclientprotocol/claude-agent-acp` separately and authenticate Claude Code. The adapter must support the compatible ACP protocol version and the session runs in `auto` permission mode; the chosen model must support auto mode (and Claude settings must not disable it), otherwise startup fails with the reason. You can choose a model on the Agent Actor.

Reviewer permissions: the Reviewer gets a default directory. In round mode every round of review gets a fresh empty one; in a continuous mode the directory is empty when the session starts and is kept for the session until it ends. The Reviewer may read, write and run commands freely in it, checking out code itself when needed; Memsphere copies no code. Operations outside it fall into two classes by Provider:

- Provider-controlled (Claude Code, Codex, Traex): Claude Code's automatic approval decides in `auto` mode; Codex runs in `agent` (Auto review) mode, whose automatic review decides on leaving the workspace or going online; TraeX uses the workspace-write sandbox with network access. Its ACP adapter may still request approval despite the `--ask-for-approval never` launch flag. Requests that still need human confirmation are always denied; the Reviewer continues after the denial and the next reminder says so. If the session cannot enter the required mode, startup fails.
- Unrestricted (Kimi, Qwen): all operations stay automatically approved, without directory limits.

The default directory is not write protection for files outside it or for review data. Reviewers submit comments and votes through `"$MEMSPHERE_CLI"` under the session's identity; this binding prevents mistakes but cannot stop a Reviewer from deliberately impersonating another assignment (see issue #205). Verified adapter versions: claude-agent-acp 0.109.1 and codex-acp 2.12.1; re-verify this behavior after upgrading an adapter.

On Linux, you can enable asynchronous waits for the Claude Code Runner. When registering a wait and sending a notification, Memsphere uses `claude agents --json` to verify the original session and checks its local inbox. The session handles incoming messages according to Claude Code's `crossSessionInbound` policy. If the session capability is unavailable, turn off asynchronous execution to wait synchronously. Task status records when Memsphere writes to the inbox (`sentAt`) and when the original session reads the review result (`readAt`).

Manage the Home background process with `memsphere daemon start/status/stop/restart`. View retains `view start/status/stop/restart`; stopping View leaves waiting tasks active, and restarting the daemon restores the previous View running/stopped intent. No operating-system boot service is installed.

Dependencies create pending Step instances before production. Enter is idempotent; Continue stays bound to one Step until completion. Formal reviews also support `continue review resolve` and `continue review submit-for-human`, with the native commands’ explicit authorization, options and permission checks. An entry Action prepares business materials; startup accepts no structured business input. Graph runs use model Stores; the context models are read-only system models, and existing Projects run `project upgrade` when prompted. See the [graph syntax and examples](docs/procedure-graph-syntax.md) for model/payload contracts.

Procedures must declare `mode: graph`; the agile development procedure uses graph. The CLI can rewind an upstream Step while retaining historical artifacts and dependencies:

```bash
memsphere run step rewind --run R --step S --dry-run --output json
memsphere run step rewind --run R --step S --reason "Revise product plan"
memsphere run step enter --run R --step <replacementStepId>
```

Enter the new pending target explicitly. Dependent work is rebuilt, independent branches remain, and superseded Steps reject submissions. Recover saved operations with status on the same Run. Rewind does not undo code or external side effects.

TOS business DataStores (`memsphere/tos`) use the official SDK with an existing bucket and dedicated prefix. Add, edit or delete named credential sets under Settings → Volcengine cloud → TOS credentials, then choose a saved name from the dropdown when creating a binding in Project business Store settings, or use `data store create --kind data --factory memsphere/tos --config-file tos.json`. Raw mode preserves original bytes and rejects overwrite; revision mode supports conditional updates and logical deletion using opaque string tokens. See [TOS DataStore](src/data/extensions/tos-datastore/README.md) for configuration, limits and SDK maintenance. All public Store revision tokens, including filesystem JSON ValueStore tokens, are strings. Only records bound to TOS are stored in the cloud.

**StoreSets** are configuration templates for a group of Stores: `{{name}}` interpolation renders shared settings into each explicitly listed StoreId, and one group of Stores can have several switchable StoreSets. Manage them with `memsphere data store-set list/read/create/update/remove/activate/deactivate/migrate`; activating, switching (`--replace`) and deactivating run `--dry-run` first to show impact and warnings, then `--confirm <digest>`. Warnings do not block the operation: runs are running Runs that cannot be read or continued until their original location is active again, procedures are Runs whose frozen business write targets change; their writes are refused even after the Store is active again (a new binding), so start them again, and apps are Apps that use those Stores. Switching changes locations and never migrates data; to keep existing data, first copy it with `memsphere data store-set migrate --from-store-set A --to-store-set B` (the source is kept, the target is not overwritten, ValueStores only; stop writing from the start of the migration until the switch is complete). The five context_control Stores come from one StoreSet as a whole, such as the builtin `context_control-local` (active by default for new Projects) or `context_control-tos` (location and credentials as activation parameters). Settings → Business Stores offers the same operations. See the System Memory concept `concepts/memsphere-store-set`.

**Where archived Runs are kept**: archived Runs can be stored apart from daily Runs, for example daily Runs on this machine and archives in TOS. The archive Stores `context_control_archive/*` come from `context_control_archive-local` (active by default for new Projects) or `context_control_archive-tos`, chosen with the StoreSet commands above or in Settings. While they are active, `archive run` moves all records of the Run there and `archive restore run` moves them back; otherwise archiving only marks the Run.

- Upgrading an existing Project does not enable them. `archiveStores.steps` in the `project upgrade` result gives the commands; after enabling them, Runs archived earlier appear in the archived list and with `--archived` only once `memsphere archive migrate` has moved them.
- From this machine to TOS: run `memsphere data store-set migrate --from-store-set context_control_archive-local --to-store-set context_control_archive-tos --var region=… --var endpoint=… --var bucket=… --var prefix=… --var-json 'credentials=…'`, then switch with `data store-set activate context_control_archive-tos --replace context_control_archive-local`. Meanwhile do not archive, restore or change tags of archived Runs.
- Reading an archived Run by ID needs `--archived`, for example `memsphere run show --run R --archived`; View links carry `status=archived`.
- Archived Runs are read page by page, most recently changed first, without a total. Name search and tag filters only cover what has been read; a complete Run ID searches everything.
- Limits: do not archive or restore the same Run from several machines at once; enabling an archive location that already holds many records checks each of them and takes a while; a Project with archive Stores can no longer be opened by an older CLI.

Deleting a saved TOS credential leaves Store references and cloud data intact; affected Stores need another credential. The delete button outside each expandable Store configuration only removes its binding after confirmed configuration save.

TOS JSON ValueStore uses `--kind value --factory memsphere/tos-json`, without mode. It supports atomic upsert, optional expectedRevision checks and recreation after deletion. Write conflicts fail without retry. Both TOS Store kinds accept editable dataTimeoutMs/controlTimeoutMs, each defaulting to 120000 milliseconds. TOS JSON ValueStore reads are sent again after a failed connection or 20 seconds without progress, still within that timeout; writes are not.
