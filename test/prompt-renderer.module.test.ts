import assert from "node:assert/strict";
import test from "node:test";
import { PromptRenderError, createPromptRenderer } from "../src/prompts/renderer.js";
import { listPromptTemplateIds, promptDefinition } from "../src/prompts/registry.js";

import { promptAssetFixture } from "./support/prompt-assets.js";
const { renderPrompt, validatePromptAssets } = createPromptRenderer(promptAssetFixture());

test("Prompt registry has paired assets for every supported locale", () => {
  assert(listPromptTemplateIds().length >= 9);
  assert.doesNotThrow(() => validatePromptAssets());
  for (const id of listPromptTemplateIds()) {
    assert(promptDefinition(id).audience);
    assert(promptDefinition(id).purpose);
  }
  assert(!listPromptTemplateIds().includes("run.state" as never));
  assert(!listPromptTemplateIds().includes("run.report-authorization" as never));
});

test("Prompt rendering fails with a diagnosable id and locale when input is incomplete", () => {
  assert.throws(
    () => renderPrompt(
      "control-plane.permission-guidance",
      "en",
      { actorId: "runner" } as never
    ),
    (error: unknown) => {
      assert(error instanceof PromptRenderError);
      assert.equal(error.templateId, "control-plane.permission-guidance");
      assert.equal(error.locale, "en");
      assert.equal(error.stage, "input");
      return true;
    }
  );
});

test("Review configuration retry prompts require the Run name", () => {
  for (const locale of ["en", "zh-CN"] as const) {
    const output = renderPrompt("run.review-configuration-required", locale, { preflightJson: "{}" });
    assert.match(output, /run start <procedure> --name <run-name> --review-config <path>/);
  }
});

test("permission descriptions remain localized Prompt assets", () => {
  assert.equal(
    renderPrompt("control-plane.permission-description", "en", { id: "artifact.submit" }),
    "You may submit the current Artifact through run report."
  );
  assert.equal(
    renderPrompt("control-plane.permission-description", "zh-CN", { id: "artifact.submit" }),
    "你可以通过 run report 提交当前 Artifact。"
  );
});

test("renderer reports missing injected assets with a diagnosable stage", () => {
  const renderer = createPromptRenderer({
    read() { throw new Error("fixture asset unavailable"); },
    partials: () => []
  });
  assert.throws(() => renderer.renderPrompt("run.review-configuration-required", "en", { preflightJson: "{}" }), (error: unknown) => {
    assert(error instanceof PromptRenderError);
    assert.equal(error.stage, "asset");
    assert.match(error.message, /fixture asset unavailable/);
    return true;
  });
  assert.match(renderPrompt("run.review-configuration-required", "en", { preflightJson: "{}" }), /run start/);
});


test("template and partial line endings are stable while input keeps its original lines", () => {
  const renderer = createPromptRenderer({
    read: () => "Header\r\n{{> fixture}}",
    partials: () => [{ name: "fixture", source: "Body\r\n{{preflightJson}}" }]
  });
  const result = renderer.renderPrompt("run.review-configuration-required", "en", { preflightJson: "one\r\ntwo" });
  assert.equal(result, "Header\nBody\none\r\ntwo");
});

test("successful renderer instances keep compiled templates and partial engines isolated", () => {
  const reads = [0, 0];
  const make = (index: number, label: string) => createPromptRenderer({
    read(_locale, _path) { reads[index]++; return `${label}:{{> fixture}}:{{preflightJson}}`; },
    partials: () => [{ name: "fixture", source: `${label} partial` }]
  });
  const first = make(0, "first"), second = make(1, "second");
  for (const input of ["one", "two"]) {
    assert.equal(first.renderPrompt("run.review-configuration-required", "en", { preflightJson: input }), `first:first partial:${input}`);
    assert.equal(second.renderPrompt("run.review-configuration-required", "en", { preflightJson: input }), `second:second partial:${input}`);
  }
  assert.deepEqual(reads, [1, 1], "both instances compile and then reuse only their own source");
});
