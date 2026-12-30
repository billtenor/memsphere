import type { StoreMigration } from "../project/store-sets/migrate.js";
import { nativeResultRoute, resultPresentation } from "../prompts/contracts/presentation.js";
import { withActionScope } from "../prompts/contracts/actions.js";
import { acceptsPublicError } from "../prompts/contracts/errors.js";
import { selectReceipt, commandCases, type OutputScope, type ReceiptContext, cliProtocol } from "../prompts/contracts/dispatch.js";
import { writeCliChunk } from "../cli-transport.js";
import { paginateItems, type CursorScope, type PaginationOptions } from "../pagination.js";
import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { type Command, Option } from "commander";
import { stringify } from "yaml";
import { z } from "zod";
import { homePaths, resolveMemsphereHome } from "../home.js";
import { type CliAction, type CliHelpPrompt, type CliResultPrompt, cliCommandSchema, cliErrorPromptSchema } from "../prompts/cli-output.js";
import { defaultPromptLocale, resolvePromptLocale, type PromptLocale } from "../prompts/locale.js";
import { renderPrompt } from "../prompts/renderer.js";
import { reviewerReceiptPrompt } from "../prompts/reviewer-receipts.js";
import { formatCliCommand, type CliCommand } from "../prompts/cli-command.js";
export { formatCliCommand, type CliCommand };

export type CliFormat = "text" | "json" | "yaml";
export function addCliOutput(command: Command): Command {
  return command.addOption(new Option("--output <format>", "output format").choices(["text", "json"]).default("text"));
}

/** Register the leaf from its contract and reject placement under a different command group. */
export function commandFromContract(parent: Command, contract: { readonly route: string }): Command {
  const path = contract.route.split(" ");
  const leaf = path.pop();
  const groups: string[] = [];
  for (let command: Command | null = parent; command?.parent; command = command.parent) groups.unshift(command.name());
  if (!leaf || groups.join(" ") !== path.join(" ")) throw new Error(`Invalid CLI contract placement: ${contract.route}`);
  return parent.command(leaf);
}

type OutputEnvironment = { locale?: PromptLocale; render?: typeof renderPrompt; write?: (output: string) => Promise<void> };
type Invocation = OutputEnvironment & { format: CliFormat; locale: PromptLocale; scope?: OutputScope; program?: Command; returnsFacts?: boolean; reviewerProtocol?: "graph"; receipt?: { output: string; saved?: ResultOptions["saved"] }; invalid?: CliOutputError; delivered?: boolean; afterDelivery?: () => Promise<void> };
const invocation = new AsyncLocalStorage<Invocation>();

export function setContinueOutputBinding(binding: NonNullable<OutputScope["binding"]>) {
  const scope = invocation.getStore()?.scope;
  if (scope?.role === "runnerContinue") scope.binding = binding;
}

export function isBoundContinueStep(runId: string, stepId: string) {
  const scope = invocation.getStore()?.scope;
  return scope?.role === "runnerContinue" && scope.binding?.runId === runId && scope.binding.stepId === stepId;
}

export function setReviewerOutputProtocol(protocol: "graph") {
  const state = invocation.getStore();
  if (state) state.reviewerProtocol = protocol;
}

export function bindCliOutputs(program: Command): void {
  program.hook("preAction", (_root, leaf) => {
    const state = invocation.getStore();
    if (!state) return;
    const names: string[] = [];
    for (let part: Command | null = leaf; part?.parent; part = part.parent) names.unshift(part.name());
    const continuation = program.name() === "continue";
    if (continuation) names.unshift("continue");
    const route = names.join(" ");
    const reviewer = Boolean(process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID);
    const role = continuation ? reviewer ? "reviewerContinue" : "runnerContinue" : reviewer ? "reviewer" : "native";
    // Intermediate Continue groups with no leaf operation render scoped help.
    if (route !== "continue" && !commandCases(role, route) && !leaf.commands.length && !(role === "native" && cliProtocol(route))) {
      throw new CliOutputError(undefined, new Error("Unregistered CLI route " + route));
    }
    if (commandCases(role, route) && cliProtocol(nativeResultRoute({ role, route })) === "result" &&
        route !== "data read" && !resultActions.has(leaf)) {
      throw new CliOutputError(undefined, new Error("Command has no registered result handler: " + route));
    }
    state.program = program;
    state.returnsFacts = resultActions.has(leaf);
    state.scope = { route, role, options: { ...leaf.opts() }, args: leaf.processedArgs.slice() };
  });
}

