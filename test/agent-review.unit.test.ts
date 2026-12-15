import assert from "node:assert/strict";
import test from "node:test";
import { resolve, win32 } from "node:path";
import { isFixedAbsolutePath } from "../src/acp/validation.js";
import { deepseekReviewerPatchPath, getAgentReviewProvider } from "../src/acp/provider.js";
import { assertSessionModelApplied, resolveSessionModelOption } from "../src/acp/session-model.js";
import { runAgentReviewAcpSession } from "../src/acp/client.js";
import { approveAgentPermission } from "../src/acp/reviewer-permission.js";
import type { ControlPlaneActor } from "../src/control-plane/index.js";


test("Traex Provider fixes the ACP process to workspace-write non-interactive execution", () => {
  const provider = getAgentReviewProvider("traex");
  const originalNoProxy = process.env.NO_PROXY;
  const originalNoProxyLower = process.env.no_proxy;
  process.env.NO_PROXY = "localhost,upper.example.test";
  process.env.no_proxy = "localhost,lower.example.test";
  const originalSystemRoot = process.env.SystemRoot;
  process.env.SystemRoot = "C:\\Windows";
  let launch;
  try {
    launch = provider.buildLaunch({
      actor: agentIdentity("traex", ["acp", "serve"], { model: "review-model" }),
      workspaceRoot: "/workspace",
      sessionEnv: { MEMSPHERE_CLI: "/tmp/memsphere" }
    });
  } finally {
    if (originalNoProxy === undefined) delete process.env.NO_PROXY;
    else process.env.NO_PROXY = originalNoProxy;
    if (originalNoProxyLower === undefined) delete process.env.no_proxy;
    else process.env.no_proxy = originalNoProxyLower;
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
  }
  assert.deepEqual(launch.args, [
    "--sandbox", "workspace-write",
    "--ask-for-approval", "never",
    "-c", "sandbox_workspace_write.network_access=true",
    "-c", "model=\"review-model\"",
    "acp", "serve"
  ]);
  assert.equal(launch.env.MEMSPHERE_CLI, "/tmp/memsphere");
  if (process.platform === "win32") {
    assert.equal(
      launch.env.NO_PROXY ?? launch.env.no_proxy,
      "localhost,lower.example.test"
    );
  } else {
    assert.equal(launch.env.NO_PROXY, "localhost,upper.example.test");
    assert.equal(launch.env.no_proxy, "localhost,lower.example.test");
  }
  assert.equal(launch.env.SystemRoot ?? launch.env.SYSTEMROOT, "C:\\Windows");
  assert.equal(launch.startupTimeoutMs, 60_000);
  assert.equal(launch.idleTimeoutMs, null);
  assert.equal(launch.maxRuntimeMs, null);

  const unlimited = provider.buildLaunch({
    actor: agentIdentity("traex", [], {
      startupTimeoutMs: 5_000,
      idleTimeoutMs: 15_000,
      maxRuntimeMs: null
    }),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  });
  assert.equal(unlimited.startupTimeoutMs, 5_000);
  assert.equal(unlimited.idleTimeoutMs, 15_000);
  assert.equal(unlimited.maxRuntimeMs, null);

  assert.throws(() => provider.buildLaunch({
    actor: agentIdentity("traex", ["--sandbox=danger-full-access"]),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  }), /does not allow managed argument/);
  assert.throws(() => provider.buildLaunch({
    actor: agentIdentity("traex", ["-c", "model=\"overridden-model\""]),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  }), /does not allow managed argument/);
  assert.throws(() => provider.buildLaunch({
    actor: agentIdentity("traex", ["exec"]),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  }), /cannot launch the 'exec' subcommand/);
});


test("Qwen, Kimi, and Codex Providers build their managed ACP launches", () => {
  const qwen = getAgentReviewProvider("qwen").buildLaunch({
    actor: agentIdentity("qwen", ["--profile", "review"], { model: "qwen3-coder" }),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  });
  assert.deepEqual(qwen.args, [
    "--model", "qwen3-coder",
    "--approval-mode=auto",
    "--profile", "review",
    "--acp"
  ]);

  const kimi = getAgentReviewProvider("kimi").buildLaunch({
    actor: agentIdentity("kimi", ["--thinking"], { model: "kimi-k2" }),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  });
  assert.deepEqual(kimi.args, ["--model", "kimi-k2", "--auto", "--thinking", "acp"]);

  const codex = getAgentReviewProvider("codex").buildLaunch({
    actor: agentIdentity("codex", [], { model: "gpt-5.5" }),
    workspaceRoot: "/workspace",
    sessionEnv: {}
  });
  assert.deepEqual(codex.args, []);
  assert.equal(codex.env.NO_BROWSER, "1");
  assert.equal(codex.env.INITIAL_AGENT_MODE, "agent");
  assert.deepEqual(JSON.parse(codex.env.CODEX_CONFIG ?? "{}"), { model: "gpt-5.5" });
});

