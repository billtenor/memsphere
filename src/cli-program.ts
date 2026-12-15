import { registerResultAction, bindCliOutputs } from "./commands/output.js";
import { runExportFacts, runExportVerifyFacts, snapshotCreateFacts } from "./commands/run-snapshot.js";
import { runTagAddFacts, runTagRemoveFacts } from "./commands/run-tag.js";
import { registerReviewNodeCommands, reviewNodeCommand } from "./commands/review-nodes.js";
import { withConfigReadScope } from "./config-read-scope.js";
import { installReviewerCommands, inReviewerSession } from "./acp/reviewer-commands.js";
import { registerDaemonCommands, registerWaitTaskCommands } from "./daemon/commands.js";
import { registerContinueCommand } from "./commands/continue.js";
import { registerExplorationCommands } from "./commands/context-control.js";
import { projectUpgradeCommand } from "./commands/project-upgrade.js";
import { createRequire } from "node:module";
import { Command, Option } from "commander";
import { z } from "zod";
import { registerAppCommands } from "./commands/app.js";
import { parseCli } from "./commands/cli-errors.js";
import { addCliOutput, cliHelpNote, commandFacts } from "./commands/output.js";
import { registerModelCommands } from "./commands/model.js";
import { registerDataCommands } from "./commands/data.js";
import { memoryChangeShowCommand } from "./commands/memory-change-show.js";
import {
  archiveListCommand,
  archiveRestoreRunCommand,
  archiveRunCommand
} from "./commands/archive.js";
import {
  memoryChangeResumeCommand,
  memoryChangeClaimCommand,
  memoryChangeCompleteCommand,
  memoryChangeFinishCommand,
  memoryChangeValidateCommand,
  memoryDeleteCommand,
  memoryEditCommand,
  memoryListFacts,
  memoryPublishCommand,
  memoryPushCommand,
  memoryRecoverCommand,
  memoryReadCommand,
  memoryRenameCommand,
  memorySyncCommand,
  memorySyncPublishFacts
} from "./commands/memory.js";
import {
  projectBindFacts,
  projectCloneFacts,
  projectCreateFacts,
  projectListCommand,
  projectMountFacts,
  projectModelsInitializeCommand,
  projectPruneCommand,
  projectRepairFacts,
  projectRegisterFacts,
  projectShowCommand,
  projectUnbindFacts,
  projectUnmountCommand
} from "./commands/project.js";
import {
  migrateArtifactContractV2Command,
  migrateMemorySyntaxCommand,
  migrateSchemaContractV2Command
} from "./commands/migrate.js";
import { migrateProcedureFlowGraphCommand } from "./commands/migrate-procedure-flow-graph.js";
import { migrateRunFlowGraphCommand, type RunFlowGraphOptions } from "./commands/migrate-run-flow-graph.js";
import { memoryKinds } from "./memory/kinds.js";
import {
  runAbandonCommand,
  runEnterSchemaCommand,
  runArtifactContractShowCommand,
  runArtifactShowCommand,
  runArtifactExportCommand,
  runBindingShowCommand,
  runBindingUpdateCommand,
  runBindingContinuityCommand,
  runRepeatCommand,
  runReportCommand,
  runReviewCommentCommand,
  runReviewResolveCommand,
  runReviewRetryCommand,
  runReviewAssignmentShowCommand,
  runReviewSubmitCommand,
  runReviewSubmitForHumanFacts,
  runReviewVoteCommand,
  runReviewWaitCommand,
  runSchemaShowCommand,
  runSchemaReportCommand,
  runShowCommand,
  runSkipCommand,
  runStartFacts,
  runStepShowCommand,
  runStatusCommand,
  runTryRunCommand
} from "./commands/run.js";
import { skillInitFacts, skillUpgradeFacts } from "./commands/skill.js";
import { validateFacts } from "./commands/validate.js";
import { runArtifactReviewAgentWorker } from "./acp/review-worker.js";
import {
  viewRestartCommand,
  viewServeCommand,
  viewStartCommand,
  viewStatusCommand,
  viewStopCommand
} from "./commands/view.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };
export async function runCli(argv = process.argv): Promise<void> {
  if (inReviewerSession()) return withConfigReadScope(() => executeCli(argv));
  return executeCli(argv);
}

async function executeCli(argv: string[]): Promise<void> {
  await parseCli(createCliProgram(), argv);
}