export async function flushCliOutput(): Promise<void> {
  const state = invocation.getStore();
  if (state?.invalid) throw state.invalid;
  if (state?.returnsFacts && !state.receipt) throw new CliOutputError(undefined, new Error("Missing command result"));
  if (!state?.receipt || state.delivered) return;
  state.delivered = true;
  const { output, saved } = state.receipt;
  try { await (state.write ?? writeCliChunk)(output); }
  catch (error) { throw new CliOutputError(saved, error); }
  await state.afterDelivery?.();
}


async function configuredLocale() {
  let locale = defaultPromptLocale;
  try {
    const raw: unknown = JSON.parse(await readFile(homePaths(resolveMemsphereHome()).configPath, "utf8"));
    if (raw && typeof raw === "object" && "language" in raw) locale = resolvePromptLocale(raw.language);
  } catch {
    // Startup and help can run before Home exists. Configuration errors keep
    // their own CLI diagnostic and never affect the ability to print a reply.
  }
  return locale;
}

export async function withCliOutput<T>(format: CliFormat, run: () => Promise<T>, environment: OutputEnvironment = {}): Promise<T> {
  const locale = environment.locale ?? await configuredLocale();
  return invocation.run({ ...environment, format, locale, reviewerProtocol: invocation.getStore()?.reviewerProtocol }, run);
}

export function cliFormat(fallback: CliFormat = "text"): CliFormat {
  return invocation.getStore()?.format ?? fallback;
}

export function cliLocale(): PromptLocale {
  return invocation.getStore()?.locale ?? defaultPromptLocale;
}

export function cliHelpNote(topic: CliHelpPrompt["topic"]): string {
  return "\n" + renderPrompt("cli.help", cliLocale(), { topic }) + "\n";
}

export function cliCommand(args: string[], launcher: CliCommand["launcher"] = "memsphere"): CliCommand {
  return { kind: "command", launcher, args: launcher === "memsphere" ? onNamedSide(args) : args };
}

/** A command invoked with --archived reads an archived Run; the follow-ups it prints for that Run must say so too. */
function onNamedSide(args: string[]): string[] {
  const state = invocation.getStore(), options = state?.scope?.options as { archived?: boolean; run?: string; review?: string } | undefined;
  if (!options?.archived || !state?.program || args.includes("--archived")) return args;
  const target = options.run ?? options.review;
  if (!target || !args.some((arg, i) => ["--run", "--review"].includes(arg) && (args[i + 1] === target || args[i + 1]?.includes(target) || target.includes(args[i + 1])))) return args;
  let command: Command = state.program;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project") { i++; continue; }
    const child = command.commands.find(item => item.name() === args[i]);
    if (!child) break;
    command = child;
  }
  return command.options.some(option => option.long === "--archived") ? [...args, "--archived"] : args;
}

export function previewText(value: string, maximum: number): { text: string; truncated: boolean } {
  const characters = Array.from(value);
  const truncated = characters.length > maximum;
  return { text: truncated ? characters.slice(0, maximum).join("") : value, truncated };
}

