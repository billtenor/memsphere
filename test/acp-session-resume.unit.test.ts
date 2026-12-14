import assert from "node:assert/strict";
import test from "node:test";
import { acceptsSessionResume, resumeSessionRequest } from "../src/acp/client.js";
import { acpProviderAdapters } from "../src/acp/providers/index.js";
import { classifyAgentFailure } from "../src/acp/review-worker.js";
import { providerSupportsContextContinuity } from "../src/control-plane/index.js";

test("only a declared sessionCapabilities.resume counts as resume support", () => {
  assert.equal(acceptsSessionResume({ sessionCapabilities: { resume: {} } }), true);
  assert.equal(acceptsSessionResume({ loadSession: true }), false);
  assert.equal(acceptsSessionResume({ sessionCapabilities: {} }), false);
  assert.equal(acceptsSessionResume(undefined), false);
});

test("each Provider resumes with the options of its own new session request", () => {
  for (const adapter of acpProviderAdapters) {
    const hooks = adapter.permissionControl === "provider_enforced" ? adapter.session : undefined;
    const created = hooks?.newSessionRequest?.("/work", "model-x") ?? { cwd: "/work", mcpServers: [] };
    const resumed = resumeSessionRequest(hooks, "/work", "model-x", "session-1");
    assert.equal(resumed.sessionId, "session-1", adapter.id);
    assert.equal(resumed.cwd, created.cwd, adapter.id);
    assert.deepEqual(resumed.mcpServers, created.mcpServers, adapter.id);
    assert.deepEqual(resumed._meta, created._meta, adapter.id);
  }
  const claude = acpProviderAdapters.find(adapter => adapter.id === "claude")!;
  // Claude's safe-mode and strict MCP options apply to the resumed session too.
  assert.deepEqual((resumeSessionRequest(claude.session, "/work", undefined, "s")._meta as { claudeCode: { options: Record<string, unknown> } }).claudeCode.options,
    { allowDangerouslySkipPermissions: false, strictMcpConfig: true, extraArgs: { "safe-mode": null } });
  assert.deepEqual(resumeSessionRequest(undefined, "/work", undefined, "s"), { sessionId: "s", cwd: "/work", mcpServers: [] });
  assert.equal(resumeSessionRequest({ resumeSessionRequest: (cwd, _model, sessionId) => ({ sessionId, cwd: `${cwd}/own` }) }, "/work", undefined, "s").cwd, "/work/own");
});

test("Traex is the only Provider whose continuity is not supported yet", () => {
  assert.deepEqual(acpProviderAdapters.filter(adapter => !providerSupportsContextContinuity(adapter.id)).map(adapter => adapter.id), ["traex"]);
});

test("resume failures are session-stage Provider failures, never generic session failures", () => {
  for (const code of ["agent_session_resume_unsupported", "agent_session_resume_failed"]) {
    assert.deepEqual(classifyAgentFailure(new Error(`${code}: JSON-RPC Resource not found`)), { stage: "session", code, message: `${code}: JSON-RPC Resource not found`, category: "provider" });
  }
  assert.equal(classifyAgentFailure(new Error("something else")).code, "agent_session_failed");
});