export function createCliProgram(): Command {
const program = new Command();

program
  .name("memsphere")
  .description("Manage local YAML-backed memory entities for AI runtimes.")
  .version(version)
  .option("--project <name>", "use one Project for this command without changing Workspace binding");

program.hook("preAction", () => {
  const selected = program.opts<{ project?: string }>().project;
  if (selected) process.env.MEMSPHERE_PROJECT = selected;
});

registerDaemonCommands(program);
registerModelCommands(program);
registerDataCommands(program);

registerResultAction(addCliOutput(program.command("debug-thread-id"))
  .description("Check whether this process was started in a Codex session."), () => {
    const identified = Boolean(process.env.CODEX_THREAD_ID?.trim());
    if (!identified) process.exitCode = 1;
    return commandFacts(() => z.object({ identified: z.boolean() }).strict().parse({ identified }));
  });

const project = program
  .command("project")
  .description("Manage persistent Memsphere Projects and Workspace bindings.");

registerAppCommands(program);

registerResultAction(project.command("models").description("Manage model registrations.")
  .command("initialize").description("Explicitly install system models, initialize registrations, and recover interrupted model operations.")
  .argument("[name]", "Project name; defaults to the current Primary")
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text")), projectModelsInitializeCommand);

registerResultAction(addCliOutput(project.command("create")
  .argument("<name>", "globally unique Project name")
  .option("--embedded <memory-path>", "use Memory inside the current Git repository")
  .option("--bind", "bind the current Workspace after creation")), projectCreateFacts);

registerResultAction(addCliOutput(project.command("clone")
  .argument("<repository>", "Git URL or local repository")
  .requiredOption("--name <name>", "globally unique Project name")
  .option("--branch <branch>", "controlled local branch")
  .option("--upstream <remote-branch>", "organization upstream, for example origin/master")
  .option("--bind", "bind the current Workspace after cloning")), projectCloneFacts);

registerResultAction(addCliOutput(project.command("register")
  .argument("<project-root>", "existing complete Project Root")
  .option("--bind", "bind the current Workspace after registration")), projectRegisterFacts);

registerResultAction(project.command("list")
  .option("--limit <n>", "maximum entries per page (1–1000; default 100)")
  .option("--cursor <token>", "continue with the previous page's nextCursor")
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text")), projectListCommand);

registerResultAction(project.command("show")
  .argument("[name]", "Project name; defaults to the current Primary")
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text")), projectShowCommand);

registerResultAction(project.command("upgrade")
  .description("Upgrade System Memory and system models/registrations for one Project.")
  .argument("[name]", "Project name; defaults to --project or the current Primary")
  .option("--change <id>", "retry the dedicated system upgrade ChangeSet in its worktree")
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text")), projectUpgradeCommand);

registerResultAction(addCliOutput(project.command("repair")
  .description("Restore or update bundled System Memory in a Managed or Embedded Project.")
  .argument("[name]", "Project name; defaults to --project or the current Primary")
  .addHelpText("after", () => cliHelpNote("project-repair"))), projectRepairFacts);

registerResultAction(addCliOutput(project.command("bind")
  .argument("<name>", "Project name")), projectBindFacts);

registerResultAction(addCliOutput(project.command("unbind")), projectUnbindFacts);
registerResultAction(addCliOutput(project.command("mount").argument("<name>", "read-only Project name")), projectMountFacts);
registerResultAction(addCliOutput(project.command("unmount").argument("<name>", "mounted Project name")), projectUnmountCommand);
registerResultAction(addCliOutput(project.command("prune").description("Remove missing registrations and their bindings.")), projectPruneCommand);

registerResultAction(program
  .command("validate")
  .description("Validate the current Project Store or one stateless Memory root.")
  .option("--memory-root <path>", "validate one Memory root without Home, Registry or Binding")
  .addOption(new Option("--format <format>", "diagnostic output format").choices(["text", "json"]).default("text"))
  .addHelpText("after", () => cliHelpNote("validate"))
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"])), validateFacts);

const memory = program
  .command("memory")
  .description("Discover and read memory entities.");

registerResultAction(memory
  .command("list")
  .description("List memory entities or the direct child nodes of one memory.")
  .argument("[reference]", "canonical logical reference, or bare canonical name or alias")
  .addOption(new Option("--kind <kind>", "filter or narrow resolution by memory kind").choices([...memoryKinds]))
  .option("--query <text>", "match a top-level canonical name or alias")
  .option("--node <node-ref>", "list direct children of a memory node")
  .option("--run <run-id>", "read from a Run's frozen Memory snapshot")
  .option("--limit <n>", "maximum entries per page (1–1000; default 100)")
  .option("--cursor <token>", "continue with the previous page's nextCursor")
  .addOption(new Option("--output <format>", "output format").choices(["yaml", "json", "text"]).default("text")), (reference, options) => memoryListFacts(reference, options));

memory
  .command("read")
  .description("Read one memory entity by canonical logical reference, or bare canonical name or alias.")
  .argument("<reference>", "canonical logical reference, or bare canonical name or alias")
  .addOption(new Option("--kind <kind>", "narrow name resolution by memory kind").choices([...memoryKinds]))
  .option("--node <node-ref>", "read one memory node with its required context")
  .option("--effective", "include the resolved effective rules for the selected memory or node")
  .option("--run <run-id>", "read from a Run's frozen Memory snapshot")
  .addOption(new Option("--output <format>", "output format").choices(["yaml", "json"]).default("yaml"))
  .action((reference, options) => memoryReadCommand(reference, options));

registerResultAction(addCliOutput(memory.command("edit")
  .description("Create or edit Memory in the current Embedded worktree or a Managed ChangeSet.")
  .argument("<references...>", "existing selectors, or new canonical <kind>/<name> references to create Memory")
  .option("--change <id>", "append targets to an existing ChangeSet")), memoryEditCommand);

registerResultAction(addCliOutput(memory.command("delete")
  .description("Delete existing Memory through a Managed ChangeSet.")
  .argument("<references...>", "existing Memory references")
  .option("--change <id>", "append targets to an existing ChangeSet")), memoryDeleteCommand);

registerResultAction(addCliOutput(memory.command("rename")
  .description("Rename a Memory canonical name through a Managed ChangeSet; retain its file path.")
  .argument("<reference>", "existing Memory reference")
  .argument("<new-name>", "new lowercase ASCII kebab-case canonical name")
  .option("--change <id>", "append target to an existing ChangeSet")), memoryRenameCommand);

registerResultAction(addCliOutput(memory.command("publish")
  .requiredOption("--change <id>", "ChangeSet id")
  .option("--message <text>", "Git commit message")), memoryPublishCommand);

registerResultAction(addCliOutput(memory.command("recover")
  .argument("<reference>", "frozen Memory reference")
  .option("--restore", "discard the external modification")
  .option("--create-change", "save the external modification as a ChangeSet candidate, then restore")), memoryRecoverCommand);

registerResultAction(addCliOutput(memory.command("push").description("Push the controlled Managed Memory branch without force.")), memoryPushCommand);
const memorySync = registerResultAction(addCliOutput(memory.command("sync").description("Merge the configured organization upstream.")), memorySyncCommand);
registerResultAction(addCliOutput(memorySync.command("publish")
  .requiredOption("--change <id>", "Sync ChangeSet id")
  .option("--message <text>", "merge commit message")), memorySyncPublishFacts);

const memoryChange = memory.command("change").description("Manage Memory ChangeSet candidates.");
memoryChange.command("show")
  .description("Read a pinned ChangeSet checkpoint without changing its state (JSON).")
  .argument("<change-id>", "ChangeSet id")
  .requiredOption("--checkpoint <digest>", "expected checkpoint digest; mismatch is rejected")
  .addOption(new Option("--part <part>", "material to read").choices(["summary", "diff", "memory", "validation"]).default("summary"))
  .option("--reference <reference>", "exact logical reference from the change list; required for memory")
  .addOption(new Option("--side <side>", "Memory version to read").choices(["before", "after"]).default("after"))
  .action(memoryChangeShowCommand);

registerResultAction(addCliOutput(memoryChange.command("resume")
  .argument("<change-id>", "ChangeSet id")), memoryChangeResumeCommand);

registerResultAction(addCliOutput(memoryChange.command("claim")
  .description("Claim a ChangeSet for processing in the current Workspace.")
  .argument("<change-id>", "ChangeSet id")
  .option("--force", "replace another Workspace claim")), memoryChangeClaimCommand);

registerResultAction(addCliOutput(memoryChange.command("finish")
  .description("Complete every processing Comment in one batch and release the current claim.")
  .argument("<change-id>", "ChangeSet id")
  .option("--comment <ids...>", "all processing Comment ids; partial completion is rejected")
  .addOption(new Option("--reason <reason>", "one completion reason for this entire batch").choices(["fixed", "rejected"]))), memoryChangeFinishCommand);

registerResultAction(addCliOutput(memoryChange.command("complete")
  .description("Complete an active ChangeSet that has no actual Memory differences or unfinished Comments.")
  .argument("<change-id>", "ChangeSet id")), memoryChangeCompleteCommand);

registerResultAction(memoryChange.command("validate")
  .description("Capture and validate the current Managed or Embedded Working Change.")
  .allowExcessArguments(false)
  .option("--change <id>", "ChangeSet id; inferred when the current Working Change is unambiguous")
  .addOption(new Option("--format <format>", "diagnostic output format").choices(["text", "json"]).default("text"))
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"])), options => memoryChangeValidateCommand(options.change, options));

const view = program
  .command("view")
  .description("Manage the local memory browser and review UI.");

registerResultAction(addCliOutput(view.command("start"))
  .description("Start the View service in the background."), viewStartCommand);

registerResultAction(addCliOutput(view.command("stop"))
  .description("Stop the managed View service."), viewStopCommand);

registerResultAction(addCliOutput(view.command("restart"))
  .description("Restart the managed View service."), viewRestartCommand);

registerResultAction(addCliOutput(view.command("status"))
  .description("Show the managed View service status."), viewStatusCommand);

view
  .command("serve", { hidden: true })
  .description("Run the internal View HTTP server.")
  .option("--config <path>", "config file path")
  .option("--state <path>", "service state file path")
  .action(viewServeCommand);

const skill = program
  .command("skill")
  .description("Manage memsphere Agent skills.");

registerResultAction(addCliOutput(skill
  .command("init")
  .description("Install memsphere Agent skills.")
  .option("--global", "install into ~/.agents/skills")
  .option("--directory <path>", "skills directory")
  .option("--force", "overwrite the existing skill")), skillInitFacts);

registerResultAction(addCliOutput(skill.command("upgrade")
  .description("Update the selected memsphere Skill installation (equivalent to init --force).")
  .option("--global", "install into ~/.agents/skills")
  .option("--directory <path>", "skills directory")), skillUpgradeFacts);

const run = program
  .command("run")
  .description("Run a Procedure or free exploration task; inspect and manage its results.");

registerResultAction(run
  .command("start")
  .description("Start a Procedure Run with a name/file, or free exploration without either.")
  .argument("[procedure-name]", "Procedure primary name or alias; omit for free exploration")
  .requiredOption("--name <name>", "name for this run")
  .option("--file <path>", "Procedure YAML file instead of a procedure name")
  .option("--change <id>", "Procedure only: validated candidate Memory in an active ChangeSet")
  .option("--review-config <path>", "Procedure only: bind formal Review Slots")
  .option("--tag <tag>", "Run tag; repeatable", (value: string, previous: string[] = []) => [...previous, value]), (procedureName, options) => runStartFacts(procedureName, options));

registerResultAction(run
  .command("report")
  .description("Report a Procedure step Artifact or a complete free exploration Artifact.")
  .requiredOption("--run <id>", "run id")
  .option("--step <id>", "graph Step instance id")
  .option("--artifact <value>", "artifact value")
  .option("--artifact-file <path>", "read artifact value from file")
  .option("--write-options <json>", "inline JSON write options for a model Artifact (data_id)")
  .option("--revision-summary <text>", "revision summary")
  .option("--revision-summary-file <path>", "read the revision summary from file"), runReportCommand);

registerResultAction(run
  .command("abandon")
  .description("Abandon a running Run after an explicit Human decision; this does not archive it.")
  .requiredOption("--run <id>", "run id")
  .option("--reason <text>", "optional Human-provided reason")
  .option("--reason-file <path>", "read the optional reason from a file")
  .option("--actor <id>", "Human Actor id from the frozen Run snapshot"), runAbandonCommand);

registerResultAction(run
  .command("show")
  .description("Show a Procedure outline or free exploration Artifact graph summary.")
  .requiredOption("--run <id>", "run id")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runShowCommand);

const runBinding = run
  .command("binding")
  .description("Inspect or update future Review Slot bindings and Agent participant context continuity for a running Run.");

registerResultAction(runBinding
  .command("show")
  .description("Show frozen Actors, current-round bindings, next-round bindings, affected scopes, history, and Agent participant context continuity.")
  .requiredOption("--run <id>", "run id")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runBindingShowCommand);

registerResultAction(runBinding
  .command("update")
  .description("Replace one Slot binding for the next round of an active Review or for future Reviews.")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--slot <procedure::slot>", "fully qualified Review Slot key")
  .option("--actor <id>", "bind a frozen Actor; repeat for multiple Actors", (value, previous: string[]) => [...previous, value], [])
  .option("--skip", "explicitly skip this Slot for future Reviews")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runBindingUpdateCommand);

registerResultAction(runBinding
  .command("continuity")
  .description("Set an Agent participant's context continuity for this graph Run; it applies from the next round, and switching to round also applies to retries of the current round.")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--actor <id>", "Agent participant id")
  .addOption(new Option("--mode <mode>", "context continuity").choices(["round", "review", "run"]).makeOptionMandatory())
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runBindingContinuityCommand);

registerResultAction(addCliOutput(run
  .command("try-run")
  .description("Generate Agent Review launch and Prompt evidence without starting ACP Agents.")
  .requiredOption("--run <id>", "run id")), runTryRunCommand);

const runStep = run
  .command("step")
  .description("Inspect one Run step.");

registerResultAction(addCliOutput(runStep.command("enter")
  .description("Enter a graph Step instance and return its execution prompt.")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--step <id>", "Step instance id")), async options => { const { graphCommand } = await import("./commands/procedure-graph.js"); const result = await graphCommand("enter", options); if (!result) throw new Error("enter requires a graph Run"); return result; });

registerResultAction(runStep.command("store")
  .description("Manage a graph Step's business Store write.")
  .command("retry")
  .description("Explicitly retry the fixed candidate's business Store write.")
  .requiredOption("--run <id>", "Run id")
  .requiredOption("--step <id>", "Step instance id")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), async options => {
    const { graphCommand } = await import("./commands/procedure-graph.js");
    const result = await graphCommand("store-retry", options); if (!result) throw new Error("store retry requires a graph Run"); return result;
  });

registerResultAction(runStep.command("rewind")
  .description("Rewind a current graph Step, retaining history and rebuilding affected dependencies.")
  .requiredOption("--run <id>", "Run id")
  .requiredOption("--step <id>", "current production Step id")
  .option("--dry-run", "preview affected Steps without writes")
  .option("--reason <text>", "reason for rewind")
  .option("--reason-file <path>", "read rewind reason from a file")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), async options => { const { graphCommand } = await import("./commands/procedure-graph.js"); const result = await graphCommand("rewind", options); if (!result) throw new Error("rewind requires a graph Run"); return result; });

registerResultAction(runStep
  .command("show")
  .description("Show the detailed contract and instructions for one Run step.")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--step <ref>", "step ref from run show")
  .option("--candidates", "Read the reporting session's full list of undeclared materials for this exploration Step")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runStepShowCommand);

const runArtifact = run
  .command("artifact")
  .description("Inspect a Procedure or free exploration Artifact.");

registerResultAction(runArtifact
  .command("show")
  .description("Read an Artifact; --artifact fixes a model-backed version, --step selects a Procedure Step.")
  .option("--assignment <id>", "Artifact Review Assignment bound to the active ACP Session")
  .option("--run <id>", "run id")
  .option("--step <ref>", "step ref from run show")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runArtifactShowCommand);

const runArtifactContract = runArtifact
  .command("contract")
  .description("Inspect the frozen contract for an Artifact.");

registerResultAction(runArtifact
  .command("export")
  .description("Save a file Artifact to a local working copy.")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--step <ref>", "step ref from run show")
  .requiredOption("--file <path>", "local destination")
  .option("--force", "overwrite the local destination")
  .addOption(new Option("--output <format>", "text or json").choices(["text", "json"]).default("text")), runArtifactExportCommand);

registerResultAction(runArtifactContract
  .command("show")
  .description("Show the complete frozen Action and Artifact contract.")
  .option("--artifact <id>", "fixed authorized Artifact version in a Reviewer Session")
  .option("--assignment <id>", "Artifact Review Assignment bound to the active ACP Session")
  .option("--run <id>", "run id")
  .option("--step <ref>", "step ref from run show")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runArtifactContractShowCommand);

const runSchema = run
  .command("schema")
  .description("Inspect the active Schema writing context and managed draft.");

registerResultAction(runSchema
  .command("show")
  .description("Show Schema progress, production constraints, and the managed draft path.")
  .requiredOption("--run <id>", "run id")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text"))
  .option("--step <id>", "graph Step id"), runSchemaShowCommand);

registerResultAction(runSchema.command("report").description("Save the current graph Schema field to its draft and advance.")
  .requiredOption("--run <id>", "run id").requiredOption("--step <id>", "graph Step id")
  .requiredOption("--position <token>", "expected current Schema position")
  .option("--artifact <text>", "current field content").option("--artifact-file <path>", "current field content file")
  .addOption(new Option("--output <format>", "text or json").choices(["text", "json"]).default("text")), runSchemaReportCommand);

const runReview = run
  .command("review")
  .description("Manage Procedure Review, progressive exploration Review, or light feedback.");

const reviewWait = registerResultAction(addCliOutput(runReview
  .command("wait")
  .description("Wait until assigned reviews are submitted or the current round is decided.")
  .option("--review <id>", "artifact review id")
  .option("--notification-round <id>", "read the result of this specific notification round")
  .option("--callback <reference>", "read back a notification for the current Claude Code session")), runReviewWaitCommand);
registerWaitTaskCommands(reviewWait);

registerResultAction(addCliOutput(runReview
  .command("vote")
  .description("Cast the Runner decision vote for the current Artifact Review round.")
  .requiredOption("--review <id>", "artifact review id")
  .requiredOption("--round <id>", "artifact review round id")
  .addOption(new Option("--vote <vote>", "Runner vote").choices(["approve", "request_changes"]).makeOptionMandatory())
  .option("--comment <text>", "Runner decision comment")
  .option("--comment-file <path>", "read the Runner decision comment from a file")), runReviewVoteCommand);

registerResultAction(runReview
  .command("retry")
  .description("Retry one failed Agent Assignment in the current Review round.")
  .requiredOption("--review <id>", "artifact review id")
  .option("--assignment <identity-or-assignment-id>", "agent identity or assignment id for a Procedure Review")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runReviewRetryCommand);

registerResultAction(runReview
  .command("submit-for-human")
  .description("Submit one Human Assignment after explicit Human authorization.")
  .requiredOption("--run <id>", "target run id")
  .requiredOption("--review <id>", "artifact review id")
  .requiredOption("--round <id>", "current artifact review round id")
  .requiredOption("--assignment <identity-or-assignment-id>", "human identity or assignment id")
  .addOption(new Option("--vote <vote>", "Human review vote").choices(["approve", "request_changes", "abstain"]).makeOptionMandatory())
  .requiredOption("--comments-file <path>", "strict JSON array of review comments")
  .option("--summary <text>", "overall review summary")
  .option("--summary-file <path>", "read overall review summary from a file")
  .option("--authorization-note <text>", "Human authorization audit note")
  .option("--authorization-note-file <path>", "read the Human authorization audit note from a file")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runReviewSubmitForHumanFacts);

registerResultAction(runReview
  .command("resolve")
  .description("Record the Runner disposition for an advisory comment.")
  .requiredOption("--review <id>", "artifact review id")
  .requiredOption("--round <id>", "artifact review round id")
  .requiredOption("--comment <id>", "advisory comment id")
  .addOption(new Option("--disposition <value>", "Runner disposition").choices([
    "accepted-fixed",
    "accepted-followup",
    "rejected-out-of-scope",
    "rejected-not-blocking",
    "rejected-invalid"
  ]).makeOptionMandatory())
  .option("--note <text>", "disposition note")
  .option("--note-file <path>", "read disposition note from file")
  .option("--validation-summary <text>", "validation performed for accepted-fixed")
  .option("--validation-summary-file <path>", "read validation summary from file")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runReviewResolveCommand);

const runReviewAssignment = runReview
  .command("assignment")
  .description("Inspect the Agent Assignment bound to the active ACP Session.");

registerResultAction(runReviewAssignment
  .command("show")
  .description("Show this Agent's Assignment status, role, permissions, and own draft.")
  .requiredOption("--assignment <id>", "artifact review assignment id")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runReviewAssignmentShowCommand);

registerResultAction(runReview
  .command("comment")
  .description("Add a structured comment to this Agent Assignment.")
  .requiredOption("--assignment <id>", "artifact review assignment id")
  .option("--body <text>", "single-line Markdown comment body")
  .option("--body-file <path>", "read a multiline Markdown comment body from a file")
  .option("--body-stdin", "read a multiline Markdown comment body from standard input")
  .addOption(new Option("--severity <severity>", "comment severity").choices(["blocking", "risk", "suggestion"]).makeOptionMandatory())
  .option("--target <target>", "comment anchor target")
  .option("--location <location>", "comment anchor location")
  .option("--source-hash <hash>", "comment anchor source hash")
  .option("--submission-id <id>", "comment anchor submission id")
  .option("--context <text>", "comment anchor context excerpt")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), runReviewCommentCommand);

registerResultAction(runReview
  .command("submit")
  .description("Submit the Vote and complete this Agent Assignment.")
  .requiredOption("--assignment <id>", "artifact review assignment id")
  .addOption(new Option("--vote <vote>", "review vote").choices(["approve", "request_changes", "abstain"]).makeOptionMandatory())
  .option("--summary <text>", "overall review summary")
  .option("--summary-file <path>", "read overall review summary from file")
  .addOption(new Option("--output <format>", "output format").choices(["json", "text"]).default("text")), o => o.artifact !== undefined || o.artifactFile !== undefined ? reviewNodeCommand("submit", o) : runReviewSubmitCommand(o));

runReview
  .command("agent-worker", { hidden: true })
  .description("Run one internal ACP Agent Review worker.")
  .requiredOption("--config <path>", "config file path")
  .requiredOption("--review <id>", "artifact review id")
  .requiredOption("--round <id>", "artifact review round id")
  .requiredOption("--assignment <id>", "artifact review assignment id")
  .requiredOption("--node-executable <path>", "Node executable path")
  .requiredOption("--cli-entrypoint <path>", "CLI entrypoint path")
  .option("--workspace-root <path>", "Original caller working directory")
  .action(runArtifactReviewAgentWorker);

registerResultAction(run
  .command("enter-schema")
  .description("Enter a schema artifact writing flow.")
  .argument("[schema-name]", "schema primary name or alias; omit for the current inline schema")
  .requiredOption("--run <id>", "run id")
  .option("--step <id>", "existing Schema Step id")
  .option("--name <name>", "new free exploration Artifact name")
  .option("--content-type <mime>", "new free exploration Schema format")
  .option("--revised-from <id>", "free exploration Schema Artifact to revise")
  .addOption(new Option("--output <format>", "text or json").choices(["text", "json"]).default("text")), runEnterSchemaCommand);

registerResultAction(run
  .command("repeat")
  .description("Choose a repeat count for the current Schema Repeat step.")
  .argument("<count>", "non-negative repeat count within the Schema limit")
  .requiredOption("--run <id>", "run id")
  .option("--step <id>", "graph Step id")
  .option("--position <token>", "expected current graph Schema position")
  .addOption(new Option("--output <format>", "text or json").choices(["text", "json"]).default("text")), runRepeatCommand);

registerResultAction(run
  .command("skip")
  .description("Skip the current optional Schema field step.")
  .requiredOption("--run <id>", "run id")
  .option("--step <id>", "graph Step id")
  .option("--position <token>", "expected current graph Schema position")
  .addOption(new Option("--output <format>", "text or json").choices(["text", "json"]).default("text")), runSkipCommand);

registerResultAction(run
  .command("status")
  .description("Show either Run mode's status or list recent Runs.")
  .option("--run <id>", "run id")
  .option("--tag <tag>", "list only: require this tag; repeatable", (value: string, previous: string[] = []) => [...previous, value])
  .option("--search <text>", "list only: match Run ID or name")
  .option("--archived", "list only: list archived Runs instead of active ones"), runStatusCommand);

const runTag = run.command("tag").description("Add or remove free-form tags of a Run; tags are the caller's own labels.");
const tagOption = (value: string, previous: string[] = []) => [...previous, value];
registerResultAction(addCliOutput(runTag.command("add")
  .description("Add tags to one Store-backed Run (active, finished or archived).")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--tag <tag>", "tag to add; repeatable", tagOption)), runTagAddFacts);
registerResultAction(addCliOutput(runTag.command("remove")
  .description("Remove tags from one Store-backed Run.")
  .requiredOption("--run <id>", "run id")
  .requiredOption("--tag <tag>", "tag to remove; repeatable", tagOption)), runTagRemoveFacts);

const snapshot = run.command("snapshot").description("Create a Run from another Run's dependency closure, between StoreSets.");
registerResultAction(addCliOutput(snapshot.command("create")
  .description("Create a snapshot Run from a source Run in one Project's StoreSet, written to a StoreSet of the target Project.")
  .requiredOption("--from-project <project>", "Project of the source Run")
  .option("--from-store-set <id>", "source StoreSet; default: that Project's active context_control StoreSet")
  .option("--to-project <project>", "target Project; default: the current Project")
  .option("--to-store-set <id>", "target StoreSet; default: that Project's active context_control StoreSet")
  .requiredOption("--source-run <id>", "source Run ID")
  .requiredOption("--snapshot-at <json>", "cut points JSON list: [{\"artifactId\":…,\"stage\":\"submitted\"|\"reviewed\"}, …]; the snapshot carries what these submitted versions actually depended on")
  .requiredOption("--request-id <id>", "caller-saved request ID; the same ID retries the same snapshot")
  .requiredOption("--mode <mode>", "full: also carry earlier versions of every carried Artifact; direct: only the versions the cut points depended on")
  .option("--name <name>", "name of the new Run")
  .option("--tag <tag>", "tag of the new Run; repeatable", (value: string, previous: string[] = []) => [...previous, value])), snapshotCreateFacts);
const runExport = registerResultAction(addCliOutput(run.command("export")
  .description("Export a graph or free exploration Run's current records and bodies into a new directory (legacy flow Runs are not supported).")
  .option("--run <id>", "run id")
  .option("--out <dir>", "new directory to create")), runExportFacts);
registerResultAction(addCliOutput(runExport.command("verify")
  .description("Verify an exported Run directory using only its own files.")
  .option("--dir <dir>", "export directory")), runExportVerifyFacts);

registerExplorationCommands(run);
registerReviewNodeCommands(run);
registerContinueCommand(program, run);

const migrate = program
  .command("migrate")
  .description("Migrate persisted memsphere data between contract versions.");

registerResultAction(addCliOutput(migrate
  .command("syntax")
  .description("Migrate Memory YAML to a registered syntax version.")
  .option("--check", "scan and print a read-only migration manifest")
  .option("--write", "stage, validate, back up, and apply the migration")
  .option("--to <syntax>", "target syntax; defaults to the current stable syntax")), migrateMemorySyntaxCommand);

registerResultAction(addCliOutput(migrate
  .command("procedure-flow-graph")
  .description("Convert one mode: flow Procedure YAML file into a new mode: graph YAML file. Needs no Project; never overwrites --out. "
    + "ready only means the structure converted: review the listed notices (references to upstream materials, final, review scopes, "
    + "strict JSON booleans and numbers, Store bindings, Schema references) before using the result. "
    + "If the receipt cannot be printed after publishing (OUTPUT_RENDER_FAILED), the file named by savedId is complete; read it directly.")
  .argument("<input>", "flow Procedure YAML file to read")
  .requiredOption("--out <file>", "new graph Procedure YAML file to create; refused when the path exists")
  // A transitional tool: its full guidance lives here rather than in the long-lived syntax rules and docs.
  .addHelpText("after", `
Results:
  ready    --out is written. Each Action keeps its flow step as a graph Action with structural IDs
           (step_3, step_3_then_1, step_4_do_2); !if/!while become dependencies with "when" conditions.
  blocked  Nothing is written; the receipt lists the problems found so far with their source paths.
           Source and conversion problems are reported first; the generated file is checked against
           graph only after they are fixed, so rerun after each fix.
  skipped  The input is already a graph Procedure; nothing is written.

Blocking problems:
  legacy_syntax        no syntax declared; add one such as memsphere-20261027-stable first
  invalid_flow_input   invalid source structure or field, at the listed path
  empty_flow           no Actions; empty_defines: no defines (graph requires both)
  call_unsupported     !call has no graph form; inline the called steps
  contract_unmappable  an Artifact contract graph cannot express (for example an array without
                       an element type); follow the detail, usually by adding a schema
  conversion_defect    a converter bug; changing the input does not help

Notices to review before using a ready file (each carries its own handling):
  upstream_reference           Steps see only direct dependencies; check text that relies on earlier material
  condition_boolean_strict     conditions accept only JSON true/false
  json_number_strict, json_boolean_strict   numbers and booleans must be JSON literals
  final_removed                select deliverables with run outputs update --add before finishing a Run
  flow_command_reference       rewrite text that mentions flow-only commands
  store_binding_unchecked      Store bindings become upsert; default record ID is <runId>--<stepId>
  schema_reference_unchecked   referenced Schemas are resolved by run start; for a named Schema compare the
                               declared type and markdown layout with the referenced Schema's root yourself
  review_scope_changed         regenerate --review-config from the first run start preflight
`)),
  (input: string, options: { out?: string }) => migrateProcedureFlowGraphCommand(input, options));

registerResultAction(addCliOutput(migrate
  .command("run-flow-graph")
  .description("Export the current Project's finished legacy flow Runs (done, abandoned, archived) as graph Runs into a StoreSet "
    + "of another Project, keeping their path, Artifacts, review history and terminal state. The legacy Runs stay as they are; "
    + "nothing in the current Project is written. --check writes nothing anywhere; --write exports every ready Run and leaves "
    + "blocked ones out. Exits non-zero while any Run is blocked or failed.")
  .option("--check", "list what --write would do; never writes or creates anything")
  .option("--write", "convert and publish into the target, one Run at a time; a Run becomes visible only once fully written")
  .option("--to-project <project>", "target Project (required); must not be the current Project")
  .option("--to-store-set <id>", "target StoreSet; default: that Project's active context_control StoreSet")
  .option("--run <id>", "only this legacy Run; repeatable", (value: string, previous: string[] = []) => [...previous, value])
  .option("--procedure <file>", "graph Procedure YAML to convert against instead of the frozen or Project one; needs exactly one --run")
  // A transitional tool: its full guidance lives here rather than in the long-lived syntax rules and docs.
  .addHelpText("after", `
Target:
  The target StoreSet is resolved and opened as in run snapshot create. Each exported Run gets a new id
  (targetRunId) derived from the current Project and the legacy Run id, so exporting the same legacy Run
  again always lands on the same id. The new Run is readable with ordinary Run commands in the target
  Project while the target StoreSet is its active one, e.g.
    memsphere --project <target> run show --run <targetRunId>
  While --write runs, do not archive or restore the legacy Runs or switch the target's StoreSet;
  a detected StoreSet switch stops the batch and the remaining Runs fail with store_set_changed.

Which graph Procedure is used:
  1. --procedure <file>, when given (for example the output of migrate procedure-flow-graph for
     the version this Run used);
  2. the Run's frozen Memory, when it was started with one: its flow Procedure is converted on the fly;
  3. the current Project's graph Procedure with the same name.
  The graph Procedure must still describe every frozen step of the Run, executed or not: structure,
  instructions, actors, Artifacts, review slots, Store bindings, rules and Schemas. Any difference is
  procedure_mismatch; Statements and Schemas the Run froze are compared as they were frozen.

Results per Run:
  ready      (--check) the legacy history converts against the Procedure and the target holds no export
             of it; the target records themselves are checked when --write publishes
  converted  published in the target as targetRunId; "reused": the target already held this export of
             the same legacy Run, unchanged, with the same Procedure, and nothing was written
  blocked    nothing was written; fix the listed problems and rerun
  failed     this Run did not finish; follow nextAction. "stage": check = reading, checking or
             converting failed and nothing was written (also under --check); publish = writing failed,
             and "graphPublished" says whether the Run record was written (true, false, or "unknown")

Blocking problems:
  legacy_run_contract   a contract v1/v2 Run; it stays read-only and is not converted
  run_not_finished      the Run is running, or its Workers may still be running; finish it or retry later
  invalid_run_record    a damaged or missing file, two layouts of the same Run, or the same id under
                        runs/ and archives/runs/ (an archive or restore did not finish)
  procedure_unavailable no graph Procedure was found, or the Project one or a Statement or Schema it
                        references cannot be read; convert the version this Run used with
                        migrate procedure-flow-graph and pass it with --procedure, or fix the Project Memory
  procedure_mismatch    the graph Procedure differs from what the Run froze, at the listed path
  call_unsupported      the Run calls another Procedure; graph has no !call
  run_id_conflict       the target already holds targetRunId, and it was not exported from this legacy
                        Run as it is now (its files or archive state changed, or another Procedure was
                        used); the target is kept as it is

Notices (history that graph does not keep): schema_writing_not_kept, agent_attempts_not_kept,
binding_history_not_kept, abandonment_initiator_not_kept, direct_dependencies_only,
comment_anchor_dropped. Each carries its message and paths.

Recovery:
  The Run record is written last, so a failure before it leaves no visible Run in the target; rerun
  --write, which cleans up what the failed attempt left. graphPublished "unknown": run --check first.
`)),
  (options: RunFlowGraphOptions) => migrateRunFlowGraphCommand(options));

registerResultAction(addCliOutput(migrate
  .command("artifact-contract-v2")
  .description("Migrate Memory Artifact contracts to type, format, and schema v2.")
  .option("--check", "scan and print a read-only migration manifest")
  .option("--write", "stage, validate, back up, and apply the migration")), migrateArtifactContractV2Command);

registerResultAction(addCliOutput(migrate
  .command("schema-contract-v2")
  .description("Migrate Schema contracts to inferred types and inherited formats v2.")
  .option("--check", "scan and print a read-only migration manifest")
  .option("--write", "stage, validate, back up, and apply the migration")), migrateSchemaContractV2Command);

const archive = program
  .command("archive")
  .description("Archive completed items and restore supported kinds.");

registerResultAction(archive
  .command("list")
  .description("List archived items.")
  .argument("[kind]", "optional: runs or changes")
  .option("--limit <n>", "maximum entries per page (1–1000; default 100)")
  .option("--cursor <token>", "continue with the previous page's nextCursor")
  .addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text")), archiveListCommand);

registerResultAction(addCliOutput(archive
  .command("run")
  .description("Archive a done or abandoned run.")
  .argument("<id>", "run id")), archiveRunCommand);

const restore = archive
  .command("restore")
  .description("Restore an archived run.");

registerResultAction(addCliOutput(restore
  .command("run")
  .description("Restore an archived run.")
  .argument("<id>", "run id")), archiveRestoreRunCommand);

installReviewerCommands(program);
bindCliOutputs(program);
return program;
}