export function escapeDisplayControls(value: string): string {
  return value.replace(/[\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function inline(value: unknown): string {
  if (typeof value === "string") {
    // A title or preview is data in a single display position. JSON quoting
    // makes line breaks, escapes and terminal controls visible as characters.
    const escaped = escapeDisplayControls(value);
    return value === "" || escaped !== value || /[\s\x00-\x1f`#<>]/u.test(value)
      ? escapeDisplayControls(JSON.stringify(value))
      : value;
  }
  return escapeDisplayControls(JSON.stringify(value) ?? "");
}

/** graph Run binding receipts, whose text words each participant's context continuity. */
const runBindingReceipts = new Set(["cli-run-binding-show-1", "cli-run-binding-update-1", "cli-run-binding-continuity-1"]);
const continuityEntries = (value: Record<string, string> | undefined) => Object.entries(value ?? {}).map(([actorId, mode]) => ({ actorId, mode }));

function displayValue(value: unknown): string {
  const command = cliCommandSchema.safeParse(value);
  return command.success ? formatCliCommand(command.data) : inline(value);
}

/** Retired flow entries appear as `retiredFlow*` fields, at the top level or on list rows. */
function listsRetiredFlow(details: Record<string, unknown>): boolean {
  const marked = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).some(([key, field]) => key.startsWith("retiredFlow") && field !== undefined && field !== 0);
  return marked(details) || Object.values(details).some(value => Array.isArray(value) && value.some(marked));
}

/** Issue codes of Memory without a declared syntax: validate and ChangeSets use the first, migrate syntax the second. */
const startSyntaxRetiredCodes = ["START_SYNTAX_RETIRED", "migration.syntax.start_retired"];

/** The first issue code among `codes` that some listed row carries, so its explanation is rendered once. */
function listedIssueCode(details: Record<string, unknown>, codes: string[]): string | undefined {
  for (const value of Object.values(details)) {
    if (!Array.isArray(value)) continue;
    for (const row of value) {
      const code = row && typeof row === "object" ? (row as Record<string, unknown>).code : undefined;
      if (typeof code === "string" && codes.includes(code)) return code;
    }
  }
  return undefined;
}

function itemText(item: unknown): string {
  if (item && !Array.isArray(item) && typeof item === "object") {
    return Object.entries(item).filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${key}=${displayValue(value)}`).join(" ");
  }
  return inline(item);
}

export function cliPageBudget<T>(sizing: "established" | "summary", project: (value: T) => unknown = value => value) {
  return {
    defaultLimit: sizing === "summary" ? 20 : 100,
    maxLimit: sizing === "summary" ? 100 : 1000,
    defaultBytes: 31 * 1024,
    maxBytes: 127 * 1024,
    rowBytes: (value: T) => {
      const row = project(value);
      return Math.max(Buffer.byteLength(JSON.stringify(row)), Buffer.byteLength(itemText(row))) + 4;
    }
  };
}

/** Bind a completed mutation to its public identity and a read-only verification command. */
export function savedResult(id: string, args?: string[], project?: string) {
  return { id, inspect: args && cliCommand([...(project ? ["--project", project] : []), ...args]) };
}

export function paginateCliItems<T>(
  items: readonly T[], options: PaginationOptions, scope: CursorScope, sizing: "established" | "summary"
) {
  return paginateItems(items, options, scope, cliPageBudget<T>(sizing));
}

function presentAction(action: CliAction): NonNullable<CliResultPrompt["action"]> {
  let commands: CliCommand[];
  if (action.kind === "command") commands = [action];
  else if (action.kind === "choose") {
    const choices = action.choices.map(choice => choice.label
      ? inline(choice.label) + "\n" + formatCliCommand(choice)
      : formatCliCommand(choice));
    if (action.more) choices.push(formatCliCommand(action.more));
    return { kind: action.kind, commands: choices };
  }
  else commands = action.resume ? [action.resume] : [];
  return { kind: action.kind, commands: commands.map(command => formatCliCommand(command)) };
}

type ResultOptions = {
  receiptContext?: ReceiptContext;
  format?: CliFormat;
  locale?: PromptLocale;
  contentField?: string;
  contentStream?: boolean;
  itemsField?: string;
  sharedFields?: string[];
  daemonView?: boolean;
  maximumBytes?: number;
  saved?: { id: string; inspect?: CliCommand };
  /** Selected public scenario; reviewer scenarios with a dedicated template render their own text. */
  receiptId?: string;
};

type CommandResultOptions = Pick<ResultOptions, "receiptContext" | "locale" | "saved" | "format">;

export class CliOutputError extends Error {
  readonly code = "OUTPUT_RENDER_FAILED";
  constructor(
    readonly saved: ResultOptions["saved"],
    cause: unknown
  ) {
    super("The command result could not be rendered.", { cause });
  }
}

export type ResultFacts = {
  readonly locale?: PromptLocale;
  readonly receiptContext?: ReceiptContext;
  readonly afterDelivery?: () => Promise<void>;
  readonly facts: () => Record<string, unknown>;
  readonly saved?: ResultOptions["saved"];
  readonly format?: never;
  readonly maximumBytes?: never;
  readonly command?: never;
  readonly schema?: never;
  readonly template?: never;
};
const resultActions = new WeakSet<Command>();

/** A handler supplies business facts and, after a mutation, a read-only recovery target. */
export function commandFacts(value: ResultFacts["facts"] | Record<string, unknown>,
  { saved, locale, receiptContext }: Pick<ResultFacts, "saved" | "locale" | "receiptContext"> = {}): ResultFacts {
  return { facts: typeof value === "function" ? value : () => value, saved, locale, receiptContext };
}

const protocolComplete = Symbol("dedicated CLI transport");
export function completedCliProtocol(): typeof protocolComplete { return protocolComplete; }
/** Bind the return value of a business handler to the actual parsed leaf. */
export function registerResultAction(command: Command, handler: (...args: any[]) => Promise<ResultFacts | typeof protocolComplete> | ResultFacts): Command {
  resultActions.add(command);
  return command.action(async (...args) => {
    const result = await handler(...args);
    const state = invocation.getStore();
    if (result === protocolComplete && state?.scope && (
      state.scope.route === "data export" && state.scope.options.out === "-" ||
      state.scope.route.startsWith("continue ") && state.scope.options.help === true
    )) { state.returnsFacts = false; return; }
    if (!state?.scope || !state.returnsFacts || state.receipt || state.invalid || !result || typeof result !== "object" ||
        Object.keys(result).some(key => !["facts", "saved", "locale", "receiptContext", "afterDelivery"].includes(key)) || typeof result.facts !== "function") {
      const failure = new CliOutputError(state?.receipt?.saved, new Error("Expected one result from the registered handler"));
      if (state) state.invalid = failure;
      throw failure;
    }
    state.receipt = { output: renderCommandResult(state.scope.route, result.facts, { saved: result.saved, locale: result.locale, receiptContext: result.receiptContext }), saved: result.saved };
    state.afterDelivery = result.afterDelivery;
  });
}

/** Compatibility adapter for module callers outside a Commander invocation. */
export function standaloneResult(route: string, result: ResultFacts, format?: CliFormat): void {
  const state = invocation.getStore();
  if (state) {
    state.invalid = new CliOutputError(result.saved, new Error("Standalone output inside a registered command"));
    throw state.invalid;
  }
  process.stdout.write(renderCommandResult(route, result.facts, {
    format, locale: result.locale, receiptContext: result.receiptContext, saved: result.saved
  }));
}

export function standaloneCommand<Args extends unknown[]>(route: string, handler: (...args: Args) => Promise<ResultFacts>) {
  return async (...args: Args): Promise<void> => {
    const result = await handler(...args);
    const options = args.find(value => value && typeof value === "object" &&
      ("output" in value || "format" in value)) as { output?: CliFormat; format?: CliFormat } | undefined;
    standaloneResult(route, result, options?.output ?? options?.format);
  };
}

function selectCommandResult(command: string, value: unknown, saved?: ResultOptions["saved"], receiptContext?: ReceiptContext) {
  const state = invocation.getStore();
  const scope = state?.scope;
  try {
    if (scope && state.program) {
      return withActionScope({ program: state.program, reviewer: scope.role.startsWith("reviewer"),
        protocol: state.reviewerProtocol, project: process.env.MEMSPHERE_PROJECT }, () => selectReceipt(scope, value, true, receiptContext));
    }
    return selectReceipt(scope ?? { route: command, role: "native", options: {}, args: [] }, value, scope !== undefined, receiptContext);
  } catch (error) {
    throw new CliOutputError(saved, error);
  }
}

export function validateCommandResult(command: string, value: unknown, saved?: ResultOptions["saved"], receiptContext?: ReceiptContext) {
  return selectCommandResult(command, value, saved, receiptContext).data;
}

export function renderCommandResult(command: string, value: unknown, options: CommandResultOptions = {}): string {
  try {
    const selected = selectCommandResult(command, typeof value === "function" ? value() : value, options.saved, options.receiptContext);
    const scope = invocation.getStore()?.scope;
    const target = scope ?? { route: command, role: "native" as const, options: {}, args: [] };
    const presentation = resultPresentation(target, selected.data);
    return renderCliResult(target.route, z.record(z.unknown()), selected.data, { ...options, ...presentation,
      receiptId: selected.id, format: scope ? cliFormat() : options.format });
  } catch (error) {
    if (error instanceof CliOutputError) throw error;
    throw new CliOutputError(options.saved, error);
  }
}

export function renderCliResult<Schema extends z.ZodTypeAny>(
  command: string,
  schema: Schema,
  value: z.input<Schema>,
  options: ResultOptions = {}
): string {
  let output: string;
  try {
    const result = schema.parse(value);
    const format = options.format ?? cliFormat();
    if (format === "json") output = `${JSON.stringify(result)}\n`;
    else if (format === "yaml") output = stringify(result, { aliasDuplicateObjects: false, lineWidth: 0 });
    else {
      const { nextAction, ...details } = result;
      const itemsField = options.itemsField ?? "items";
      const items = details[itemsField];
      const content = options.contentField ? details[options.contentField] : undefined;
      const commands = nextAction ? presentAction(nextAction) : undefined;
      const shared = options.sharedFields?.filter(key => details[key] !== undefined);
      const merge = shared && shared.length > 1 && shared.every(key => details[key] === details[shared[0]]) ? shared : undefined;
      const view = options.daemonView ? details.view : undefined;
      if (view && typeof view.running === "boolean" && view.desiredState === (view.running ? "running" : "stopped")) {
        const { running: _running, desiredState, ...other } = view;
        details.view = { "actual / desiredState": desiredState, ...other };
      }
      const facts = Object.entries(details)
        .filter(([key, value]) => value !== undefined && key !== options.contentField &&
          (key !== itemsField || Array.isArray(items) && items.length === 0) && !merge?.slice(1).includes(key))
        .filter(([key, value]) => !(key === "details" && isDeepStrictEqual(value, nextAction)))
        .filter(([key, value]) => !(key === "position" && typeof value === "string" && nextAction?.kind === "command" &&
          nextAction.args.some((arg: string, index: number) => arg === "--position" && nextAction.args[index + 1] === value)))
        .map(([label, value]) => ({
          label: merge?.[0] === label ? merge.join(" / ") : label,
          value: displayValue(value)
        }));
      const render = invocation.getStore()?.render ?? renderPrompt;
      const scene = reviewerReceiptPrompt(options.receiptId, details, commands);
      if (scene) output = render(scene.template, options.locale ?? cliLocale(), scene.input as never) + "\n";
      else if (options.receiptId && runBindingReceipts.has(options.receiptId)) output = render("cli.run-binding", options.locale ?? cliLocale(), {
        command, facts: facts.filter(fact => fact.label !== "rounds" && fact.label !== "participants"),
        rounds: ((details.rounds ?? []) as Array<{ stepId: string; roundId: string; bindings: unknown; participants?: Record<string, string> }>).map(round => ({
          stepId: round.stepId, roundId: round.roundId, bindings: inline(round.bindings), participants: continuityEntries(round.participants) })),
        participants: continuityEntries(details.participants), action: commands
      }) + "\n";
      else output = render("cli.result", options.locale ?? cliLocale(), {
        command, facts: facts.filter(fact => fact.label !== "failedAssignments"), items: (items ?? []).map(itemText),
        ...(listsRetiredFlow(details) ? { retiredFlow: true } : {}),
        ...(details.searchScope === "page" ? { searchedPage: true } : {}),
        ...((details.archiveStores as { status?: string } | undefined)?.status === "inactive" ? { archiveStoresInactive: true } : {}),
        ...(listedIssueCode(details, startSyntaxRetiredCodes) ? { startSyntaxRetired: listedIssueCode(details, startSyntaxRetiredCodes) } : {}),
        ...(listedIssueCode(details, ["FLOW_MEMORY_RETIRED"]) ? { flowMemoryBlocked: true } : {}),
        ...(Array.isArray(details.failedAssignments) ? { failures: (details.failedAssignments as Array<{ actorId: string; failureCode: string }>).map(item => ({ actorId: item.actorId, code: item.failureCode })) } : {}),
        content: options.contentStream ? "" : content === undefined ? undefined : inline(content),
        action: commands
      }) + "\n";
    }
    if (options.maximumBytes !== undefined && Buffer.byteLength(output) > options.maximumBytes) {
      throw new RangeError("Public result exceeds its output budget");
    }
  } catch (error) {
    throw new CliOutputError(options.saved, error);
  }
  return output;
}

export type PublicCliError = {
  code: string;
  details?: {
    runId?: string;
    stepId?: string;
    artifactId?: string;
    changeId?: string;
    checkpointDigest?: string;
    savedId?: string;
    temporaryPath?: string;
    stage?: string;
    cause?: string;
    candidateIds?: string[];
    candidateReferences?: string[];
    id?: string;
    revision?: string;
    expectedRevision?: string;
    actualRevision?: string;
    modelRef?: string;
    path?: string;
    protocol?: "graph";
    reference?: string;
    app?: string;
    apps?: string[];
    operation?: string;
    reason?: string;
    from?: string;
    to?: string;
    stores?: StoreMigration[];
    paths?: string[];
    state?: "running" | "finished" | "archived";
    storeIds?: string[];
    systemModelConflicts?: Array<{ model: string; file: string }>;
    diagnostics?: { code: string; path?: string[]; field?: string }[];
    correctable?: boolean;
    issueCount?: number;
    data?: { storeId: string; checked: number; failureCount: number; failures: { id: string }[] }[];
  };
  nextAction?: CliAction;
};

/** Retired flow errors give exactly one next step, chosen by where the Memory comes from or the Run's state. */
function errorVariant(result: PublicCliError): string | undefined {
  if (result.code === "FLOW_MEMORY_RETIRED") return result.details?.app ? "app" : "project";
  if (result.code === "FLOW_RUN_RETIRED") return result.details?.state === "running" ? "running" : "finished";
  return undefined;
}

export function renderCliError(result: PublicCliError, format: CliFormat, locale: PromptLocale): string {
  if (!acceptsPublicError(result) && result.nextAction) result = { code: result.code, details: result.details };
  if (!acceptsPublicError(result) || Buffer.byteLength(JSON.stringify(result)) > 8000) {
    result = { code: acceptsPublicError({ code: result.code }) ? result.code : "INTERNAL_ERROR" };
  }
  if (format === "json") return `${JSON.stringify({ error: result })}\n`;
  const facts = Object.entries(result.details ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([label, value]) => ({ label, value: inline(value) }));
  const input: z.input<typeof cliErrorPromptSchema> = {
    code: result.code, facts, variant: errorVariant(result),
    action: result.nextAction ? presentAction(result.nextAction).commands[0] : undefined
  };
  try {
    return renderPrompt("cli.error", locale, input) + "\n";
  } catch {
    // A template failure can still return the minimal recovery receipt.
    return `${JSON.stringify({ error: result })}\n`;
  }
}

export async function emitCliError(error: CliOutputError | PublicCliError, options: { nonfatal?: boolean } = {}): Promise<void> {
  const result = error instanceof CliOutputError
    ? { code: error.code, details: error.saved ? { savedId: error.saved.id } : undefined, nextAction: error.saved?.inspect }
    : error;
  if (!options.nonfatal) process.exitCode = 1;
  const state = invocation.getStore();
  const reviewer = Boolean(process.env.MEMSPHERE_REVIEW_ASSIGNMENT_ID);
  const render = () => renderCliError(result, cliFormat(), cliLocale());
  try {
    const output = state?.program
      ? withActionScope({ program: state.program, reviewer, protocol: state.reviewerProtocol, project: process.env.MEMSPHERE_PROJECT }, render)
      : renderCliError(reviewer ? { code: result.code, details: result.details } : result, cliFormat(), cliLocale());
    await writeCliChunk(output, process.stderr);
  }
  catch { /* Both channels may have closed. The exit status still records failure. */ }
}