test("Claude Provider forwards the configured profile directory or inherits it from the process", () => {
  const provider = getAgentReviewProvider("claude");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = "/inherited/profile";
  try {
    const launch = (env: Record<string, string>) => provider.buildLaunch({
      actor: agentIdentity("claude", [], { command: "claude-agent-acp", env }),
      workspaceRoot: "/workspace",
      sessionEnv: {}
    });
    assert.equal(launch({ CLAUDE_CONFIG_DIR: "/configured/profile" }).env.CLAUDE_CONFIG_DIR, "/configured/profile");
    assert.equal(launch({}).env.CLAUDE_CONFIG_DIR, "/inherited/profile");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
});


test("DeepSeek Provider launches the ACP profile with user patches before the managed sandbox patch", () => {
  const launch = getAgentReviewProvider("deepseek").buildLaunch({
    actor: agentIdentity("deepseek", ["--patch", resolve("/home/user/routes.yml"), `--patch=${resolve("/home/user/extra.yml")}`], { model: "deepseek-v4-pro" }),
    workspaceRoot: "/workspace/attempt",
    reviewWritableRoots: ["/data/memsphere/projects/p/runs"],
    sessionEnv: {}
  });
  assert.equal(launch.command, "dsh");
  assert.deepEqual(launch.args, [
    "--profile", "acp",
    "--patch", resolve("/home/user/routes.yml"),
    "--patch", resolve("/home/user/extra.yml"),
    "--patch", deepseekReviewerPatchPath
  ]);
  assert.match(deepseekReviewerPatchPath, /deepseek-reviewer\.patch\.yml$/);
  assert.deepEqual(JSON.parse(launch.env.MEMSPHERE_DSH_WRITABLE_ROOTS ?? "null"), ["/data/memsphere/projects/p/runs"]);
  assert.equal(launch.model, "deepseek-v4-pro");
  assert.equal(launch.modelSelection, "session_config_option");
  assert.equal(launch.cwd, resolve("/workspace/attempt"));
});

test("DeepSeek Provider forwards its own process settings, no other secret, and leaves other Providers unchanged", () => {
  const names = ["DEEPSEEK_API_KEY", "DSH_HOME", "ARK_API_KEY", "DSH_PERMISSION_MODE"] as const;
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  Object.assign(process.env, { DEEPSEEK_API_KEY: "sk-process", DSH_HOME: "/home/user/.dsh", ARK_API_KEY: "ark-process", DSH_PERMISSION_MODE: "danger-full-access" });
  try {
    const launch = getAgentReviewProvider("deepseek").buildLaunch({
      actor: agentIdentity("deepseek", []),
      workspaceRoot: "/workspace",
      reviewWritableRoots: [],
      sessionEnv: {}
    });
    assert.equal(launch.env.DEEPSEEK_API_KEY, "sk-process");
    assert.equal(launch.env.DSH_HOME, "/home/user/.dsh");
    assert.equal(launch.env.ARK_API_KEY, undefined);
    assert.equal(launch.env.DSH_PERMISSION_MODE, undefined);
    assert.equal(getAgentReviewProvider("deepseek").sandboxesReviewStorage, true);
    for (const type of ["traex", "qwen", "kimi", "codex"] as const) {
      const other = getAgentReviewProvider(type).buildLaunch({ actor: agentIdentity(type, []), workspaceRoot: "/workspace", reviewWritableRoots: [], sessionEnv: {} });
      assert.equal(other.env.DSH_HOME, undefined, type);
      assert.equal(other.env.MEMSPHERE_DSH_WRITABLE_ROOTS, undefined, type);
      assert.equal(getAgentReviewProvider(type).sandboxesReviewStorage, undefined, type);
    }
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test("DeepSeek Provider accepts only absolute --patch arguments", () => {
  const launch = (args: string[]) => getAgentReviewProvider("deepseek").buildLaunch({
    actor: agentIdentity("deepseek", args),
    workspaceRoot: "/workspace",
    reviewWritableRoots: [],
    sessionEnv: {}
  });
  for (const args of [["--model", "x"], ["--profile", "web"], ["web"], ["--dump-config"], ["--patch"], ["--patch", "relative.yml"], ["--patch="]]) {
    assert.throws(() => launch(args), /DeepSeek Harness/, args.join(" "));
  }
});

const modelOptions = [
  {
    id: "model", name: "Model", category: "model", type: "select" as const,
    currentValue: "[\"volc-coding\",\"deepseek-v4-flash\"]",
    options: [
      { group: "volc-coding", name: "Volcengine Ark Coding Plan", options: [
        { value: "[\"volc-coding\",\"deepseek-v4-flash\"]", name: "deepseek-v4-flash" },
        { value: "[\"volc-coding\",\"deepseek-v4-pro\"]", name: "deepseek-v4-pro" }
      ] },
      { group: "deepseek-official", name: "DeepSeek", options: [
        { value: "[\"deepseek-official\",\"deepseek-v4-flash\"]", name: "deepseek-v4-flash" }
      ] }
    ]
  },
  { id: "reasoning_effort", name: "Reasoning effort", category: "thought_level", type: "select" as const, currentValue: "high", options: [{ value: "high", name: "High" }] }
];

test("Session model resolution matches an option value, a unique model name, or <route>/<model>", () => {
  const pro = "[\"volc-coding\",\"deepseek-v4-pro\"]";
  assert.deepEqual(resolveSessionModelOption(modelOptions, "deepseek-v4-pro"), { configId: "model", value: pro, name: "deepseek-v4-pro", label: "volc-coding/deepseek-v4-pro" });
  assert.equal(resolveSessionModelOption(modelOptions, pro).value, pro);
  assert.equal(resolveSessionModelOption(modelOptions, "deepseek-official/deepseek-v4-flash").value, "[\"deepseek-official\",\"deepseek-v4-flash\"]");
  const flat = [{ id: "model", name: "Model", type: "select" as const, currentValue: "a", options: [{ value: "a", name: "model-a" }] }];
  assert.equal(resolveSessionModelOption(flat, "model-a").value, "a");
  // A display name that looks like "<route>/<model>" outranks that route's label.
  const colliding = [{ id: "model", name: "Model", type: "select" as const, currentValue: "x", options: [
    { group: "lab", name: "Lab", options: [{ value: "own", name: "volc-coding/deepseek-v4-pro" }] },
    { group: "volc-coding", name: "Ark", options: [{ value: "routed", name: "deepseek-v4-pro" }] }
  ] }];
  assert.equal(resolveSessionModelOption(colliding, "volc-coding/deepseek-v4-pro").value, "own");
  assert.equal(resolveSessionModelOption(colliding, "deepseek-v4-pro").value, "routed");
});

test("Session model resolution rejects missing options, unknown models, and names shared by several routes", () => {
  assert.throws(() => resolveSessionModelOption([modelOptions[1]!], "deepseek-v4-pro"), /^Error: agent_provider_model_invalid: the Provider did not expose a model option/);
  assert.throws(() => resolveSessionModelOption(undefined, "deepseek-v4-pro"), /agent_provider_model_invalid/);
  assert.throws(() => resolveSessionModelOption(modelOptions, "deepseek-v9"), /not offered by the Provider\. Available: volc-coding\/deepseek-v4-flash, volc-coding\/deepseek-v4-pro, deepseek-official\/deepseek-v4-flash/);
  assert.throws(() => resolveSessionModelOption(modelOptions, "deepseek-v4-flash"), /offered by several routes; use <route>\/<model>/);
});

test("Session model confirmation requires the response to report the chosen model as current", () => {
  const choice = resolveSessionModelOption(modelOptions, "deepseek-v4-pro");
  assertSessionModelApplied([{ ...modelOptions[0]!, currentValue: choice.value }], choice);
  assert.throws(() => assertSessionModelApplied(modelOptions, choice), /kept model .* instead of volc-coding\/deepseek-v4-pro/);
  assert.throws(() => assertSessionModelApplied([modelOptions[1]!], choice), /did not include model option "model"/);
});

test("ACP Client approves Provider tool requests for the Agent-managed sandbox", () => {
  const response = approveAgentPermission([
    { optionId: "reject-always", name: "Reject always", kind: "reject_always" },
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
    { optionId: "allow-always", name: "Allow always", kind: "allow_always" }
  ]);
  assert.deepEqual(response, {
    outcome: { outcome: "selected", optionId: "allow-always" }
  });
  assert.deepEqual(approveAgentPermission([
    { optionId: "allow-once", name: "Allow once", kind: "allow_once" }
  ]), {
    outcome: { outcome: "selected", optionId: "allow-once" }
  });
  assert.deepEqual(approveAgentPermission([
    { optionId: "reject-once", name: "Reject once", kind: "reject_once" }
  ]), {
    outcome: { outcome: "cancelled" }
  });
});


function agentIdentity(
  providerType: "traex" | "qwen" | "kimi" | "codex" | "claude" | "deepseek",
  args: string[],
  overrides: Partial<Extract<ControlPlaneActor, { kind: "agent" }>["agent"]> = {}
): Extract<ControlPlaneActor, { kind: "agent" }> {
  return {
    kind: "agent",
    name: "Reviewer",
    permissions: ["artifact.read", "decision.assess"],
    agent: {
      provider: providerType,
      providerType,
      command: providerType === "codex" ? "codex-acp" : providerType === "deepseek" ? "dsh" : providerType,
      args,
      env: {},
      startupTimeoutMs: 60_000,
      idleTimeoutMs: null,
      maxRuntimeMs: null,
      ...overrides
    }
  };
}


test("an already canceled ACP operation cannot spawn a Provider", async () => {
  const controller = new AbortController();
  controller.abort(new Error("canceled before launch"));
  const launch = getAgentReviewProvider("traex").buildLaunch({
    actor: agentIdentity("traex", [], {}), workspaceRoot: "/workspace", sessionEnv: {}
  });
  await assert.rejects(runAgentReviewAcpSession({
    launch, signal: controller.signal, prompt: "Review", reminder: "Submit", workspaceRoot: "/workspace",
    isSubmitted: async () => false, onSession: async () => undefined
  }, { spawn: () => { throw new Error("must not spawn"); } }), /canceled before launch/);
});

test("DeepSeek Harness patch paths must name the same file from every working directory", () => {
  for (const [path, fixed] of [
    ["C:\\dsh\\routes.yml", true],
    ["d:/dsh/routes.yml", true],
    ["\\\\server\\share\\routes.yml", true],
    ["\\dsh\\routes.yml", false],
    ["/dsh/routes.yml", false],
    ["C:routes.yml", false],
    ["routes.yml", false]
  ] as const) {
    assert.equal(isFixedAbsolutePath(path, "win32"), fixed, path);
    // A current-drive path resolves to different files under different drives.
    if (!fixed && /^[\\/]/.test(path)) assert.notEqual(win32.resolve("C:\\attempt", path), win32.resolve("D:\\workspace", path));
  }
  assert.equal(isFixedAbsolutePath("/home/user/routes.yml", "linux"), true);
  assert.equal(isFixedAbsolutePath("routes.yml", "linux"), false);
});

test("Claude Provider disables background tasks so review work stays inside the ACP turn", () => {
  const launch = getAgentReviewProvider("claude").buildLaunch({
    actor: agentIdentity("claude", [], { command: "claude-agent-acp" }),
    workspaceRoot: "/workspace",
    sessionEnv: { MEMSPHERE_CLI: "/tmp/memsphere" }
  });
  assert.equal(launch.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
  assert.equal(launch.env.CLAUDE_AGENT_ACP_PROTOCOL, "v1");
});

test("ACP launch without a declared permission control fails before spawning", async () => {
  let spawned = false;
  const launch = { provider: "test", command: "provider", args: [], cwd: "/workspace", env: {}, startupTimeoutMs: 1000,
    idleTimeoutMs: null, maxRuntimeMs: null, promptVersion: "artifact-review-v1" } as unknown as Parameters<typeof runAgentReviewAcpSession>[0]["launch"];
  await assert.rejects(runAgentReviewAcpSession({
    launch, prompt: "Review", reminder: "Submit", workspaceRoot: "/workspace",
    isSubmitted: async () => false, onSession: async () => assert.fail("undeclared provider connected")
  }, { spawn: () => { spawned = true; throw new Error("must not spawn"); } }), /agent_provider_runtime_missing/);
  assert.equal(spawned, false);
});
