import assert from "node:assert/strict";
import test from "node:test";
import type * as acp from "@agentclientprotocol/sdk";
import { acpLaunchPreviewModelToken, listAcpProviderDefinitions } from "../src/acp/catalog.js";
import { buildProviderLaunch } from "../src/acp/provider.js";
import { acpProviderAdapters, acpProviderTypes, AcpProviderConfigurationError, requireAcpProviderAdapter, type AcpProviderType } from "../src/acp/providers/index.js";
import { answerReviewerPermission, requiredModeFailure } from "../src/acp/reviewer-permission.js";
import { acpProviderConfigSchema, resolveAcpProviders } from "../src/control-plane/schema.js";
import type { ControlPlaneActor } from "../src/control-plane/index.js";

type Kind = acp.PermissionOption["kind"];
const option = (optionId: string, kind: Kind): acp.PermissionOption => ({ optionId, name: optionId, kind });
const request = (options: acp.PermissionOption[], sessionId = "review"): acp.RequestPermissionRequest => ({
  sessionId, options, toolCall: { toolCallId: "tool", title: "write outside" }
});
const selected = (optionId: string) => ({ outcome: { outcome: "selected", optionId } });
const cancelled = { outcome: { outcome: "cancelled" } };

test("every Provider declares a permission class: Claude, codex and traex are provider-enforced, kimi and qwen unrestricted", () => {
  assert.deepEqual(
    Object.fromEntries(acpProviderAdapters.map(adapter => [adapter.id, adapter.permissionControl])),
    { traex: "provider_enforced", qwen: "unrestricted", kimi: "unrestricted", codex: "provider_enforced", claude: "provider_enforced" }
  );
});

test("unrestricted Providers keep approving every request regardless of session", () => {
  const runtime = requireAcpProviderAdapter("kimi");
  const always = [option("never", "reject_always"), option("once", "allow_once"), option("always", "allow_always")];
  assert.deepEqual(answerReviewerPermission(runtime, request(always), "review").response, selected("always"));
  assert.deepEqual(answerReviewerPermission(runtime, request([option("once", "allow_once")], "other"), undefined).response, selected("once"));
  assert.deepEqual(answerReviewerPermission(runtime, request([option("no", "reject_once")]), "review"), { response: cancelled });
  // Test doubles without a declared runtime behave as before the layering.
  assert.deepEqual(answerReviewerPermission(undefined, request(always), "review").response, selected("always"));
});

test("provider-enforced Providers deny requests of the review session with a rejection the Reviewer can continue from", () => {
  const claude = requireAcpProviderAdapter("claude");
  const allow = option("allow", "allow_once");
  assert.deepEqual(answerReviewerPermission(claude, request([allow, option("never", "reject_always"), option("reject", "reject_once")]), "review"),
    { response: selected("reject"), denied: { optionId: "reject" } });
  assert.deepEqual(answerReviewerPermission(claude, request([allow, option("never", "reject_always")]), "review").response, selected("never"));

  const codex = requireAcpProviderAdapter("codex");
  const decline = option("decline", "reject_once"), cancel = option("cancel", "reject_once");
  assert.deepEqual(answerReviewerPermission(codex, request([option("allow_once", "allow_once"), cancel, decline]), "review").response, selected("decline"));
  assert.deepEqual(answerReviewerPermission(codex, request([option("allow_once", "allow_once"), cancel]), "review").response, selected("cancel"));
  assert.deepEqual(answerReviewerPermission(codex, request([option("never", "reject_always")]), "review").response, selected("never"));

  const none = answerReviewerPermission(claude, request([allow]), "review");
  assert.deepEqual(none.response, cancelled);
  assert.match((none.denied as { reason: string }).reason, /no rejection option offered \(allow:allow_once\)/);
});

test("provider-enforced Providers never answer positively outside the review session", () => {
  const traex = requireAcpProviderAdapter("traex");
  const options = [option("allow", "allow_always"), option("no", "reject_once")];
  assert.deepEqual(answerReviewerPermission(traex, request(options, "other"), "review"), { response: cancelled });
  assert.deepEqual(answerReviewerPermission(traex, request(options), undefined), { response: cancelled });
});

test("required mode failures name the Provider, the mode, the hint and the effective mode", () => {
  assert.equal(
    requiredModeFailure({ provider: "claude", requiredMode: "auto", hint: "the model may not support it", effectiveMode: "acceptEdits" }).message,
    "agent_provider_unsupported: claude Reviewer permission mode 'auto' is unavailable; the model may not support it (effective mode: acceptEdits)"
  );
  assert.equal(
    requiredModeFailure({ provider: "codex", requiredMode: "agent" }).message,
    "agent_provider_unsupported: codex Reviewer permission mode 'agent' is unavailable"
  );
});

test("Provider configuration validation keeps rejecting managed arguments, subcommands and disallowed values", () => {
  const validate = (type: AcpProviderType, args: string[], extra: { command?: string; env?: Record<string, string> } = {}) =>
    requireAcpProviderAdapter(type).validate({ command: extra.command ?? requireAcpProviderAdapter(type).defaultCommand, args, env: extra.env ?? {} });
  const rejects = (fn: () => unknown, field: "command" | "args" | "env", message: RegExp) =>
    assert.throws(fn, (error: unknown) => error instanceof AcpProviderConfigurationError && error.field === field && message.test(error.message));

  assert.deepEqual(validate("traex", ["--verbose", "acp", "serve"]), ["--verbose"]);
  rejects(() => validate("traex", ["-c", "sandbox_workspace_write.network_access=false"]), "args", /managed argument '-c'/);
  rejects(() => validate("traex", ["--sandbox=danger-full-access"]), "args", /managed argument '--sandbox'/);
  rejects(() => validate("traex", ["exec"]), "args", /'exec' subcommand/);
  rejects(() => validate("traex", ["acp", "other"]), "args", /only supports the 'acp serve'/);
  assert.deepEqual(validate("kimi", ["--thinking", "acp"]), ["--thinking"]);
  rejects(() => validate("kimi", ["--yolo"]), "args", /managed argument '--yolo'/);
  rejects(() => validate("qwen", ["--approval-mode=yolo"]), "args", /managed argument '--approval-mode'/);
  rejects(() => validate("codex", ["--help"]), "args", /managed argument '--help'/);
  rejects(() => validate("codex", [], { command: "npx" }), "command", /package runners are not allowed/);
  rejects(() => validate("claude", ["--x"]), "args", /managed by Memsphere/);
  rejects(() => validate("claude", [], { command: "claude" }), "command", /claude-agent-acp executable/);
  rejects(() => validate("claude", [], { env: { ANTHROPIC_API_KEY: "k" } }), "env", /does not allow configuring ANTHROPIC_API_KEY/);
  assert.deepEqual(validate("claude", [], { env: { CLAUDE_CONFIG_DIR: "/profile" } }), []);
});

test("launches place configured arguments between the Provider's fixed arguments and carry the Provider runtime", () => {
  const traex = buildProviderLaunch(requireAcpProviderAdapter("traex"), launchInput("traex", ["--verbose"], "m"));
  assert.deepEqual(traex.args, [
    "--sandbox", "workspace-write", "--ask-for-approval", "never",
    "-c", "sandbox_workspace_write.network_access=true", "-c", "model=\"m\"", "--verbose", "acp", "serve"
  ]);
  assert.equal(traex.runtime?.permissionControl, "provider_enforced");
  const codex = buildProviderLaunch(requireAcpProviderAdapter("codex"), launchInput("codex", [], "gpt"));
  assert.equal(codex.env.INITIAL_AGENT_MODE, "agent");
  assert.equal(codex.runtime?.session?.requiredMode, "agent");
  const qwen = buildProviderLaunch(requireAcpProviderAdapter("qwen"), launchInput("qwen", ["--debug"]));
  assert.deepEqual(qwen.args, ["--approval-mode=auto", "--debug", "--acp"]);
  assert.equal(qwen.runtime?.permissionControl, "unrestricted");
});

test("settings launch previews match real launch arguments and never carry host environment values", () => {
  const previous = { key: process.env.ANTHROPIC_API_KEY, dir: process.env.CLAUDE_CONFIG_DIR };
  process.env.ANTHROPIC_API_KEY = "host-secret-key";
  process.env.CLAUDE_CONFIG_DIR = "/host/profile";
  try {
    const definitions = listAcpProviderDefinitions();
    assert.doesNotMatch(JSON.stringify(definitions), /host-secret-key|\/host\/profile/);
    for (const definition of definitions) {
      const args = definition.type === "traex" ? ["--verbose"] : definition.type === "claude" ? [] : ["--extra"];
      const launch = buildProviderLaunch(requireAcpProviderAdapter(definition.type), launchInput(definition.type, args, "the-model"));
      const fill = (value: string) => value.replaceAll(acpLaunchPreviewModelToken, "the-model");
      assert.equal(definition.launchPreview.modelToken, acpLaunchPreviewModelToken);
      assert.deepEqual([...definition.launchPreview.before.map(fill), ...args, ...definition.launchPreview.after.map(fill)], launch.args, definition.type);
      for (const [name, value] of Object.entries(definition.launchPreview.env)) assert.equal(launch.env[name], fill(value), `${definition.type} ${name}`);
    }
    // The real Claude launch still inherits the host credentials.
    assert.equal(buildProviderLaunch(requireAcpProviderAdapter("claude"), launchInput("claude", [])).env.ANTHROPIC_API_KEY, "host-secret-key");
  } finally {
    for (const [name, value] of [["ANTHROPIC_API_KEY", previous.key], ["CLAUDE_CONFIG_DIR", previous.dir]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test("Control Plane Provider configuration keys come from the Provider list", () => {
  assert.deepEqual(Object.keys(acpProviderConfigSchema.shape).sort(), [...acpProviderTypes].sort());
  const { providers, errors } = resolveAcpProviders({ unknown: {}, traex: { args: ["-c", "x=1"] }, kimi: { args: ["--thinking"] } });
  assert.match(errors.get("unknown") ?? "", /Unknown ACP Provider id: unknown/);
  assert.match(errors.get("traex") ?? "", /managed argument '-c'/);
  assert.deepEqual(providers.kimi?.args, ["--thinking"]);
  assert.equal(providers.traex, undefined);
  assert.deepEqual(Object.keys(providers).sort(), acpProviderTypes.filter(type => type !== "traex").sort());
});

function launchInput(type: AcpProviderType, args: string[], model?: string) {
  const adapter = requireAcpProviderAdapter(type);
  const actor: Extract<ControlPlaneActor, { kind: "agent" }> = {
    kind: "agent",
    name: "Reviewer",
    permissions: ["artifact.read", "decision.assess"],
    agent: {
      provider: type, providerType: type, command: adapter.defaultCommand, args, env: {},
      startupTimeoutMs: 60_000, idleTimeoutMs: null, maxRuntimeMs: null, ...(model ? { model } : {})
    }
  };
  return { actor, workspaceRoot: "/workspace", sessionEnv: {} };
}
